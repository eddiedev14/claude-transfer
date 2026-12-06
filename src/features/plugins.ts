import { mkdirSync } from 'node:fs';
import path from 'node:path';
import * as p from '@clack/prompts';
import { BackupSession } from '../core/backup';
import { ClaudeCli, resolveClaudeBin } from '../core/claude-cli';
import { parseInstalledPlugins } from '../core/diff';
import { runInventory, type Inventory } from '../core/inventory';
import { defaultLockDeps } from '../core/lock';
import { translateHome } from '../core/paths';
import { assertNoDeletions, countPlan, lastLine, nothingRunnableMessage, renderPlan, runnableActions, type PlanAction } from '../core/plan';
import { ExitCode, FerryError } from '../errors';
import type { Transport } from '../transport/types';
import { celebration, renderFerry } from '../ui/ferry';
import { S } from '../ui/strings';
import { guardClaudeClosed, openTransports, requireConfirmation, type SyncContext, type SyncOverrides } from './sync-common';
import { failureDetail, rsyncStep, runRsyncStep, stepDetail, type RsyncStep } from './sync-steps';

export type PluginStep =
  | RsyncStep
  | { type: 'marketplace-add'; name: string; source: string }
  | { type: 'install'; id: string }
  | { type: 'set-enabled'; id: string; enabled: boolean };

export interface PluginAction extends PlanAction<PluginStep> {
  phase: 'marketplace' | 'plugin';
  /** Marketplace name (for a marketplace action) or the plugin's marketplace. */
  marketplace: string;
  /** Plugin id, for plugin actions. */
  pluginId?: string;
}

export interface PluginPlan {
  actions: PluginAction[];
}

export interface PluginPlanInput {
  src: Transport;
  srcInv: Inventory;
  dstInv: Inventory;
  /** Marketplace names configured in the destination (from `claude plugin marketplace list --json`). */
  dstMarketplaces: ReadonlySet<string>;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

const marketplaceOf = (id: string): string => id.slice(id.lastIndexOf('@') + 1);
const nameOf = (id: string): string => id.slice(0, id.lastIndexOf('@'));

type MarketplaceSource =
  | { kind: 'add'; arg: string; detail: string }
  | { kind: 'local'; from: string; to: string; fileMode: boolean }
  | { kind: 'skip'; reason: string };

/**
 * How to add a marketplace in the destination, from its known_marketplaces.json entry.
 * Verified: `{ source: "github", repo }`. The other kinds (git/url/directory/file/claudeai) are
 * read tolerantly from their likely field names; anything else is skipped, never guessed.
 */
export function resolveMarketplaceSource(entry: unknown, srcHome: string, dstHome: string): MarketplaceSource {
  const source = asRecord(asRecord(entry)?.source);
  const kind = typeof source?.source === 'string' ? source.source : null;
  const str = (key: string): string | null => (typeof source?.[key] === 'string' && source[key] !== '' ? (source[key] as string) : null);
  if (kind === 'github') {
    const repo = str('repo');
    return repo === null ? { kind: 'skip', reason: S.plugins.unknownSource } : { kind: 'add', arg: repo, detail: S.plugins.addGithub(repo) };
  }
  if (kind === 'git' || kind === 'url') {
    const url = str('url') ?? str('repo');
    return url === null ? { kind: 'skip', reason: S.plugins.unknownSource } : { kind: 'add', arg: url, detail: S.plugins.addUrl(url) };
  }
  if (kind === 'directory' || kind === 'local' || kind === 'path' || kind === 'file') {
    const from = str('path');
    if (from === null) return { kind: 'skip', reason: S.plugins.unknownSource };
    const to = translateHome(from, srcHome, dstHome);
    if (to === from && !from.startsWith(`${srcHome.replace(/\/+$/, '')}/`) && srcHome !== dstHome) return { kind: 'skip', reason: S.plugins.localOutsideHome };
    if (!from.startsWith(`${srcHome.replace(/\/+$/, '')}/`)) return { kind: 'skip', reason: S.plugins.localOutsideHome };
    return { kind: 'local', from, to, fileMode: kind === 'file' };
  }
  if (kind === 'claudeai') return { kind: 'skip', reason: S.plugins.byAccount };
  return { kind: 'skip', reason: S.plugins.unknownSource };
}

/** Builds the dry-run plan for `sync plugins` (spec §7.3, §6.2). Reads only. */
export async function buildPluginPlan(input: PluginPlanInput): Promise<PluginPlan> {
  const { src, srcInv, dstInv, dstMarketplaces } = input;
  const srcHome = srcInv.home;
  const dstHome = dstInv.home;
  const actions: PluginAction[] = [];

  const srcParsed = parseInstalledPlugins(srcInv.plugins.installed);
  const dstParsed = parseInstalledPlugins(dstInv.plugins.installed);
  const ids = new Set(srcParsed.plugins.keys());
  for (const [id, on] of Object.entries(srcInv.plugins.enabled)) {
    if (id.includes('@') && !id.endsWith('@builtin') && on === true) ids.add(id);
  }

  // 1. Marketplaces that plugins need and the destination lacks.
  const planned = new Map<string, PluginAction>();
  const wanted = [...new Set([...ids].map(marketplaceOf))].sort();
  for (const name of wanted) {
    if (dstMarketplaces.has(name)) continue;
    const base = { phase: 'marketplace' as const, marketplace: name, item: S.plugins.marketplaceItem(name), warnings: [] as string[] };
    const entry = srcInv.plugins.marketplaces[name];
    if (entry === undefined) continue; // reported per plugin below
    const resolved = resolveMarketplaceSource(entry, srcHome, dstHome);
    let action: PluginAction;
    if (resolved.kind === 'skip') action = { ...base, kind: 'skip', reason: resolved.reason, steps: [] };
    else if (resolved.kind === 'add') action = { ...base, kind: 'add', detail: resolved.detail, steps: [{ type: 'marketplace-add', name, source: resolved.arg }] };
    else {
      const toDir = resolved.fileMode ? `${path.posix.dirname(resolved.to)}/` : `${resolved.to}/`;
      const copy = await rsyncStep(src, resolved.fileMode ? resolved.from : `${resolved.from}/`, toDir, ['--checksum'], true);
      action = {
        ...base,
        kind: 'add',
        detail: `${S.plugins.addLocal(resolved.to)}: ${stepDetail([copy])}`,
        steps: [copy, { type: 'marketplace-add', name, source: resolved.to }],
      };
    }
    planned.set(name, action);
    actions.push(action);
  }

  // 2 and 3. Missing plugins, then enablement.
  for (const id of [...ids].sort()) {
    const mkt = marketplaceOf(id);
    const base = { phase: 'plugin' as const, marketplace: mkt, pluginId: id, item: id, warnings: [] as string[] };
    const srcEnabled = srcInv.plugins.enabled[id] === true;
    const dstEnabled = dstInv.plugins.enabled[id] === true;
    const dstEntry = dstParsed.plugins.get(id);

    if (dstEntry === undefined) {
      const addPlanned = planned.get(mkt);
      let blocked: string | null = null;
      if (!dstMarketplaces.has(mkt)) {
        if (addPlanned === undefined) blocked = S.plugins.marketplaceUnknown(mkt);
        else if (addPlanned.kind === 'skip') blocked = S.plugins.marketplaceNotAvailable(mkt);
      }
      if (blocked !== null) {
        actions.push({ ...base, kind: 'skip', reason: blocked, steps: [] });
        continue;
      }
      const steps: PluginStep[] = [{ type: 'install', id }];
      if (!srcEnabled) steps.push({ type: 'set-enabled', id, enabled: false });
      actions.push({ ...base, kind: 'add', detail: srcEnabled ? S.plugins.install(id) : S.plugins.installDisabled, steps });
      continue;
    }

    const srcVersion = srcParsed.plugins.get(id)?.version ?? null;
    const versionNote =
      srcVersion !== null && dstEntry.version !== null && srcVersion !== dstEntry.version
        ? [S.plugins.versionDiffers(srcVersion, dstEntry.version)]
        : [];
    if (srcEnabled !== dstEnabled) {
      actions.push({
        ...base,
        kind: 'update',
        detail: srcEnabled ? S.plugins.enable : S.plugins.disable,
        warnings: versionNote,
        steps: [{ type: 'set-enabled', id, enabled: srcEnabled }],
      });
    } else if (versionNote.length > 0) {
      actions.push({ ...base, kind: 'skip', reason: versionNote[0]!, upToDate: true, steps: [] });
    }
  }

  const plan = { actions };
  assertNoDeletions(plan);
  return plan;
}

// -------------------------------------------------------------- execution

function failureText(result: { stdout: string; stderr: string; exitCode: number }): string {
  return lastLine(result.stderr) || lastLine(result.stdout) || `exit ${result.exitCode}`;
}

/** The marketplace-declared command a refused `install --json` reports (only `shownCommand.sha256` is verified). */
export function parseShownCommand(stdout: string): { sha256: string; text: string } | null {
  const line = lastLine(stdout);
  if (line === '') return null;
  try {
    const shown = asRecord(asRecord(JSON.parse(line))?.shownCommand);
    const sha256 = shown?.sha256;
    if (typeof sha256 !== 'string' || sha256 === '') return null;
    const text = ['command', 'text', 'shell'].map((k) => shown?.[k]).find((v): v is string => typeof v === 'string') ?? JSON.stringify(shown);
    return { sha256, text };
  } catch {
    return null;
  }
}

export type CommandDecision = 'accept' | 'skip';

export interface PluginResult {
  applied: string[];
  skipped: { item: string; reason: string }[];
  failed: { item: string; detail: string }[];
  /** Partial copies (unreadable or vanished files) that did not stop the item. */
  warnings: { item: string; text: string }[];
}

export interface ExecuteDeps {
  cli: ClaudeCli;
  /** Decides what to do with a marketplace-declared command. Without it, commands are never accepted. */
  confirmCommand?: (id: string, command: { sha256: string; text: string }) => Promise<CommandDecision>;
}

export async function executePluginPlan(
  src: Transport,
  plan: PluginPlan,
  session: BackupSession,
  deps: ExecuteDeps,
  options: { force?: boolean } = {},
): Promise<PluginResult> {
  assertNoDeletions(plan);
  const result: PluginResult = { applied: [], skipped: [], failed: [], warnings: [] };
  const failedMarketplaces = new Set<string>();
  const ordered = [...runnableActions(plan, options)].sort((a, b) => (a.phase === b.phase ? 0 : a.phase === 'marketplace' ? -1 : 1));

  for (const action of ordered) {
    if (action.phase === 'plugin' && failedMarketplaces.has(action.marketplace)) {
      result.failed.push({ item: action.item, detail: S.plugins.marketplaceFailed(action.marketplace) });
      continue;
    }
    try {
      let skipReason: string | null = null;
      for (const step of action.steps) {
        if (step.type === 'rsync') {
          for (const text of await runRsyncStep(src, session, step)) result.warnings.push({ item: action.item, text });
        } else if (step.type === 'marketplace-add') {
          const r = await deps.cli.marketplaceAdd(step.source);
          if (r.exitCode !== 0) throw new Error(failureText(r));
        } else if (step.type === 'install') {
          skipReason = await installPlugin(deps, step.id);
          if (skipReason !== null) break;
        } else {
          const r = await deps.cli.pluginSetEnabled(step.id, step.enabled);
          if (r.exitCode !== 0) throw new Error(failureText(r));
        }
      }
      if (skipReason !== null) result.skipped.push({ item: action.item, reason: skipReason });
      else result.applied.push(action.item);
    } catch (error) {
      if (action.phase === 'marketplace') failedMarketplaces.add(action.marketplace);
      result.failed.push({ item: action.item, detail: failureDetail(error) });
    }
  }
  return result;
}

/** Installs one plugin. Returns a reason when it was skipped on purpose, null when installed; throws on failure. */
async function installPlugin(deps: ExecuteDeps, id: string): Promise<string | null> {
  const first = await deps.cli.pluginInstall(id);
  if (first.exitCode === 0) return null;
  const shown = parseShownCommand(first.stdout);
  if (shown === null) throw new Error(failureText(first));
  const decision = deps.confirmCommand ? await deps.confirmCommand(id, shown) : 'skip';
  if (decision === 'skip') return deps.confirmCommand ? S.plugins.commandDeclined : S.plugins.commandSkippedYes;
  const second = await deps.cli.pluginInstall(id, shown.sha256);
  if (second.exitCode !== 0) throw new Error(failureText(second) || S.plugins.commandRefused);
  return null;
}

// ------------------------------------------------------------------ entry

/** Files `claude` rewrites when plugins change: saved before the first write (spec §6.3). */
const CLAUDE_OWNED_FILES = ['.claude/settings.json', '.claude/plugins/installed_plugins.json', '.claude/plugins/known_marketplaces.json'];

function chooseActions(ctx: SyncContext, plan: PluginPlan, srcInv: Inventory): PluginPlan {
  if (ctx.options.only === null) return plan;
  const known = new Set<string>();
  for (const id of Object.keys(srcInv.plugins.enabled)) known.add(id).add(nameOf(id)).add(marketplaceOf(id));
  for (const a of plan.actions) known.add(a.item).add(a.marketplace).add(a.pluginId ?? '').add(nameOf(a.pluginId ?? '@'));
  for (const name of Object.keys(srcInv.plugins.marketplaces)) known.add(name);
  const unknown = ctx.options.only.filter((n) => !known.has(n));
  if (unknown.length > 0) throw new FerryError(S.plan.unknownItems(unknown), { hint: S.plan.unknownItemsHint });
  const only = new Set(ctx.options.only);
  const picked = plan.actions.filter(
    (a) => only.has(a.item) || only.has(a.marketplace) || (a.pluginId !== undefined && (only.has(a.pluginId) || only.has(nameOf(a.pluginId)))),
  );
  // A selected plugin needs its marketplace.
  const needed = new Set(picked.filter((a) => a.phase === 'plugin').map((a) => a.marketplace));
  const withDeps = plan.actions.filter((a) => picked.includes(a) || (a.phase === 'marketplace' && needed.has(a.marketplace)));
  return { actions: withDeps };
}

export async function runSyncPlugins(ctx: SyncContext, override?: SyncOverrides): Promise<number> {
  const claudeBin = override?.claudeBin !== undefined ? override.claudeBin : await resolveClaudeBin(ctx.home);
  if (claudeBin === null) throw new FerryError(S.plugins.noClaude, { hint: S.plugins.noClaudeHint });
  const cli = new ClaudeCli({ bin: claudeBin, home: ctx.home });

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
    if (!parseInstalledPlugins(srcInv.plugins.installed).recognized) {
      spin?.error(S.transport.stepFailed);
      throw new FerryError(S.plugins.unrecognized, { hint: S.plugins.unrecognizedHint });
    }

    spin?.message(S.sync.planning);
    let dstMarketplaces = await cli.marketplaceNames();
    if (dstMarketplaces === null) {
      (ctx.interactive ? p.log.warn : (t: string) => ctx.stderr(`! ${t}\n`))(S.plugins.marketplaceListFallback);
      dstMarketplaces = Object.keys(dstInv.plugins.marketplaces);
    }
    let plan = chooseActions(ctx, await buildPluginPlan({ src, srcInv, dstInv, dstMarketplaces: new Set(dstMarketplaces) }), srcInv);
    spin?.stop(S.sync.planning);

    if (ctx.interactive && ctx.options.only === null) {
      const candidates = plan.actions.filter((a) => a.kind !== 'skip');
      if (candidates.length > 0) {
        const answer = await p.multiselect({
          message: S.plugins.selectPrompt,
          options: candidates.map((a) => ({ value: a.item, label: `${a.item} — ${a.detail ?? ''}` })),
          initialValues: candidates.map((a) => a.item),
          required: false,
        });
        if (p.isCancel(answer)) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
        const chosen = new Set(answer as string[]);
        if (chosen.size === 0) {
          ctx.stdout(`${S.plan.noneSelected}\n`);
          return ExitCode.ok;
        }
        const needed = new Set(plan.actions.filter((a) => a.phase === 'plugin' && chosen.has(a.item)).map((a) => a.marketplace));
        plan = { actions: plan.actions.filter((a) => a.kind === 'skip' || chosen.has(a.item) || (a.phase === 'marketplace' && needed.has(a.marketplace))) };
      }
    }

    if (plan.actions.length === 0) {
      ctx.stdout(`${S.plan.nothingToDo}\n`);
      return ExitCode.ok;
    }
    ctx.stdout(`${renderPlan(plan, ctx.theme)}\n`);
    if (ctx.options.dryRun) {
      ctx.stdout(`${S.plan.dryRun}\n`);
      return ExitCode.ok;
    }
    if (runnableActions(plan, { force: ctx.options.force }).length === 0) {
      ctx.stdout(`${nothingRunnableMessage(plan, { force: ctx.options.force })}\n`);
      return ExitCode.ok;
    }

    requireConfirmation(ctx);
    if (ctx.interactive) {
      const ok = await p.confirm({ message: S.plan.confirm });
      if (p.isCancel(ok) || !ok) throw new FerryError(S.errors.cancelled, { exitCode: ExitCode.aborted });
    }

    await guardClaudeClosed(ctx, override?.lockDeps ?? defaultLockDeps(ctx.home));

    const session = BackupSession.open(ctx.paths, { command: 'sync plugins', source: alias });
    for (const rel of CLAUDE_OWNED_FILES) session.backupPath(path.join(ctx.home, rel));
    mkdirSync(path.join(ctx.home, '.claude', 'plugins'), { recursive: true });

    // Marketplace-declared commands are shown and confirmed by a person; --yes skips them unless --force.
    const confirmCommand = ctx.interactive
      ? async (id: string, command: { sha256: string; text: string }): Promise<CommandDecision> => {
          p.note(S.plugins.commandShown(command.text, command.sha256), S.plugins.commandTitle(id));
          const ok = await p.confirm({ message: S.plugins.commandAccept(id) });
          return !p.isCancel(ok) && ok ? 'accept' : 'skip';
        }
      : ctx.options.force
        ? async (): Promise<CommandDecision> => 'accept'
        : undefined;
    const result = await executePluginPlan(src, plan, session, { cli, ...(confirmCommand ? { confirmCommand } : {}) }, { force: ctx.options.force });
    const manifest = session.close(ctx.config.backups.retention);

    ctx.stdout(`${S.sync.summary(result.applied.length, countPlan(plan).skip + result.skipped.length)}\n`);
    ctx.stdout(`${manifest.files.length > 0 ? S.sync.backupAt(session.dir) : S.sync.backupEmpty(session.dir)}\n`);
    for (const action of plan.actions) {
      for (const warning of action.warnings) ctx.stdout(`! ${action.item}: ${warning}\n`);
    }
    for (const skipped of result.skipped) ctx.stdout(`! ${skipped.item}: ${skipped.reason}\n`);
    for (const warning of result.warnings) ctx.stdout(`! ${warning.item}: ${warning.text}\n`);
    for (const failure of result.failed) ctx.stderr(`✖ ${S.sync.failedItem(failure.item, failure.detail)}\n`);
    if (result.applied.length > 0) ctx.stdout(`${S.plugins.restart}\n`);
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
