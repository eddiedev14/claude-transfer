import { existsSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../transport/run';
import type { ExecResult } from '../transport/types';

export const CLAUDE_DEFAULT_TIMEOUT_MS = 120_000;

export interface ClaudeCliOptions {
  /** Explicit binary (tests, or a path resolved earlier). Skips the lookup. */
  bin: string;
  /** HOME the CLI runs against: the destination's. */
  home: string;
  /** Default timeout per command (spec §7.3: 120 s). */
  timeoutMs?: number;
}

/**
 * Finds the destination's `claude`: `which` first, `~/.local/bin/claude` as fallback
 * (spec §3.4). Returns null when it cannot be found.
 */
export async function resolveClaudeBin(home: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  const dirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'claude');
    if (existsSync(candidate)) return candidate;
  }
  const fallback = path.join(home, '.local', 'bin', 'claude');
  return existsSync(fallback) ? fallback : null;
}

/**
 * Safe wrapper of the `claude` CLI (spec §3.4, invariant 5): stdin is always closed
 * (or carries the given text, then closes) and every call has a timeout, so a
 * subcommand can never turn into an interactive session. argv only, no shell.
 */
export class ClaudeCli {
  constructor(private readonly options: ClaudeCliOptions) {}

  run(args: readonly string[], options: { stdin?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    return runProcess(this.options.bin, args, {
      env: { ...process.env, HOME: this.options.home },
      cwd: this.options.home,
      timeoutMs: options.timeoutMs ?? this.options.timeoutMs ?? CLAUDE_DEFAULT_TIMEOUT_MS,
      ...(options.stdin === undefined ? {} : { input: options.stdin }),
    });
  }

  /** `claude mcp add-json -s user <name> -`, definition via stdin. */
  mcpAddJson(name: string, definition: unknown): Promise<ExecResult> {
    return this.run(['mcp', 'add-json', '-s', 'user', name, '-'], { stdin: JSON.stringify(definition) });
  }

  /** `claude mcp remove -s user <name>`. Only used to replace a definition under --force, after a backup. */
  mcpRemove(name: string): Promise<ExecResult> {
    return this.run(['mcp', 'remove', '-s', 'user', name]);
  }

  /** `claude plugin marketplace list --json`: names of the marketplaces configured here, or null if unreadable. */
  async marketplaceNames(): Promise<string[] | null> {
    const result = await this.run(['plugin', 'marketplace', 'list', '--json']);
    if (result.exitCode !== 0) return null;
    try {
      const data: unknown = JSON.parse(result.stdout);
      if (!Array.isArray(data)) return null;
      return data.flatMap((entry) => (typeof (entry as { name?: unknown })?.name === 'string' ? [(entry as { name: string }).name] : []));
    } catch {
      return null;
    }
  }

  /** `claude plugin marketplace add <source> --json` (user scope is the default). */
  marketplaceAdd(source: string): Promise<ExecResult> {
    return this.run(['plugin', 'marketplace', 'add', source, '--json']);
  }

  /**
   * `claude plugin install <id> -s user --json`. Without `acceptSha` it never passes -y: a plugin
   * that runs a marketplace-declared command is refused and reports it, so a person can see it
   * first. With `acceptSha` it passes --accept-command for exactly that command.
   */
  pluginInstall(id: string, acceptSha?: string): Promise<ExecResult> {
    return this.run(['plugin', 'install', id, '-s', 'user', '--json', ...(acceptSha === undefined ? [] : ['--accept-command', acceptSha])]);
  }

  /** `claude plugin enable|disable <id> -s user --json`. */
  pluginSetEnabled(id: string, enabled: boolean): Promise<ExecResult> {
    return this.run(['plugin', enabled ? 'enable' : 'disable', id, '-s', 'user', '--json']);
  }
}
