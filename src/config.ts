import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ExitCode, FerryError } from './errors';
import { S } from './ui/strings';

export const DEFAULT_EXCLUDES: readonly string[] = [
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.cache',
  'target',
  '.git/index.lock',
];

// Host and user end up as ssh/rsync arguments: reject anything that could be read
// as an option (leading "-") or that has shell/whitespace characters.
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
export const ALIAS_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

export const SourceSchema = z.object({
  host: z.string().regex(HOST_RE, 'host inválido'),
  user: z.string().regex(USER_RE, 'usuario inválido'),
  port: z.number().int().min(1).max(65535).default(22),
  identityFile: z.string().min(1).optional(),
});

export const ConfigSchema = z
  .object({
    version: z.literal(1),
    defaultSource: z.string().regex(ALIAS_RE),
    sources: z.record(z.string().regex(ALIAS_RE), SourceSchema),
    repos: z
      .object({ excludes: z.array(z.string().min(1)).default([...DEFAULT_EXCLUDES]) })
      .default({ excludes: [...DEFAULT_EXCLUDES] }),
    backups: z.object({ retention: z.number().int().min(1).default(10) }).default({ retention: 10 }),
    ui: z.object({ mascot: z.boolean().default(true) }).default({ mascot: true }),
  })
  .refine((c) => c.defaultSource in c.sources, {
    message: 'defaultSource no está entre los sources',
    path: ['defaultSource'],
  });

export type Config = z.infer<typeof ConfigSchema>;
export type Source = z.infer<typeof SourceSchema>;

export interface ToolPaths {
  configDir: string;
  configFile: string;
  dataDir: string;
  backupsDir: string;
  stateDir: string;
  stateFile: string;
  cacheDir: string;
}

function xdgDir(env: NodeJS.ProcessEnv, name: string, fallback: string, home: string): string {
  const value = env[name];
  // The XDG spec says relative values must be ignored.
  const base = value && path.isAbsolute(value) ? value : path.join(home, fallback);
  return path.join(base, 'claude-transfer');
}

/** Tool directories (spec §5.4), honoring the XDG environment variables. */
export function toolPaths(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): ToolPaths {
  const configDir = xdgDir(env, 'XDG_CONFIG_HOME', '.config', home);
  const dataDir = xdgDir(env, 'XDG_DATA_HOME', '.local/share', home);
  const stateDir = xdgDir(env, 'XDG_STATE_HOME', '.local/state', home);
  const cacheDir = xdgDir(env, 'XDG_CACHE_HOME', '.cache', home);
  return {
    configDir,
    configFile: path.join(configDir, 'config.json'),
    dataDir,
    backupsDir: path.join(dataDir, 'backups'),
    stateDir,
    stateFile: path.join(stateDir, 'state.json'),
    cacheDir,
  };
}

/** Builds a full config (defaults applied) holding a single source. */
export function newConfig(alias: string, source: z.input<typeof SourceSchema>): Config {
  return ConfigSchema.parse({ version: 1, defaultSource: alias, sources: { [alias]: source } });
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join('.') : '(raíz)'}: ${issue.message}`)
    .join('; ');
}

/** Returns the parsed config, or null when the file does not exist. */
export function loadConfig(paths: ToolPaths): Config | null {
  let raw: string;
  try {
    raw = readFileSync(paths.configFile, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FerryError(S.errors.configUnreadable(paths.configFile, (error as Error).message), {
      hint: S.errors.configHint,
      cause: error,
    });
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new FerryError(S.errors.configInvalid(paths.configFile, (error as Error).message), {
      hint: S.errors.configHint,
      cause: error,
    });
  }
  const parsed = ConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new FerryError(S.errors.configInvalid(paths.configFile, describeIssues(parsed.error)), {
      hint: S.errors.configHint,
    });
  }
  return parsed.data;
}

/** Like loadConfig but a missing file is a "blocked" error (exit code 3). */
export function requireConfig(paths: ToolPaths): Config {
  const config = loadConfig(paths);
  if (config === null) {
    throw new FerryError(S.errors.noConfig, { exitCode: ExitCode.blocked, hint: S.errors.noConfigHint });
  }
  return config;
}

/** Atomic write (tmp + rename) of a validated config. */
export function saveConfig(paths: ToolPaths, config: Config): void {
  const valid = ConfigSchema.parse(config);
  mkdirSync(paths.configDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(paths.configDir, `.config.json.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(valid, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, paths.configFile);
}

export function resolveSource(config: Config, alias?: string): { alias: string; source: Source } {
  const name = alias ?? config.defaultSource;
  const source = config.sources[name];
  if (source === undefined) {
    throw new FerryError(S.errors.unknownSource(name, Object.keys(config.sources)), {
      hint: S.errors.seeHelp,
    });
  }
  return { alias: name, source };
}
