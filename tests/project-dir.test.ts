import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveProjectDirName } from '../src/core/project-dir';

let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-pd-'));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function session(dirName: string, cwd: string): void {
  const dir = path.join(home, '.claude', 'projects', dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 's.jsonl'), `${JSON.stringify({ type: 'summary' })}\n${JSON.stringify({ cwd })}\n`);
}

describe('resolveProjectDirName', () => {
  it('encodes the path when no directory exists', () => {
    expect(resolveProjectDirName(home, '/home/u/7° Semestre/app')).toBe('-home-u-7--Semestre-app');
  });

  it('prefers an existing directory whose sessions have that cwd (the encoding is lossy)', () => {
    session('-custom-name-from-claude', '/home/u/my app');
    expect(resolveProjectDirName(home, '/home/u/my app')).toBe('-custom-name-from-claude');
  });

  it('ignores directories that belong to another cwd, even with the same encoding', () => {
    session('-home-u-my-app', '/home/u/my-app');
    expect(resolveProjectDirName(home, '/home/u/my app')).toBe('-home-u-my-app'); // nobody has it: falls back to the encoding
    session('-other', '/home/u/my app');
    expect(resolveProjectDirName(home, '/home/u/my app')).toBe('-other');
  });
});
