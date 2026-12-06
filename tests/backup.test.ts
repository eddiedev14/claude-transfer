import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolPaths, type ToolPaths } from '../src/config';
import { BackupSession, pruneBackups } from '../src/core/backup';

let root: string;
let paths: ToolPaths;

beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-backup-'));
  paths = toolPaths({ XDG_DATA_HOME: path.join(root, 'data') }, path.join(root, 'home'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const info = { command: 'sync skills', source: 'laptop' };

describe('BackupSession', () => {
  it('creates a timestamped directory with 700 permissions', () => {
    const session = BackupSession.open(paths, info, new Date('2026-03-04T05:06:07.089Z'));
    expect(path.basename(session.dir)).toBe('2026-03-04T05-06-07-089Z');
    expect(statSync(session.dir).mode & 0o777).toBe(0o700);
    expect(statSync(paths.backupsDir).mode & 0o777).toBe(0o700);
  });

  it('never reuses a session directory started in the same millisecond', () => {
    const now = new Date('2026-03-04T05:06:07.089Z');
    const a = BackupSession.open(paths, info, now);
    const b = BackupSession.open(paths, info, now);
    expect(a.dir).not.toBe(b.dir);
  });

  it('copies a file under its original absolute path, with 700 on the dirs it creates', () => {
    const file = path.join(root, 'home', '.agents', '.skill-lock.json');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"old":true}');
    const session = BackupSession.open(paths, info);
    expect(session.backupPath(file)).toBe(true);
    expect(readFileSync(path.join(session.dir, file), 'utf8')).toBe('{"old":true}');
    expect(statSync(path.dirname(path.join(session.dir, file))).mode & 0o777).toBe(0o700);
    expect([...session.files]).toEqual([file]);
  });

  it('returns false and records nothing for a path that does not exist', () => {
    const session = BackupSession.open(paths, info);
    expect(session.backupPath(path.join(root, 'nope'))).toBe(false);
    expect(session.files.size).toBe(0);
  });

  it('keeps a symlink as a symlink and a directory with its contents', () => {
    const dir = path.join(root, 'home', 'skills');
    mkdirSync(path.join(dir, 'real'), { recursive: true });
    writeFileSync(path.join(dir, 'real', 'SKILL.md'), 'x');
    symlinkSync('../elsewhere', path.join(dir, 'link'));
    const session = BackupSession.open(paths, info);
    session.backupPath(path.join(dir, 'link'));
    session.backupPath(path.join(dir, 'real'));
    expect(readlinkSync(path.join(session.dir, dir, 'link'))).toBe('../elsewhere');
    expect(readFileSync(path.join(session.dir, dir, 'real', 'SKILL.md'), 'utf8')).toBe('x');
    expect([...session.files].sort()).toEqual([path.join(dir, 'link'), path.join(dir, 'real', 'SKILL.md')]);
  });

  it('registers what rsync moved into --backup-dir', () => {
    const dest = path.join(root, 'home', 'dest');
    const session = BackupSession.open(paths, info);
    const backupDir = session.rsyncBackupDir(dest);
    mkdirSync(path.join(backupDir, 'sub'), { recursive: true });
    writeFileSync(path.join(backupDir, 'sub', 'a.txt'), 'old');
    session.recordRsyncBackups(dest);
    expect([...session.files]).toEqual([path.join(dest, 'sub', 'a.txt')]);
  });

  it('writes a manifest with command, source, date and the sorted file list', () => {
    const file = path.join(root, 'home', 'a.txt');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, 'a');
    const session = BackupSession.open(paths, info, new Date('2026-03-04T05:06:07.089Z'));
    session.backupPath(file);
    session.close(10);
    const manifest = JSON.parse(readFileSync(path.join(session.dir, 'manifest.json'), 'utf8'));
    expect(manifest).toEqual({ ...info, date: '2026-03-04T05:06:07.089Z', files: [file] });
    expect(statSync(path.join(session.dir, 'manifest.json')).mode & 0o777).toBe(0o600);
  });
});

describe('retention', () => {
  const names = ['2026-01-01T00-00-00-000Z', '2026-01-02T00-00-00-000Z', '2026-01-03T00-00-00-000Z', '2026-01-04T00-00-00-000Z'];

  function seed(): void {
    for (const name of names) {
      mkdirSync(path.join(paths.backupsDir, name), { recursive: true });
      writeFileSync(path.join(paths.backupsDir, name, 'manifest.json'), '{}');
    }
  }

  it('keeps the newest N sessions and removes the older ones', () => {
    seed();
    expect(pruneBackups(paths.backupsDir, 2)).toEqual(names.slice(0, 2));
    expect(readdirSync(paths.backupsDir).sort()).toEqual(names.slice(2));
  });

  it('never touches entries that are not session directories', () => {
    seed();
    writeFileSync(path.join(paths.backupsDir, 'notes.txt'), 'mine');
    mkdirSync(path.join(paths.backupsDir, 'my-own-folder'));
    pruneBackups(paths.backupsDir, 1);
    expect(existsSync(path.join(paths.backupsDir, 'notes.txt'))).toBe(true);
    expect(existsSync(path.join(paths.backupsDir, 'my-own-folder'))).toBe(true);
  });

  it('does not follow a symlink named like a session', () => {
    seed();
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'precious'), 'keep');
    rmSync(path.join(paths.backupsDir, names[0]!), { recursive: true });
    symlinkSync(outside, path.join(paths.backupsDir, names[0]!));
    pruneBackups(paths.backupsDir, 1);
    expect(readFileSync(path.join(outside, 'precious'), 'utf8')).toBe('keep');
  });

  it('close() prunes after writing the manifest and never removes the current session', () => {
    seed();
    const session = BackupSession.open(paths, info, new Date('2020-01-01T00:00:00.000Z')); // older than all seeded
    session.close(1);
    expect(existsSync(session.dir)).toBe(true);
    expect(readdirSync(paths.backupsDir)).toContain(path.basename(session.dir));
  });

  it('is a no-op when the directory does not exist', () => {
    chmodSync(root, 0o700);
    expect(pruneBackups(path.join(root, 'missing'), 3)).toEqual([]);
  });
});
