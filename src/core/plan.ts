import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ExitCode, FerryError } from '../errors';
import type { RsyncOptions, Transport } from '../transport/types';
import { S } from '../ui/strings';
import { renderTable } from '../ui/table';
import type { Theme } from '../ui/theme';

/**
 * Every feature builds a plan first (spec §6.2). There is deliberately no "delete"
 * kind: the destination is only ever added to or updated, never pruned.
 */
export const ACTION_KINDS = ['add', 'update', 'skip', 'divergent'] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

export interface PlanAction<Step> {
  kind: ActionKind;
  /** What is acted on: skill, file, plugin or repo name. */
  item: string;
  /** Why it is skipped or flagged (skip, divergent). */
  reason?: string;
  /** One-line description of what will happen. */
  detail?: string;
  warnings: string[];
  /** What execution does, empty for skip and divergent. */
  steps: Step[];
}

export interface Plan<Step> {
  actions: PlanAction<Step>[];
}

export interface PlanCounts {
  add: number;
  update: number;
  skip: number;
  divergent: number;
}

export function countPlan(plan: Plan<unknown>): PlanCounts {
  const counts: PlanCounts = { add: 0, update: 0, skip: 0, divergent: 0 };
  for (const action of plan.actions) counts[action.kind] += 1;
  return counts;
}

/** Actions that will write. Divergent ones only run with --force or explicit confirmation. */
export function runnableActions<A extends PlanAction<unknown>>(plan: { actions: A[] }, options: { force?: boolean } = {}): A[] {
  return plan.actions.filter((a) => a.kind === 'add' || a.kind === 'update' || (a.kind === 'divergent' && options.force === true));
}

/** Guard for the "plan never deletes" rule: unknown kinds or deleting steps are a bug. */
export function assertNoDeletions(plan: Plan<unknown>): void {
  for (const action of plan.actions) {
    if (!(ACTION_KINDS as readonly string[]).includes(action.kind)) {
      throw new Error(`plan contains a forbidden action kind: ${String(action.kind)}`);
    }
    const steps = action.steps as unknown as { deletions?: unknown[]; preview?: { deletions?: unknown[] } }[];
    for (const step of steps) {
      if ((step.deletions?.length ?? 0) > 0 || (step.preview?.deletions?.length ?? 0) > 0) {
        throw new Error(`plan contains deletions for ${action.item}`);
      }
    }
  }
}

export function renderPlan<Step>(plan: Plan<Step>, theme: Theme): string {
  const labels = S.plan.kinds;
  const rows = plan.actions.map((a) => [a.item, labels[a.kind], [a.kind === 'skip' || a.kind === 'divergent' ? a.reason : undefined, a.detail].filter(Boolean).join(' · ')]);
  const tone = (kind: ActionKind, text: string) =>
    kind === 'add' ? theme.green(text) : kind === 'update' ? theme.cyan(text) : kind === 'divergent' ? theme.red(text) : theme.dim(text);
  const lines = [
    renderTable(rows, {
      style: (row, column, text) => (column === 1 ? tone(plan.actions[row]!.kind, text) : column === 2 ? theme.dim(text) : text),
    }),
  ];
  for (const action of plan.actions) {
    for (const warning of action.warnings) lines.push(`  ${theme.yellow(`! ${action.item}: ${warning}`)}`);
  }
  const c = countPlan(plan);
  lines.push('', `  ${S.plan.counts(c.add, c.update, c.skip, c.divergent)}`);
  return lines.join('\n');
}

// ----------------------------------------------------------------- rsync dry run

export interface ItemizeSummary {
  added: string[];
  updated: string[];
  /** Always empty in practice (no --delete); non-empty means something is wrong. */
  deletions: string[];
}

const ITEMIZE_LINE = /^([<>ch.])([fdLDS])([.+?A-Za-z ]{9}) (.+)$/;

/** Parses `rsync -n --itemize-changes` output. Directories and attribute-only changes are not counted. */
export function parseItemize(stdout: string, options: { contentOnly?: boolean } = {}): ItemizeSummary {
  const summary: ItemizeSummary = { added: [], updated: [], deletions: [] };
  for (const line of stdout.split('\n')) {
    if (line.startsWith('*deleting')) {
      summary.deletions.push(line.replace(/^\*deleting\s+/, ''));
      continue;
    }
    const match = ITEMIZE_LINE.exec(line);
    if (!match) continue;
    const [, direction, type, attrs, rawPath] = match;
    if (type === 'd') continue;
    // With contentOnly, a regular file counts only if rsync would transfer it (`>`/`<`), not when
    // only its times or permissions would change (typical with --checksum and a different mtime).
    if (options.contentOnly && type === 'f' && direction !== '>' && direction !== '<') continue;
    const file = (rawPath ?? '').replace(/ -> .*$/, '');
    if (/^\++$/.test((attrs ?? '').trim())) summary.added.push(file);
    else if ((attrs ?? '').replace(/[.\s]/g, '') !== '') summary.updated.push(file);
  }
  return summary;
}

/**
 * Dry run of one rsync pull: what would be added or updated. Never writes.
 * When the destination does not exist yet (rsync -n cannot create its parents),
 * everything counts as new, which a run against an empty temp directory shows.
 */
export async function previewRsync(
  source: Transport,
  from: string,
  to: string,
  { contentOnly, ...options }: Omit<RsyncOptions, 'dryRun' | 'itemize' | 'backupDir' | 'progress'> & { contentOnly?: boolean } = {},
): Promise<ItemizeSummary> {
  let dest = to;
  let temp: string | null = null;
  if (!existsSync(to)) {
    temp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-empty-'));
    dest = `${temp}/`;
  }
  try {
    const result = await source.rsyncPull([from], dest, { ...options, dryRun: true, itemize: true, partial: false });
    if (result.exitCode !== 0) {
      throw new FerryError(S.plan.rsyncFailed(from, lastLine(result.stderr)), { exitCode: ExitCode.error, hint: S.plan.rsyncFailedHint });
    }
    const summary = parseItemize(result.stdout, { contentOnly: contentOnly === true });
    if (summary.deletions.length > 0) throw new Error(`rsync dry run reported deletions for ${to}`);
    return summary;
  } finally {
    if (temp !== null) rmSync(temp, { recursive: true, force: true }); // our own empty temp dir
  }
}

export function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}
