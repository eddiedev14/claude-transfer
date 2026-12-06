import { parseArgs } from 'node:util';
import os from 'node:os';
import pkg from '../package.json' with { type: 'json' };
import { loadConfig, requireConfig, toolPaths } from './config';
import { ExitCode, FerryError, isDebug } from './errors';
import { runSyncConfig } from './features/config';
import { runInit } from './features/init';
import { runMenu } from './features/menu';
import { runSyncPlugins } from './features/plugins';
import { runSyncRepos } from './features/repos';
import { runSyncSkills } from './features/skills';
import { runStatus } from './features/status';
import { parseOnly } from './features/sync-common';
import { greeting, renderFerry, shouldShowMascot } from './ui/ferry';
import { S } from './ui/strings';
import { colorEnabled, createTheme } from './ui/theme';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  env: NodeJS.ProcessEnv;
  /** True when both stdin and stdout are terminals. */
  isTTY: boolean;
  home: string;
}

function defaultIO(): CliIO {
  return {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
    env: process.env,
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    home: os.homedir(),
  };
}

const OPTIONS = {
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean', short: 'v' },
  yes: { type: 'boolean', short: 'y' },
  'dry-run': { type: 'boolean' },
  only: { type: 'string' },
  force: { type: 'boolean' },
  source: { type: 'string' },
  'no-deps': { type: 'boolean' },
  deps: { type: 'boolean' },
  repo: { type: 'string', multiple: true },
  json: { type: 'boolean' },
} as const;

const SYNC_TARGETS = ['skills', 'plugins', 'config', 'repos'];

function reportError(error: unknown, io: CliIO): number {
  if (error instanceof FerryError) {
    io.stderr(`✖ ${error.message}\n`);
    if (error.hint) io.stderr(`  → ${error.hint}\n`);
    if (isDebug(io.env) && error.cause) io.stderr(`${String((error.cause as Error).stack ?? error.cause)}\n`);
    return error.exitCode;
  }
  io.stderr(`✖ ${S.errors.unexpected}\n  → ${S.errors.unexpectedHint}\n`);
  if (isDebug(io.env)) io.stderr(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
  return ExitCode.error;
}

/** Parses argv and dispatches. Returns the process exit code; never calls process.exit. */
export async function run(argv: readonly string[], overrides: Partial<CliIO> = {}): Promise<number> {
  const io: CliIO = { ...defaultIO(), ...overrides };
  try {
    return await dispatch(argv, io);
  } catch (error) {
    return reportError(error, io);
  }
}

async function dispatch(argv: readonly string[], io: CliIO): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    // Node's own message is in English: keep only the option name.
    const option = /'(-[^']*?)(?: <value>)?'/.exec((error as Error).message)?.[1] ?? '';
    const code = (error as NodeJS.ErrnoException).code;
    const message = code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE' ? S.errors.missingValue(option) : S.errors.unknownOption(option);
    throw new FerryError(message, { hint: S.errors.seeHelp });
  }
  const { values, positionals } = parsed;

  if (values.help) {
    io.stdout(S.help(pkg.version));
    return ExitCode.ok;
  }
  if (values.version) {
    io.stdout(`${S.version(pkg.version)}\n`);
    return ExitCode.ok;
  }

  const [command, subcommand] = positionals;
  const paths = toolPaths(io.env, io.home);
  const theme = createTheme(colorEnabled(io.env, io.isTTY));

  switch (command) {
    case undefined:
      return runMain(io, paths, theme);
    case 'init': {
      if (!io.isTTY) throw new FerryError(S.errors.needsTty, { hint: S.errors.needsTtyHint });
      const config = safeLoad(paths);
      const showMascot = shouldShowMascot({ configMascot: config?.ui.mascot ?? true, env: io.env, isTTY: io.isTTY });
      return runInit({ paths, env: io.env, home: io.home, theme, showMascot });
    }
    case 'status':
      return runStatus({
        config: requireConfig(paths),
        paths,
        home: io.home,
        theme,
        stdout: io.stdout,
        json: values.json === true,
        interactive: io.isTTY && values.json !== true,
        sourceAlias: values.source,
      });
    case 'sync': {
      if (subcommand === undefined || !SYNC_TARGETS.includes(subcommand)) {
        throw new FerryError(S.errors.unknownSyncTarget(subcommand), { hint: S.errors.seeHelp });
      }
      const config = requireConfig(paths);
      const run =
        subcommand === 'skills' ? runSyncSkills : subcommand === 'config' ? runSyncConfig : subcommand === 'repos' ? runSyncRepos : runSyncPlugins;
      return run({
        config,
        paths,
        home: io.home,
        theme,
        stdout: io.stdout,
        stderr: io.stderr,
        interactive: io.isTTY && values.yes !== true,
        showMascot: shouldShowMascot({ configMascot: config.ui.mascot, env: io.env, isTTY: io.isTTY }),
        options: {
          yes: values.yes === true,
          dryRun: values['dry-run'] === true,
          only: parseOnly(values.only),
          force: values.force === true,
          repo: values.repo ?? [],
          deps: values.deps === true,
          noDeps: values['no-deps'] === true,
          sourceAlias: values.source,
        },
      });
    }
    default:
      throw new FerryError(S.errors.unknownCommand(command), { hint: S.errors.seeHelp });
  }
}

function safeLoad(paths: ReturnType<typeof toolPaths>) {
  try {
    return loadConfig(paths);
  } catch {
    return null; // init reports and replaces an unreadable config itself
  }
}

/** No subcommand: greet, run init on first use, then the menu (spec §4.2). */
async function runMain(io: CliIO, paths: ReturnType<typeof toolPaths>, theme: ReturnType<typeof createTheme>): Promise<number> {
  let config = loadConfig(paths);
  if (!io.isTTY) {
    if (config === null) throw new FerryError(S.errors.noConfig, { exitCode: ExitCode.blocked, hint: S.errors.noConfigHint });
    throw new FerryError(S.main.needsTty, { hint: S.main.needsTtyHint });
  }
  const showMascot = shouldShowMascot({ configMascot: config?.ui.mascot ?? true, env: io.env, isTTY: io.isTTY });
  if (showMascot) io.stdout(`${renderFerry('normal', theme)}\n${greeting()}\n\n`);

  if (config === null) {
    const code = await runInit({ paths, env: io.env, home: io.home, theme, showMascot: false });
    config = loadConfig(paths);
    if (code !== ExitCode.ok || config === null) return code;
  }
  return runMenu({ config, paths, env: io.env, home: io.home, theme, showMascot, stdout: io.stdout, stderr: io.stderr });
}
