import * as p from '@clack/prompts';
import { resolveSource, loadConfig, type Config, type ToolPaths } from '../config';
import { defaultLockDeps, type LockDeps } from '../core/lock';
import { ExitCode, FerryError, isDebug } from '../errors';
import { LocalTransport } from '../transport/local';
import { SshTransport } from '../transport/ssh';
import type { Transport } from '../transport/types';
import { pickPhrase } from '../ui/ferry';
import { S } from '../ui/strings';
import type { Theme } from '../ui/theme';
import { runSyncConfig } from './config';
import { runInit } from './init';
import { runSyncPlugins } from './plugins';
import { runSyncRepos } from './repos';
import { runSyncSkills } from './skills';
import { runStatus } from './status';
import type { SyncContext, SyncOverrides } from './sync-common';

export type MenuChoice = 'status' | 'skills' | 'plugins' | 'config' | 'repos' | 'init' | 'exit';

export interface MenuContext {
  config: Config;
  paths: ToolPaths;
  env: NodeJS.ProcessEnv;
  home: string;
  theme: Theme;
  showMascot: boolean;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Injectable pieces, so the menu can be driven without a terminal or a real source (tests). */
export interface MenuDeps {
  /** Source and destination transports. Omit to open SSH to the configured source. */
  transports?: { src: Transport; dst: Transport; lockDeps: LockDeps; claudeBin?: string | null };
  /** Replaces the prompt that picks the next action. */
  choose?: () => Promise<MenuChoice | symbol>;
  init?: () => Promise<number>;
}

const ITEMS: readonly MenuChoice[] = ['status', 'skills', 'plugins', 'config', 'repos', 'init', 'exit'];

function showError(error: unknown, env: NodeJS.ProcessEnv): number {
  if (error instanceof FerryError) {
    p.log.error(error.hint ? `${error.message}\n→ ${error.hint}` : error.message);
    return error.exitCode;
  }
  p.log.error(`${S.errors.unexpected}\n→ ${S.errors.unexpectedHint}`);
  if (isDebug(env)) console.error(error);
  return ExitCode.error;
}

async function pick(): Promise<MenuChoice | symbol> {
  return (await p.select({
    message: S.main.prompt,
    options: ITEMS.map((value) => ({ value, label: S.main.items[value] })),
  })) as MenuChoice | symbol;
}

/**
 * Main menu (spec §4.2 steps 3-7): connects once and keeps that connection while features are
 * chained. An error inside a feature is shown and brings the user back to the menu; only a
 * lost connection ends the session.
 */
export async function runMenu(ctx: MenuContext, deps: MenuDeps = {}): Promise<number> {
  let config = ctx.config;
  const chooser = deps.choose ?? pick;

  for (;;) {
    const { alias, source } = resolveSource(config);
    const own = deps.transports === undefined;
    const src: Transport = deps.transports?.src ?? new SshTransport(source, { cacheDir: ctx.paths.cacheDir });
    const dst: Transport = deps.transports?.dst ?? new LocalTransport({ home: ctx.home });
    const lockDeps = deps.transports?.lockDeps ?? defaultLockDeps(ctx.home);
    const shared: SyncOverrides = {
      src,
      dst,
      lockDeps,
      ...(deps.transports && 'claudeBin' in deps.transports ? { claudeBin: deps.transports.claudeBin ?? null } : {}),
    };

    try {
      const spin = p.spinner();
      spin.start(S.main.connecting(alias, source.host));
      try {
        await src.exec(['true'], { timeoutMs: 15_000 });
      } catch (error) {
        spin.error(S.transport.stepFailed);
        throw error;
      }
      spin.stop(S.main.connected(alias, source.host));

      const syncCtx = (): SyncContext => ({
        config,
        paths: ctx.paths,
        home: ctx.home,
        theme: ctx.theme,
        stdout: ctx.stdout,
        stderr: ctx.stderr,
        options: { yes: false, dryRun: false, only: null, force: false, repo: [] },
        interactive: true,
        showMascot: ctx.showMascot,
      });

      let reconfigure = false;
      while (!reconfigure) {
        const choice = await chooser();
        // Anything that is not a known action (Ctrl+C included) ends the session instead of looping.
        if (p.isCancel(choice) || typeof choice !== 'string' || choice === 'exit') {
          p.outro(pickPhrase(S.ferry.farewells));
          return ExitCode.ok;
        }
        try {
          switch (choice) {
            case 'status':
              await runStatus(
                { config, paths: ctx.paths, home: ctx.home, theme: ctx.theme, stdout: ctx.stdout, json: false, interactive: true },
                { src, dst },
              );
              break;
            case 'skills':
              await runSyncSkills(syncCtx(), shared);
              break;
            case 'plugins':
              await runSyncPlugins(syncCtx(), shared);
              break;
            case 'config':
              await runSyncConfig(syncCtx(), shared);
              break;
            case 'repos':
              await runSyncRepos(syncCtx(), shared);
              break;
            case 'init':
              await (deps.init ?? (() => runInit({ paths: ctx.paths, env: ctx.env, home: ctx.home, theme: ctx.theme, showMascot: false })))();
              reconfigure = true;
              break;
          }
        } catch (error) {
          const code = showError(error, ctx.env);
          if (code === ExitCode.connection) {
            p.log.error(S.main.connectionLost);
            return code;
          }
          p.log.info(code === ExitCode.aborted ? S.main.cancelled : S.main.failedBack);
        }
      }
    } finally {
      if (own) await src.close();
    }

    // After init: use the new configuration (reconnect to the possibly different source).
    config = loadConfig(ctx.paths) ?? config;
  }
}

