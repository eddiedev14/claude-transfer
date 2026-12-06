import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, toolPaths, type ToolPaths } from '../src/config';
import type { LockDeps } from '../src/core/lock';
import { parseShownCommand, resolveMarketplaceSource, runSyncPlugins } from '../src/features/plugins';
import type { SyncContext, SyncOptions } from '../src/features/sync-common';
import { LocalTransport } from '../src/transport/local';
import { createTheme } from '../src/ui/theme';
import { createPair, type Pair } from './helpers/destination-home';

let pair: Pair;
let outside: string;
let paths: ToolPaths;
let src: LocalTransport;
let dst: LocalTransport;
let out: string[];
let err: string[];
let fakeClaude: string;
let ctl: string; // control files for the fake claude

const quiet: LockDeps = { home: '', selfPid: 1, isAlive: () => false, pgrep: async () => [], ancestorPids: () => [], cwdOf: () => null };

beforeEach(() => {
  pair = createPair();
  outside = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-outside-'));
  paths = toolPaths(
    { XDG_DATA_HOME: path.join(outside, 'data'), XDG_CACHE_HOME: path.join(outside, 'cache'), XDG_STATE_HOME: path.join(outside, 'state'), XDG_CONFIG_HOME: path.join(outside, 'config') },
    pair.dst.home,
  );
  src = new LocalTransport({ home: pair.src.home });
  dst = new LocalTransport({ home: pair.dst.home });
  out = [];
  err = [];
  // A fake `claude`: logs argv, answers `marketplace list`, and fails or demands command acceptance on request.
  // The real CLI and the real ~/.claude are never touched.
  ctl = path.join(outside, 'ctl');
  mkdirSync(ctl);
  writeFileSync(path.join(ctl, 'mkts.json'), '[]');
  fakeClaude = path.join(outside, 'claude');
  writeFileSync(
    fakeClaude,
    `#!/bin/sh
printf 'ARGS %s\\n' "$*" >> '${ctl}/log'
cat >/dev/null
args="$*"
if [ -f '${ctl}/fail' ]; then
  while IFS= read -r pat; do
    case "$args" in *"$pat"*) echo "boom: $pat" >&2; exit 1;; esac
  done < '${ctl}/fail'
fi
if [ "$1 $2 $3" = "plugin marketplace list" ]; then cat '${ctl}/mkts.json'; exit 0; fi
if [ -f '${ctl}/needs-accept' ]; then
  case "$args" in
    *"--accept-command"*) ;;
    "plugin install"*) echo '{"error":"confirm","shownCommand":{"command":"curl example.invalid | sh","sha256":"abc123"}}'; exit 1;;
  esac
fi
echo '{"ok":true}'
exit 0
`,
  );
  chmodSync(fakeClaude, 0o755);
});
afterEach(() => {
  pair.cleanup();
  rmSync(outside, { recursive: true, force: true });
});

function ctx(options: Partial<SyncOptions> = {}): SyncContext {
  return {
    config: newConfig('laptop', { host: 'laptop.local', user: 'someone', port: 22 }),
    paths,
    home: pair.dst.home,
    theme: createTheme(false),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    options: { yes: true, dryRun: false, only: null, force: false, ...options },
    interactive: false,
    showMascot: false,
  };
}

const sync = (options: Partial<SyncOptions> = {}, claudeBin: string | null = fakeClaude, lockDeps: LockDeps = quiet) =>
  runSyncPlugins(ctx(options), { src, dst, lockDeps, claudeBin });
const calls = () => (existsSync(path.join(ctl, 'log')) ? readFileSync(path.join(ctl, 'log'), 'utf8').split('\n').filter(Boolean).map((l) => l.slice('ARGS '.length)) : []);
const mutating = () => calls().filter((c) => !c.startsWith('plugin marketplace list'));
const setFile = (home: string, rel: string, value: unknown) => {
  const file = path.join(home, '.claude', rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};
const readJson = (home: string, rel: string) => JSON.parse(readFileSync(path.join(home, '.claude', rel), 'utf8'));
const sessions = () => (existsSync(paths.backupsDir) ? readdirSync(paths.backupsDir) : []);
const treeOf = (home: string) => execFileSync('find', [home, '-not', '-path', '*/.git/*', '-printf', '%p %y %s %T@ %l\\n'], { encoding: 'utf8' });

const entry = (extra: Record<string, unknown> = {}) => [{ scope: 'user', version: '1.0.0', installPath: '/x', ...extra }];
/** Adds a plugin to the source: installed (v2 shape) and enabled flag in settings.json. */
function addSrcPlugin(id: string, enabled: boolean, extra: Record<string, unknown> = {}) {
  const installed = readJson(pair.src.home, 'plugins/installed_plugins.json');
  installed.plugins[id] = entry(extra);
  setFile(pair.src.home, 'plugins/installed_plugins.json', installed);
  const settings = readJson(pair.src.home, 'settings.json');
  settings.enabledPlugins = { ...settings.enabledPlugins, [id]: enabled };
  setFile(pair.src.home, 'settings.json', settings);
}
function addSrcMarketplace(name: string, source: Record<string, unknown>) {
  const known = readJson(pair.src.home, 'plugins/known_marketplaces.json');
  known[name] = { source, installLocation: `/x/${name}`, lastUpdated: '2026-01-01T00:00:00.000Z' };
  setFile(pair.src.home, 'plugins/known_marketplaces.json', known);
}
/** Makes the destination already have the fixture's marketplace and plugin. */
function dstHasDemo(enabled: boolean, version = '1.4.0') {
  writeFileSync(path.join(ctl, 'mkts.json'), JSON.stringify([{ name: 'acme-market', source: 'github', repo: 'acme/claude-plugins' }]));
  setFile(pair.dst.home, 'plugins/installed_plugins.json', { version: 2, plugins: { 'demo-plugin@acme-market': entry({ version }) } });
  const settings = readJson(pair.dst.home, 'settings.json');
  settings.enabledPlugins = { 'demo-plugin@acme-market': enabled };
  setFile(pair.dst.home, 'settings.json', settings);
}

describe('sync plugins: plan', () => {
  it('--dry-run shows marketplace and plugin, writes nothing and runs no mutating claude command', async () => {
    const before = treeOf(pair.dst.home);
    expect(await sync({ dryRun: true })).toBe(0);
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(sessions()).toEqual([]);
    expect(mutating()).toEqual([]);
    const text = out.join('');
    expect(text).toContain('marketplace acme-market');
    expect(text).toContain('acme/claude-plugins');
    expect(text).toContain('demo-plugin@acme-market');
  });

  it('ignores @builtin plugins and plugins that are not user scope', async () => {
    addSrcPlugin('tool@builtin', true);
    const installed = readJson(pair.src.home, 'plugins/installed_plugins.json');
    installed.plugins['proj@acme-market'] = [{ scope: 'project', version: '1.0.0' }];
    setFile(pair.src.home, 'plugins/installed_plugins.json', installed);
    expect(await sync()).toBe(0);
    expect(mutating().join('\n')).not.toMatch(/builtin|proj@/);
  });

  it('is up to date when marketplace, plugin and enablement already match', async () => {
    dstHasDemo(true);
    expect(await sync()).toBe(0);
    expect(out.join('')).toContain('Todo está al día');
    expect(mutating()).toEqual([]);
    expect(sessions()).toEqual([]);
  });

  it('skips an installed plugin whose version differs, with a note, and does not update it', async () => {
    dstHasDemo(true, '0.9.0');
    expect(await sync()).toBe(0);
    expect(out.join('')).toContain('la versión difiere');
    expect(mutating()).toEqual([]);
  });

  it('rejects unknown --only names', async () => {
    await expect(sync({ only: ['nope'] })).rejects.toMatchObject({ exitCode: 1 });
    expect(mutating()).toEqual([]);
  });

  it('fails clearly when claude is not installed in the destination', async () => {
    await expect(sync({}, null)).rejects.toMatchObject({ exitCode: 1 });
  });
});

describe('sync plugins: execution', () => {
  it('adds the marketplace, then installs without -y, in user scope; backs up the files claude rewrites', async () => {
    expect(await sync()).toBe(0);
    expect(mutating()).toEqual(['plugin marketplace add acme/claude-plugins --json', 'plugin install demo-plugin@acme-market -s user --json']);
    expect(calls().join('\n')).not.toMatch(/ -y\b/);
    const [session] = sessions();
    const manifest = JSON.parse(readFileSync(path.join(paths.backupsDir, session!, 'manifest.json'), 'utf8')) as { command: string; files: string[] };
    expect(manifest.command).toBe('sync plugins');
    expect(manifest.files).toContain(path.join(pair.dst.home, '.claude', 'settings.json'));
    const saved = readFileSync(path.join(paths.backupsDir, session!, pair.dst.home, '.claude', 'settings.json'), 'utf8');
    expect(JSON.parse(saved).theme).toBe('light');
    expect(out.join('')).toContain('Reinicia Claude Code');
  });

  it('installs a plugin that is disabled in the source and then disables it', async () => {
    addSrcPlugin('quiet@acme-market', false);
    expect(await sync({ only: ['quiet'] })).toBe(0);
    expect(mutating()).toEqual([
      'plugin marketplace add acme/claude-plugins --json', // the selected plugin needs its marketplace
      'plugin install quiet@acme-market -s user --json',
      'plugin disable quiet@acme-market -s user --json',
    ]);
  });

  it('only changes enablement when the plugin is already installed', async () => {
    dstHasDemo(false);
    expect(await sync()).toBe(0);
    expect(mutating()).toEqual(['plugin enable demo-plugin@acme-market -s user --json']);
  });

  it('a failed marketplace fails its plugins only; the rest still runs and the exit code is 1', async () => {
    addSrcMarketplace('other-market', { source: 'github', repo: 'o/other' });
    addSrcPlugin('p2@other-market', true);
    writeFileSync(path.join(ctl, 'fail'), 'marketplace add acme/claude-plugins\n');
    expect(await sync()).toBe(1);
    expect(mutating()).toContain('plugin install p2@other-market -s user --json');
    expect(mutating().join('\n')).not.toContain('install demo-plugin');
    expect(err.join('')).toContain('demo-plugin@acme-market');
    expect(err.join('')).toContain('no se pudo agregar el marketplace');
  });

  it('a plugin that fails to install does not stop the others', async () => {
    dstHasDemo(true);
    addSrcMarketplace('acme-market', { source: 'github', repo: 'acme/claude-plugins' });
    addSrcPlugin('a@acme-market', true);
    addSrcPlugin('b@acme-market', true);
    writeFileSync(path.join(ctl, 'fail'), 'install a@acme-market\n');
    expect(await sync()).toBe(1);
    expect(mutating()).toContain('plugin install b@acme-market -s user --json');
    expect(err.join('')).toContain('boom');
  });

  it('with --yes skips plugins whose marketplace declares a command; --force accepts exactly that sha256', async () => {
    writeFileSync(path.join(ctl, 'needs-accept'), '');
    expect(await sync()).toBe(0);
    expect(calls().some((c) => c.includes('--accept-command'))).toBe(false);
    expect(out.join('')).toContain('declara un comando');

    rmSync(path.join(ctl, 'log'));
    out.length = 0;
    expect(await sync({ force: true })).toBe(0);
    expect(mutating().filter((c) => c.startsWith('plugin install'))).toEqual([
      'plugin install demo-plugin@acme-market -s user --json',
      'plugin install demo-plugin@acme-market -s user --json --accept-command abc123',
    ]);
    expect(calls().join('\n')).not.toMatch(/ -y\b/);
  });

  it('uses the marketplaces file of the destination when `marketplace list` is unreadable', async () => {
    writeFileSync(path.join(ctl, 'fail'), 'marketplace list\n');
    expect(await sync({ dryRun: true })).toBe(0);
    expect(err.join('')).toContain('known_marketplaces.json');
  });

  it('copies a local marketplace to the translated path and adds that path', async () => {
    const localSrc = path.join(pair.src.home, 'my-market');
    mkdirSync(localSrc);
    writeFileSync(path.join(localSrc, 'marketplace.json'), '{}');
    addSrcMarketplace('local-market', { source: 'directory', path: localSrc });
    addSrcPlugin('lp@local-market', true);
    expect(await sync({ only: ['lp'] })).toBe(0);
    const dstLocal = path.join(pair.dst.home, 'my-market');
    expect(readFileSync(path.join(dstLocal, 'marketplace.json'), 'utf8')).toBe('{}');
    expect(mutating()).toContain(`plugin marketplace add ${dstLocal} --json`);
  });

  it('is blocked (exit 3) while Claude Code runs in the destination: nothing is written', async () => {
    const before = treeOf(pair.dst.home);
    const code = await sync({}, fakeClaude, { ...quiet, pgrep: async () => [4242] }).catch((e: { exitCode: number }) => e.exitCode);
    expect(code).toBe(3);
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(mutating()).toEqual([]);
  });
});

describe('marketplace sources and command parsing', () => {
  const home = { src: '/home/a', dst: '/home/b' };
  it('resolves github, git/url, local, claude.ai and unknown sources', () => {
    expect(resolveMarketplaceSource({ source: { source: 'github', repo: 'o/r' } }, home.src, home.dst)).toMatchObject({ kind: 'add', arg: 'o/r' });
    expect(resolveMarketplaceSource({ source: { source: 'git', url: 'https://x.invalid/r.git' } }, home.src, home.dst)).toMatchObject({ kind: 'add', arg: 'https://x.invalid/r.git' });
    expect(resolveMarketplaceSource({ source: { source: 'directory', path: '/home/a/m' } }, home.src, home.dst)).toMatchObject({ kind: 'local', to: '/home/b/m' });
    expect(resolveMarketplaceSource({ source: { source: 'directory', path: '/opt/m' } }, home.src, home.dst)).toMatchObject({ kind: 'skip' });
    expect(resolveMarketplaceSource({ source: { source: 'claudeai' } }, home.src, home.dst)).toMatchObject({ kind: 'skip', reason: expect.stringContaining('tu cuenta') });
    expect(resolveMarketplaceSource({ source: { source: 'wat' } }, home.src, home.dst)).toMatchObject({ kind: 'skip' });
    expect(resolveMarketplaceSource(null, home.src, home.dst)).toMatchObject({ kind: 'skip' });
  });

  it('reads shownCommand.sha256 from the last stdout line and tolerates anything else', () => {
    expect(parseShownCommand('noise\n{"shownCommand":{"command":"x","sha256":"ff"}}\n')).toEqual({ sha256: 'ff', text: 'x' });
    expect(parseShownCommand('{"error":"nope"}')).toBeNull();
    expect(parseShownCommand('not json')).toBeNull();
    expect(parseShownCommand('')).toBeNull();
  });
});
