import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { BackupSession } from '../core/backup';
import { lastLine, previewRsync, type ItemizeSummary } from '../core/plan';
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

/** Runs one planned rsync with backup of whatever it overwrites. `to` is a directory (trailing slash) or a target dir for a single file. */
export async function runRsyncStep(
  src: Transport,
  session: BackupSession,
  step: RsyncStep,
  options: { onOutput?: (chunk: string) => void } = {},
): Promise<void> {
  const target = step.to.replace(/\/+$/, '');
  mkdirSync(step.to.endsWith('/') ? target : path.dirname(target), { recursive: true });
  const result = await src.rsyncPull([step.from], step.to, {
    backupDir: session.rsyncBackupDir(step.to),
    extraArgs: step.extraArgs,
    ...(step.excludes ? { excludes: step.excludes } : {}),
    ...(options.onOutput ? { progress: true, onOutput: options.onOutput } : {}),
  });
  session.recordRsyncBackups(step.to);
  if (result.exitCode !== 0) throw new Error(lastLine(result.stderr) || `rsync exit ${result.exitCode}`);
}
