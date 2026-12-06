import {
  chmodSync,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { ToolPaths } from '../config';

export interface BackupInfo {
  /** The command that opened the session, e.g. "sync skills". */
  command: string;
  /** Source alias. */
  source: string;
}

export interface BackupManifest extends BackupInfo {
  date: string;
  /** Absolute original paths of everything saved in this session. */
  files: string[];
}

// 2026-01-31T10-20-30-123Z, optionally with -N when two sessions start in the same ms.
const SESSION_NAME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(-\d+)?$/;

/**
 * One backup session per writing run (spec §6.3): everything about to be overwritten
 * is copied to `<backups>/<timestamp>/<original absolute path>` first.
 */
export class BackupSession {
  readonly files = new Set<string>();

  private constructor(
    readonly dir: string,
    private readonly info: BackupInfo,
    private readonly startedAt: Date,
  ) {}

  static open(paths: ToolPaths, info: BackupInfo, now: Date = new Date()): BackupSession {
    mkdirSync(paths.backupsDir, { recursive: true, mode: 0o700 });
    chmodSync(paths.backupsDir, 0o700);
    const base = now.toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; ; attempt += 1) {
      const dir = path.join(paths.backupsDir, attempt === 0 ? base : `${base}-${attempt}`);
      try {
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        return new BackupSession(dir, info, now);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  /** Where the backup of the absolute path `abs` lives inside the session. */
  pathFor(abs: string): string {
    return path.join(this.dir, abs);
  }

  /** Value for rsync `--backup-dir` when rsync writes into the directory `absDir`. */
  rsyncBackupDir(absDir: string): string {
    return this.pathFor(absDir);
  }

  /** Copies a file, symlink or directory of the destination into the session. Returns false if it does not exist. */
  backupPath(abs: string): boolean {
    let stat;
    try {
      stat = lstatSync(abs);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
    const target = this.pathFor(abs);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (stat.isSymbolicLink()) symlinkSync(readlinkSync(abs), target);
    else if (stat.isDirectory()) cpSync(abs, target, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    else copyFileSync(abs, target);
    this.record(abs, stat.isDirectory());
    return true;
  }

  /**
   * Saves text that has no file of its own in the destination (e.g. one MCP server
   * definition that lives inside ~/.claude.json) under a logical absolute path.
   * Mode 600: it may hold real secrets.
   */
  saveText(logicalAbs: string, text: string): void {
    const target = this.pathFor(logicalAbs);
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, text, { mode: 0o600 });
    this.files.add(logicalAbs);
  }

  /** After an rsync run with `--backup-dir`: registers what rsync moved into the session. */
  recordRsyncBackups(absDir: string): void {
    this.record(absDir, true);
  }

  private record(abs: string, isDir: boolean): void {
    if (!isDir) {
      this.files.add(abs);
      return;
    }
    const walk = (dir: string, original: string) => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const child = path.join(dir, entry.name);
        const originalChild = path.posix.join(original, entry.name);
        if (entry.isDirectory()) walk(child, originalChild);
        else this.files.add(originalChild);
      }
    };
    walk(this.pathFor(abs), abs);
  }

  /** Writes manifest.json and prunes old sessions down to `retention`. */
  close(retention: number): BackupManifest {
    const manifest: BackupManifest = {
      ...this.info,
      date: this.startedAt.toISOString(),
      files: [...this.files].sort(),
    };
    writeFileSync(path.join(this.dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    pruneBackups(path.dirname(this.dir), retention, path.basename(this.dir));
    return manifest;
  }
}

/**
 * Retention (spec §6.3): keeps the newest `keep` sessions. This is the only place where the
 * tool deletes anything, and it only touches directories that look like its own sessions.
 */
export function pruneBackups(backupsDir: string, keep: number, protect?: string): string[] {
  let names: string[];
  try {
    names = readdirSync(backupsDir).filter((name) => SESSION_NAME_RE.test(name));
  } catch {
    return [];
  }
  names.sort();
  const doomed = names.slice(0, Math.max(0, names.length - Math.max(1, keep))).filter((name) => name !== protect);
  const removed: string[] = [];
  for (const name of doomed) {
    const full = path.join(backupsDir, name);
    const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
    rmSync(full, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}
