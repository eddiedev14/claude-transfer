import path from 'node:path';
import type { Inventory, InventoryProject } from './inventory';
import type { RepoFacts } from './git-state';
import { translateHome } from './paths';
import { mergeSettings } from './settings-merge';
import type { SyncRecord } from './state';

// ------------------------------------------------------------------ types

export type SkillState = 'new' | 'outdated' | 'equal' | 'only-dest';
export type FileState = 'new' | 'different' | 'equal';
export type RepoState = 'missing' | 'updated' | 'outdated' | 'divergent';
export type PluginState = 'not-installed' | 'version' | 'enablement' | 'equal';

export interface SkillDiff {
  name: string;
  state: SkillState;
  kind: 'dir' | 'symlink' | null;
}

export interface MarketplaceDiff {
  name: string;
  state: 'missing' | 'present';
}

export interface PluginDiff {
  id: string;
  state: PluginState;
  srcVersion: string | null;
  dstVersion: string | null;
  srcEnabled: boolean;
  dstEnabled: boolean;
}

export interface ConfigFileDiff {
  path: string;
  state: FileState;
}

export interface McpDiff {
  name: string;
  state: 'missing' | 'present';
}

export interface RepoDiff {
  name: string;
  srcPath: string;
  /** Default destination: the source path with HOME translated (the user may pick another one in `sync`). */
  dstPath: string;
  state: RepoState;
  branch: string | null;
  srcDirty: boolean;
  sessions: {
    total: number;
    /** Session ids that the destination lacks. */
    missing: string[];
    /** Same id, the source has more lines (it continued the session). */
    outdated: string[];
    /** Same id, the destination has more lines (it continued there). */
    ahead: string[];
  };
  memory: {
    total: number;
    missing: string[];
    /** Hash differs. Only filled when both HOMEs are equal: otherwise path rewriting changes hashes. */
    different: string[];
    /** False when the HOMEs differ, so `different` cannot be told apart from rewritten paths. */
    comparable: boolean;
  };
}

export interface StatusReport {
  versions: { source: string | null; destination: string | null; differ: boolean };
  skills: SkillDiff[];
  plugins: {
    marketplaces: MarketplaceDiff[];
    items: PluginDiff[];
    /** False when installed_plugins.json is non-empty but its shape was not recognized (risk R1). */
    recognized: boolean;
  };
  config: {
    files: ConfigFileDiff[];
    /** Top-level settings.json keys whose value differs (enabledPlugins excluded). */
    settingsKeys: string[];
    mcp: McpDiff[];
  };
  repos: RepoDiff[];
}

/** What is known about one source project and its counterpart in the destination. */
export interface RepoProbe {
  src: RepoFacts | null;
  dst: RepoFacts | null;
  /** The destination HEAD is the source HEAD or one of its ancestors; null when not checked. */
  dstIsAncestor: boolean | null;
  /** Last sync of this (source, source path, destination path) pair, if any (state.json). */
  record?: SyncRecord | null;
}

// ----------------------------------------------------------------- skills

export function diffSkills(src: Inventory, dst: Inventory): SkillDiff[] {
  const dstByName = new Map(dst.skills.map((s) => [s.name, s]));
  const result: SkillDiff[] = src.skills.map((skill) => {
    const other = dstByName.get(skill.name);
    let state: SkillState = 'new';
    if (other) state = other.hash !== null && other.hash === skill.hash ? 'equal' : 'outdated';
    return { name: skill.name, state, kind: skill.kind };
  });
  const srcNames = new Set(src.skills.map((s) => s.name));
  for (const skill of dst.skills) {
    if (!srcNames.has(skill.name)) result.push({ name: skill.name, state: 'only-dest', kind: skill.kind });
  }
  return result.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------- plugins

interface ParsedPlugin {
  version: string | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function pluginFromEntry(entry: unknown): { scope: string | null; version: string | null } {
  const record = asRecord(entry);
  const scope = typeof record?.scope === 'string' ? record.scope : null;
  const version = typeof record?.version === 'string' ? record.version : null;
  return { scope, version };
}

/**
 * Reader of installed_plugins.json. Verified shape (R1, Claude Code 2.1.337):
 * `{ "version": 2, "plugins": { "<name>@<marketplace>": [ { scope, installPath, version, installedAt,
 * lastUpdated, gitCommitSha } ] } }`, one entry per scope. Other shapes are still accepted so a
 * format change degrades to "not recognized" instead of failing.
 * Only user-scope plugins count and `@builtin` ones are ignored (spec §7.3).
 * `recognized` is false when the input has content but no plugin could be read.
 */
export function parseInstalledPlugins(installed: unknown): { plugins: Map<string, ParsedPlugin>; recognized: boolean } {
  const plugins = new Map<string, ParsedPlugin>();
  const add = (id: string, entries: unknown) => {
    if (!id.includes('@') || id.endsWith('@builtin')) return;
    const list = Array.isArray(entries) ? entries : [entries];
    const parsed = list.map(pluginFromEntry).filter((e) => e.scope === null || e.scope === 'user');
    if (parsed.length === 0) return;
    plugins.set(id, { version: parsed[0]!.version });
  };

  const root = asRecord(installed);
  if (installed === null || installed === undefined) return { plugins, recognized: true };
  if (Array.isArray(installed)) {
    for (const entry of installed) {
      const record = asRecord(entry);
      const id = typeof record?.id === 'string' ? record.id : typeof record?.plugin === 'string' ? record.plugin : null;
      if (id !== null) add(id, entry);
    }
    return { plugins, recognized: plugins.size > 0 || installed.length === 0 };
  }
  if (root === null) return { plugins, recognized: false };
  const nested = asRecord(root.plugins);
  const source = nested ?? root;
  for (const [id, entries] of Object.entries(source)) add(id, entries);
  const keys = Object.keys(source).filter((k) => k !== 'version');
  return { plugins, recognized: plugins.size > 0 || keys.length === 0 };
}

export function diffPlugins(src: Inventory, dst: Inventory): StatusReport['plugins'] {
  const marketplaces: MarketplaceDiff[] = Object.keys(src.plugins.marketplaces)
    .sort()
    .map((name) => ({ name, state: name in dst.plugins.marketplaces ? 'present' : 'missing' }));

  const srcParsed = parseInstalledPlugins(src.plugins.installed);
  const dstParsed = parseInstalledPlugins(dst.plugins.installed);
  const ids = new Set(srcParsed.plugins.keys());
  for (const [id, on] of Object.entries(src.plugins.enabled)) {
    if (id.includes('@') && !id.endsWith('@builtin') && on === true) ids.add(id);
  }

  const items: PluginDiff[] = [...ids].sort().map((id) => {
    const s = srcParsed.plugins.get(id);
    const d = dstParsed.plugins.get(id);
    const srcEnabled = src.plugins.enabled[id] === true;
    const dstEnabled = dst.plugins.enabled[id] === true;
    const srcVersion = s?.version ?? null;
    const dstVersion = d?.version ?? null;
    let state: PluginState = 'equal';
    if (!d) state = 'not-installed';
    else if (srcVersion !== null && dstVersion !== null && srcVersion !== dstVersion) state = 'version';
    else if (srcEnabled !== dstEnabled) state = 'enablement';
    return { id, state, srcVersion, dstVersion, srcEnabled, dstEnabled };
  });
  return { marketplaces, items, recognized: srcParsed.recognized && dstParsed.recognized };
}

// ----------------------------------------------------------------- config

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  const ra = asRecord(a);
  const rb = asRecord(b);
  if (ra === null || rb === null) return false;
  const keys = Object.keys(ra);
  return keys.length === Object.keys(rb).length && keys.every((k) => k in rb && deepEqual(ra[k], rb[k]));
}

const SETTINGS_PATH = '~/.claude/settings.json';

/**
 * First-level keys of settings.json that `sync config` would change: the ones whose value
 * after merging (spec §7.4.2) differs from the destination's. enabledPlugins is excluded.
 */
export function diffSettingsKeys(src: Inventory, dst: Inventory): string[] {
  if (src.config.settings === null) return [];
  const dstSettings = dst.config.settings ?? {};
  const merged = mergeSettings(src.config.settings, dstSettings, { srcHome: src.home, dstHome: dst.home });
  return Object.keys(merged)
    .filter((key) => !(key in dstSettings) || !deepEqual(merged[key], dstSettings[key]))
    .sort();
}

export function diffConfig(src: Inventory, dst: Inventory): StatusReport['config'] {
  const settingsKeys = diffSettingsKeys(src, dst);
  const dstFiles = new Map(dst.config.files.map((f) => [f.path, f]));
  const files: ConfigFileDiff[] = src.config.files.map((file) => {
    const other = dstFiles.get(file.path);
    let state: FileState;
    if (!other) state = 'new';
    else if (file.path === SETTINGS_PATH) state = settingsKeys.length === 0 ? 'equal' : 'different';
    else state = other.hash !== null && other.hash === file.hash ? 'equal' : 'different';
    return { path: file.path, state };
  });
  const mcp: McpDiff[] = Object.keys(src.mcpServers)
    .sort()
    .map((name) => ({ name, state: name in dst.mcpServers ? 'present' : 'missing' }));
  return { files, settingsKeys, mcp };
}

// ------------------------------------------------------------------ repos

/**
 * Repo state (spec §7.5.3).
 *
 * With a sync record, the destination is divergent when its HEAD or its uncommitted-changes
 * hash differ from what was recorded after the last copy: somebody worked there. Otherwise
 * it is as we left it and any difference with the source just means "outdated".
 *
 * Without a record, it is divergent when its HEAD is neither the source HEAD nor one of
 * its ancestors, or when it has uncommitted changes the source does not have.
 */
export function classifyRepo(probe: RepoProbe): RepoState {
  const { src, dst, record } = probe;
  if (dst === null) return 'missing';
  if (src === null) return 'divergent'; // the source repo vanished mid-run: do not claim anything

  // Same HEAD includes "both have no commits yet" (null === null): then only the working trees can differ.
  const identical =
    src.head === dst.head && ((!src.dirty && !dst.dirty) || (src.dirty && dst.dirty && src.changeHash !== null && src.changeHash === dst.changeHash));

  if (record) {
    if (identical) return 'updated';
    const touched = dst.head !== record.head || (dst.dirty ? dst.changeHash : null) !== record.changeHash;
    return touched ? 'divergent' : 'outdated';
  }

  if (identical) return 'updated';
  if (src.head === dst.head) return dst.dirty ? 'divergent' : 'outdated';
  // A destination without commits has no history the source could lack: it only has work if it is dirty.
  if (dst.head === null) return dst.dirty ? 'divergent' : 'outdated';
  if (probe.dstIsAncestor !== true || dst.dirty) return 'divergent';
  return 'outdated';
}

function diffSessions(src: InventoryProject, dst: InventoryProject | undefined): RepoDiff['sessions'] {
  const dstById = new Map((dst?.sessions ?? []).map((s) => [s.id, s]));
  const result: RepoDiff['sessions'] = { total: src.sessions.length, missing: [], outdated: [], ahead: [] };
  for (const session of src.sessions) {
    const other = dstById.get(session.id);
    if (!other) result.missing.push(session.id);
    else if (session.lines > other.lines) result.outdated.push(session.id);
    else if (session.lines < other.lines) result.ahead.push(session.id);
  }
  return result;
}

function diffMemory(src: InventoryProject, dst: InventoryProject | undefined, comparable: boolean): RepoDiff['memory'] {
  const dstByName = new Map((dst?.memory ?? []).map((m) => [m.name, m]));
  const result: RepoDiff['memory'] = { total: src.memory.length, missing: [], different: [], comparable };
  for (const file of src.memory) {
    const other = dstByName.get(file.name);
    if (!other) result.missing.push(file.name);
    else if (comparable && (other.hash === null || other.hash !== file.hash)) result.different.push(file.name);
  }
  return result;
}

export function diffRepos(src: Inventory, dst: Inventory, probes: ReadonlyMap<string, RepoProbe>): RepoDiff[] {
  const dstByPath = new Map(dst.projects.map((p) => [p.path, p]));
  return src.projects
    .map((project): RepoDiff => {
      const dstPath = translateHome(project.path, src.home, dst.home);
      const probe = probes.get(project.path) ?? { src: null, dst: null, dstIsAncestor: null };
      const state = classifyRepo(probe);
      const dstProject = dstByPath.get(dstPath);
      return {
        name: path.posix.basename(project.path),
        srcPath: project.path,
        dstPath,
        state,
        branch: project.git.branch,
        srcDirty: project.git.dirty,
        sessions: diffSessions(project, dstProject),
        memory: diffMemory(project, dstProject, src.home === dst.home),
      };
    })
    .sort((a, b) => a.srcPath.localeCompare(b.srcPath));
}

// ------------------------------------------------------------------- main

export function diffInventories(src: Inventory, dst: Inventory, probes: ReadonlyMap<string, RepoProbe>): StatusReport {
  return {
    versions: {
      source: src.claudeVersion,
      destination: dst.claudeVersion,
      differ: src.claudeVersion !== null && dst.claudeVersion !== null && src.claudeVersion !== dst.claudeVersion,
    },
    skills: diffSkills(src, dst),
    plugins: diffPlugins(src, dst),
    config: diffConfig(src, dst),
    repos: diffRepos(src, dst, probes),
  };
}
