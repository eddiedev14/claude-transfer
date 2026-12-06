import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, toolPaths, type ToolPaths } from '../src/config';
import { detectDeps, installCommand, type DepsEnv } from '../src/core/deps';
import type { LockDeps } from '../src/core/lock';
import { runSyncRepos } from '../src/features/repos';
import type { SyncContext, SyncOptions } from '../src/features/sync-common';
import { LocalTransport } from '../src/transport/local';
import { createTheme } from '../src/ui/theme';
import { createPair, type Pair } from './helpers/destination-home';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-deps-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const env = (available: string[], yarnMajor: number | null = 1): DepsEnv => ({
  which: async (c) => (available.includes(c) ? `/usr/bin/${c}` : null),
  yarnMajor: async () => yarnMajor,
});
const touch = (...files: string[]) => files.forEach((f) => writeFileSync(path.join(tmp, f), ''));
const ALL = ['npm', 'pnpm', 'yarn', 'bun', 'uv', 'poetry'];

describe('detectDeps: one lockfile, one command (spec §7.5.6)', () => {
  it.each([
    ['package-lock.json', 'npm', 'npm ci'],
    ['pnpm-lock.yaml', 'pnpm', 'pnpm install --frozen-lockfile'],
    ['yarn.lock', 'yarn', 'yarn install --frozen-lockfile'],
    ['bun.lock', 'bun', 'bun install'],
    ['bun.lockb', 'bun', 'bun install'],
    ['uv.lock', 'uv', 'uv sync'],
    ['poetry.lock', 'poetry', 'poetry install'],
  ])('%s -> %s', async (lockfile, manager, display) => {
    touch(lockfile);
    const { installs } = await detectDeps(tmp, env(ALL));
    expect(installs).toHaveLength(1);
    expect(installs[0]).toMatchObject({ manager, display, lockfile, available: true, repoPath: tmp });
  });

  it('yarn: --immutable from version 2, --frozen-lockfile before', async () => {
    touch('yarn.lock');
    expect((await detectDeps(tmp, env(ALL, 4))).installs[0]?.display).toBe('yarn install --immutable');
    expect((await detectDeps(tmp, env(ALL, 1))).installs[0]?.display).toBe('yarn install --frozen-lockfile');
    expect(installCommand('yarn', null)).toEqual(['yarn', 'install', '--frozen-lockfile']);
  });

  it('marks managers that are not installed as unavailable (still listed, so the UI can say "install X")', async () => {
    touch('pnpm-lock.yaml');
    const { installs } = await detectDeps(tmp, env(['npm']));
    expect(installs[0]).toMatchObject({ manager: 'pnpm', available: false });
  });

  it('picks a single JavaScript manager and a single Python one, and reports what it ignores', async () => {
    touch('package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'uv.lock', 'poetry.lock');
    const { installs } = await detectDeps(tmp, env(ALL));
    expect(installs.map((i) => i.manager)).toEqual(['npm', 'uv']);
    expect(installs[0]?.ignored.sort()).toEqual(['bun.lock', 'bun.lockb', 'yarn.lock']);
    expect(installs[1]?.ignored).toEqual(['poetry.lock']);
  });

  it('bun.lock next to bun.lockb is not a conflict', async () => {
    touch('bun.lock', 'bun.lockb');
    expect((await detectDeps(tmp, env(ALL))).installs[0]?.ignored).toEqual([]);
  });

  it('requirements.txt alone is only reported; with uv.lock it is not', async () => {
    touch('requirements.txt');
    expect(await detectDeps(tmp, env(ALL))).toEqual({ installs: [], informational: [{ repoPath: tmp, file: 'requirements.txt' }] });
    touch('uv.lock');
    const withUv = await detectDeps(tmp, env(ALL));
    expect(withUv.informational).toEqual([]);
    expect(withUv.installs.map((i) => i.manager)).toEqual(['uv']);
  });

  it('only looks at the repo root, and finds nothing in a repo without lockfiles', async () => {
    mkdirSync(path.join(tmp, 'web'));
    writeFileSync(path.join(tmp, 'web', 'package-lock.json'), '');
    expect(await detectDeps(tmp, env(ALL))).toEqual({ installs: [], informational: [] });
  });
});

// ------------------------------------------------------------------ through `sync repos`

describe('sync repos: dependencies', () => {
  let pair: Pair;
  let paths: ToolPaths;
  let src: LocalTransport;
  let dst: LocalTransport;
  let out: string[];
  let err: string[];
  let bin: string;
  let log: string;
  const quiet: LockDeps = { home: '', selfPid: 1, isAlive: () => false, pgrep: async () => [], ancestorPids: () => [], cwdOf: () => null };

  beforeEach(() => {
    pair = createPair();
    paths = toolPaths({ XDG_DATA_HOME: `${tmp}/data`, XDG_CACHE_HOME: `${tmp}/cache`, XDG_STATE_HOME: `${tmp}/state`, XDG_CONFIG_HOME: `${tmp}/config` }, pair.dst.home);
    src = new LocalTransport({ home: pair.src.home });
    dst = new LocalTransport({ home: pair.dst.home });
    out = [];
    err = [];
    // Fake package managers: they only log argv, cwd and HOME. The real ones are never run.
    bin = path.join(tmp, 'bin');
    log = path.join(tmp, 'installs.log');
    mkdirSync(bin);
    for (const name of ['npm', 'uv', 'yarn']) {
      const file = path.join(bin, name);
      writeFileSync(file, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 4.1.0; exit 0; fi\necho "$(basename "$0") $* | cwd=$PWD | home=$HOME" >> '${log}'\necho "output of $0"\nb=$(basename "$0")\nif [ -e '${tmp}/fail-'"$b" ]; then echo "boom $0" >&2; exit 1; fi\nexit 0\n`);
      chmodSync(file, 0o755);
    }
  });
  afterEach(() => pair.cleanup());

  const ctx = (options: Partial<SyncOptions> = {}): SyncContext => ({
    config: newConfig('laptop', { host: 'laptop.local', user: 'someone', port: 22 }),
    paths,
    home: pair.dst.home,
    theme: createTheme(false),
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    options: { yes: true, dryRun: false, only: null, force: false, repo: [], ...options },
    interactive: false,
    showMascot: false,
  });
  const processEnv = () => ({ ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}` });
  const sync = (options: Partial<SyncOptions> = {}, env: NodeJS.ProcessEnv = processEnv()) =>
    runSyncRepos(ctx(options), { src, dst, lockDeps: quiet, claudeBin: null, processEnv: env });
  const installs = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

  const dirty = () => pair.src.projects.dirty;
  const custom = () => path.join(pair.dst.home, 'elsewhere', 'dirty copy');
  const repos = () => [`${dirty()}=${custom()}`];

  it('with --yes it does not reinstall anything, and says how to', async () => {
    writeFileSync(path.join(dirty(), 'package-lock.json'), '{}');
    expect(await sync({ repo: repos() })).toBe(0);
    expect(installs()).toEqual([]);
    expect(out.join('')).toContain('--deps');
    expect(existsSync(path.join(custom(), 'package-lock.json'))).toBe(true);
  });

  it('with --yes --deps it runs the right manager in the destination repo, with the destination HOME', async () => {
    writeFileSync(path.join(dirty(), 'package-lock.json'), '{}');
    expect(await sync({ repo: repos(), deps: true })).toBe(0);
    expect(installs()).toEqual([`npm ci | cwd=${custom()} | home=${pair.dst.home}`]);
    expect(out.join('')).toContain('output of');
    expect(out.join('')).toContain('Dependencias reinstaladas: 1');
  });

  it('--no-deps skips detection entirely, even with --deps', async () => {
    writeFileSync(path.join(dirty(), 'package-lock.json'), '{}');
    expect(await sync({ repo: repos(), deps: true, noDeps: true })).toBe(0);
    expect(installs()).toEqual([]);
    expect(out.join('')).not.toContain('Dependencias');
  });

  it('picks the manager per lockfile, one per repo, including yarn by version', async () => {
    writeFileSync(path.join(dirty(), 'yarn.lock'), '');
    writeFileSync(path.join(dirty(), 'uv.lock'), '');
    expect(await sync({ repo: repos(), deps: true })).toBe(0);
    expect(installs()).toEqual([`yarn install --immutable | cwd=${custom()} | home=${pair.dst.home}`, `uv sync | cwd=${custom()} | home=${pair.dst.home}`]);
  });

  it('a manager that is not installed is reported with what to install, and nothing else is affected', async () => {
    writeFileSync(path.join(dirty(), 'pnpm-lock.yaml'), '');
    expect(await sync({ repo: repos(), deps: true })).toBe(0);
    expect(installs()).toEqual([]);
    expect(out.join('')).toContain('instala pnpm');
  });

  it('requirements.txt is only reported, never installed', async () => {
    writeFileSync(path.join(dirty(), 'requirements.txt'), 'requests\n');
    expect(await sync({ repo: repos(), deps: true })).toBe(0);
    expect(installs()).toEqual([]);
    expect(out.join('')).toContain('requirements.txt');
  });

  it('an error in one repo does not stop the others; exit 1, code stays copied, stderr tells why', async () => {
    const app = pair.src.projects.app;
    writeFileSync(path.join(dirty(), 'package-lock.json'), '{}');
    writeFileSync(path.join(app, 'uv.lock'), '');
    writeFileSync(path.join(tmp, 'fail-npm'), '');
    expect(await sync({ repo: [`${dirty()}=${custom()}`, app], deps: true })).toBe(1);
    expect(installs().map((l) => l.split(' ')[0])).toEqual(['npm', 'uv']);
    expect(err.join('')).toContain('falló «npm ci»');
    expect(err.join('')).toContain('boom');
    expect(existsSync(path.join(custom(), 'wip.txt'))).toBe(true);
  });

  it('does not offer installs for repos that were not copied (dry run, divergent skipped)', async () => {
    writeFileSync(path.join(dirty(), 'package-lock.json'), '{}');
    await sync({ repo: repos(), deps: true, dryRun: true });
    expect(installs()).toEqual([]);
    out.length = 0;
    const spaced = pair.src.projects.spaced; // divergent in the pair
    writeFileSync(path.join(spaced, 'package-lock.json'), '{}');
    await sync({ repo: [spaced], deps: true });
    expect(installs()).toEqual([]);
  });
});
