import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectClaudeProcesses, ensureClaudeClosed, type LockDeps } from '../src/core/lock';
import { ExitCode, FerryError } from '../src/errors';

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-lock-'));
  mkdirSync(path.join(home, '.claude', 'sessions'), { recursive: true });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function sessionFile(pid: number, body: unknown = { cwd: `/work/${pid}` }): void {
  writeFileSync(path.join(home, '.claude', 'sessions', `${pid}.json`), typeof body === 'string' ? body : JSON.stringify(body));
}

function deps(overrides: Partial<LockDeps> = {}): LockDeps {
  return {
    home,
    selfPid: 999,
    isAlive: () => true,
    pgrep: async () => [],
    ancestorPids: () => [],
    cwdOf: () => null,
    ...overrides,
  };
}

describe('detectClaudeProcesses', () => {
  it('reports nothing when no session file and no process exist', async () => {
    expect(await detectClaudeProcesses(deps())).toEqual({ blocking: [], ancestors: [] });
  });

  it('reads live PIDs (and cwd) from ~/.claude/sessions/<pid>.json', async () => {
    sessionFile(100);
    sessionFile(200);
    const status = await detectClaudeProcesses(deps({ isAlive: (pid) => pid === 100 }));
    expect(status.blocking).toEqual([{ pid: 100, cwd: '/work/100' }]);
  });

  it('survives a session file that is not JSON, and ignores files that are not <pid>.json', async () => {
    sessionFile(100, 'not json');
    writeFileSync(path.join(home, '.claude', 'sessions', 'notes.txt'), 'x');
    const status = await detectClaudeProcesses(deps({ cwdOf: (pid) => `/proc-cwd/${pid}` }));
    expect(status.blocking).toEqual([{ pid: 100, cwd: '/proc-cwd/100' }]);
  });

  it('adds pgrep matches and does not duplicate a PID found in both sources', async () => {
    sessionFile(100);
    const status = await detectClaudeProcesses(deps({ pgrep: async () => [100, 300] }));
    expect(status.blocking.map((p) => p.pid)).toEqual([100, 300]);
  });

  it('excludes this very process', async () => {
    const status = await detectClaudeProcesses(deps({ pgrep: async () => [999, 300] }));
    expect(status.blocking.map((p) => p.pid)).toEqual([300]);
  });

  it('separates ancestors (claude-transfer launched inside Claude Code) from blocking processes', async () => {
    const status = await detectClaudeProcesses(deps({ pgrep: async () => [50, 300], ancestorPids: () => [50, 1] }));
    expect(status.ancestors.map((p) => p.pid)).toEqual([50]);
    expect(status.blocking.map((p) => p.pid)).toEqual([300]);
  });
});

describe('ensureClaudeClosed', () => {
  it('passes when nothing blocks', async () => {
    await expect(ensureClaudeClosed(deps())).resolves.toBeUndefined();
  });

  it('non-interactive: exits with the "blocked" code and names the PID and cwd', async () => {
    sessionFile(100);
    const error = await ensureClaudeClosed(deps()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FerryError);
    expect((error as FerryError).exitCode).toBe(ExitCode.blocked);
    expect((error as FerryError).message).toContain('PID 100 (/work/100)');
  });

  it('only ancestors: warns once and does not block', async () => {
    const warned: number[][] = [];
    await ensureClaudeClosed(deps({ pgrep: async () => [50], ancestorPids: () => [50] }), {
      onAncestors: (procs) => warned.push(procs.map((p) => p.pid)),
    });
    expect(warned).toEqual([[50]]);
  });

  it('interactive: retries until the process is gone', async () => {
    let alive = true;
    let asked = 0;
    await ensureClaudeClosed(deps({ pgrep: async () => (alive ? [300] : []) }), {
      onBlocked: async () => {
        asked += 1;
        alive = false; // the user closed Claude
        return 'retry';
      },
    });
    expect(asked).toBe(1);
  });

  it('interactive: cancel aborts with the "aborted" code', async () => {
    const error = await ensureClaudeClosed(deps({ pgrep: async () => [300] }), { onBlocked: async () => 'cancel' }).catch((e: unknown) => e);
    expect((error as FerryError).exitCode).toBe(ExitCode.aborted);
  });
});
