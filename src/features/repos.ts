import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { BackupSession } from '../core/backup';
import type { ToolPaths } from '../config';
import { classifyRepo, diffRepos, type RepoDiff, type RepoProbe } from '../core/diff';
import { readRepoFacts } from '../core/git-state';
import { runInventory, type Inventory, type InventoryProject } from '../core/inventory';
import { detectDeps, realDepsEnv, runInstall, type DepInstall, type DepsDetection } from '../core/deps';
import { buildMappings, rewriteTree } from '../core/jsonl-rewrite';
import { defaultLockDeps } from '../core/lock';
import { expandTilde, translateHome } from '../core/paths';
import {
  assertNoDeletions,
  checkRsyncResult,
  nothingRunnableMessage,
  partialWarnings,
  renderPlan,
  RsyncFailedError,
  stepWarnings,
  type Plan,
  type PlanAction,
} from '../core/plan';
import { LONG_ENCODED_DIR, resolveProjectDirName } from '../core/project-dir';
import { findRecord, loadState, saveRecord, type SyncState } from '../core/state';
import { ExitCode, FerryError } from '../errors';
import type { Transport } from '../transport/types';
import { celebration, renderFerry } from '../ui/ferry';
import { S } from '../ui/strings';
import { probeRepo, probeRepos } from './status';
import {
  guardClaudeClosed,
  openTransports,
  requireConfirmation,
  type SyncContext,
  type SyncOverrides,
} from './sync-common';
import { failureDetail, rsyncStep, runRsyncStep, stepDetail, type RsyncStep } from './sync-steps';

/** A session modified more recently than this may still be written by the source (spec §7.5.3, R4). */
export const ACTIVE_SESSION_SECONDS = 120;
const AUTOCOMPLETE_FROM = 15;
const SIZES_TIMEOUT_MS = 20_000;

// ------------------------------------------------------------------ types

export type FileDecision = 'add' | 'replace' | 'same' | 'divergent';

export interface StagedFile {
  /** Path relative to the project directory, with `/` separators. */
  rel: string;
  decision: FileDecision;
}

/** Sessions, subagents, tool results and memory already copied to staging and rewritten. */
export interface SessionsStep {
  type: 'sessions';
  stagingDir: string;
  /** `<dstHome>/.claude/projects/<encoded destination dir>`. */
  dstDir: string;
  files: StagedFile[];
}

/** Records the destination state after the copy (state.json). */
export interface RecordStep {
  type: 'record';
  source: string;
  srcPath: string;
  dstPath: string;
  claudeVersion: string | null;
}

/** Re-links the git worktrees that live inside the copied repo to its new path. */
export interface WorktreesStep {
  type: 'worktrees';
  srcPath: string;
  dstPath: string;
}

export type RepoStep = RsyncStep | SessionsStep | WorktreesStep | RecordStep;

export interface RepoPlanAction extends PlanAction<RepoStep> {
  srcPath: string;
  dstPath: string;
}

export interface RepoPlan extends Plan<RepoStep> {
  actions: RepoPlanAction[];
}

export interface RepoSelection {
  project: InventoryProject;
  dstPath: string;
}

// ------------------------------------------------------------------ session merge

const toLines = (text: string): string[] => {
  const lines = text.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  return lines;
};

export type SessionMerge = 'add' | 'update' | 'identical' | 'divergent';

/**
 * Merge rule for one `<sessionId>.jsonl` (spec §7.5.5 step 5), with the source content already
 * rewritten. A destination file that is a line-prefix of the source means the source continued
 * the session: replace. Lines the source lacks mean it was continued in the destination.
 */
export function compareSessionContent(staged: string, existing: string | null): SessionMerge {
  if (existing === null) return 'add';
  if (staged === existing) return 'identical';
  const mine = toLines(existing);
  const theirs = toLines(staged);
  const isPrefix = mine.length <= theirs.length && mine.every((line, i) => line === theirs[i]);
  if (!isPrefix) return 'divergent';
  return mine.length === theirs.length ? 'identical' : 'update';
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, rel: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const next = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), next);
      else if (entry.isFile()) out.push(next);
    }
  };
  walk(root, '');
  return out;
}

function readIfFile(file: string): Buffer | null {
  try {
    return lstatSync(file).isFile() ? readFileSync(file) : null;
  } catch {
    return null;
  }
}

/**
 * Decides what to do with every staged file (spec §7.5.5 steps 5-6):
 * session files by prefix; files that belong to a session follow that session's verdict;
 * memory: source wins (with backup); files only in the destination are never listed, so kept.
 */
export function decideStagedFiles(stagingDir: string, dstDir: string): StagedFile[] {
  const rels = listFiles(stagingDir);
  const sessionVerdict = new Map<string, SessionMerge>();
  const decisions = new Map<string, FileDecision>();

  for (const rel of rels) {
    if (rel.includes('/') || !rel.endsWith('.jsonl')) continue;
    const existing = readIfFile(path.join(dstDir, rel));
    const verdict = compareSessionContent(readFileSync(path.join(stagingDir, rel), 'utf8'), existing === null ? null : existing.toString('utf8'));
    sessionVerdict.set(rel.slice(0, -'.jsonl'.length), verdict);
    decisions.set(rel, verdict === 'add' ? 'add' : verdict === 'update' ? 'replace' : verdict === 'identical' ? 'same' : 'divergent');
  }

  for (const rel of rels) {
    if (decisions.has(rel)) continue;
    const staged = readFileSync(path.join(stagingDir, rel));
    const existing = readIfFile(path.join(dstDir, rel));
    if (existing === null) decisions.set(rel, 'add');
    else if (existing.equals(staged)) decisions.set(rel, 'same');
    else {
      const owner = rel.split('/')[0] ?? '';
      // Files of a session whose transcript diverged are not overwritten either.
      decisions.set(rel, rel.startsWith('memory/') || sessionVerdict.get(owner) !== 'divergent' ? 'replace' : 'divergent');
    }
  }
  return rels.map((rel) => ({ rel, decision: decisions.get(rel) ?? 'same' }));
}

// ------------------------------------------------------------------ destination validation

function nearestExisting(target: string): string | null {
  let current = target;
  for (;;) {
    if (existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

async function rootCommits(transport: Transport, repo: string): Promise<string[]> {
  const result = await transport.exec(['git', '--no-optional-locks', '-C', repo, 'rev-list', '--max-parents=0', 'HEAD'], { timeoutMs: 60_000 });
  return result.exitCode === 0 ? result.stdout.split('\n').map((l) => l.trim()).filter(Boolean) : [];
}

/**
 * Checks a destination path (spec §7.5.2). Returns the reason it cannot be used, or null.
 * `taken` holds the paths already assigned to other repos in this run.
 */
export async function validateDestination(
  src: Transport,
  dst: Transport,
  project: InventoryProject,
  dstPath: string,
  taken: ReadonlySet<string>,
): Promise<string | null> {
  if (!path.isAbsolute(dstPath)) return S.repos.needsAbsolute;
  if (taken.has(dstPath)) return S.repos.dstTaken;

  let stat;
  try {
    stat = statSync(dstPath);
  } catch {
    const ancestor = nearestExisting(path.dirname(dstPath));
    try {
      if (ancestor === null || !statSync(ancestor).isDirectory()) return S.repos.dstNotCreatable(ancestor ?? path.dirname(dstPath));
      accessSync(ancestor, constants.W_OK);
    } catch {
      return S.repos.dstNotCreatable(ancestor ?? path.dirname(dstPath));
    }
    return null;
  }
  if (!stat.isDirectory()) return S.repos.dstIsFile;

  if (existsSync(path.join(dstPath, '.git'))) {
    const [mine, theirs] = await Promise.all([rootCommits(dst, dstPath), rootCommits(src, project.path)]);
    // A repo without commits has no history to lose or to compare: the divergence rules
    // (state.json record, dirty check) protect its working tree.
    if (mine.length === 0) return null;
    return mine.some((commit) => theirs.includes(commit)) ? null : S.repos.dstOtherRepo;
  }
  return readdirSync(dstPath).length === 0 ? null : S.repos.dstNotEmpty;
}

// ------------------------------------------------------------------ planning

export interface RepoPlanInput {
  src: Transport;
  dst: Transport;
  srcInv: Inventory;
  dstInv: Inventory;
  /** Source alias, part of the state.json key. */
  alias: string;
  state: SyncState;
  selections: readonly RepoSelection[];
  excludes: readonly string[];
  /** Scratch directory of this run (spec: ~/.cache/claude-transfer/staging/<id>/). */
  stagingRoot: string;
  /** Epoch seconds; injectable for tests. */
  now?: number;
  onStage?: (name: string) => void;
}

const SESSION_FILTERS = [
  '--include=/*.jsonl',
  '--include=/memory/',
  '--include=/memory/**',
  '--include=/*/',
  '--include=/*/subagents/',
  '--include=/*/subagents/**',
  '--include=/*/tool-results/',
  '--include=/*/tool-results/**',
  '--exclude=*',
  '--prune-empty-dirs',
];

interface StagedSessions {
  step: SessionsStep;
  warnings: string[];
}

async function stageSessions(
  input: RepoPlanInput,
  project: InventoryProject,
  dstPath: string,
  stagingDir: string,
): Promise<StagedSessions | null> {
  const { src, srcInv, dstInv } = input;
  if (project.encodedDir === null) return null;
  mkdirSync(stagingDir, { recursive: true, mode: 0o700 });

  const from = `${srcInv.home}/.claude/projects/${project.encodedDir}/`;
  const result = await src.rsyncPull([from], `${stagingDir}/`, { extraArgs: SESSION_FILTERS });
  const partial = checkRsyncResult(from, result);

  const dstEncoded = resolveProjectDirName(dstInv.home, dstPath);
  const warnings: string[] = partial ? partialWarnings(partial) : [];
  const mappings = buildMappings({
    srcPath: project.path,
    dstPath,
    srcHome: srcInv.home,
    dstHome: dstInv.home,
    srcEncodedDir: project.encodedDir,
    dstEncodedDir: dstEncoded,
  });
  const rewrite = rewriteTree(stagingDir, mappings);
  if (rewrite.invalidLines > 0) warnings.push(S.repos.invalidLines(rewrite.invalidLines));
  if (rewrite.invalidFiles.length > 0) warnings.push(S.repos.invalidFiles(rewrite.invalidFiles));
  if (dstEncoded.length > LONG_ENCODED_DIR) warnings.push(S.repos.longEncoded(dstEncoded.length));

  const dstDir = path.join(dstInv.home, '.claude', 'projects', dstEncoded);
  return { step: { type: 'sessions', stagingDir, dstDir, files: decideStagedFiles(stagingDir, dstDir) }, warnings };
}

/** Unique, readable names for the plan: the folder name, or the full path when two repos share it. */
function labels(selections: readonly RepoSelection[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const { project } of selections) {
    const base = path.posix.basename(project.path);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return new Map(
    selections.map(({ project }) => {
      const base = path.posix.basename(project.path);
      return [project.path, (counts.get(base) ?? 0) > 1 ? project.path : base];
    }),
  );
}

async function isLinkedWorktree(transport: Transport, repo: string): Promise<boolean> {
  return (await transport.exec(['test', '-f', `${repo}/.git`], { timeoutMs: 60_000 })).exitCode === 0;
}

async function hasWorktrees(transport: Transport, repo: string): Promise<boolean> {
  return (await transport.exec(['test', '-d', `${repo}/.git/worktrees`], { timeoutMs: 60_000 })).exitCode === 0;
}

/**
 * Points the `.git` file of a copied linked worktree (`gitdir: <srcPath>/.git/worktrees/<n>`) at the destination
 * repo. `git worktree repair` alone would trust a link that still resolves (the source path exists when both
 * "machines" share a disk) and rewrite the admin files of the SOURCE repo, so this link is fixed first.
 * The file was just written by the rsync step, which backed up whatever it replaced.
 */
function relinkGitFile(worktree: string, srcPath: string, dstPath: string): void {
  const file = path.join(worktree, '.git');
  const text = readFileSync(file, 'utf8');
  const match = /^gitdir: (.+)$/m.exec(text);
  const target = match?.[1]?.trim();
  if (target === undefined || !target.startsWith(`${srcPath}/`)) return;
  const tmp = `${file}.claude-transfer-${process.pid}.tmp`;
  writeFileSync(tmp, text.replace(match![0], `gitdir: ${dstPath}${target.slice(srcPath.length)}`));
  renameSync(tmp, file);
}

/**
 * Worktrees keep absolute paths in both directions (`<worktree>/.git` -> repo, `.git/worktrees/<n>/gitdir` ->
 * worktree). After the repo lands at another path, the worktree's `.git` file is pointed at the new repo and
 * `git worktree repair`, run from the new location and given the new worktree paths, fixes the other direction.
 * Only worktrees inside the repo are repaired (Claude Code creates them in `.claude/worktrees/`).
 * Never throws: whatever fails comes back as warnings.
 */
export async function repairWorktrees(dst: Transport, srcPath: string, dstPath: string): Promise<string[]> {
  const git = (...args: string[]) => ['git', '--no-optional-locks', '-C', dstPath, ...args];
  try {
    const list = await dst.exec(git('worktree', 'list', '--porcelain'), { timeoutMs: 60_000 });
    if (list.exitCode !== 0) return [S.repos.worktreesNotRepaired(list.stderr.trim().split('\n').pop() ?? '')];
    const wanted: string[] = [];
    for (const line of list.stdout.split('\n').slice(1)) {
      if (!line.startsWith('worktree ')) continue;
      const listed = line.slice('worktree '.length);
      const target = listed.startsWith(`${srcPath}/`) ? `${dstPath}${listed.slice(srcPath.length)}` : listed.startsWith(`${dstPath}/`) ? listed : null;
      if (target === null) continue;
      if ((await dst.exec(['test', '-d', target], { timeoutMs: 60_000 })).exitCode === 0) wanted.push(target);
    }
    if (wanted.length === 0) return [];
    for (const worktree of wanted) relinkGitFile(worktree, srcPath, dstPath);
    const repair = await dst.exec(['git', '-C', dstPath, 'worktree', 'repair', ...wanted], { timeoutMs: 60_000 });
    if (repair.exitCode !== 0) return [S.repos.worktreesNotRepaired(repair.stderr.trim().split('\n').pop() ?? '')];
    return [];
  } catch (error) {
    return [S.repos.worktreesNotRepaired((error as Error).message)];
  }
}

const countDecision = (files: readonly StagedFile[], ...kinds: FileDecision[]): number => files.filter((f) => kinds.includes(f.decision)).length;

/** Builds the dry-run plan (spec §6.2, §7.5). Stages sessions in the cache directory; touches nothing else. */
export async function buildRepoPlan(input: RepoPlanInput): Promise<RepoPlan> {
  const { src, dst, srcInv, dstInv } = input;
  const now = input.now ?? Date.now() / 1000;
  const names = labels(input.selections);
  const actions: RepoPlanAction[] = [];
  const taken = new Set<string>();

  for (const [index, { project, dstPath }] of input.selections.entries()) {
    const item = names.get(project.path) ?? project.path;
    const base = { item, srcPath: project.path, dstPath, warnings: [] as string[], steps: [] as RepoStep[] };
    input.onStage?.(item);

    const invalid = await validateDestination(src, dst, project, dstPath, taken);
    if (invalid !== null) {
      actions.push({ ...base, kind: 'skip', reason: S.repos.dstSkip(invalid) });
      continue;
    }
    taken.add(dstPath);

    const record = findRecord(input.state, { source: input.alias, srcPath: project.path, dstPath });
    const probe: RepoProbe = await probeRepo(src, dst, project, dstPath, record);
    const state = classifyRepo(probe);

    // A failed preview of this repo (e.g. unreadable root) must not take the others down with it.
    let code: RsyncStep;
    let staged: StagedSessions | null;
    try {
      code = await rsyncStep(src, `${project.path}/`, `${dstPath}/`, [], false, [...input.excludes]);
      staged = await stageSessions(input, project, dstPath, path.join(input.stagingRoot, String(index)));
    } catch (error) {
      if (!(error instanceof RsyncFailedError)) throw error;
      taken.delete(dstPath);
      actions.push({ ...base, kind: 'skip', reason: S.repos.previewFailed(error.message) });
      continue;
    }

    const warnings = [...base.warnings];
    if (await isLinkedWorktree(src, project.path)) warnings.push(S.repos.worktreeOfOther);
    const relocated = dstPath !== translateHome(project.path, srcInv.home, dstInv.home);
    if (relocated) warnings.push(S.repos.relocated);
    else if (srcInv.home !== dstInv.home) warnings.push(S.repos.homeDiffers);
    if (project.sessions.some((s) => now - s.mtime < ACTIVE_SESSION_SECONDS)) warnings.push(S.repos.activeSession);
    const changed = [...code.preview.added, ...code.preview.updated];
    if (changed.some((file) => path.posix.basename(file).startsWith('.env'))) warnings.push(S.repos.envFiles);
    if (staged) warnings.push(...staged.warnings);

    const files = staged?.step.files ?? [];
    const sessionChanges = countDecision(files, 'add', 'replace');
    const divergentFiles = countDecision(files, 'divergent');
    const codeChanges = code.preview.added.length + code.preview.updated.length;
    const memoryChanges = files.filter((f) => f.rel.startsWith('memory/') && (f.decision === 'add' || f.decision === 'replace')).length;

    const steps: RepoStep[] = [code];
    if (dstPath !== project.path && (await hasWorktrees(src, project.path))) steps.push({ type: 'worktrees', srcPath: project.path, dstPath });
    if (staged) steps.push(staged.step);
    steps.push({ type: 'record', source: input.alias, srcPath: project.path, dstPath, claudeVersion: srcInv.claudeVersion });
    const detail = S.repos.detail(stepDetail([code]), sessionChanges - memoryChanges, memoryChanges);

    if (state === 'divergent') {
      actions.push({ ...base, kind: 'divergent', reason: S.repos.divergentCode, detail, warnings, steps });
    } else if (codeChanges + sessionChanges === 0) {
      if (divergentFiles > 0) {
        actions.push({ ...base, kind: 'divergent', reason: S.repos.divergentSessions(divergentFiles), warnings, steps });
      } else actions.push({ ...base, kind: 'skip', reason: S.repos.upToDate, upToDate: true, warnings: [...warnings, ...stepWarnings([code])] });
    } else {
      if (divergentFiles > 0) warnings.push(S.repos.sessionsSkipped(divergentFiles));
      actions.push({ ...base, kind: state === 'missing' ? 'add' : 'update', detail, warnings, steps });
    }
  }

  const plan: RepoPlan = { actions };
  assertNoDeletions(plan);
  return plan;
}

// ------------------------------------------------------------------ execution

function copyAtomically(from: string, to: string): void {
  mkdirSync(path.dirname(to), { recursive: true });
  const stat = statSync(from);
  const tmp = `${to}.claude-transfer-${process.pid}.tmp`;
  copyFileSync(from, tmp);
  chmodSync(tmp, stat.mode & 0o7777);
  utimesSync(tmp, stat.atime, stat.mtime); // `claude --resume` orders sessions by mtime
  renameSync(tmp, to);
}

export interface SessionsResult {
  copied: number;
  replaced: number;
  skippedDivergent: number;
}

/** Applies the staged files with backup before every overwrite (spec §7.5.5 steps 5-7). */
export function applySessionsStep(step: SessionsStep, session: BackupSession, options: { forceDivergent: boolean }): SessionsResult {
  const result: SessionsResult = { copied: 0, replaced: 0, skippedDivergent: 0 };
  for (const file of step.files) {
    if (file.decision === 'same') continue;
    if (file.decision === 'divergent' && !options.forceDivergent) {
      result.skippedDivergent += 1;
      continue;
    }
    const target = path.join(step.dstDir, file.rel);
    const exists = existsSync(target);
    if (exists) session.backupPath(target);
    copyAtomically(path.join(step.stagingDir, file.rel), target);
    if (exists) result.replaced += 1;
    else result.copied += 1;
  }
  return result;
}

export interface RepoExecution {
  applied: string[];
  failed: { item: string; detail: string }[];
  /** Divergent session files that were left alone, per item. */
  skippedSessions: { item: string; count: number }[];
  /** Problems met while running that did not stop the item (partial copies, worktrees not repaired). */
  warnings: { item: string; text: string }[];
}

export interface RepoExecutionOptions {
  /** Items allowed to run although divergent (chosen in the TUI). */
  forced: ReadonlySet<string>;
  /** --force: every divergent item and file. */
  force: boolean;
  alias: string;
  paths: ToolPaths;
  onProgress?: (item: string) => void;
  onOutput?: (chunk: string) => void;
}

export async function executeRepoPlan(
  src: Transport,
  dst: Transport,
  plan: RepoPlan,
  session: BackupSession,
  options: RepoExecutionOptions,
): Promise<RepoExecution> {
  assertNoDeletions(plan);
  const result: RepoExecution = { applied: [], failed: [], skippedSessions: [], warnings: [] };
  for (const action of plan.actions) {
    const forced = options.force || options.forced.has(action.item);
    const runnable = action.kind === 'add' || action.kind === 'update' || (action.kind === 'divergent' && forced);
    if (!runnable) continue;
    options.onProgress?.(action.item);
    try {
      // A failing step throws and skips the rest of this repo, so sessions never land without their code.
      for (const step of action.steps) {
        if (step.type === 'rsync') {
          if (rsyncHasChanges(step)) {
            for (const text of await runRsyncStep(src, session, step, options.onOutput ? { onOutput: options.onOutput } : {})) result.warnings.push({ item: action.item, text });
          }
        } else if (step.type === 'worktrees') {
          for (const text of await repairWorktrees(dst, step.srcPath, step.dstPath)) result.warnings.push({ item: action.item, text });
        } else if (step.type === 'sessions') {
          const applied = applySessionsStep(step, session, { forceDivergent: forced });
          if (applied.skippedDivergent > 0) result.skippedSessions.push({ item: action.item, count: applied.skippedDivergent });
        } else {
          const facts = await readRepoFacts(dst, step.dstPath, { changeHash: true });
          saveRecord(options.paths, {
            source: step.source,
            srcPath: step.srcPath,
            dstPath: step.dstPath,
            head: facts?.head ?? null,
            changeHash: facts?.changeHash ?? null,
            syncedAt: new Date().toISOString(),
            claudeVersion: step.claudeVersion,
          });
        }
      }
      result.applied.push(action.item);
    } catch (error) {
      result.failed.push({ item: action.item, detail: failureDetail(error) });
    }
  }
  return result;
}

function rsyncHasChanges(step: RsyncStep): boolean {
  return step.preview.added.length + step.preview.updated.length > 0;
}

// ------------------------------------------------------------------ selection helpers

export function isPending(diff: RepoDiff): boolean {
  return (
    diff.state !== 'updated' ||
    diff.sessions.missing.length > 0 ||
    diff.sessions.outdated.length > 0 ||
    diff.memory.missing.length > 0 ||
    diff.memory.different.length > 0
  );
}

function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${unit === 0 ? value : value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

export interface RepoArg {
  srcPath: string;
  dstPath: string | null;
}

/** `--repo <source>[=<destination>]`: the separator is the first `=` followed by `/` or `~`. */
export function parseRepoArg(value: string): RepoArg {
  const match = /=(?=[/~])/.exec(value);
  const srcPath = (match ? value.slice(0, match.index) : value).trim();
  const dstPath = match ? value.slice(match.index + 1).trim() : null;
  if (srcPath === '' || dstPath === '') throw new FerryError(S.repos.badRepoOption(value), { hint: S.repos.badRepoOptionHint });
  return { srcPath, dstPath };
}

interface Choice {
  project: InventoryProject;
  dstPath: string | null;
}

function chooseFromOptions(ctx: SyncContext, srcInv: Inventory, dstInv: Inventory): Choice[] | null {
  const repoArgs = (ctx.options.repo ?? []).map(parseRepoArg);
  const only = ctx.options.only;
  if (repoArgs.length === 0 && only === null) return null;

  const byPath = new Map(srcInv.projects.map((project) => [project.path, project]));
  const chosen = new Map<string, Choice>();
  const unknown: string[] = [];
  for (const arg of repoArgs) {
    const srcPath = path.posix.normalize(expandTilde(arg.srcPath, srcInv.home)).replace(/(.)\/+$/, '$1');
    const project = byPath.get(srcPath);
    if (!project) {
      unknown.push(arg.srcPath);
      continue;
    }
    chosen.set(srcPath, { project, dstPath: arg.dstPath === null ? null : path.posix.normalize(expandTilde(arg.dstPath, dstInv.home)) });
  }
  for (const name of only ?? []) {
    const matches = srcInv.projects.filter((project) => project.path === name || path.posix.basename(project.path) === name);
    if (matches.length === 0) unknown.push(name);
    for (const project of matches) if (!chosen.has(project.path)) chosen.set(project.path, { project, dstPath: null });
  }
  if (unknown.length > 0) throw new FerryError(S.repos.unknownRepos(unknown), { hint: S.repos.unknownReposHint });
  return [...chosen.values()];
}

// ------------------------------------------------------------------ entry

async function readSourceInventory(src: Transport, ctx: SyncContext): Promise<Inventory> {
  // Sizes are slow (du over every tree): only the TUI shows them, and a timeout just drops them.
  if (ctx.interactive) {
    try {
      return await runInventory(src, { sizes: true, excludes: ctx.config.repos.excludes, timeoutMs: SIZES_TIMEOUT_MS });
    } catch (error) {
      if (error instanceof FerryError && error.exitCode === ExitCode.connection) throw error;
    }
  }
  return runInventory(src);
}

export async function runSyncRepos(ctx: SyncContext, override?: SyncOverrides): Promise<number> {
  const { alias, src, dst, owned } = openTransports(ctx, override);
  const spin = ctx.interactive ? p.spinner() : null;
  const stagingBase = path.join(ctx.paths.cacheDir, 'staging');
  let stagingRoot: string | null = null;
  try {
    spin?.start(S.sync.connecting(alias));
    let srcInv: Inventory;
    let dstInv: Inventory;
    try {
      spin?.message(S.sync.reading);
      if (ctx.interactive) spin?.message(`${S.sync.reading} ${S.repos.sizing}`);
      [srcInv, dstInv] = await Promise.all([readSourceInventory(src, ctx), runInventory(dst)]);
    } catch (error) {
      spin?.error(S.transport.stepFailed);
      throw error;
    }
    spin?.stop(S.sync.reading);

    if (srcInv.claudeVersion !== null && dstInv.claudeVersion !== null && srcInv.claudeVersion !== dstInv.claudeVersion) {
      const text = S.repos.versionDiffers(srcInv.claudeVersion, dstInv.claudeVersion);
      if (ctx.interactive) p.log.warn(text);
      else ctx.stderr(`! ${text}\n`);
    }

    const state = loadState(ctx.paths);
    const chosenByOptions = chooseFromOptions(ctx, srcInv, dstInv);
    const candidates = chosenByOptions ? chosenByOptions.map((c) => c.project) : srcInv.projects;
    const probes = await probeRepos(src, dst, { ...srcInv, projects: candidates }, dstInv, { source: alias, state });
    const diffs = diffRepos({ ...srcInv, projects: candidates }, dstInv, probes);
    const diffByPath = new Map(diffs.map((d) => [d.srcPath, d]));

    let choices: Choice[];
    if (chosenByOptions) choices = chosenByOptions;
    else if (diffs.length === 0) {
      ctx.stdout(`${S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    } else if (ctx.interactive) {
      const options = srcInv.projects.map((project) => {
        const diff = diffByPath.get(project.path);
        return {
          value: project.path,
          label: S.repos.label(
            path.posix.basename(project.path),
            project.path,
            project.git.branch,
            project.git.dirty,
            project.sizeBytes === null ? null : formatBytes(project.sizeBytes),
            project.sessions.length,
            project.hasMemory,
            diff ? S.status.repo[diff.state] : '',
          ),
        };
      });
      const initialValues = diffs.filter((d) => isPending(d) && d.state !== 'divergent').map((d) => d.srcPath);
      const answer =
        options.length > AUTOCOMPLETE_FROM
          ? await p.autocompleteMultiselect({ message: `${S.repos.selectPrompt} (${S.repos.searchHint})`, options, initialValues, required: false })
          : await p.multiselect({ message: S.repos.selectPrompt, options, initialValues, required: false });
      if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
      const picked = new Set(answer as string[]);
      choices = srcInv.projects.filter((project) => picked.has(project.path)).map((project) => ({ project, dstPath: null }));
    } else {
      choices = diffs.filter(isPending).map((d) => ({ project: srcInv.projects.find((x) => x.path === d.srcPath)!, dstPath: null }));
    }
    if (choices.length === 0) {
      ctx.stdout(`${ctx.interactive && chosenByOptions === null ? S.plan.noneSelected : S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    }

    // Destination paths (spec §7.5.2): suggested, or asked for in the TUI.
    const selections: RepoSelection[] = [];
    const taken = new Set<string>();
    for (const choice of choices) {
      const suggested = translateHome(choice.project.path, srcInv.home, dstInv.home);
      let dstPath = choice.dstPath ?? suggested;
      if (ctx.interactive && choice.dstPath === null) {
        for (;;) {
          const answer = await p.text({
            message: S.repos.wherePrompt(path.posix.basename(choice.project.path)),
            initialValue: dstPath,
            validate: (value) => (value && path.isAbsolute(value) ? undefined : S.repos.needsAbsolute),
          });
          if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
          dstPath = path.posix.normalize(answer.trim()).replace(/(.)\/+$/, '$1');
          const problem = await validateDestination(src, dst, choice.project, dstPath, taken);
          if (problem === null) break;
          p.log.error(problem);
        }
      }
      taken.add(dstPath);
      selections.push({ project: choice.project, dstPath });
    }

    mkdirSync(stagingBase, { recursive: true, mode: 0o700 });
    stagingRoot = mkdtempSync(path.join(stagingBase, 'run-'));
    spin?.start(S.sync.planning);
    let plan: RepoPlan;
    try {
      plan = await buildRepoPlan({
        src,
        dst,
        srcInv,
        dstInv,
        alias,
        state,
        selections,
        excludes: ctx.config.repos.excludes,
        stagingRoot,
        onStage: (name) => spin?.message(S.repos.staging(name)),
      });
    } catch (error) {
      spin?.error(S.transport.stepFailed);
      throw error;
    }
    spin?.stop(S.sync.planning);

    ctx.stdout(`${renderPlan(plan, ctx.theme)}\n`);
    if (ctx.options.dryRun) {
      ctx.stdout(`${S.plan.dryRun}\n`);
      return ExitCode.ok;
    }

    // Divergent repos are skipped unless --force, or confirmed one by one in the TUI.
    const forced = new Set<string>();
    const divergent = plan.actions.filter((a) => a.kind === 'divergent');
    if (ctx.interactive && !ctx.options.force && divergent.length > 0) {
      const answer = await p.multiselect({
        message: S.repos.forcePrompt,
        options: divergent.map((a) => ({ value: a.item, label: `${a.item} — ${a.reason ?? ''}` })),
        initialValues: [],
        required: false,
      });
      if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
      for (const item of answer as string[]) forced.add(item);
    }
    const runnable = plan.actions.filter(
      (a) => a.kind === 'add' || a.kind === 'update' || (a.kind === 'divergent' && (ctx.options.force || forced.has(a.item))),
    );
    if (runnable.length === 0) {
      ctx.stdout(`${nothingRunnableMessage(plan, { force: ctx.options.force })}\n`);
      return ExitCode.ok;
    }

    requireConfirmation(ctx);
    if (ctx.interactive) {
      const ok = await p.confirm({ message: S.plan.confirm });
      if (p.isCancel(ok) || !ok) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    }

    await guardClaudeClosed(ctx, override?.lockDeps ?? defaultLockDeps(ctx.home));

    const session = BackupSession.open(ctx.paths, { command: 'sync repos', source: alias });
    spin?.start(S.sync.applying);
    const result = await executeRepoPlan(src, dst, plan, session, {
      forced,
      force: ctx.options.force,
      alias,
      paths: ctx.paths,
      onProgress: (item) => {
        if (spin) spin.message(S.repos.copying(item));
        else ctx.stdout(`→ ${S.repos.copying(item)}\n`);
      },
    });
    spin?.stop(S.sync.done);
    const manifest = session.close(ctx.config.backups.retention);

    ctx.stdout(`${S.repos.summary(result.applied.length, plan.actions.length - result.applied.length)}\n`);
    ctx.stdout(`${manifest.files.length > 0 ? S.sync.backupAt(session.dir) : S.sync.backupEmpty(session.dir)}\n`);
    for (const action of plan.actions) {
      for (const warning of action.warnings) ctx.stdout(`! ${action.item}: ${warning}\n`);
    }
    for (const skipped of result.skippedSessions) ctx.stdout(`! ${skipped.item}: ${S.repos.sessionsSkipped(skipped.count)}\n`);
    for (const warning of result.warnings) ctx.stdout(`! ${warning.item}: ${warning.text}\n`);
    for (const failure of result.failed) ctx.stderr(`✖ ${S.sync.failedItem(failure.item, failure.detail)}\n`);
    if (result.failed.length > 0) ctx.stderr(`${S.sync.failures(result.failed.length)}\n`);
    for (const action of plan.actions) {
      if (result.applied.includes(action.item)) ctx.stdout(`${S.repos.resumeHint(action.dstPath)}\n`);
    }

    // Dependencies (spec §7.5.6): after copying, for the repos that were copied.
    const copied = plan.actions.filter((a) => result.applied.includes(a.item)).map((a) => ({ name: path.posix.basename(a.dstPath), path: a.dstPath }));
    const depFailures = ctx.options.noDeps ? 0 : await reinstallDependencies(ctx, copied, override?.processEnv);
    if (result.failed.length > 0 || depFailures > 0) return ExitCode.error;
    ctx.stdout(`${S.repos.trustNote}\n`);
    if (ctx.showMascot) ctx.stdout(`${renderFerry('celebrating', ctx.theme)}\n${celebration()}\n`);
    return ExitCode.ok;
  } finally {
    if (stagingRoot !== null && path.dirname(stagingRoot) === stagingBase) {
      rmSync(stagingRoot, { recursive: true, force: true }); // our own scratch directory
    }
    if (owned) await src.close();
  }
}

// ------------------------------------------------------------------ dependencies (M7)

/**
 * Offers to reinstall dependencies in the copied repos (spec §7.5.6). Returns how many installs
 * failed. With --yes nothing is installed unless --deps was given.
 */
export async function reinstallDependencies(
  ctx: SyncContext,
  repos: readonly { name: string; path: string }[],
  processEnv: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const env = realDepsEnv(ctx.home, processEnv);
  const detections: { name: string; detection: DepsDetection }[] = [];
  for (const repo of repos) detections.push({ name: repo.name, detection: await detectDeps(repo.path, env) });

  const say = (text: string) => (ctx.interactive ? p.log.info(text) : ctx.stdout(`${text}\n`));
  const installs: { name: string; install: DepInstall }[] = [];
  for (const { name, detection } of detections) {
    for (let i = 0; i < detection.informational.length; i += 1) say(S.deps.requirementsOnly(name));
    for (const install of detection.installs) {
      if (install.ignored.length > 0) say(S.deps.ignoredLockfiles(name, install.ignored));
      if (!install.available) say(S.deps.missingManager(name, install.manager));
      else installs.push({ name, install });
    }
  }
  if (installs.length === 0) return 0;

  let chosen = installs;
  if (ctx.interactive) {
    const answer = await p.multiselect({
      message: S.deps.selectPrompt,
      options: installs.map((entry, index) => ({ value: index, label: S.deps.label(entry.name, entry.install.display) })),
      initialValues: installs.map((_, index) => index),
      required: false,
    });
    if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    chosen = (answer as number[]).map((index) => installs[index]!);
  } else if (ctx.options.deps !== true) {
    ctx.stdout(`${S.deps.skippedYes(installs.length)}\n`);
    return 0;
  }

  let done = 0;
  let failed = 0;
  for (const { name, install } of chosen) {
    const title = S.deps.running(name, install.display);
    const log = ctx.interactive ? p.taskLog({ title }) : null;
    if (!log) ctx.stdout(`→ ${title}\n`);
    const result = await runInstall(install, {
      home: ctx.home,
      env: processEnv,
      onOutput: (chunk) => {
        if (log) log.message(chunk.trimEnd());
        else ctx.stdout(chunk);
      },
    });
    if (result.ok) {
      done += 1;
      if (log) log.success(S.deps.ok(name));
      else ctx.stdout(`${S.deps.ok(name)}\n`);
    } else {
      failed += 1;
      const text = S.deps.failed(name, install.display, result.detail);
      if (log) log.error(text, { showLog: true });
      else ctx.stderr(`✖ ${text}\n`);
    }
  }
  ctx.stdout(`${S.deps.summary(done, failed)}\n`);
  if (failed > 0) ctx.stderr(`${S.deps.failures(failed)}\n`);
  return failed;
}
