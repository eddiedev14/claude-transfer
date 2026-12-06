import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import * as p from '@clack/prompts';
import {
  ALIAS_RE,
  loadConfig,
  newConfig,
  saveConfig,
  type Config,
  type ToolPaths,
} from '../config';
import { countInstalledPlugins, runInventory } from '../core/inventory';
import { expandTilde } from '../core/paths';
import { runInteractive, runQuiet } from '../core/proc';
import { ExitCode, FerryError } from '../errors';
import { LocalTransport } from '../transport/local';
import { SshTransport, sshDestination, type SshTarget } from '../transport/ssh';
import { TransportError } from '../transport/types';
import { celebration, renderFerry } from '../ui/ferry';
import { S } from '../ui/strings';
import type { Theme } from '../ui/theme';

const DEFAULT_IDENTITY = '~/.ssh/id_ed25519';
const REQUIRED_TOOLS = ['rsync', 'git', 'python3'] as const;

// ---------------------------------------------------------------- pure helpers

/** Default alias: the short hostname, or "origen" for an IP address. */
export function defaultAlias(host: string): string {
  if (isIP(host) !== 0 || host.includes(':')) return 'origen';
  const short = host.split('.')[0] ?? '';
  const clean = short.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9_]+/, '');
  return clean === '' ? 'origen' : clean;
}

/** Shell script (run on the source) that prints one `missing:`/`old:` line per problem. */
export const REQUIREMENTS_SCRIPT = [
  `for c in ${REQUIRED_TOOLS.join(' ')}; do command -v "$c" >/dev/null 2>&1 || echo "missing:$c"; done`,
  `if command -v python3 >/dev/null 2>&1; then python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 8) else 1)' || echo "old:python3"; fi`,
].join('\n');

export interface Requirement {
  tool: string;
  /** Present but too old (python3 < 3.8). */
  outdated: boolean;
}

export function parseRequirements(stdout: string): Requirement[] {
  const found: Requirement[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^(missing|old):([a-z0-9]+)$/.exec(line.trim());
    if (match?.[1] && match[2]) found.push({ tool: match[2], outdated: match[1] === 'old' });
  }
  return found;
}

export function aptInstallCommand(requirements: readonly Requirement[]): string {
  const packages = [...new Set(requirements.map((r) => r.tool))];
  return `sudo apt install -y ${packages.join(' ')}`;
}

export function describeRequirement(requirement: Requirement): string {
  return requirement.outdated ? `${requirement.tool} (3.8 o superior)` : requirement.tool;
}

function lastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

// -------------------------------------------------------------------- prompts

class Cancelled extends Error {}

function ask<T>(value: T | symbol): T {
  if (p.isCancel(value)) throw new Cancelled();
  return value as T;
}

async function textPrompt(options: {
  message: string;
  placeholder?: string;
  initialValue?: string;
  validate: (value: string) => string | undefined;
}): Promise<string> {
  const value = ask<string>(
    await p.text({
      message: options.message,
      ...(options.placeholder === undefined ? {} : { placeholder: options.placeholder }),
      ...(options.initialValue === undefined ? {} : { initialValue: options.initialValue }),
      validate: (raw) => options.validate((raw ?? '').trim()),
    }),
  );
  return value.trim();
}

function currentUser(env: NodeJS.ProcessEnv): string {
  return env.USER || env.LOGNAME || '';
}

export interface InitContext {
  paths: ToolPaths;
  env: NodeJS.ProcessEnv;
  home: string;
  theme: Theme;
  showMascot: boolean;
}

async function resolvesHost(host: string): Promise<boolean | 'unknown'> {
  if (isIP(host) !== 0) return true;
  const code = await runQuiet('getent', ['hosts', host]);
  if (code === 127) return 'unknown'; // getent not available: let ssh decide
  return code === 0;
}

type Step = 'ok' | 'cancel';

async function chooseRetryOrCancel(labels: { prompt: string; retry: string; cancel: string }): Promise<Step> {
  const choice = ask(
    await p.select({
      message: labels.prompt,
      options: [
        { value: 'retry', label: labels.retry },
        { value: 'cancel', label: labels.cancel },
      ],
    }),
  );
  return choice === 'retry' ? 'ok' : 'cancel';
}

/** Tests the SSH connection, fixing what it can (host key, key pair) as the spec §7.6 describes. */
async function establishConnection(
  target: SshTarget,
  ctx: InitContext,
): Promise<{ transport: SshTransport; target: SshTarget } | null> {
  const keyPath = expandTilde(DEFAULT_IDENTITY, ctx.home);
  let copiedKey = false;
  let current = target;
  if (existsSync(keyPath)) current = { ...current, identityFile: DEFAULT_IDENTITY };

  for (;;) {
    const transport = new SshTransport(current, { cacheDir: ctx.paths.cacheDir });
    const spin = p.spinner();
    spin.start(S.init.testing);
    try {
      await transport.exec(['true'], { timeoutMs: 20_000 });
      spin.stop(S.init.connected);
      return { transport, target: current };
    } catch (error) {
      spin.stop(S.transport.sshFailed);
      if (!(error instanceof TransportError)) throw error;

      switch (error.kind) {
        case 'refused':
        case 'timeout': {
          if (error.kind === 'timeout') p.log.warn(S.init.timeoutTip);
          p.note(`${S.init.serverDown.explain}\n\n${S.init.serverDown.commands.join('\n')}`, S.init.serverDown.title);
          const step = await chooseRetryOrCancel(S.init.serverDown);
          if (step === 'cancel') return null;
          break;
        }
        case 'dns':
          throw new FerryError(S.init.dnsTip, { exitCode: ExitCode.connection, hint: S.init.dnsTipHint });
        case 'hostkey-changed':
          throw new FerryError(S.init.hostKey.changed, { exitCode: ExitCode.connection, hint: S.init.hostKey.changedHint });
        case 'hostkey-unknown': {
          // The one place BatchMode is off: ssh itself asks the person to confirm the fingerprint.
          p.log.info(S.init.hostKey.unknown);
          const code = await runInteractive('ssh', interactiveSshArgs(current));
          if (code === 255) throw new FerryError(S.init.hostKey.failed, { exitCode: ExitCode.connection, hint: S.init.hostKey.failedHint });
          break;
        }
        case 'denied': {
          if (copiedKey) {
            throw new FerryError(S.init.denied.stillDenied, { exitCode: ExitCode.connection, hint: S.init.denied.stillDeniedHint });
          }
          p.log.warn(S.init.denied.explain);
          if (!existsSync(keyPath)) {
            p.log.info(S.init.denied.noKey(DEFAULT_IDENTITY));
            if (!ask(await p.confirm({ message: S.init.denied.createKey, initialValue: true }))) return null;
            mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
            const keygen = await runInteractive('ssh-keygen', ['-t', 'ed25519', '-f', keyPath]);
            if (keygen !== 0) throw new FerryError(S.init.denied.keygenFailed, { exitCode: ExitCode.error, hint: S.init.denied.keygenFailedHint });
            current = { ...current, identityFile: DEFAULT_IDENTITY };
          }
          if (!ask(await p.confirm({ message: S.init.denied.copyKey, initialValue: true }))) return null;
          const copy = await runInteractive('ssh-copy-id', [
            '-i', `${keyPath}.pub`,
            '-p', String(current.port),
            sshDestination(current),
          ]);
          if (copy !== 0) throw new FerryError(S.init.denied.copyFailed, { exitCode: ExitCode.connection, hint: S.init.denied.copyFailedHint });
          copiedKey = true;
          break;
        }
        default:
          throw new FerryError(S.init.unknownSsh(lastLine(error.stderr)), { exitCode: ExitCode.connection, hint: S.init.unknownSshHint });
      }
    }
  }
}

function interactiveSshArgs(target: SshTarget): string[] {
  const args = ['-o', 'ConnectTimeout=8', '-p', String(target.port)];
  if (target.identityFile !== undefined) args.push('-i', expandTilde(target.identityFile));
  args.push(sshDestination(target), 'true');
  return args;
}

async function checkRequirements(transport: SshTransport): Promise<Step> {
  for (;;) {
    const spin = p.spinner();
    spin.start(S.init.requirements.checking);
    const result = await transport.exec(['sh', '-c', REQUIREMENTS_SCRIPT], { timeoutMs: 20_000 });
    const missing = parseRequirements(result.stdout);
    if (missing.length === 0) {
      spin.stop(S.init.requirements.ok);
      return 'ok';
    }
    spin.stop(S.init.requirements.missing(missing.map(describeRequirement)));
    p.note(S.init.requirements.installTip(aptInstallCommand(missing)));
    const step = await chooseRetryOrCancel(S.init.requirements);
    if (step === 'cancel') return 'cancel';
  }
}

async function askTarget(existing: Config | null, env: NodeJS.ProcessEnv): Promise<{ alias: string; target: SshTarget }> {
  const previous = existing ? existing.sources[existing.defaultSource] : undefined;

  const host = await textPrompt({
    message: S.init.askHost,
    placeholder: S.init.hostPlaceholder,
    ...(previous ? { initialValue: previous.host } : {}),
    validate: (value) => {
      if (value === '') return S.init.hostRequired;
      return /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value) ? undefined : S.init.hostInvalid;
    },
  });
  const user = await textPrompt({
    message: S.init.askUser,
    initialValue: previous?.user ?? currentUser(env),
    validate: (value) => (/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(value) ? undefined : S.init.userInvalid),
  });
  const portText = await textPrompt({
    message: S.init.askPort,
    initialValue: String(previous?.port ?? 22),
    validate: (value) => {
      const n = Number(value);
      return /^\d+$/.test(value) && n >= 1 && n <= 65535 ? undefined : S.init.portInvalid;
    },
  });
  const alias = await textPrompt({
    message: S.init.askAlias,
    initialValue: defaultAlias(host),
    validate: (value) => (ALIAS_RE.test(value) ? undefined : S.init.aliasInvalid),
  });
  return { alias, target: { host, user, port: Number(portText) } };
}

async function confirmResolvable(target: SshTarget): Promise<'go' | 'again' | 'cancel'> {
  const spin = p.spinner();
  spin.start(S.init.resolving(target.host));
  const resolved = await resolvesHost(target.host);
  if (resolved !== false) {
    spin.stop(S.init.resolved(target.host));
    return 'go';
  }
  spin.stop(S.init.resolveFailed(target.host));
  p.log.warn(target.host.endsWith('.local') ? S.init.resolveMdnsTip : S.init.resolveAliasTip);
  const choice = ask(
    await p.select({
      message: S.init.resolveChoice.prompt,
      options: [
        { value: 'go', label: S.init.resolveChoice.tryAnyway },
        { value: 'again', label: S.init.resolveChoice.changeHost },
        { value: 'cancel', label: S.init.resolveChoice.cancel },
      ],
    }),
  );
  return choice as 'go' | 'again' | 'cancel';
}

/** First-run wizard (spec §7.6). Returns the process exit code. */
export async function runInit(ctx: InitContext): Promise<number> {
  p.intro(S.init.intro);
  if (ctx.showMascot) console.log(renderFerry('normal', ctx.theme));
  p.note(S.init.explain.join('\n'));

  let existing: Config | null = null;
  try {
    existing = loadConfig(ctx.paths);
  } catch (error) {
    if (!(error instanceof FerryError)) throw error;
    p.log.warn(error.message);
    // Keep the unreadable file next to the new one instead of silently losing it.
    const backup = `${ctx.paths.configFile}.invalid`;
    copyFileSync(ctx.paths.configFile, backup);
    p.log.info(backup);
  }
  if (existing) p.log.info(S.init.existing(existing.defaultSource));

  try {
    let alias: string;
    let target: SshTarget;
    for (;;) {
      ({ alias, target } = await askTarget(existing, ctx.env));
      const next = await confirmResolvable(target);
      if (next === 'cancel') return cancelled();
      if (next === 'go') break;
    }

    const connection = await establishConnection(target, ctx);
    if (connection === null) return cancelled();
    const { transport } = connection;

    try {
      if ((await checkRequirements(transport)) === 'cancel') return cancelled();

      const local = new LocalTransport({ home: ctx.home });
      if ((await local.exec(['sh', '-c', 'command -v rsync >/dev/null 2>&1'])).exitCode !== 0) {
        p.log.warn(S.init.requirements.localRsync);
      }

      const spin = p.spinner();
      spin.start(S.init.inventory.running);
      const inventory = await runInventory(transport);
      spin.stop(
        S.init.inventory.found(
          inventory.skills.length,
          countInstalledPlugins(inventory.plugins.installed),
          inventory.projects.length,
        ),
      );
    } finally {
      await transport.close();
    }

    const source: Config['sources'][string] = {
      host: connection.target.host,
      user: connection.target.user,
      port: connection.target.port,
      // Saved only when the key file really exists; otherwise ssh's own defaults/agent worked.
      ...(connection.target.identityFile !== undefined && existsSync(expandTilde(connection.target.identityFile, ctx.home))
        ? { identityFile: connection.target.identityFile }
        : {}),
    };
    const base = existing ?? newConfig(alias, source);
    const config: Config = { ...base, defaultSource: alias, sources: { ...base.sources, [alias]: source } };
    saveConfig(ctx.paths, config);

    p.log.success(S.init.saved(ctx.paths.configFile));
    if (ctx.showMascot) console.log(renderFerry('celebrating', ctx.theme));
    p.log.message(celebration());
    p.log.info(S.init.nextSteps);
    p.outro(S.init.outro);
    return ExitCode.ok;
  } catch (error) {
    if (error instanceof Cancelled) return cancelled();
    throw error;
  }
}

function cancelled(): number {
  p.cancel(S.errors.cancelled);
  return ExitCode.aborted;
}
