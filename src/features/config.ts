import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { BackupSession } from '../core/backup';
import { ClaudeCli, resolveClaudeBin } from '../core/claude-cli';
import { deepEqual } from '../core/diff';
import { runInventory, type Inventory } from '../core/inventory';
import { defaultLockDeps } from '../core/lock';
import { expandTilde, translateHome } from '../core/paths';
import { assertNoDeletions, countPlan, lastLine, nothingRunnableMessage, renderPlan, runnableActions, type PlanAction } from '../core/plan';
import { mergeSettings } from '../core/settings-merge';
import { ExitCode, FerryError } from '../errors';
import { runProcess } from '../transport/run';
import type { Transport } from '../transport/types';
import { celebration, renderFerry } from '../ui/ferry';
import { S } from '../ui/strings';
import { guardClaudeClosed, openTransports, requireConfirmation, type SyncContext, type SyncOverrides } from './sync-common';
import { failureDetail, rsyncChanges, rsyncStep, runRsyncStep, stepDetail, type RsyncStep } from './sync-steps';

/** Selectable elements of `sync config`; also the valid values for --only. */
export const CONFIG_GROUPS = ['CLAUDE.md', 'settings.json', 'hooks', 'keybindings.json', 'agents', 'commands', 'output-styles', 'mcp'] as const;
export type ConfigGroup = (typeof CONFIG_GROUPS)[number];

const SINGLE_FILES: Partial<Record<ConfigGroup, string>> = {
  'CLAUDE.md': '.claude/CLAUDE.md',
  'keybindings.json': '.claude/keybindings.json',
};
const DIR_GROUPS = ['agents', 'commands', 'output-styles'] as const;

export type ConfigStep =
  | RsyncStep
  | { type: 'settings'; file: string; text: string }
  | { type: 'mcp'; name: string; definition: Record<string, unknown>; redacted: string[]; replace: { existing: string } | null };

export interface ConfigAction extends PlanAction<ConfigStep> {
  group: ConfigGroup;
  /** Unified diff (destination → source) for files that will be overwritten. */
  diff?: string;
}

export interface ConfigPlan {
  actions: ConfigAction[];
}

export interface ConfigPlanInput {
  src: Transport;
  srcInv: Inventory;
  dstInv: Inventory;
  groups: ReadonlySet<ConfigGroup>;
  /** Destination's `claude`; null when not installed (MCP actions are then skipped). */
  claudeBin: string | null;
  force: boolean;
}

// ----------------------------------------------------------------- helpers

function readJsonObject(file: string): { ok: true; data: Record<string, unknown> | null } | { ok: false } {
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

/** Unified diff of the destination file against the incoming source text, via diff(1) on stdin. */
async function unifiedDiff(dstFile: string, srcText: string): Promise<string | undefined> {
  if (!existsSync(dstFile)) return undefined;
  try {
    const result = await runProcess('diff', ['-u', '--label', 'destino', '--label', 'origen', dstFile, '-'], { input: srcText });
    return result.exitCode === 1 ? result.stdout : undefined;
  } catch {
    return undefined; // no diff(1): the preview just lacks the diff
  }
}

const SYSTEM_PREFIXES = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/', '/etc/', '/dev/', '/proc/', '/sys/', '/var/', '/tmp/'];

function collectCommands(settings: Record<string, unknown>): string[] {
  const found: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node !== null && typeof node === 'object') {
      const record = node as Record<string, unknown>;
      if (typeof record.command === 'string') found.push(record.command);
      Object.values(record).forEach(walk);
    }
  };
  walk(settings.hooks);
  const status = settings.statusLine;
  if (status !== null && typeof status === 'object' && typeof (status as { command?: unknown }).command === 'string') {
    found.push((status as { command: string }).command);
  }
  return found;
}

/** Absolute paths in hook commands that point outside the source HOME and do not exist here (spec §7.4.3: warn only). */
export function outsideHomePaths(settings: Record<string, unknown>, srcHome: string, existsHere: (p: string) => boolean = existsSync): string[] {
  const home = `${srcHome.replace(/\/+$/, '')}/`;
  const out = new Set<string>();
  for (const command of collectCommands(settings)) {
    for (const match of command.matchAll(/(?<![\w.~$}/-])\/[^\s"'`;|&<>()]+/g)) {
      const candidate = match[0].replace(/[.,:]+$/, '');
      if (candidate.startsWith(home) || SYSTEM_PREFIXES.some((prefix) => candidate.startsWith(prefix))) continue;
      if (!existsHere(candidate)) out.add(candidate);
    }
  }
  return [...out].sort();
}

function kindOf(step: RsyncStep): 'add' | 'update' | null {
  if (rsyncChanges(step) === 0) return null;
  return step.preview.added.length > 0 && step.preview.updated.length === 0 ? 'add' : 'update';
}

// ------------------------------------------------------------------- plan

/** Builds the dry-run plan for `sync config` (spec §7.4, §6.2). Reads only. */
export async function buildConfigPlan(input: ConfigPlanInput): Promise<ConfigPlan> {
  const { src, srcInv, dstInv, groups } = input;
  const srcHome = srcInv.home;
  const dstHome = dstInv.home;
  const actions: ConfigAction[] = [];
  const upToDate = (group: ConfigGroup, item: string, warnings: string[] = []): ConfigAction => ({
    group,
    item,
    kind: 'skip',
    reason: S.config.upToDate,
    upToDate: true,
    warnings,
    steps: [],
  });

  // CLAUDE.md and keybindings.json: copy with backup.
  for (const [group, rel] of Object.entries(SINGLE_FILES) as [ConfigGroup, string][]) {
    if (!groups.has(group) || !srcInv.config.files.some((f) => f.path === `~/${rel}`)) continue;
    const from = `${srcHome}/${rel}`;
    const to = `${dstHome}/${rel}`;
    const step = await rsyncStep(src, from, `${path.posix.dirname(to)}/`, ['--checksum'], true);
    const kind = kindOf(step);
    if (kind === null) {
      actions.push(upToDate(group, group));
      continue;
    }
    let diff: string | undefined;
    if (kind === 'update') {
      const srcText = await src.exec(['cat', from]);
      if (srcText.exitCode === 0) diff = await unifiedDiff(to, srcText.stdout);
    }
    actions.push({ group, item: group, kind, detail: `${S.config.copyFile}: ${stepDetail([step])}`, warnings: [], steps: [step], ...(diff === undefined ? {} : { diff }) });
  }

  // settings.json: deep merge, source wins.
  if (groups.has('settings.json') && srcInv.config.settings !== null) {
    const dstFile = `${dstHome}/.claude/settings.json`;
    const current = readJsonObject(dstFile);
    const warnings = outsideHomePaths(srcInv.config.settings, srcHome).map(S.config.outsideHome);
    if (!current.ok) {
      actions.push({ group: 'settings.json', item: 'settings.json', kind: 'skip', reason: S.config.settingsUnreadable, warnings, steps: [] });
    } else {
      const merged = mergeSettings(srcInv.config.settings, current.data, { srcHome, dstHome });
      if (current.data !== null && deepEqual(merged, current.data)) {
        actions.push(upToDate('settings.json', 'settings.json', warnings));
      } else {
        const keys = Object.keys(merged).filter((k) => current.data === null || !deepEqual(merged[k], current.data[k]));
        const text = `${JSON.stringify(merged, null, 2)}\n`;
        JSON.parse(text); // must be valid JSON before it can be written
        actions.push({
          group: 'settings.json',
          item: 'settings.json',
          kind: current.data === null ? 'add' : 'update',
          detail: S.config.mergeSettings(keys.sort()),
          warnings,
          steps: [{ type: 'settings', file: dstFile, text }],
        });
      }
    }
  }

  // Scripts referenced by hooks and statusLine (already limited to files under the source HOME).
  if (groups.has('hooks')) {
    for (const tilde of [...srcInv.config.hookScripts].sort()) {
      const from = expandTilde(tilde, srcHome);
      const to = translateHome(from, srcHome, dstHome);
      const step = await rsyncStep(src, from, `${path.posix.dirname(to)}/`, ['--checksum'], true);
      const kind = kindOf(step);
      actions.push(kind === null ? { ...upToDate('hooks', tilde) } : { group: 'hooks', item: tilde, kind, detail: `${S.config.copyScript}: ${stepDetail([step])}`, warnings: [], steps: [step] });
    }
  }

  // agents/, commands/, output-styles/: rsync merge without --delete.
  for (const group of DIR_GROUPS) {
    if (!groups.has(group) || !srcInv.config.files.some((f) => f.path.startsWith(`~/.claude/${group}/`))) continue;
    const step = await rsyncStep(src, `${srcHome}/.claude/${group}/`, `${dstHome}/.claude/${group}/`, ['--checksum'], true);
    const kind = kindOf(step);
    actions.push(kind === null ? upToDate(group, group) : { group, item: group, kind, detail: `${S.config.copyDir}: ${stepDetail([step])}`, warnings: [], steps: [step] });
  }

  // User-scope MCP servers, already redacted at the source.
  if (groups.has('mcp')) {
    for (const name of Object.keys(srcInv.mcpServers).sort()) {
      const { _redacted, ...definition } = srcInv.mcpServers[name]!;
      const redacted = Array.isArray(_redacted) ? _redacted.filter((x): x is string => typeof x === 'string') : [];
      const base = { group: 'mcp' as const, item: S.status.mcpLabel(name), warnings: [] as string[] };
      if (input.claudeBin === null) {
        actions.push({ ...base, kind: 'skip', reason: S.config.mcpNoClaude, steps: [] });
      } else if (!(name in dstInv.mcpServers)) {
        actions.push({ ...base, kind: 'add', detail: S.config.mcpAdd(redacted.length), steps: [{ type: 'mcp', name, definition, redacted, replace: null }] });
      } else if (!input.force) {
        actions.push({ ...base, kind: 'skip', reason: S.config.mcpExists, steps: [] });
      } else {
        // The real definition (with its secrets) is only read here, to back it up before replacing it.
        const claudeJson = readJsonObject(`${dstHome}/.claude.json`);
        const existing = claudeJson.ok ? (claudeJson.data?.mcpServers as Record<string, unknown> | undefined)?.[name] : undefined;
        if (existing === undefined) {
          actions.push({ ...base, kind: 'skip', reason: S.config.mcpUnreadable, steps: [] });
        } else {
          actions.push({
            ...base,
            kind: 'update',
            detail: S.config.mcpReplace,
            steps: [{ type: 'mcp', name, definition, redacted, replace: { existing: JSON.stringify(existing, null, 2) } }],
          });
        }
      }
    }
  }

  const plan = { actions };
  assertNoDeletions(plan);
  return plan;
}

// -------------------------------------------------------------- execution

function writeSettings(session: BackupSession, file: string, text: string): void {
  JSON.parse(text);
  mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  if (existsSync(file)) {
    mode = statSync(file).mode & 0o777;
    session.backupPath(file);
  }
  const tmp = `${file}.claude-transfer-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode });
  renameSync(tmp, file); // atomic
}

function failureText(result: { stdout: string; stderr: string; exitCode: number }): string {
  return lastLine(result.stderr) || lastLine(result.stdout) || `exit ${result.exitCode}`;
}

async function runMcp(cli: ClaudeCli | null, session: BackupSession, dstHome: string, step: Extract<ConfigStep, { type: 'mcp' }>): Promise<void> {
  if (cli === null) throw new Error(S.config.mcpNoClaude);
  if (step.replace !== null) {
    session.saveText(`${dstHome}/.claude.json.mcp-${step.name.replace(/[^\w.-]/g, '_')}.json`, `${step.replace.existing}\n`);
    const removed = await cli.mcpRemove(step.name);
    if (removed.exitCode !== 0) throw new Error(failureText(removed));
  }
  const added = await cli.mcpAddJson(step.name, step.definition);
  if (added.exitCode === 0) return;
  if (step.replace !== null) await cli.mcpAddJson(step.name, JSON.parse(step.replace.existing)); // put the old one back
  throw new Error(failureText(added));
}

export interface ConfigResult {
  applied: string[];
  failed: { item: string; detail: string }[];
  /** MCP servers added with emptied fields the person has to fill in. */
  pendingSecrets: { name: string; fields: string[] }[];
  /** Partial copies (unreadable or vanished files) that did not stop the item. */
  warnings: { item: string; text: string }[];
}

export async function executeConfigPlan(
  src: Transport,
  plan: ConfigPlan,
  session: BackupSession,
  deps: { cli: ClaudeCli | null; dstHome: string },
  options: { force?: boolean } = {},
): Promise<ConfigResult> {
  assertNoDeletions(plan);
  const result: ConfigResult = { applied: [], failed: [], pendingSecrets: [], warnings: [] };
  for (const action of runnableActions(plan, options)) {
    try {
      for (const step of action.steps) {
        if (step.type === 'rsync') for (const text of await runRsyncStep(src, session, step)) result.warnings.push({ item: action.item, text });
        else if (step.type === 'settings') writeSettings(session, step.file, step.text);
        else {
          await runMcp(deps.cli, session, deps.dstHome, step);
          if (step.redacted.length > 0) result.pendingSecrets.push({ name: step.name, fields: step.redacted });
        }
      }
      result.applied.push(action.item);
    } catch (error) {
      result.failed.push({ item: action.item, detail: failureDetail(error) });
    }
  }
  return result;
}

// ------------------------------------------------------------------ entry

const DIFF_LINES_SHOWN = 40;

function openInPager(text: string): void {
  const pager = process.env.PAGER?.trim() || 'less';
  spawnSync('sh', ['-c', pager], { input: text, stdio: ['pipe', 'inherit', 'inherit'] });
}

function chooseGroups(ctx: SyncContext): ConfigGroup[] | null {
  if (ctx.options.only === null) return null;
  const wanted = ctx.options.only.map((name) => CONFIG_GROUPS.find((g) => g.toLowerCase() === name.toLowerCase()));
  const unknown = ctx.options.only.filter((_, i) => wanted[i] === undefined);
  if (unknown.length > 0) throw new FerryError(S.plan.unknownItems(unknown), { hint: S.config.onlyHint(CONFIG_GROUPS) });
  return wanted as ConfigGroup[];
}

export async function runSyncConfig(ctx: SyncContext, override?: SyncOverrides): Promise<number> {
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
      spin?.error(S.transport.stepFailed);
      throw error;
    }

    const only = chooseGroups(ctx);
    const claudeBin = override?.claudeBin !== undefined ? override.claudeBin : await resolveClaudeBin(ctx.home);
    spin?.message(S.sync.planning);
    let plan = await buildConfigPlan({
      src,
      srcInv,
      dstInv,
      groups: new Set(only ?? CONFIG_GROUPS),
      claudeBin,
      force: ctx.options.force,
    });
    spin?.stop(S.sync.planning);

    if (ctx.interactive && only === null && plan.actions.length > 0) {
      const present = CONFIG_GROUPS.filter((g) => plan.actions.some((a) => a.group === g));
      const pending = (g: ConfigGroup) => runnableActions({ actions: plan.actions.filter((a) => a.group === g) }, { force: ctx.options.force }).length;
      const answer = await p.multiselect({
        message: S.config.selectPrompt,
        options: present.map((g) => ({ value: g, label: S.config.groupLabel(S.config.groups[g], pending(g)) })),
        initialValues: present.filter((g) => pending(g) > 0),
        required: false,
      });
      if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
      const chosen = new Set(answer as ConfigGroup[]);
      if (chosen.size === 0) {
        ctx.stdout(`${S.plan.noneSelected}\n`);
        return ExitCode.ok;
      }
      plan = { actions: plan.actions.filter((a) => chosen.has(a.group)) };
    }

    if (plan.actions.length === 0) {
      ctx.stdout(`${S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    }
    ctx.stdout(`${renderPlan(plan, ctx.theme)}\n`);
    const diffs = plan.actions.filter((a) => a.diff !== undefined);
    for (const action of diffs) {
      const lines = action.diff!.trimEnd().split('\n');
      ctx.stdout(`\n${S.config.diffHeader(action.item)}\n${lines.slice(0, DIFF_LINES_SHOWN).join('\n')}\n`);
      if (lines.length > DIFF_LINES_SHOWN) ctx.stdout(`${S.config.diffTruncated(lines.length - DIFF_LINES_SHOWN)}\n`);
    }
    if (ctx.options.dryRun) {
      ctx.stdout(`${S.plan.dryRun}\n`);
      return ExitCode.ok;
    }
    const runnable = runnableActions(plan, { force: ctx.options.force });
    if (runnable.length === 0) {
      ctx.stdout(`${nothingRunnableMessage(plan, { force: ctx.options.force })}\n`);
      return ExitCode.ok;
    }

    requireConfirmation(ctx);
    if (ctx.interactive) {
      for (const action of diffs.filter((a) => a.diff!.trimEnd().split('\n').length > DIFF_LINES_SHOWN)) {
        const open = await p.confirm({ message: `${S.config.openPager} (${action.item})` });
        if (!p.isCancel(open) && open) openInPager(action.diff!);
      }
      const ok = await p.confirm({ message: S.plan.confirm });
      if (p.isCancel(ok) || !ok) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    }

    await guardClaudeClosed(ctx, override?.lockDeps ?? defaultLockDeps(ctx.home));

    const session = BackupSession.open(ctx.paths, { command: 'sync config', source: alias });
    const cli = claudeBin === null ? null : new ClaudeCli({ bin: claudeBin, home: ctx.home });
    const result = await executeConfigPlan(src, plan, session, { cli, dstHome: ctx.home }, { force: ctx.options.force });
    const manifest = session.close(ctx.config.backups.retention);

    const counts = countPlan(plan);
    ctx.stdout(`${S.sync.summary(result.applied.length, counts.skip)}\n`);
    ctx.stdout(`${manifest.files.length > 0 ? S.sync.backupAt(session.dir) : S.sync.backupEmpty(session.dir)}\n`);
    for (const action of plan.actions) {
      for (const warning of action.warnings) ctx.stdout(`! ${action.item}: ${warning}\n`);
    }
    if (result.pendingSecrets.length > 0) {
      ctx.stdout(`\n${S.config.fillInTitle}\n`);
      for (const pending of result.pendingSecrets) ctx.stdout(`${S.config.fillIn(pending.name, pending.fields)}\n`);
      ctx.stdout(`${S.config.fillInHow}\n`);
    }
    for (const warning of result.warnings) ctx.stdout(`! ${warning.item}: ${warning.text}\n`);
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
