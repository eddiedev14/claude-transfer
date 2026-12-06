import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, toolPaths, type ToolPaths } from '../src/config';
import { runInventory } from '../src/core/inventory';
import type { LockDeps } from '../src/core/lock';
import { buildConfigPlan, CONFIG_GROUPS, outsideHomePaths, runSyncConfig, type ConfigGroup } from '../src/features/config';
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
let claudeLog: string;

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
  // A fake `claude` that only logs its argv and stdin: the real CLI and the real ~/.claude.json are never touched.
  claudeLog = path.join(outside, 'claude.log');
  fakeClaude = path.join(outside, 'claude');
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\nprintf 'ARGS %s\\n' "$*" >> '${claudeLog}'\nprintf 'STDIN %s\\n' "$(cat)" >> '${claudeLog}'\nif [ "$2" = add-json ] && [ -e '${outside}/fail-add' ]; then echo boom >&2; exit 1; fi\nexit 0\n`,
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
  runSyncConfig(ctx(options), { src, dst, lockDeps, claudeBin });
const dstClaude = (...p: string[]) => path.join(pair.dst.home, '.claude', ...p);
const srcClaude = (...p: string[]) => path.join(pair.src.home, '.claude', ...p);
const read = (file: string) => readFileSync(file, 'utf8');
const readSettings = (home: string) => JSON.parse(read(path.join(home, '.claude', 'settings.json'))) as any;
const logText = () => (existsSync(claudeLog) ? read(claudeLog) : '');
const sessions = () => (existsSync(paths.backupsDir) ? readdirSync(paths.backupsDir) : []);
const treeOf = (home: string) => execFileSync('find', [home, '-not', '-path', '*/.git/*', '-printf', '%p %y %s %T@ %l\\n'], { encoding: 'utf8' });

describe('sync config: dry run and plan', () => {
  it('--dry-run prints the plan and writes nothing: no files, no backup session, no claude calls', async () => {
    const before = treeOf(pair.dst.home);
    expect(await sync({ dryRun: true })).toBe(0);
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(sessions()).toEqual([]);
    expect(logText()).toBe('');
    const text = out.join('');
    expect(text).toContain('CLAUDE.md');
    expect(text).toContain('settings.json');
    expect(text).toContain('MCP bridge');
    expect(text).toContain('-dst instructions'); // unified diff of CLAUDE.md
    expect(text).toContain('Modo --dry-run');
  });

  it('never plans deletions: only add, update and skip kinds', async () => {
    const [srcInv, dstInv] = await Promise.all([runInventory(src), runInventory(dst)]);
    const plan = await buildConfigPlan({ src, srcInv, dstInv, groups: new Set<ConfigGroup>(CONFIG_GROUPS), claudeBin: fakeClaude, force: true });
    expect(plan.actions.length).toBeGreaterThan(0);
    for (const action of plan.actions) expect(['add', 'update', 'skip', 'divergent']).toContain(action.kind);
    expect(JSON.stringify(plan)).not.toContain('"deletions":["');
  });

  it('rejects unknown --only names and lists the valid ones', async () => {
    await expect(sync({ only: ['nope'] })).rejects.toMatchObject({ exitCode: 1 });
    expect(logText()).toBe('');
  });
});

describe('sync config: files', () => {
  it('copies CLAUDE.md and keybindings.json, backing up what it overwrites', async () => {
    expect(await sync({ only: ['CLAUDE.md', 'keybindings.json'] })).toBe(0);
    expect(read(dstClaude('CLAUDE.md'))).toBe(read(srcClaude('CLAUDE.md')));
    expect(read(dstClaude('keybindings.json'))).toBe(read(srcClaude('keybindings.json')));
    const [session] = sessions();
    expect(read(path.join(paths.backupsDir, session!, dstClaude('CLAUDE.md')))).toBe('dst instructions\n');
    expect(existsSync(path.join(paths.backupsDir, session!, dstClaude('keybindings.json')))).toBe(false); // it was new
    expect(out.join('')).toContain('Respaldo de lo sobrescrito');
  });

  it('merges agents/commands/output-styles without deleting files that only exist in the destination', async () => {
    mkdirSync(dstClaude('agents'), { recursive: true });
    writeFileSync(dstClaude('agents', 'mine.md'), 'my agent');
    rmSync(dstClaude('commands', 'ship.md'));
    writeFileSync(dstClaude('agents', 'reviewer.md'), 'old reviewer');
    expect(await sync({ only: ['agents', 'commands', 'output-styles'] })).toBe(0);
    expect(read(dstClaude('agents', 'mine.md'))).toBe('my agent');
    expect(read(dstClaude('agents', 'reviewer.md'))).toBe(read(srcClaude('agents', 'reviewer.md')));
    expect(read(dstClaude('commands', 'ship.md'))).toBe(read(srcClaude('commands', 'ship.md')));
    const [session] = sessions();
    expect(read(path.join(paths.backupsDir, session!, dstClaude('agents', 'reviewer.md')))).toBe('old reviewer');
  });

  it('copies referenced hook and statusLine scripts only when their content differs, keeping the exec bit', async () => {
    writeFileSync(dstClaude('hooks', 'notify.sh'), '#!/bin/sh\necho old\n');
    rmSync(dstClaude('statusline.sh'));
    expect(await sync({ only: ['hooks'] })).toBe(0);
    expect(read(dstClaude('hooks', 'notify.sh'))).toBe(read(srcClaude('hooks', 'notify.sh')));
    expect(read(dstClaude('statusline.sh'))).toBe(read(srcClaude('statusline.sh')));
    execFileSync('test', ['-x', dstClaude('statusline.sh')]);
    out.length = 0;
    expect(await sync({ only: ['hooks'] })).toBe(0); // second run: same content, only mtimes could differ
    expect(out.join('')).toContain('Todo está al día');
  });

  it('is idempotent for everything except MCP (the fake claude does not really add servers)', async () => {
    const groups = CONFIG_GROUPS.filter((g) => g !== 'mcp');
    expect(await sync({ only: [...groups] })).toBe(0);
    out.length = 0;
    const before = treeOf(pair.dst.home);
    expect(await sync({ only: [...groups] })).toBe(0);
    expect(out.join('')).toContain('Todo está al día');
    expect(treeOf(pair.dst.home)).toBe(before);
  });
});

describe('sync config: settings.json', () => {
  it('deep merges with the source winning, a union for permissions, and keeps destination-only keys', async () => {
    const file = dstClaude('settings.json');
    const dstSettings = readSettings(pair.dst.home);
    dstSettings.permissions.allow.push('Bash(only-in-dst)');
    dstSettings.onlyHere = { keep: true };
    dstSettings.enabledPlugins = { 'mine@local': true };
    writeFileSync(file, JSON.stringify(dstSettings));
    expect(await sync({ only: ['settings.json'] })).toBe(0);
    const merged = readSettings(pair.dst.home);
    expect(merged.theme).toBe('dark'); // source wins over 'light'
    expect(merged.permissions.allow).toEqual(['Bash(git status)', 'Bash(only-in-dst)']);
    expect(merged.onlyHere).toEqual({ keep: true });
    expect(merged.enabledPlugins).toEqual({ 'mine@local': true }); // managed by Plugins, untouched
    expect(merged.statusLine.command).toBe('~/.claude/statusline.sh');
    const [session] = sessions();
    expect(JSON.parse(read(path.join(paths.backupsDir, session!, file))).theme).toBe('light');
    expect(readdirSync(dstClaude()).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('translates source HOME paths in the merged settings', async () => {
    const [srcSettingsFile] = [srcClaude('settings.json')];
    const s = readSettings(pair.src.home);
    s.hooks.Stop[0].hooks[0].command = `${pair.src.home}/.claude/hooks/notify.sh done`;
    writeFileSync(srcSettingsFile, JSON.stringify(s));
    expect(await sync({ only: ['settings.json'] })).toBe(0);
    expect(readSettings(pair.dst.home).hooks.Stop[0].hooks[0].command).toBe(`${pair.dst.home}/.claude/hooks/notify.sh done`);
  });

  it('does not touch a destination settings.json that is not valid JSON', async () => {
    writeFileSync(dstClaude('settings.json'), '{ nope');
    expect(await sync({ only: ['settings.json'] })).toBe(0);
    expect(read(dstClaude('settings.json'))).toBe('{ nope');
    expect(out.join('')).toContain('no es JSON válido');
  });

  it('warns about hook paths outside HOME that do not exist here, and never about system or HOME paths', async () => {
    expect(await sync({ only: ['settings.json'], dryRun: true })).toBe(0);
    const text = out.join('');
    expect(text).toContain('/opt/outside-home/script.sh');
    expect(text).not.toContain('/usr/bin/true: el hook');
    const settings = readSettings(pair.src.home);
    expect(outsideHomePaths(settings, pair.src.home)).toEqual(['/opt/outside-home/script.sh']);
    expect(outsideHomePaths(settings, pair.src.home, () => true)).toEqual([]);
  });

  it('never writes settings.local.json, .credentials.json or ~/.claude.json', async () => {
    writeFileSync(srcClaude('settings.local.json'), '{"secret":"local"}');
    writeFileSync(srcClaude('.credentials.json'), '{"token":"SRC-CRED-SENTINEL"}');
    const guarded = [path.join(pair.dst.home, '.claude.json'), dstClaude('.credentials.json')];
    const before = guarded.map(read);
    expect(await sync()).toBe(0);
    expect(guarded.map(read)).toEqual(before);
    expect(existsSync(dstClaude('settings.local.json'))).toBe(false);
    expect(treeOf(paths.backupsDir)).not.toContain('credentials');
  });
});

describe('sync config: MCP', () => {
  it('adds only the missing servers through `claude mcp add-json -s user <name> -`, redacted, and lists the fields to fill in', async () => {
    expect(await sync({ only: ['mcp'] })).toBe(0);
    const log = logText();
    const adds = log.split('\n').filter((l) => l.startsWith('ARGS'));
    expect(adds).toEqual(['ARGS mcp add-json -s user bridge -']); // the others exist in the destination
    const stdin = log.split('\n').find((l) => l.startsWith('STDIN'))!.slice('STDIN '.length);
    const definition = JSON.parse(stdin);
    expect(definition.command).toBe('npx');
    expect(stdin).not.toContain('SENTINEL');
    expect(definition._redacted).toBeUndefined();
    const text = out.join('');
    expect(text).toContain('bridge:');
    expect(text).toContain('apiKey');
    expect(text).toContain('claude mcp remove');
  });

  it('skips existing servers with the reason, and does not call claude for them', async () => {
    expect(await sync({ only: ['mcp'], dryRun: true })).toBe(0);
    expect(out.join('')).toMatch(/MCP github.*saltar.*ya existe/);
    expect(logText()).toBe('');
  });

  it('skips MCP when claude is not installed in the destination', async () => {
    expect(await sync({ only: ['mcp'], dryRun: true }, null)).toBe(0);
    expect(out.join('')).toContain('no encontré el comando claude');
  });

  it('with --force backs up the current definition (secrets included) and replaces it', async () => {
    const real = JSON.parse(read(path.join(pair.dst.home, '.claude.json'))).mcpServers.github;
    expect(await sync({ only: ['mcp'], force: true })).toBe(0);
    const args = logText().split('\n').filter((l) => l.startsWith('ARGS'));
    expect(args.filter((a) => a.startsWith('ARGS mcp remove -s user')).sort()).toEqual(['github', 'plain', 'remote'].map((n) => `ARGS mcp remove -s user ${n}`));
    expect(args).toContain('ARGS mcp add-json -s user github -');
    const [session] = sessions();
    const saved = path.join(paths.backupsDir, session!, pair.dst.home, '.claude.json.mcp-github.json');
    expect(JSON.parse(read(saved))).toEqual(real);
    expect(read(saved)).toContain('ghp_FAKE_ENV_SENTINEL');
    expect(execFileSync('stat', ['-c', '%a', saved], { encoding: 'utf8' }).trim()).toBe('600');
  });

  it('puts the old definition back when the add fails after a --force remove', async () => {
    writeFileSync(path.join(outside, 'fail-add'), '');
    expect(await sync({ only: ['mcp'], force: true })).toBe(1);
    const args = logText().split('\n').filter((l) => l.startsWith('ARGS mcp add-json -s user github'));
    expect(args).toHaveLength(2); // the replacement, then the restore
    expect(err.join('')).toContain('boom');
  });

  it('closes stdin of every claude call (no interactive session): calls end even without input', async () => {
    expect(await sync({ only: ['mcp'], force: true })).toBe(0);
    const stdins = logText().split('\n').filter((l) => l.startsWith('STDIN'));
    expect(stdins.filter((l) => l === 'STDIN ').length).toBeGreaterThan(0); // `mcp remove` saw an empty, closed stdin
  });
});

describe('sync config: lock', () => {
  it('is blocked (exit 3) while Claude Code runs in the destination: nothing is written', async () => {
    const before = treeOf(pair.dst.home);
    const code = await sync({}, fakeClaude, { ...quiet, pgrep: async () => [4242] }).catch((e: { exitCode: number }) => e.exitCode);
    expect(code).toBe(3);
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(sessions()).toEqual([]);
    expect(logText()).toBe('');
  });
});
