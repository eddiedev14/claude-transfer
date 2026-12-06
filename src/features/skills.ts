import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { BackupSession } from '../core/backup';
import { deepEqual, diffSkills, type SkillDiff } from '../core/diff';
import { runInventory, type Inventory, type InventorySkill } from '../core/inventory';
import type { LockDeps } from '../core/lock';
import { defaultLockDeps } from '../core/lock';
import { translateHome } from '../core/paths';
import {
  assertNoDeletions,
  countPlan,
  lastLine,
  previewRsync,
  renderPlan,
  runnableActions,
  type ItemizeSummary,
  type Plan,
  type PlanAction,
} from '../core/plan';
import { ExitCode, FerryError } from '../errors';
import type { Transport } from '../transport/types';
import { celebration, renderFerry } from '../ui/ferry';
import { S } from '../ui/strings';
import {
  guardClaudeClosed,
  openTransports,
  requireConfirmation,
  type SyncContext,
  type SyncOverrides,
} from './sync-common';

const LOCK_ITEM = S.skills.lockItem;
const DEFAULT_LOCK_VERSION = 3;

export type SkillStep =
  | { type: 'rsync'; from: string; to: string; extraArgs: string[]; preview: ItemizeSummary }
  | { type: 'symlink'; path: string; target: string }
  | { type: 'lock'; file: string; entries: Record<string, unknown> };

export type SkillPlan = Plan<SkillStep>;

export interface SkillPlanInput {
  src: Transport;
  srcInv: Inventory;
  dstInv: Inventory;
  /** Skills to consider (names). Equal ones in the list become skip actions. */
  selected: readonly string[];
}

const isInside = (p: string, home: string): boolean => p.startsWith(`${home.replace(/\/+$/, '')}/`);

type PathKind = 'dir' | 'link' | 'file' | 'none';

async function probePath(t: Transport, p: string): Promise<PathKind> {
  const result = await t.exec([
    'sh',
    '-c',
    'if [ -L "$1" ]; then echo link; elif [ -d "$1" ]; then echo dir; elif [ -e "$1" ]; then echo file; else echo none; fi',
    'sh',
    p,
  ]);
  const word = result.stdout.trim();
  return word === 'link' || word === 'dir' || word === 'file' ? word : 'none';
}

async function rsyncStep(src: Transport, from: string, to: string, extraArgs: string[] = []): Promise<SkillStep> {
  return { type: 'rsync', from, to, extraArgs, preview: await previewRsync(src, from, to, { extraArgs }) };
}

function stepDetail(steps: SkillStep[]): string {
  const added = steps.reduce((n, s) => n + (s.type === 'rsync' ? s.preview.added.length : 0), 0);
  const updated = steps.reduce((n, s) => n + (s.type === 'rsync' ? s.preview.updated.length : 0), 0);
  return S.plan.files(added, updated);
}

async function planOneSkill(
  input: SkillPlanInput,
  skill: InventorySkill,
  state: SkillDiff['state'],
): Promise<PlanAction<SkillStep>> {
  const { src, srcInv, dstInv } = input;
  const srcHome = srcInv.home;
  const dstHome = dstInv.home;
  const kind = state === 'new' ? 'add' : 'update';
  const base = { item: skill.name, warnings: [] as string[], steps: [] as SkillStep[] };
  const skip = (reason: string): PlanAction<SkillStep> => ({ ...base, kind: 'skip', reason });

  if (state === 'equal') return skip(S.skills.upToDate);

  const srcSkill = `${srcHome}/.claude/skills/${skill.name}`;
  const dstSkill = `${dstHome}/.claude/skills/${skill.name}`;
  const dstSkillsDir = `${dstHome}/.claude/skills/`;
  const dstEntry = dstInv.skills.find((s) => s.name === skill.name);

  // Replacing a real directory by a link (or the reverse) would mean removing or writing
  // through the user's data: never done, the item is skipped with a reason.
  const checkKind = (expected: 'dir' | 'symlink'): string | null => {
    if (!dstEntry || dstEntry.kind === expected) return null;
    return expected === 'symlink' ? S.skills.dstIsDir : S.skills.dstIsLink;
  };

  if (skill.kind === 'dir') {
    const mismatch = checkKind('dir');
    if (mismatch) return skip(mismatch);
    const steps = [await rsyncStep(src, `${srcSkill}/`, `${dstSkill}/`)];
    return { ...base, kind, steps, detail: `${S.skills.copyDir}: ${stepDetail(steps)}` };
  }

  // Symlink skill.
  if (skill.linkTarget === null) return skip(S.skills.unreadableLink);
  const absolute = skill.linkTarget.startsWith('/');
  const hop = absolute ? path.posix.normalize(skill.linkTarget) : path.posix.join(path.posix.dirname(srcSkill), skill.linkTarget);
  const hopKind = await probePath(src, hop);
  if (hopKind === 'none') return skip(S.skills.brokenLink);

  if (!isInside(hop, srcHome)) {
    const mismatch = checkKind('dir');
    if (mismatch) return skip(mismatch);
    if (hopKind !== 'dir' && hopKind !== 'link') return skip(S.skills.linkNotDir);
    const steps = [await rsyncStep(src, `${srcSkill}/`, `${dstSkill}/`, ['--copy-unsafe-links'])];
    return { ...base, kind, warnings: [S.skills.outsideHome], steps, detail: `${S.skills.copyContent}: ${stepDetail(steps)}` };
  }

  const mismatch = checkKind('symlink');
  if (mismatch) return skip(mismatch);
  if (hopKind === 'link') return skip(S.skills.chainedLink);
  if (hopKind !== 'dir') return skip(S.skills.linkNotDir);

  const dstHop = translateHome(hop, srcHome, dstHome);
  const steps: SkillStep[] = [];
  let detail: string;
  if (absolute) {
    const target = translateHome(skill.linkTarget, srcHome, dstHome);
    steps.push({ type: 'symlink', path: dstSkill, target });
    detail = S.skills.recreateLink(target);
  } else {
    steps.push(await rsyncStep(src, srcSkill, dstSkillsDir));
    detail = S.skills.copyLink;
  }
  steps.push(await rsyncStep(src, `${hop}/`, `${dstHop}/`));
  return { ...base, kind, steps, detail: `${detail}: ${stepDetail(steps)}` };
}

function dstLockFile(home: string): string {
  return path.join(home, '.agents', '.skill-lock.json');
}

type LockRead = { ok: true; data: Record<string, unknown> | null } | { ok: false };

function readLock(file: string): LockRead {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, data: null };
    return { ok: false };
  }
  try {
    const data: unknown = JSON.parse(raw);
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? { ok: true, data: data as Record<string, unknown> } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/** Builds the dry-run plan for the selected skills (spec §7.2, §6.2). Reads only. */
export async function buildSkillPlan(input: SkillPlanInput): Promise<SkillPlan> {
  const { srcInv, dstInv } = input;
  const states = new Map(diffSkills(srcInv, dstInv).map((s) => [s.name, s.state]));
  const actions: PlanAction<SkillStep>[] = [];
  const lockEntries: Record<string, unknown> = {};

  for (const name of [...input.selected].sort()) {
    const skill = srcInv.skills.find((s) => s.name === name);
    const state = states.get(name);
    if (!skill || !state || state === 'only-dest') continue;
    const action = await planOneSkill(input, skill, state);
    actions.push(action);
    if (action.kind !== 'skip' && skill.lock) lockEntries[name] = skill.lock;
  }

  if (Object.keys(lockEntries).length > 0) {
    const file = dstLockFile(dstInv.home);
    const current = readLock(file);
    const base = { item: LOCK_ITEM, warnings: [] as string[] };
    if (!current.ok) {
      actions.push({ ...base, kind: 'skip', reason: S.skills.lockUnreadable, steps: [] });
    } else {
      const existing = (current.data?.skills ?? {}) as Record<string, unknown>;
      const changed = Object.fromEntries(Object.entries(lockEntries).filter(([name, entry]) => !deepEqual(entry, existing[name])));
      const n = Object.keys(changed).length;
      if (n > 0) {
        actions.push({
          ...base,
          kind: current.data === null ? 'add' : 'update',
          detail: S.skills.lockEntries(n),
          steps: [{ type: 'lock', file, entries: changed }],
        });
      }
    }
  }

  const plan = { actions };
  assertNoDeletions(plan);
  return plan;
}

// ------------------------------------------------------------------ execution

function replaceSymlink(session: BackupSession, linkPath: string, target: string): void {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  let existing: ReturnType<typeof lstatSync> | null = null;
  try {
    existing = lstatSync(linkPath);
  } catch {
    existing = null;
  }
  if (existing !== null) {
    if (!existing.isSymbolicLink()) throw new Error(`${linkPath} is not a symlink; refusing to replace it`);
    if (readlinkSync(linkPath) === target) return;
    session.backupPath(linkPath);
  }
  // Atomic swap: a temp link renamed over the old one. No unlink of user data.
  const tmp = `${linkPath}.claude-transfer-${process.pid}.tmp`;
  symlinkSync(target, tmp);
  renameSync(tmp, linkPath);
}

/** Merge by skill name: selected entries replace the destination's, everything else stays (spec §7.2.3). */
function mergeLock(session: BackupSession, file: string, entries: Record<string, unknown>): void {
  const current = readLock(file);
  if (!current.ok) throw new Error(S.skills.lockUnreadable);
  const data = current.data ?? { version: DEFAULT_LOCK_VERSION, skills: {} };
  const skills = (data.skills ?? {}) as Record<string, unknown>;
  const merged = { ...data, skills: { ...skills, ...entries } };
  const text = `${JSON.stringify(merged, null, 2)}\n`;
  JSON.parse(text); // validate before writing
  mkdirSync(path.dirname(file), { recursive: true });
  if (existsSync(file)) session.backupPath(file);
  const tmp = `${file}.claude-transfer-${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

async function runStep(src: Transport, session: BackupSession, step: SkillStep): Promise<void> {
  if (step.type === 'rsync') {
    mkdirSync(path.dirname(step.to.replace(/\/+$/, '')), { recursive: true });
    const result = await src.rsyncPull([step.from], step.to, {
      backupDir: session.rsyncBackupDir(step.to),
      extraArgs: step.extraArgs,
    });
    session.recordRsyncBackups(step.to);
    if (result.exitCode !== 0) throw new Error(lastLine(result.stderr) || `rsync exit ${result.exitCode}`);
  } else if (step.type === 'symlink') {
    replaceSymlink(session, step.path, step.target);
  } else {
    mergeLock(session, step.file, step.entries);
  }
}

export interface ExecutionResult {
  applied: string[];
  failed: { item: string; detail: string }[];
}

export async function executeSkillPlan(
  src: Transport,
  plan: SkillPlan,
  session: BackupSession,
  options: { force?: boolean } = {},
): Promise<ExecutionResult> {
  assertNoDeletions(plan);
  const result: ExecutionResult = { applied: [], failed: [] };
  for (const action of runnableActions(plan, options)) {
    try {
      for (const step of action.steps) await runStep(src, session, step);
      result.applied.push(action.item);
    } catch (error) {
      result.failed.push({ item: action.item, detail: (error as Error).message });
    }
  }
  return result;
}

// ---------------------------------------------------------------------- entry

function chooseNames(ctx: SyncContext, src: Inventory, states: SkillDiff[]): string[] {
  const known = new Set(src.skills.map((s) => s.name));
  if (ctx.options.only !== null) {
    const unknown = ctx.options.only.filter((name) => !known.has(name));
    if (unknown.length > 0) throw new FerryError(S.plan.unknownItems(unknown), { hint: S.plan.unknownItemsHint });
    return ctx.options.only;
  }
  return states.filter((s) => s.state === 'new' || s.state === 'outdated').map((s) => s.name);
}

export async function runSyncSkills(ctx: SyncContext, override?: SyncOverrides): Promise<number> {
  const { alias, src, dst, owned } = openTransports(ctx, override);
  const spin = ctx.interactive ? p.spinner() : null;
  try {
    spin?.start(S.sync.connecting(alias));
    let srcInv: Inventory;
    let dstInv: Inventory;
    try {
      spin?.message(S.sync.reading);
      [srcInv, dstInv] = await Promise.all([runInventory(src), runInventory(dst)]);
    } catch (error) {
      spin?.error();
      throw error;
    }
    const states = diffSkills(srcInv, dstInv);
    let selected = chooseNames(ctx, srcInv, states);

    if (ctx.interactive && ctx.options.only === null) {
      spin?.stop(S.sync.reading);
      const candidates = states.filter((s) => s.state !== 'only-dest');
      if (candidates.length === 0) {
        ctx.stdout(`${S.plan.nothingToDo}\n`);
        return ExitCode.ok;
      }
      const answer = await p.multiselect({
        message: S.skills.selectPrompt,
        options: candidates.map((s) => ({ value: s.name, label: S.skills.labelState(s.name, S.status.skill[s.state]) })),
        initialValues: selected,
        required: false,
      });
      if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
      selected = answer as string[];
      if (selected.length === 0) {
        ctx.stdout(`${S.plan.noneSelected}\n`);
        return ExitCode.ok;
      }
      spin?.start(S.sync.planning);
    } else spin?.message(S.sync.planning);

    const plan = await buildSkillPlan({ src, srcInv, dstInv, selected });
    spin?.stop(S.sync.planning);

    if (plan.actions.length === 0) {
      ctx.stdout(`${S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    }
    ctx.stdout(`${renderPlan(plan, ctx.theme)}\n`);
    if (ctx.options.dryRun) {
      ctx.stdout(`${S.plan.dryRun}\n`);
      return ExitCode.ok;
    }
    const runnable = runnableActions(plan, { force: ctx.options.force });
    if (runnable.length === 0) {
      ctx.stdout(`${S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    }

    requireConfirmation(ctx);
    if (ctx.interactive) {
      const ok = await p.confirm({ message: S.plan.confirm });
      if (p.isCancel(ok) || !ok) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    }

    await guardClaudeClosed(ctx, override?.lockDeps ?? defaultLockDeps(ctx.home));

    const session = BackupSession.open(ctx.paths, { command: 'sync skills', source: alias });
    const result = await executeSkillPlan(src, plan, session, { force: ctx.options.force });
    const manifest = session.close(ctx.config.backups.retention);

    const counts = countPlan(plan);
    ctx.stdout(`${S.sync.summary(result.applied.length, counts.skip)}\n`);
    ctx.stdout(`${manifest.files.length > 0 ? S.sync.backupAt(session.dir) : S.sync.backupEmpty(session.dir)}\n`);
    for (const action of plan.actions) {
      for (const warning of action.warnings) ctx.stdout(`! ${action.item}: ${warning}\n`);
    }
    for (const failure of result.failed) ctx.stderr(`✖ ${S.sync.failedItem(failure.item, failure.detail)}\n`);
    if (result.failed.length > 0) {
      ctx.stderr(`${S.sync.failures(result.failed.length)}\n`);
      return ExitCode.error;
    }
    if (ctx.showMascot) ctx.stdout(`${renderFerry('celebrating', ctx.theme)}\n${celebration()}\n`);
    return ExitCode.ok;
  } finally {
    if (owned) await src.close();
  }
}
