import { FerryError } from '../errors';
import { S } from '../ui/strings';
import type { RsyncOptions } from './types';

// Deleting anything is never allowed (spec §6.4).
const FORBIDDEN_FLAG = /^--(delete|del$|remove-)/;

/** rsync flags shared by every transport. Throws if a deleting flag sneaks in. */
export function buildRsyncArgs(options: RsyncOptions = {}): string[] {
  const extra = options.extraArgs ?? [];
  for (const flag of extra) {
    if (FORBIDDEN_FLAG.test(flag)) throw new FerryError(S.transport.rsyncDeleteForbidden);
  }
  const args = ['-a'];
  if (options.progress) args.push('--info=progress2');
  if (options.partial !== false) args.push('--partial');
  if (options.dryRun) args.push('-n');
  if (options.itemize) args.push('--itemize-changes');
  for (const pattern of options.excludes ?? []) args.push(`--exclude=${pattern}`);
  if (options.backupDir !== undefined) args.push('--backup', `--backup-dir=${options.backupDir}`);
  args.push(...extra);
  return args;
}
