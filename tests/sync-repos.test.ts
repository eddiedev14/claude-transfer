import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, toolPaths, type ToolPaths } from '../src/config';
import { encodeProjectDir, translateHome } from '../src/core/paths';
import { runInventory } from '../src/core/inventory';
import type { LockDeps } from '../src/core/lock';
import { assertNoDeletions } from '../src/core/plan';
import { loadState } from '../src/core/state';
import {
  buildRepoPlan,
  compareSessionContent,
  decideStagedFiles,
  parseRepoArg,
  repairWorktrees,
  runSyncRepos,
  validateDestination,
} from '../src/features/repos';
import type { SyncContext, SyncOptions } from '../src/features/sync-common';
import { LocalTransport } from '../src/transport/local';
import type { RsyncOptions } from '../src/transport/types';
import { createTheme } from '../src/ui/theme';
import { createPair, type Pair } from './helpers/destination-home';
import { git, makeGitRepo, sessionLines, writeSession } from './helpers/fixture-home';

let pair: Pair;
let outside: string;
let paths: ToolPaths;
let src: LocalTransport;
let dst: LocalTransport;
let out: string[];
let err: string[];

const quiet: LockDeps = { home: '', selfPid: 1, isAlive: () => false, pgrep: async () => [], ancestorPids: () => [], cwdOf: () => null };
const S1 = 'aaaaaaaa-0000-0000-0000-000000000001';
const S2 = 'aaaaaaaa-0000-0000-0000-000000000002';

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
    options: { yes: true, dryRun: false, only: null, force: false, repo: [], ...options },
    interactive: false,
    showMascot: false,
  };
}

const sync = (options: Partial<SyncOptions> = {}, lockDeps: LockDeps = quiet) => runSyncRepos(ctx(options), { src, dst, lockDeps, claudeBin: null });
const read = (file: string) => readFileSync(file, 'utf8');
const dstProjectDir = (dstPath: string) => path.join(pair.dst.home, '.claude', 'projects', encodeProjectDir(dstPath));
const backups = () => (existsSync(paths.backupsDir) ? readdirSync(paths.backupsDir) : []);
const treeOf = (home: string) => execFileSync('find', [home, '-not', '-path', '*/.git/*', '-printf', '%p %y %s %T@ %l\n'], { encoding: 'utf8' });
const stagingLeft = () => (existsSync(path.join(paths.cacheDir, 'staging')) ? readdirSync(path.join(paths.cacheDir, 'staging')) : []);

describe('compareSessionContent (session merge rules, spec §7.5.5 step 5)', () => {
  const base = ['{"a":1}', '{"a":2}'];
  const text = (lines: string[]) => `${lines.join('\n')}\n`;

  it('add: not in the destination', () => expect(compareSessionContent(text(base), null)).toBe('add'));
  it('identical', () => expect(compareSessionContent(text(base), text(base))).toBe('identical'));
  it('update: the destination is a prefix, so the source continued the session', () => {
    expect(compareSessionContent(text([...base, '{"a":3}']), text(base))).toBe('update');
    expect(compareSessionContent(text(base), '')).toBe('update');
  });
  it('divergent: the destination has lines the source lacks', () => {
    expect(compareSessionContent(text(base), text([...base, '{"mine":1}']))).toBe('divergent');
  });
  it('divergent: both continued differently', () => {
    expect(compareSessionContent(text([...base, '{"a":3}']), text([...base, '{"b":3}']))).toBe('divergent');
  });
  it('divergent: an existing line was changed', () => {
    expect(compareSessionContent(text(base), text(['{"a":1}', '{"a":9}']))).toBe('divergent');
  });
  it('a missing final newline is not a difference', () => {
    expect(compareSessionContent(text(base), base.join('\n'))).toBe('identical');
  });
});

describe('decideStagedFiles', () => {
  let staging: string;
  let target: string;
  const put = (root: string, rel: string, content: string) => {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), content);
  };
  beforeEach(() => {
    staging = path.join(outside, 'staging');
    target = path.join(outside, 'target');
    mkdirSync(staging);
    mkdirSync(target);
  });
  const verdict = () => Object.fromEntries(decideStagedFiles(staging, target).map((f) => [f.rel, f.decision]));

  it('decides per file: sessions by prefix, memory source-wins, dst-only files untouched', () => {
    put(staging, 'new.jsonl', '{"a":1}\n');
    put(staging, 'same.jsonl', '{"a":1}\n');
    put(target, 'same.jsonl', '{"a":1}\n');
    put(staging, 'grown.jsonl', '{"a":1}\n{"a":2}\n');
    put(target, 'grown.jsonl', '{"a":1}\n');
    put(staging, 'fork.jsonl', '{"a":1}\n');
    put(target, 'fork.jsonl', '{"a":1}\n{"mine":1}\n');
    put(staging, 'memory/MEMORY.md', 'src\n');
    put(target, 'memory/MEMORY.md', 'dst\n');
    put(staging, 'memory/nota.md', 'n\n');
    put(target, 'memory/only-dst.md', 'keep\n');
    expect(verdict()).toEqual({
      'new.jsonl': 'add',
      'same.jsonl': 'same',
      'grown.jsonl': 'replace',
      'fork.jsonl': 'divergent',
      'memory/MEMORY.md': 'replace',
      'memory/nota.md': 'add',
    });
  });

  it('files of a diverged session are not overwritten, new ones are added', () => {
    put(staging, 'fork.jsonl', '{"a":1}\n');
    put(target, 'fork.jsonl', '{"a":1}\n{"mine":1}\n');
    put(staging, 'fork/subagents/agent-1.jsonl', 'src\n');
    put(target, 'fork/subagents/agent-1.jsonl', 'dst\n');
    put(staging, 'fork/tool-results/new.txt', 'x\n');
    expect(verdict()).toMatchObject({
      'fork/subagents/agent-1.jsonl': 'divergent',
      'fork/tool-results/new.txt': 'add',
    });
  });
});

describe('parseRepoArg', () => {
  it('splits on the first = followed by / or ~', () => {
    expect(parseRepoArg('/a/b')).toEqual({ srcPath: '/a/b', dstPath: null });
    expect(parseRepoArg('/a/b=/c/d')).toEqual({ srcPath: '/a/b', dstPath: '/c/d' });
    expect(parseRepoArg('/a/x=y/b=~/c')).toEqual({ srcPath: '/a/x=y/b', dstPath: '~/c' });
  });
  it('rejects an empty side', () => {
    expect(() => parseRepoArg('=/c')).toThrow();
    expect(() => parseRepoArg('/a=')).not.toThrow(); // no "=/" separator: the whole text is the path
  });
});

describe('validateDestination (spec §7.5.2)', () => {
  const project = async () => (await runInventory(src)).projects.find((p) => p.path === pair.src.projects.app)!;

  it('accepts a new path under a writable parent, and the same repo', async () => {
    const proj = await project();
    expect(await validateDestination(src, dst, proj, path.join(pair.dst.home, 'new', 'deep', 'app'), new Set())).toBeNull();
    expect(await validateDestination(src, dst, proj, pair.dstPath(pair.src.projects.app), new Set())).toBeNull();
  });

  it('rejects relative paths, taken paths, files, unrelated repos, other content and uncreatable parents', async () => {
    const proj = await project();
    const home = pair.dst.home;
    expect(await validateDestination(src, dst, proj, 'relative/app', new Set())).toMatch(/absoluta/);
    expect(await validateDestination(src, dst, proj, `${home}/x`, new Set([`${home}/x`]))).toMatch(/ya está asignada/);

    writeFileSync(`${home}/afile`, 'x');
    expect(await validateDestination(src, dst, proj, `${home}/afile`, new Set())).toMatch(/archivo/);
    expect(await validateDestination(src, dst, proj, `${home}/afile/child`, new Set())).toMatch(/no puedo crear/);

    makeGitRepo(`${home}/other-repo`);
    git(`${home}/other-repo`, 'commit', '-q', '--amend', '-m', 'different root', '--date', '2001-01-01T00:00:00');
    expect(await validateDestination(src, dst, proj, `${home}/other-repo`, new Set())).toMatch(/otro repo/);

    mkdirSync(`${home}/stuff`);
    writeFileSync(`${home}/stuff/f`, 'x');
    expect(await validateDestination(src, dst, proj, `${home}/stuff`, new Set())).toMatch(/otro contenido/);
    mkdirSync(`${home}/empty`);
    expect(await validateDestination(src, dst, proj, `${home}/empty`, new Set())).toBeNull();
  });
});

describe('sync repos: dry run', () => {
  it('prints the plan and writes nothing: no files, no backup, no state, no staging left', async () => {
    const before = treeOf(pair.dst.home);
    expect(await sync({ dryRun: true, only: ['app', 'dirty-repo'] })).toBe(0);
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(backups()).toEqual([]);
    expect(existsSync(paths.stateFile)).toBe(false);
    expect(stagingLeft()).toEqual([]);
    const text = out.join('');
    expect(text).toContain('app');
    expect(text).toContain('Modo --dry-run');
  });

  it('the plan never contains deletions', async () => {
    const srcInv = await runInventory(src);
    const dstInv = await runInventory(dst);
    const selections = srcInv.projects.map((project) => ({ project, dstPath: translateHome(project.path, srcInv.home, dstInv.home) }));
    const stagingRoot = path.join(outside, 'stg');
    mkdirSync(stagingRoot);
    const plan = await buildRepoPlan({ src, dst, srcInv, dstInv, alias: 'laptop', state: { version: 1, records: [] }, selections, excludes: [], stagingRoot });
    expect(plan.actions.length).toBe(selections.length);
    expect(() => assertNoDeletions(plan)).not.toThrow();
    for (const action of plan.actions) {
      for (const step of action.steps) {
        if (step.type === 'rsync') expect(step.preview.deletions).toEqual([]);
      }
    }
  });
});

describe('sync repos: a repo missing in the destination, relocated', () => {
  const sessionId = 'cccccccc-0000-0000-0000-000000000001';
  let custom: string;

  beforeEach(() => {
    rmSync(pair.dstPath(pair.src.projects.dirty), { recursive: true, force: true });
    custom = path.join(pair.dst.home, 'elsewhere', 'dirty copy');
  });

  it('copies code (with uncommitted work), rewrites sessions and records the state', async () => {
    const code = await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] });
    expect(code).toBe(0);
    expect(read(path.join(custom, 'wip.txt'))).toBe('work in progress\n');
    expect(git(custom, 'rev-parse', 'HEAD')).toBe(git(pair.src.projects.dirty, 'rev-parse', 'HEAD'));

    const file = path.join(dstProjectDir(custom), `${sessionId}.jsonl`);
    const text = read(file);
    expect(text).not.toContain(pair.src.home);
    const first = JSON.parse(text.split('\n')[0]!) as { cwd: string; message: { content: string } };
    expect(first.cwd).toBe(custom);
    expect(first.message.content).toBe(`mira ${custom}/README.md`);
    const snapshot = JSON.parse(text.split('\n')[2]!) as { snapshot: { trackedFileBackups: Record<string, unknown> } };
    expect(Object.keys(snapshot.snapshot.trackedFileBackups)).toEqual([`${custom}/src/index.ts`]);

    const state = loadState(paths);
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({ source: 'laptop', srcPath: pair.src.projects.dirty, dstPath: custom });
    expect(state.records[0]!.changeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(stagingLeft()).toEqual([]);
    expect(backups()).toHaveLength(1);
    expect(out.join('')).toContain('claude --resume');
    expect(out.join('')).toContain('con reubicación');
  });

  it('a second run is a no-op, and a source that moved on is "update", not divergent (record)', async () => {
    // rsync's quick check compares whole-second mtimes and sizes: age the source's .git so a ref
    // rewritten within the same second as the first copy (only possible in a fast test) is still seen.
    execFileSync('find', [path.join(pair.src.projects.dirty, '.git'), '-exec', 'touch', '-d', '2020-01-01', '{}', '+']);
    await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] });
    out.length = 0;
    expect(await sync({ repo: [`${pair.src.projects.dirty}=${custom}`], dryRun: true })).toBe(0);
    expect(out.join('')).toContain('ya está al día');

    writeFileSync(path.join(pair.src.projects.dirty, 'later.txt'), 'x\n');
    git(pair.src.projects.dirty, 'add', '-A');
    git(pair.src.projects.dirty, 'commit', '-q', '-m', 'later');
    out.length = 0;
    expect(await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] })).toBe(0);
    expect(out.join('')).not.toContain('⚠ divergente');
    expect(read(path.join(custom, 'later.txt'))).toBe('x\n');
    expect(git(custom, 'rev-parse', 'HEAD')).toBe(git(pair.src.projects.dirty, 'rev-parse', 'HEAD'));
  });

  it('does not delete what exists only in the destination', async () => {
    mkdirSync(custom, { recursive: true });
    await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] });
    writeFileSync(path.join(custom, 'mine.txt'), 'only here\n');
    writeFileSync(path.join(dstProjectDir(custom), 'only-here.jsonl'), '{"mine":1}\n');
    writeFileSync(path.join(pair.src.projects.dirty, 'src', 'index.ts'), 'export const changed = 1;\n');
    await sync({ repo: [`${pair.src.projects.dirty}=${custom}`], force: true });
    expect(read(path.join(custom, 'mine.txt'))).toBe('only here\n');
    expect(existsSync(path.join(dstProjectDir(custom), 'only-here.jsonl'))).toBe(true);
  });

  it('skips a destination that holds an unrelated repo (reason in the plan, nothing written)', async () => {
    makeGitRepo(custom);
    git(custom, 'commit', '-q', '--amend', '-m', 'other root', '--date', '2001-01-01T00:00:00');
    expect(await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] })).toBe(0);
    expect(out.join('')).toContain('ruta destino no válida');
    expect(existsSync(path.join(custom, 'wip.txt'))).toBe(false);
  });

  it('applies the excludes from the config', async () => {
    mkdirSync(path.join(pair.src.projects.dirty, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(path.join(pair.src.projects.dirty, 'node_modules', 'dep', 'i.js'), 'x');
    await sync({ repo: [`${pair.src.projects.dirty}=${custom}`] });
    expect(existsSync(path.join(custom, 'node_modules'))).toBe(false);
    expect(existsSync(path.join(custom, 'wip.txt'))).toBe(true);
  });
});

describe('sync repos: an existing repo, same relative path, different HOME', () => {
  const app = () => pair.src.projects.app;
  const dstApp = () => pair.dstPath(app());

  it('replaces a session the source continued (with backup), adds memory, keeps the destination-only memory', async () => {
    const dstDir = dstProjectDir(dstApp());
    writeFileSync(path.join(dstDir, 'memory', 'mine.md'), 'only in dst\n');
    expect(await sync({ only: ['app'] })).toBe(0);

    const s2 = read(path.join(dstDir, `${S2}.jsonl`)).trimEnd().split('\n');
    expect(s2).toHaveLength(sessionLines(dstApp(), S2, 4).length);
    expect(s2[0]).toContain(dstApp());
    expect(read(path.join(dstDir, 'memory', 'nota.md'))).toBe(`Vive en ${dstApp()}\n`);
    expect(read(path.join(dstDir, 'memory', 'mine.md'))).toBe('only in dst\n');

    const session = path.join(paths.backupsDir, backups()[0]!);
    const manifest = JSON.parse(read(path.join(session, 'manifest.json'))) as { files: string[]; command: string };
    expect(manifest.command).toBe('sync repos');
    expect(manifest.files).toContain(path.join(dstDir, `${S2}.jsonl`));
    expect(read(path.join(session, dstDir, `${S2}.jsonl`)).trimEnd().split('\n')).toHaveLength(3);
  });

  it('skips a session continued in the destination unless --force (then backs it up)', async () => {
    const file = path.join(dstProjectDir(dstApp()), `${S1}.jsonl`);
    const mine = `${read(file)}${JSON.stringify({ type: 'user', note: 'continued in the tower' })}\n`;
    writeFileSync(file, mine);

    expect(await sync({ only: ['app'] })).toBe(0);
    expect(read(file)).toBe(mine);
    expect(out.join('')).toContain('sesión divergente saltada');

    out.length = 0;
    expect(await sync({ only: ['app'], force: true })).toBe(0);
    expect(read(file)).toBe(`${sessionLines(dstApp(), S1).join('\n')}\n`);
    const saved = path.join(paths.backupsDir, backups().at(-1)!, file);
    expect(read(saved)).toBe(mine);
  });

  it('copies subagents, tool-results and nested memory (rewritten) and nothing else from the project directory', async () => {
    const srcDir = path.join(pair.src.home, '.claude', 'projects', encodeProjectDir(app()));
    const put = (rel: string, text: string) => {
      mkdirSync(path.dirname(path.join(srcDir, rel)), { recursive: true });
      writeFileSync(path.join(srcDir, rel), text);
    };
    put(`${S1}/subagents/agent-a1.jsonl`, `${JSON.stringify({ cwd: app() })}\n`);
    put(`${S1}/subagents/agent-a1.meta.json`, JSON.stringify({ cwd: app() }));
    put(`${S1}/tool-results/out.txt`, `ls ${app()}\n`);
    put('memory/topics/deep.md', `en ${app()}\n`);
    put(`${S1}/unrelated/skip.txt`, 'no\n');
    put('stray.txt', 'no\n');

    expect(await sync({ only: ['app'] })).toBe(0);
    const dstDir = dstProjectDir(dstApp());
    expect(read(path.join(dstDir, S1, 'subagents', 'agent-a1.jsonl'))).toBe(`${JSON.stringify({ cwd: dstApp() })}\n`);
    expect(read(path.join(dstDir, S1, 'subagents', 'agent-a1.meta.json'))).toBe(JSON.stringify({ cwd: dstApp() }));
    expect(read(path.join(dstDir, S1, 'tool-results', 'out.txt'))).toBe(`ls ${dstApp()}\n`);
    expect(read(path.join(dstDir, 'memory', 'topics', 'deep.md'))).toBe(`en ${dstApp()}\n`);
    expect(existsSync(path.join(dstDir, S1, 'unrelated'))).toBe(false);
    expect(existsSync(path.join(dstDir, 'stray.txt'))).toBe(false);
  });

  it('preserves the source mtime of copied sessions (resume orders by mtime)', async () => {
    const srcFile = path.join(pair.src.home, '.claude', 'projects', encodeProjectDir(app()), `${S2}.jsonl`);
    const past = new Date('2025-03-04T05:06:07Z');
    utimesSync(srcFile, past, past);
    await sync({ only: ['app'] });
    expect(statSync(path.join(dstProjectDir(dstApp()), `${S2}.jsonl`)).mtime.getTime()).toBe(past.getTime());
  });
});

describe('sync repos: divergence and safety', () => {
  const spaced = () => pair.src.projects.spaced;

  it('skips a divergent repo (the destination has its own commit), and reports it', async () => {
    const headBefore = git(pair.dstPath(spaced()), 'rev-parse', 'HEAD');
    expect(await sync({ only: ['app con espacios'] })).toBe(0);
    expect(out.join('')).toContain('⚠ divergente');
    expect(git(pair.dstPath(spaced()), 'rev-parse', 'HEAD')).toBe(headBefore);
    expect(existsSync(paths.stateFile)).toBe(false);
  });

  it('--force proceeds on a divergent repo, with backup, and never deletes the destination-only file', async () => {
    const dstRepo = pair.dstPath(spaced());
    // rsync's quick check compares whole-second mtimes: age the destination's .git so a ref edited
    // in the same second as the source's (only possible in a test) is not mistaken for unchanged.
    execFileSync('find', [path.join(dstRepo, '.git'), '-exec', 'touch', '-d', '2020-01-01', '{}', '+']);
    expect(await sync({ only: ['app con espacios'], force: true })).toBe(0);
    expect(git(dstRepo, 'rev-parse', 'HEAD')).toBe(git(spaced(), 'rev-parse', 'HEAD'));
    expect(existsSync(path.join(dstRepo, 'dst-only.txt'))).toBe(true);
    const session = path.join(paths.backupsDir, backups()[0]!);
    expect(existsSync(path.join(session, dstRepo))).toBe(true); // overwritten .git files were saved
  });

  it('blocks all writing while Claude Code is open in the destination (exit 3 semantics)', async () => {
    const busy: LockDeps = { ...quiet, pgrep: async () => [4242], cwdOf: () => '/somewhere' };
    const before = treeOf(pair.dst.home);
    await expect(sync({ only: ['app'] }, busy)).rejects.toMatchObject({ exitCode: 3 });
    expect(treeOf(pair.dst.home)).toBe(before);
    expect(existsSync(paths.stateFile)).toBe(false);
    expect(stagingLeft()).toEqual([]);
  });

  it('unknown --repo or --only names are an error', async () => {
    await expect(sync({ repo: ['/nope/nothing'] })).rejects.toMatchObject({ exitCode: 1 });
    await expect(sync({ only: ['does-not-exist'] })).rejects.toMatchObject({ exitCode: 1 });
  });

  it('warns about env files, an active session and a long encoded name', async () => {
    writeFileSync(path.join(pair.src.projects.dirty, '.env'), 'SECRET=1\n');
    const srcFile = path.join(pair.src.home, '.claude', 'projects', encodeProjectDir(pair.src.projects.dirty), 'cccccccc-0000-0000-0000-000000000001.jsonl');
    utimesSync(srcFile, new Date(), new Date());
    const long = path.join(pair.dst.home, 'x'.repeat(210));
    await sync({ repo: [`${pair.src.projects.dirty}=${long}`], dryRun: true });
    const text = out.join('');
    expect(text).toContain('archivos de entorno con secretos');
    expect(text).toContain('posible sesión activa');
    expect(text).toContain('Claude Code podría truncarlo');
  });

  it('never writes credentials or identity', async () => {
    await sync({ only: ['app'] });
    const all = execFileSync('grep', ['-rl', 'oauthAccount\\|\\.credentials', pair.dst.home, '--exclude-dir=.git'], { encoding: 'utf8' }).trim().split('\n');
    expect(all.filter((f) => f.includes('/.claude/projects/'))).toEqual([]);
  });
});

describe('status uses state.json (spec §7.5.3)', () => {
  it('a destination commit that the last sync recorded is not divergent; a later one is', async () => {
    const { collectStatus } = await import('../src/features/status');
    const spaced = pair.src.projects.spaced;
    const dstRepo = pair.dstPath(spaced);
    const state = (head: string | null) => ({
      version: 1 as const,
      records: [{ source: 'laptop', srcPath: spaced, dstPath: dstRepo, head, changeHash: null, syncedAt: '2026-01-01T00:00:00.000Z', claudeVersion: null }],
    });
    const stateOf = async (head: string | null) =>
      (await collectStatus(src, dst, { records: { source: 'laptop', state: state(head) } })).report.repos.find((r) => r.srcPath === spaced)?.state;

    expect(await stateOf(null)).toBe('divergent'); // record says "clean at an unknown HEAD": the destination moved
    expect(await stateOf(git(dstRepo, 'rev-parse', 'HEAD'))).toBe('outdated');
    expect((await collectStatus(src, dst)).report.repos.find((r) => r.srcPath === spaced)?.state).toBe('divergent');
  });
});

describe('sync repos: a repo without commits', () => {
  let fresh: string;
  const first = async () => runInventory(src).then((inv) => inv.projects.find((p) => p.path === fresh));

  beforeEach(() => {
    fresh = path.join(pair.src.home, 'Repos', 'fresh');
    mkdirSync(fresh, { recursive: true });
    git(fresh, 'init', '-q', '-b', 'main');
    writeFileSync(path.join(fresh, 'index.js'), 'one\n');
    writeSession(pair.src.home, fresh, 'abababab-0000-0000-0000-000000000001', sessionLines(fresh, 'abababab-0000-0000-0000-000000000001'));
  });

  it('the destination of an earlier sync is accepted as the same repo (no history to compare)', async () => {
    const proj = (await first())!;
    expect(proj.git.head).toBeNull();
    const dstFresh = pair.dstPath(fresh);
    mkdirSync(dstFresh, { recursive: true });
    git(dstFresh, 'init', '-q', '-b', 'main');
    expect(await validateDestination(src, dst, proj, dstFresh, new Set())).toBeNull();
  });

  it('syncs again after the first copy: "update", never "ruta destino no válida" or divergent', async () => {
    expect(await sync({ only: ['fresh'] })).toBe(0);
    const dstFresh = pair.dstPath(fresh);
    expect(read(path.join(dstFresh, 'index.js'))).toBe('one\n');

    writeFileSync(path.join(fresh, 'x.js'), 'two\n');
    out.length = 0;
    expect(await sync({ only: ['fresh'] })).toBe(0);
    const text = out.join('');
    expect(text).not.toContain('ruta destino no válida');
    expect(text).not.toContain('⚠ divergente');
    expect(read(path.join(dstFresh, 'x.js'))).toBe('two\n');
  });

  it('the source commits for the first time after the last sync: still an update', async () => {
    await sync({ only: ['fresh'] });
    git(fresh, 'add', '-A');
    git(fresh, 'commit', '-q', '-m', 'first');
    out.length = 0;
    expect(await sync({ only: ['fresh'] })).toBe(0);
    expect(out.join('')).not.toContain('ruta destino no válida');
    expect(out.join('')).not.toContain('⚠ divergente');
    expect(git(pair.dstPath(fresh), 'rev-parse', 'HEAD')).toBe(git(fresh, 'rev-parse', 'HEAD'));
  });

  it('work done in the destination after the sync is still protected (divergent)', async () => {
    await sync({ only: ['fresh'] });
    writeFileSync(path.join(pair.dstPath(fresh), 'mine.js'), 'mine\n');
    writeFileSync(path.join(fresh, 'x.js'), 'two\n');
    out.length = 0;
    expect(await sync({ only: ['fresh'] })).toBe(0);
    expect(out.join('')).toContain('⚠ divergente');
    expect(existsSync(path.join(pair.dstPath(fresh), 'x.js'))).toBe(false);
  });
});

describe('sync repos: unreadable files and failing previews', () => {
  const locked = () => path.join(pair.src.projects.dirty, 'mysql-data');
  const lock = () => {
    mkdirSync(path.join(locked(), 'db'), { recursive: true });
    writeFileSync(path.join(locked(), 'db', 'f'), 'x');
    chmodSync(locked(), 0o000);
  };
  afterEach(() => {
    // rsync recreates the unreadable directory in the destination too.
    for (const dir of [locked(), pair.dstPath(locked())]) if (existsSync(dir)) chmodSync(dir, 0o755);
  });

  it('dry run: exit code 23 is a warning on that repo, and the other repos are still planned', async () => {
    lock();
    expect(await sync({ dryRun: true, only: ['dirty-repo', 'app'] })).toBe(0);
    expect(err.join('')).toBe('');
    const text = out.join('');
    expect(text).toMatch(/dirty-repo\s+(agregar|actualizar)/);
    expect(text).toMatch(/app\s+\S+/);
    expect(text).toContain('! dirty-repo: no pude leer «mysql-data»');
    expect(text).toContain('repos.excludes');
  });

  it('execution copies everything else, keeps going (sessions, record) and reports the warning in the summary', async () => {
    lock();
    rmSync(pair.dstPath(pair.src.projects.dirty), { recursive: true, force: true });
    expect(await sync({ only: ['dirty-repo'] })).toBe(0);
    const dstDirty = pair.dstPath(pair.src.projects.dirty);
    expect(read(path.join(dstDirty, 'wip.txt'))).toBe('work in progress\n');
    expect(existsSync(path.join(dstDirty, 'mysql-data', 'db', 'f'))).toBe(false);
    // rsync recreated the unreadable directory empty with mode 000: the owner gets access back, nothing is deleted.
    expect(statSync(path.join(dstDirty, 'mysql-data')).mode & 0o777).toBe(0o700);
    expect(readdirSync(path.join(dstDirty, 'mysql-data'))).toEqual([]);
    expect(existsSync(path.join(dstProjectDir(dstDirty), 'cccccccc-0000-0000-0000-000000000001.jsonl'))).toBe(true);
    expect(loadState(paths).records).toHaveLength(1);
    const summary = out.join('').split('Repos copiados')[1]!;
    expect(summary).toContain('! dirty-repo: no pude leer «mysql-data»');
    expect(err.join('')).toBe('');
  });

  it('an unreadable directory that has content in the destination is left alone (only empty ones are opened, nothing is deleted)', async () => {
    lock();
    const dstLocked = pair.dstPath(locked());
    mkdirSync(dstLocked, { recursive: true });
    writeFileSync(path.join(dstLocked, 'mine.txt'), 'only here\n');
    expect(await sync({ only: ['dirty-repo'], force: true })).toBe(0);
    // rsync -a copied the source's mode 000 onto the existing directory; with content in it we do not touch that.
    expect(statSync(dstLocked).mode & 0o777).toBe(0);
    chmodSync(dstLocked, 0o755);
    expect(read(path.join(dstLocked, 'mine.txt'))).toBe('only here\n');
  });

  it('a lost connection (rsync exit 12) is reported as such in the preview and in execution; the run fails with exit 1', async () => {
    class Dropping extends LocalTransport {
      override async rsyncPull(remotePaths: readonly string[], localDest: string, options?: RsyncOptions) {
        if (remotePaths[0] === `${pair.src.projects.dirty}/`) {
          return { stdout: '', stderr: 'rsync: connection unexpectedly closed\nrsync error: error in rsync protocol data stream (code 12) at io.c(228)', exitCode: 12 };
        }
        return super.rsyncPull(remotePaths, localDest, options);
      }
    }
    const dropping = new Dropping({ home: pair.src.home });
    // Preview: nothing is planned, the whole run stops with the connection message and hint.
    await expect(runSyncRepos(ctx({ dryRun: true, only: ['dirty-repo'] }), { src: dropping, dst, lockDeps: quiet, claudeBin: null })).rejects.toMatchObject({
      exitCode: 1,
      message: expect.stringContaining('se perdió la conexión con el origen'),
      hint: expect.stringContaining('encendido'),
    });

    // Execution: the preview passed (dry run on the real transport), then the link drops while copying.
    class DropsWhenCopying extends LocalTransport {
      override async rsyncPull(remotePaths: readonly string[], localDest: string, options?: RsyncOptions) {
        if (!options?.dryRun && remotePaths[0] === `${pair.src.projects.dirty}/`) {
          return { stdout: '', stderr: 'rsync error: timeout in data send/receive (code 30)', exitCode: 30 };
        }
        return super.rsyncPull(remotePaths, localDest, options);
      }
    }
    rmSync(pair.dstPath(pair.src.projects.dirty), { recursive: true, force: true });
    const result = await runSyncRepos(ctx({ only: ['dirty-repo'] }), { src: new DropsWhenCopying({ home: pair.src.home }), dst, lockDeps: quiet, claudeBin: null });
    expect(result).toBe(1);
    const failure = err.join('');
    expect(failure).toContain('dirty-repo: se perdió la conexión con el origen a mitad de la copia');
    expect(failure).toContain('encendido');
    expect(failure).not.toContain('no pudo leer');
  });

  it('a repo whose preview fails for another reason becomes a skip with a reason; the others are planned', async () => {
    class Flaky extends LocalTransport {
      override async rsyncPull(remotePaths: readonly string[], localDest: string, options?: RsyncOptions) {
        if (remotePaths[0] === `${pair.src.projects.dirty}/`) {
          return { stdout: '', stderr: 'rsync: [sender] some odd failure\nrsync error: error in file IO (code 11) at x.c', exitCode: 11 };
        }
        return super.rsyncPull(remotePaths, localDest, options);
      }
    }
    const flaky = new Flaky({ home: pair.src.home });
    expect(await runSyncRepos(ctx({ dryRun: true, only: ['dirty-repo', 'only-in-json'] }), { src: flaky, dst, lockDeps: quiet, claudeBin: null })).toBe(0);
    const text = out.join('');
    expect(text).toMatch(/dirty-repo\s+saltar\s+no pude preparar la copia/);
    expect(text).toMatch(/only-in-json\s+(agregar|actualizar)/);
  });
});

describe('sync repos: divergent items are not "up to date"', () => {
  it('prints that the divergent items were skipped and how to apply them (never "Todo está al día")', async () => {
    const spaced = pair.src.projects.spaced;
    expect(await sync({ only: ['app con espacios'] })).toBe(0);
    const text = out.join('');
    expect(text).toContain('⚠ divergente');
    expect(text).not.toContain('Todo está al día');
    expect(text).toContain('1 elemento se saltó porque diverge');
    expect(text).toContain('--force');
    expect(git(pair.dstPath(spaced), 'rev-parse', 'HEAD')).not.toBe(git(spaced, 'rev-parse', 'HEAD'));
  });

  it('still says "al día" when everything is really in sync', async () => {
    const dirty = pair.src.projects.dirty;
    execFileSync('find', [path.join(dirty, '.git'), '-exec', 'touch', '-d', '2020-01-01', '{}', '+']);
    await sync({ only: ['dirty-repo'] });
    out.length = 0;
    expect(await sync({ only: ['dirty-repo'] })).toBe(0);
    expect(out.join('')).toContain('Todo está al día');
  });
});

describe('sync repos: git worktrees', () => {
  const app = () => pair.src.projects.app;

  it('relocated repo: worktrees inside it are re-linked to the new path (both directions)', async () => {
    git(app(), 'worktree', 'add', '-q', '-b', 'feat', '.claude/worktrees/feat');
    const srcAdmin = path.join(app(), '.git', 'worktrees', 'feat', 'gitdir');
    const srcLink = path.join(app(), '.claude', 'worktrees', 'feat', '.git');
    const [adminBefore, linkBefore] = [read(srcAdmin), read(srcLink)];
    const target = path.join(pair.dst.home, 'Code', 'app-moved');
    expect(await sync({ repo: [`${app()}=${target}`] })).toBe(0);
    // The source (reachable here because both homes share a disk) is never modified.
    expect([read(srcAdmin), read(srcLink)]).toEqual([adminBefore, linkBefore]);

    const worktree = path.join(target, '.claude', 'worktrees', 'feat');
    expect(read(path.join(worktree, '.git')).trim()).toBe(`gitdir: ${path.join(target, '.git', 'worktrees', 'feat')}`);
    expect(read(path.join(target, '.git', 'worktrees', 'feat', 'gitdir')).trim()).toBe(path.join(worktree, '.git'));
    expect(git(worktree, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('feat');
    const list = git(target, 'worktree', 'list', '--porcelain');
    expect(list).toContain(`worktree ${worktree}`);
    expect(list).not.toContain(`${app()}/.claude`); // the external app-worktree is out of scope
    expect(err.join('')).toBe('');
    expect(out.join('')).not.toContain('no pude reparar');
  });

  it('a failing repair is a warning, never an exception', async () => {
    const warnings = await repairWorktrees(dst, '/no/such/src', path.join(pair.dst.home, 'not-a-repo'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('no pude reparar los worktrees');
  });

  it('warns when a selected project is itself a linked worktree', async () => {
    expect(await sync({ dryRun: true, only: ['app-worktree'] })).toBe(0);
    expect(out.join('')).toContain('! app-worktree: es un worktree de git');
  });
});
