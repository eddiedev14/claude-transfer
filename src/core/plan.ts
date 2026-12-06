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
  /** Skip only: nothing to do because the destination already matches. Any other skip is a problem to report. */
  upToDate?: boolean;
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

/**
 * What to say when nothing in the plan will run. "Everything is up to date" is only true when no
 * action was left out for a reason: divergent ones and skips with a problem are named.
 */
export function nothingRunnableMessage(plan: Plan<unknown>, options: { force?: boolean } = {}): string {
  const divergent = plan.actions.filter((a) => a.kind === 'divergent' && options.force !== true).length;
  const skipped = plan.actions.filter((a) => a.kind === 'skip' && a.upToDate !== true).length;
  if (divergent === 0 && skipped === 0) return S.plan.nothingToDo;
  return S.plan.nothingRunnable(divergent, skipped);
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
    for (const warning of [...action.warnings, ...stepWarnings(action.steps)]) lines.push(`  ${theme.yellow(`! ${action.item}: ${warning}`)}`);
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
  /** Set when rsync ended with a partial transfer (exit 23 or 24): the rest of the preview is still valid. */
  partial?: PartialTransfer;
}

/** rsync exit codes that mean "done, except for some files": partial transfer due to error, and vanished source files. */
export const RSYNC_PARTIAL_CODES: readonly number[] = [23, 24];

export interface PartialTransfer {
  exitCode: number;
  /** Paths rsync could not read or write (permission denied and the like). */
  unreadable: string[];
  /** Paths that disappeared from the source while rsync ran. */
  vanished: string[];
  /** Last line of stderr, for when no path could be extracted. */
  detail: string;
  /** The transferred directory (with trailing slash), to show paths relative to it. */
  root: string;
}

const ERROR_LINE = /^rsync: (?:\[\w+\] )?.*?"([^"]+)"\)?[^"]*\(\d+\)$/;
const VANISHED_LINE = /file has vanished: "([^"]+)"/;

/** rsync escapes non-ASCII bytes as `\#ooo` (octal) in messages unless the locale is UTF-8. */
function unescapeRsync(text: string): string {
  if (!text.includes('\\#')) return text;
  const bytes: number[] = [];
  const raw = Buffer.from(text, 'utf8');
  for (let i = 0; i < raw.length; i += 1) {
    const octal = raw[i] === 0x5c && raw[i + 1] === 0x23 ? /^[0-7]{3}$/.exec(raw.subarray(i + 2, i + 5).toString('latin1')) : null;
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 4;
    } else bytes.push(raw[i]!);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Extracts the affected paths from the stderr of an rsync that exited with 23 or 24. */
export function parsePartialErrors(stderr: string): { unreadable: string[]; vanished: string[]; byPath: Map<string, string> } {
  const unreadable = new Set<string>();
  const vanished = new Set<string>();
  const byPath = new Map<string, string>();
  for (const raw of unescapeRsync(stderr).split('\n')) {
    const line = raw.trim();
    const gone = VANISHED_LINE.exec(line);
    if (gone) {
      vanished.add(gone[1]!);
      continue;
    }
    const match = ERROR_LINE.exec(line);
    if (match) {
      unreadable.add(match[1]!);
      byPath.set(match[1]!, line);
    }
  }
  return { unreadable: [...unreadable], vanished: [...vanished], byPath };
}

/** Spanish warnings for the partial transfers recorded in the steps of an action. */
export function stepWarnings(steps: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const step of steps as { preview?: ItemizeSummary }[]) {
    if (step.preview?.partial) out.push(...partialWarnings(step.preview.partial));
  }
  return out;
}

/** Warnings for one partial transfer (empty when it carries no information). */
export function partialWarnings(partial: PartialTransfer): string[] {
  const root = partial.root;
  const rel = (file: string) => (root !== '' && file.startsWith(root) ? file.slice(root.length) : file);
  const warnings: string[] = [];
  if (partial.unreadable.length > 0) warnings.push(S.plan.unreadablePaths(partial.unreadable.map(rel)));
  if (partial.vanished.length > 0) warnings.push(S.plan.vanishedPaths(partial.vanished.map(rel)));
  if (warnings.length === 0) warnings.push(S.plan.partialUnknown(partial.detail));
  return warnings;
}

/** A failed rsync, with a hint that matches the cause. Safe to catch per item: it says nothing about the connection. */
export class RsyncFailedError extends FerryError {
  constructor(from: string, result: { stderr: string; exitCode: number }) {
    const permission = /permission denied/i.test(result.stderr);
    super(S.plan.rsyncFailed(from, lastLine(result.stderr)), {
      exitCode: ExitCode.error,
      hint: permission ? S.plan.rsyncPermissionHint : S.plan.rsyncFailedHint,
    });
    this.name = 'RsyncFailedError';
  }
}

/** rsync exit codes that mean the link died mid-transfer: protocol stream error, timeout in data send/receive, connection timeout. */
export const RSYNC_LINK_LOST_CODES: readonly number[] = [12, 30, 35];

/**
 * The connection dropped while rsync was running. Not an item-level problem (it would hit every item),
 * so it is never turned into a per-item skip. Retrying resumes: what was copied is not copied again.
 */
export class RsyncConnectionLostError extends FerryError {
  constructor() {
    super(S.plan.connectionLost, { exitCode: ExitCode.error, hint: S.plan.connectionLostHint });
    this.name = 'RsyncConnectionLostError';
  }
}

/**
 * Interprets an rsync result: returns the partial-transfer info for exit 23/24, null for 0,
 * throws RsyncConnectionLostError when the link died (12, 30, 35) and RsyncFailedError for anything else. An error on the transfer root itself
 * (the source path is missing or unreadable) is not partial: nothing could be listed.
 */
export function checkRsyncResult(from: string, result: { stderr: string; exitCode: number }): PartialTransfer | null {
  if (result.exitCode === 0) return null;
  if (RSYNC_LINK_LOST_CODES.includes(result.exitCode)) throw new RsyncConnectionLostError();
  if (!RSYNC_PARTIAL_CODES.includes(result.exitCode)) throw new RsyncFailedError(from, result);
  const { unreadable, vanished, byPath } = parsePartialErrors(result.stderr);
  const root = from.replace(/\/+$/, '');
  if (byPath.has(root) || byPath.has(`${root}/`) || byPath.has(`${root}/.`)) throw new RsyncFailedError(from, result);
  return { exitCode: result.exitCode, unreadable, vanished, detail: lastLine(result.stderr), root: from.endsWith('/') ? from : '' };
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
    const partial = checkRsyncResult(from, result);
    const summary = parseItemize(result.stdout, { contentOnly: contentOnly === true });
    if (summary.deletions.length > 0) throw new Error(`rsync dry run reported deletions for ${to}`);
    if (partial) summary.partial = partial;
    return summary;
  } finally {
    if (temp !== null) rmSync(temp, { recursive: true, force: true }); // our own empty temp dir
  }
}

export function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}
