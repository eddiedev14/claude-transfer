import { readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { execa } from 'execa';
import { ExitCode, FerryError } from '../errors';
import { S } from '../ui/strings';

export interface ClaudeProcess {
  pid: number;
  cwd: string | null;
}

export interface LockStatus {
  /** Live Claude Code processes that block writing. */
  blocking: ClaudeProcess[];
  /** Claude Code processes that are ancestors of this one: warn, do not block (spec §6.1, R7). */
  ancestors: ClaudeProcess[];
}

/** Everything lock detection needs from the machine, injectable so tests can simulate PIDs. */
export interface LockDeps {
  /** Destination HOME: `<home>/.claude/sessions/<pid>.json` is read. */
  home: string;
  isAlive(pid: number): boolean;
  /** PIDs of the current user whose command line looks like Claude Code. */
  pgrep(): Promise<number[]>;
  /** PIDs from this process up to init (excluding this process). */
  ancestorPids(): number[];
  cwdOf(pid: number): string | null;
  selfPid: number;
}

/** pgrep -f pattern: the `claude` binary, the native install layout and the npm package. */
export const CLAUDE_PROCESS_PATTERN = '(^|/)claude( |$)|/claude/versions/|@anthropic-ai/claude-code';

function sessionFilePids(home: string): Map<number, string | null> {
  const dir = path.join(home, '.claude', 'sessions');
  const found = new Map<number, string | null>();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return found;
  }
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match?.[1]) continue;
    let cwd: string | null = null;
    try {
      const json = JSON.parse(readFileSync(path.join(dir, name), 'utf8')) as { cwd?: unknown };
      if (typeof json.cwd === 'string') cwd = json.cwd;
    } catch {
      // A session file that does not parse still names a PID.
    }
    found.set(Number(match[1]), cwd);
  }
  return found;
}

/** Finds the Claude Code processes of the current user (spec §6.1: session files + pgrep). */
export async function detectClaudeProcesses(deps: LockDeps): Promise<LockStatus> {
  const pids = new Map<number, string | null>();
  for (const [pid, cwd] of sessionFilePids(deps.home)) {
    if (deps.isAlive(pid)) pids.set(pid, cwd);
  }
  for (const pid of await deps.pgrep()) {
    if (!pids.has(pid)) pids.set(pid, null);
  }
  pids.delete(deps.selfPid);

  const ancestorSet = new Set(deps.ancestorPids());
  const blocking: ClaudeProcess[] = [];
  const ancestors: ClaudeProcess[] = [];
  for (const [pid, cwd] of [...pids].sort((a, b) => a[0] - b[0])) {
    const proc = { pid, cwd: cwd ?? deps.cwdOf(pid) };
    (ancestorSet.has(pid) ? ancestors : blocking).push(proc);
  }
  return { blocking, ancestors };
}

export interface LockHandlers {
  /** Called once when Claude Code is an ancestor of this process. */
  onAncestors?: (processes: ClaudeProcess[]) => void;
  /**
   * Interactive: show the PIDs and ask. Without it (non-interactive), a blocked
   * destination ends in exit code 3.
   */
  onBlocked?: (processes: ClaudeProcess[]) => Promise<'retry' | 'cancel'>;
}

/** Throws unless no Claude Code is writing to the destination. Call right before any write. */
export async function ensureClaudeClosed(deps: LockDeps, handlers: LockHandlers = {}): Promise<void> {
  let warned = false;
  for (;;) {
    const status = await detectClaudeProcesses(deps);
    if (status.ancestors.length > 0 && !warned) {
      warned = true;
      handlers.onAncestors?.(status.ancestors);
    }
    if (status.blocking.length === 0) return;
    if (!handlers.onBlocked) {
      throw new FerryError(S.lock.blocked(describeProcesses(status.blocking)), {
        exitCode: ExitCode.blocked,
        hint: S.lock.blockedHint,
      });
    }
    if ((await handlers.onBlocked(status.blocking)) === 'cancel') {
      throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    }
  }
}

export function describeProcesses(processes: readonly ClaudeProcess[]): string {
  return processes.map((p) => (p.cwd ? `PID ${p.pid} (${p.cwd})` : `PID ${p.pid}`)).join(', ');
}

// ---------------------------------------------------------------- real machine

function readParentPid(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ppid = Number(rest[1]);
    return Number.isInteger(ppid) ? ppid : null;
  } catch {
    return null;
  }
}

export function defaultLockDeps(home: string): LockDeps {
  return {
    home,
    selfPid: process.pid,
    isAlive(pid) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') return false;
      }
      // A stale session file can name a PID that was reused: check it still looks like Claude.
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').toLowerCase().includes('claude');
      } catch {
        return true; // no /proc (not Linux): trust the PID
      }
    },
    async pgrep() {
      const uid = process.getuid?.();
      if (uid === undefined) return [];
      const result = await execa('pgrep', ['-u', String(uid), '-f', CLAUDE_PROCESS_PATTERN], {
        reject: false,
        stdin: 'ignore',
        timeout: 5_000,
      });
      if (result.exitCode !== 0 && result.exitCode !== 1) return []; // pgrep missing or failed
      return String(result.stdout)
        .split('\n')
        .map((line) => Number(line.trim()))
        .filter((pid) => Number.isInteger(pid) && pid > 0);
    },
    ancestorPids() {
      const chain: number[] = [];
      let pid = readParentPid(process.pid);
      while (pid !== null && pid > 1 && !chain.includes(pid)) {
        chain.push(pid);
        pid = readParentPid(pid);
      }
      return chain;
    },
    cwdOf(pid) {
      try {
        return readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        return null;
      }
    },
  };
}
