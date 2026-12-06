import { chmodSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import type { BackupSession } from '../core/backup';
import { checkRsyncResult, partialWarnings, previewRsync, type ItemizeSummary, type PartialTransfer } from '../core/plan';
import { FerryError } from '../errors';
import type { Transport } from '../transport/types';
import { S } from '../ui/strings';

/** An rsync pull whose dry run was already done while planning. */
export interface RsyncStep {
  type: 'rsync';
  from: string;
  to: string;
  extraArgs: string[];
  /** --exclude patterns (repos). */
  excludes?: string[];
  preview: ItemizeSummary;
}

export async function rsyncStep(
  src: Transport,
  from: string,
  to: string,
  extraArgs: string[] = [],
  contentOnly = false,
  excludes: string[] = [],
): Promise<RsyncStep> {
  return {
    type: 'rsync',
    from,
    to,
    extraArgs,
    ...(excludes.length > 0 ? { excludes } : {}),
    preview: await previewRsync(src, from, to, { extraArgs, contentOnly, excludes }),
  };
}

export function rsyncChanges(step: RsyncStep): number {
  return step.preview.added.length + step.preview.updated.length;
}

export function stepDetail(steps: readonly { type: string }[]): string {
  const rsyncs = steps.filter((s): s is RsyncStep => s.type === 'rsync');
  const added = rsyncs.reduce((n, s) => n + s.preview.added.length, 0);
  const updated = rsyncs.reduce((n, s) => n + s.preview.updated.length, 0);
  return S.plan.files(added, updated);
}

/** Text for a failed item: the message, plus the next step when the error carries one. */
export function failureDetail(error: unknown): string {
  const message = (error as Error).message;
  return error instanceof FerryError && error.hint ? `${message}. ${error.hint}` : message;
}

/**
 * rsync recreates a directory it could not read at the source as an empty one with the source's mode
 * (often 000): an inaccessible folder in the user's tree that later copies cannot write into. Gives the owner
 * access back (0700) when that directory is empty. Never deletes anything; a directory with content is left as it was.
 */
function openEmptyUnreadableDirs(step: RsyncStep, partial: PartialTransfer): void {
  if (partial.root === '') return;
  for (const unreadable of partial.unreadable) {
    if (!unreadable.startsWith(partial.root)) continue;
    const dir = path.join(step.to, unreadable.slice(partial.root.length));
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (stat.mode & 0o700) === 0o700) continue;
      chmodSync(dir, 0o700);
      if (readdirSync(dir).length > 0) chmodSync(dir, stat.mode & 0o7777);
    } catch {
      // Not there, or not ours to change: nothing to fix.
    }
  }
}

/**
 * Runs one planned rsync with backup of whatever it overwrites. `to` is a directory (trailing slash) or a target dir for a single file.
 * A partial transfer (exit 23/24: unreadable or vanished files) is not a failure: the rest was copied and
 * the returned warnings name what was left out.
 */
export async function runRsyncStep(
  src: Transport,
  session: BackupSession,
  step: RsyncStep,
  options: { onOutput?: (chunk: string) => void } = {},
): Promise<string[]> {
  const target = step.to.replace(/\/+$/, '');
  mkdirSync(step.to.endsWith('/') ? target : path.dirname(target), { recursive: true });
  const result = await src.rsyncPull([step.from], step.to, {
    backupDir: session.rsyncBackupDir(step.to),
    extraArgs: step.extraArgs,
    ...(step.excludes ? { excludes: step.excludes } : {}),
    ...(options.onOutput ? { progress: true, onOutput: options.onOutput } : {}),
  });
  session.recordRsyncBackups(step.to);
  const partial = checkRsyncResult(step.from, result);
  if (!partial) return [];
  openEmptyUnreadableDirs(step, partial);
  return partialWarnings(partial);
}
