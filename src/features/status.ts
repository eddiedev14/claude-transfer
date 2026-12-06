import * as p from '@clack/prompts';
import type { Config, ToolPaths } from '../config';
import { resolveSource } from '../config';
import { diffInventories, type RepoDiff, type RepoProbe, type StatusReport } from '../core/diff';
import { isAncestorOrEqual, readRepoFacts } from '../core/git-state';
import { runInventory, type Inventory, type InventoryProject } from '../core/inventory';
import { translateHome } from '../core/paths';
import { findRecord, loadState, type SyncRecord, type SyncState } from '../core/state';
import { LocalTransport } from '../transport/local';
import { SshTransport } from '../transport/ssh';
import type { Transport } from '../transport/types';
import { S } from '../ui/strings';
import { renderTable } from '../ui/table';
import type { Theme } from '../ui/theme';

const PROBE_CONCURRENCY = 4;

export interface StatusResult {
  source: { home: string };
  destination: { home: string };
  report: StatusReport;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index] as T);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Facts about one source project and its counterpart at `dstPath`. The destination is probed on
 * disk, not through its inventory: a repo that exists there but that Claude Code never opened is
 * still "there".
 */
export async function probeRepo(
  src: Transport,
  dst: Transport,
  project: InventoryProject,
  dstPath: string,
  record: SyncRecord | null = null,
): Promise<RepoProbe> {
  const dstFacts = await readRepoFacts(dst, dstPath, { changeHash: true });
  const srcFacts = {
    head: project.git.head,
    dirty: project.git.dirty,
    changeHash: null as string | null,
  };
  let dstIsAncestor: boolean | null = null;
  if (dstFacts !== null) {
    if (srcFacts.head !== null && dstFacts.head !== null && srcFacts.head !== dstFacts.head) {
      dstIsAncestor = await isAncestorOrEqual(src, project.path, dstFacts.head, srcFacts.head);
    } else if (srcFacts.head === dstFacts.head && srcFacts.dirty && dstFacts.dirty) {
      // Includes two repos without commits: the hash then covers only `git status`.
      const full = await readRepoFacts(src, project.path, { changeHash: true });
      srcFacts.changeHash = full?.changeHash ?? null;
    }
  }
  return { src: srcFacts, dst: dstFacts, dstIsAncestor, record };
}

export async function probeRepos(
  src: Transport,
  dst: Transport,
  srcInv: Inventory,
  dstInv: Inventory,
  records?: { source: string; state: SyncState },
): Promise<Map<string, RepoProbe>> {
  const entries = await mapLimit(srcInv.projects, PROBE_CONCURRENCY, async (project): Promise<[string, RepoProbe]> => {
    const dstPath = translateHome(project.path, srcInv.home, dstInv.home);
    const record = records ? findRecord(records.state, { source: records.source, srcPath: project.path, dstPath }) : null;
    return [project.path, await probeRepo(src, dst, project, dstPath, record)];
  });
  return new Map(entries);
}

/** Read-only comparison of the source against this machine (spec §7.1). */
export async function collectStatus(
  src: Transport,
  dst: Transport,
  options: { onStage?: (stage: 'reading' | 'comparing') => void; records?: { source: string; state: SyncState } } = {},
): Promise<StatusResult> {
  options.onStage?.('reading');
  const [srcInv, dstInv] = await Promise.all([runInventory(src), runInventory(dst)]);
  options.onStage?.('comparing');
  const probes = await probeRepos(src, dst, srcInv, dstInv, options.records);
  return {
    source: { home: srcInv.home },
    destination: { home: dstInv.home },
    report: diffInventories(srcInv, dstInv, probes),
  };
}

// ---------------------------------------------------------------- rendering

type Tone = 'good' | 'warn' | 'bad' | 'plain';

interface Row {
  name: string;
  state: string;
  detail: string;
  tone: Tone;
}

function toneStyle(theme: Theme, tone: Tone, text: string): string {
  if (tone === 'good') return theme.green(text);
  if (tone === 'warn') return theme.yellow(text);
  if (tone === 'bad') return theme.red(text);
  return text;
}

function section(theme: Theme, title: string, rows: Row[], equal: number, notes: string[] = []): string {
  const lines = [theme.bold(title)];
  if (rows.length === 0 && equal === 0) lines.push(`  ${theme.dim(S.status.empty)}`);
  else if (rows.length === 0) lines.push(`  ${theme.green(S.status.noChanges)} ${theme.dim(`(${equal})`)}`);
  else {
    lines.push(
      renderTable(
        rows.map((r) => [r.name, r.state, r.detail]),
        {
          style: (row, column, text) => {
            if (column === 1) return toneStyle(theme, rows[row]?.tone ?? 'plain', text);
            return column === 2 ? theme.dim(text) : text;
          },
        },
      ),
    );
    if (equal > 0) lines.push(`  ${theme.dim(S.status.equalCount(equal))}`);
  }
  for (const note of notes) lines.push(`  ${theme.yellow(note)}`);
  return lines.join('\n');
}

function repoDetail(repo: RepoDiff): string {
  const d = S.status.repoDetails;
  const parts: string[] = [];
  if (repo.srcDirty) parts.push(d.uncommitted);
  if (repo.sessions.missing.length > 0) parts.push(d.sessionsMissing(repo.sessions.missing.length));
  if (repo.sessions.outdated.length > 0) parts.push(d.sessionsOutdated(repo.sessions.outdated.length));
  if (repo.sessions.ahead.length > 0) parts.push(d.sessionsAhead(repo.sessions.ahead.length));
  if (repo.memory.missing.length > 0) parts.push(d.memoryMissing(repo.memory.missing.length));
  if (repo.memory.different.length > 0) parts.push(d.memoryDifferent(repo.memory.different.length));
  return parts.join(' · ');
}

/** Human-readable report (spec §7.1): only differences are listed, equal items are counted. */
export function renderStatus(result: StatusResult, alias: string, theme: Theme): string {
  const { report } = result;
  const out: string[] = [theme.bold(S.status.header(alias, result.source.home, result.destination.home)), ''];

  if (report.versions.differ) {
    out.push(theme.yellow(S.status.versionDiffer(report.versions.source ?? '?', report.versions.destination ?? '?')), '');
  }

  const skillRows: Row[] = report.skills
    .filter((s) => s.state !== 'equal')
    .map((s) => ({
      name: s.name,
      state: S.status.skill[s.state],
      detail: '',
      tone: s.state === 'only-dest' ? 'plain' : 'warn',
    }));
  out.push(section(theme, S.status.sections.skills, skillRows, report.skills.filter((s) => s.state === 'equal').length), '');

  const pluginRows: Row[] = [
    ...report.plugins.marketplaces
      .filter((m) => m.state === 'missing')
      .map((m): Row => ({ name: m.name, state: S.status.marketplaceMissing, detail: '', tone: 'warn' })),
    ...report.plugins.items
      .filter((i) => i.state !== 'equal')
      .map((i): Row => {
        const state = S.status.plugin[i.state];
        const text = i.state === 'version' ? S.status.plugin.version(i.srcVersion, i.dstVersion) : i.state === 'enablement' ? S.status.plugin.enablement(i.srcEnabled) : state;
        return { name: i.id, state: text as string, detail: '', tone: 'warn' };
      }),
  ];
  const pluginEqual =
    report.plugins.items.filter((i) => i.state === 'equal').length + report.plugins.marketplaces.filter((m) => m.state === 'present').length;
  out.push(section(theme, S.status.sections.plugins, pluginRows, pluginEqual, report.plugins.recognized ? [] : [S.status.pluginsUnrecognized]), '');

  const configRows: Row[] = [
    ...report.config.files
      .filter((f) => f.state !== 'equal')
      .map((f): Row => ({
        name: f.path,
        state: S.status.file[f.state],
        detail: f.path === '~/.claude/settings.json' && report.config.settingsKeys.length > 0 ? S.status.settingsKeys(report.config.settingsKeys) : '',
        tone: 'warn',
      })),
    ...report.config.mcp
      .filter((m) => m.state === 'missing')
      .map((m): Row => ({ name: S.status.mcpLabel(m.name), state: S.status.mcpMissing, detail: '', tone: 'warn' })),
  ];
  const configEqual = report.config.files.filter((f) => f.state === 'equal').length + report.config.mcp.filter((m) => m.state === 'present').length;
  out.push(section(theme, S.status.sections.config, configRows, configEqual), '');

  const repoRows: Row[] = report.repos
    .filter((r) => r.state !== 'updated' || repoDetail(r) !== '')
    .map((r) => ({
      name: r.name,
      state: S.status.repo[r.state],
      detail: repoDetail(r),
      tone: r.state === 'updated' ? 'good' : r.state === 'divergent' ? 'bad' : 'warn',
    }));
  out.push(section(theme, S.status.sections.repos, repoRows, report.repos.filter((r) => r.state === 'updated' && repoDetail(r) === '').length), '');

  out.push(theme.dim(S.status.footer));
  return `${out.join('\n')}\n`;
}

// -------------------------------------------------------------------- entry

export interface StatusContext {
  config: Config;
  paths: ToolPaths;
  home: string;
  theme: Theme;
  stdout: (text: string) => void;
  json: boolean;
  /** Spinner (interactive terminal, not --json). */
  interactive: boolean;
  sourceAlias?: string | undefined;
}

export function createSourceTransport(config: Config, paths: ToolPaths, sourceAlias?: string): { alias: string; transport: SshTransport } {
  const { alias, source } = resolveSource(config, sourceAlias);
  return { alias, transport: new SshTransport(source, { cacheDir: paths.cacheDir }) };
}

/** JSON form of the report (`status --json`): the same information as the table. */
export function statusToJson(alias: string, result: StatusResult): unknown {
  return { source: { alias, ...result.source }, destination: result.destination, ...result.report };
}

export async function runStatus(ctx: StatusContext, override?: { src: Transport; dst: Transport }): Promise<number> {
  const created = override ? null : createSourceTransport(ctx.config, ctx.paths, ctx.sourceAlias);
  const alias = created?.alias ?? ctx.sourceAlias ?? ctx.config.defaultSource;
  const src: Transport = override?.src ?? created!.transport;
  const dst: Transport = override?.dst ?? new LocalTransport({ home: ctx.home });
  const spin = ctx.interactive ? p.spinner() : null;
  try {
    spin?.start(S.status.connecting(alias));
    let result: StatusResult;
    try {
      result = await collectStatus(src, dst, {
        onStage: (stage) => spin?.message(stage === 'reading' ? S.status.reading : S.status.comparing),
        records: { source: alias, state: loadState(ctx.paths) },
      });
    } catch (error) {
      spin?.error(S.transport.stepFailed);
      throw error;
    }
    spin?.stop(S.status.done);
    if (ctx.json) {
      ctx.stdout(`${JSON.stringify(statusToJson(alias, result), null, 2)}\n`);
      return 0;
    }
    ctx.stdout(renderStatus(result, alias, ctx.theme));
    return 0;
  } finally {
    if (!override) await src.close(); // an injected (shared) connection belongs to the caller
  }
}
