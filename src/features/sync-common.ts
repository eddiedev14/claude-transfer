import * as p from '@clack/prompts';
import { resolveSource, type Config, type ToolPaths } from '../config';
import { describeProcesses, ensureClaudeClosed, type LockDeps } from '../core/lock';
import { ExitCode, FerryError } from '../errors';
import { LocalTransport } from '../transport/local';
import { SshTransport } from '../transport/ssh';
import type { Transport } from '../transport/types';
import { S } from '../ui/strings';
import type { Theme } from '../ui/theme';

export interface SyncOptions {
  yes: boolean;
  dryRun: boolean;
  /** Item names from --only; null when not given. */
  only: string[] | null;
  force: boolean;
  /** `--repo <source>[=<destination>]` values (repos only). */
  repo?: string[];
  /** `--deps`: reinstall dependencies without asking, even with --yes (repos only). */
  deps?: boolean;
  /** `--no-deps`: do not offer to reinstall dependencies (repos only). */
  noDeps?: boolean;
  sourceAlias?: string | undefined;
}

export interface SyncContext {
  config: Config;
  paths: ToolPaths;
  /** Destination HOME (this machine). */
  home: string;
  theme: Theme;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  options: SyncOptions;
  /** TTY and not --yes: prompts and spinners allowed. */
  interactive: boolean;
  showMascot: boolean;
}

export interface SyncOverrides {
  src: Transport;
  dst: Transport;
  lockDeps: LockDeps;
  /** Path of the destination's `claude` (tests inject a fake); null = not installed. Omit to look it up. */
  claudeBin?: string | null;
  /** Environment of the dependency installers (PATH lookup and child processes). Tests inject a fake PATH. */
  processEnv?: NodeJS.ProcessEnv;
}

export function parseOnly(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  return value.split(',').map((s) => s.trim()).filter(Boolean);
}

/** Source transport from the config, or the injected pair (tests). */
export function openTransports(ctx: SyncContext, override?: SyncOverrides): { alias: string; src: Transport; dst: Transport; owned: boolean } {
  if (override) {
    return { alias: ctx.options.sourceAlias ?? ctx.config.defaultSource, src: override.src, dst: override.dst, owned: false };
  }
  const { alias, source } = resolveSource(ctx.config, ctx.options.sourceAlias);
  return {
    alias,
    src: new SshTransport(source, { cacheDir: ctx.paths.cacheDir }),
    dst: new LocalTransport({ home: ctx.home }),
    owned: true,
  };
}

/** Blocks writing while Claude Code is open here (spec §6.1). Interactive runs can retry. */
export async function guardClaudeClosed(ctx: SyncContext, deps: LockDeps): Promise<void> {
  await ensureClaudeClosed(deps, {
    onAncestors: (procs) => {
      const text = S.lock.ancestors(describeProcesses(procs));
      if (ctx.interactive) p.log.warn(text);
      else ctx.stderr(`! ${text}\n`);
    },
    ...(ctx.interactive
      ? {
          onBlocked: async (procs) => {
            p.note(S.lock.prompt(describeProcesses(procs)));
            const choice = await p.select({
              message: S.lock.prompt(describeProcesses(procs)),
              options: [
                { value: 'retry', label: S.lock.retry },
                { value: 'cancel', label: S.lock.cancel },
              ],
            });
            return p.isCancel(choice) ? 'cancel' : (choice as 'retry' | 'cancel');
          },
        }
      : {}),
  });
}

/** Non-interactive without --yes cannot confirm: refuse instead of guessing. */
export function requireConfirmation(ctx: SyncContext): void {
  if (!ctx.interactive && !ctx.options.yes) {
    throw new FerryError(S.plan.needsConfirm, { exitCode: ExitCode.aborted, hint: S.plan.needsConfirmHint });
  }
}
