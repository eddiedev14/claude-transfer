import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, toolPaths, type ToolPaths } from '../src/config';
import { diffSkills } from '../src/core/diff';
import { runInventory } from '../src/core/inventory';
import type { LockDeps } from '../src/core/lock';
import { buildSkillPlan } from '../src/features/skills';
import { runSyncSkills } from '../src/features/skills';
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

const quiet: LockDeps = { home: '', selfPid: 1, isAlive: () => false, pgrep: async () => [], ancestorPids: () => [], cwdOf: () => null };

function writeSkill(dir: string, text = '# skill\n'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'SKILL.md'), text);
}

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
    options: { yes: true, dryRun: false, only: null, force: false, ...options },
    interactive: false,
    showMascot: false,
  };
}

const sync = (options: Partial<SyncOptions> = {}, lockDeps: LockDeps = quiet) => runSyncSkills(ctx(options), { src, dst, lockDeps });
const dstSkills = () => path.join(pair.dst.home, '.claude', 'skills');
const sessions = () => (existsSync(paths.backupsDir) ? readdirSync(paths.backupsDir) : []);

function snapshot(home: string): string {
  return execFileSync('find', [home, '-not', '-path', '*/.git/*', '-printf', '%p %y %s %T@ %l\\n'], { encoding: 'utf8' });
}

describe('sync skills: copying', () => {
  it('copies a real directory skill and keeps the files that only exist in the destination', async () => {
    writeSkill(path.join(pair.src.home, '.claude', 'skills', 'fresh'), 'fresh\n');
    writeFileSync(path.join(dstSkills(), 'local-skill', 'only-in-dst.txt'), 'mine');
    expect(await sync()).toBe(0);
    expect(readFileSync(path.join(dstSkills(), 'fresh', 'SKILL.md'), 'utf8')).toBe('fresh\n');
    expect(readFileSync(path.join(dstSkills(), 'local-skill', 'SKILL.md'), 'utf8')).toBe(readFileSync(path.join(pair.src.home, '.claude', 'skills', 'local-skill', 'SKILL.md'), 'utf8'));
    expect(readFileSync(path.join(dstSkills(), 'local-skill', 'only-in-dst.txt'), 'utf8')).toBe('mine'); // nothing is deleted
    expect(existsSync(path.join(dstSkills(), 'only-here', 'SKILL.md'))).toBe(true); // a skill only in dst stays
  });

  it('relative symlink: copies the link as is and the resolved target', async () => {
    rmSync(path.join(pair.dst.home, '.agents'), { recursive: true, force: true });
    expect(await sync({ only: ['linked-skill'] })).toBe(0);
    const link = path.join(dstSkills(), 'linked-skill');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe('../../.agents/skills/linked-skill');
    expect(readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toContain('');
    expect(existsSync(path.join(pair.dst.home, '.agents', 'skills', 'linked-skill', 'SKILL.md'))).toBe(true);
  });

  it('absolute symlink inside HOME: recreated pointing at the translated path, target copied', async () => {
    const target = path.join(pair.src.home, '.agents', 'skills', 'abs-skill');
    writeSkill(target, 'abs\n');
    symlinkSync(target, path.join(pair.src.home, '.claude', 'skills', 'abs-skill'));
    expect(await sync({ only: ['abs-skill'] })).toBe(0);
    const link = path.join(dstSkills(), 'abs-skill');
    expect(readlinkSync(link)).toBe(path.join(pair.dst.home, '.agents', 'skills', 'abs-skill'));
    expect(readFileSync(path.join(link, 'SKILL.md'), 'utf8')).toBe('abs\n');
  });

  it('symlink to outside HOME: warns and copies the content as a real directory', async () => {
    const target = path.join(outside, 'elsewhere', 'out-skill');
    writeSkill(target, 'outside\n');
    symlinkSync(target, path.join(pair.src.home, '.claude', 'skills', 'out-skill'));
    expect(await sync({ only: ['out-skill'] })).toBe(0);
    const copy = path.join(dstSkills(), 'out-skill');
    expect(lstatSync(copy).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(copy, 'SKILL.md'), 'utf8')).toBe('outside\n');
    expect(out.join('')).toContain('fuera de $HOME');
  });

  it('skips a broken symlink with a reason, without failing', async () => {
    symlinkSync('../../.agents/skills/ghost', path.join(pair.src.home, '.claude', 'skills', 'broken'));
    expect(await sync({ only: ['broken'] })).toBe(0);
    expect(out.join('')).toMatch(/broken\s+saltar\s+enlace roto/);
    expect(existsSync(path.join(dstSkills(), 'broken'))).toBe(false);
  });

  it('never replaces a real directory by a link (nothing is removed): skip with reason', async () => {
    writeSkill(path.join(dstSkills(), 'linked-skill'), 'mine in dst\n');
    expect(await sync({ only: ['linked-skill'] })).toBe(0);
    expect(lstatSync(path.join(dstSkills(), 'linked-skill')).isSymbolicLink()).toBe(false);
    expect(readFileSync(path.join(dstSkills(), 'linked-skill', 'SKILL.md'), 'utf8')).toBe('mine in dst\n');
    expect(out.join('')).toContain('directorio real');
  });

  it('after syncing, the synced skills hash equal on both sides', async () => {
    await sync();
    const [s, d] = await Promise.all([runInventory(src), runInventory(dst)]);
    const states = Object.fromEntries(diffSkills(s, d).map((x) => [x.name, x.state]));
    expect(states['linked-skill']).toBe('equal');
    expect(states['local-skill']).toBe('equal');
    expect(states['only-here']).toBe('only-dest');
  });

  it('is idempotent: a second run has nothing to do', async () => {
    await sync();
    out.length = 0;
    expect(await sync()).toBe(0);
    expect(out.join('')).toContain('al día');
  });
});

describe('sync skills: .skill-lock.json', () => {
  const lockFile = () => path.join(pair.dst.home, '.agents', '.skill-lock.json');

  it('replaces the selected entries and keeps the destination’s other keys, backing it up', async () => {
    writeFileSync(lockFile(), JSON.stringify({ version: 3, skills: { 'other-skill': { source: 'x/y' }, 'linked-skill': { source: 'stale' } }, dismissed: { tip: true }, lastSelectedAgents: ['codex'] }));
    await sync({ only: ['linked-skill'] });
    const lock = JSON.parse(readFileSync(lockFile(), 'utf8'));
    expect(lock.skills['linked-skill']).toMatchObject({ source: 'example/skills', sourceType: 'github' });
    expect(lock.skills['other-skill']).toEqual({ source: 'x/y' });
    expect(lock.dismissed).toEqual({ tip: true });
    expect(lock.lastSelectedAgents).toEqual(['codex']);
    const [session] = sessions();
    const saved = JSON.parse(readFileSync(path.join(paths.backupsDir, session!, lockFile()), 'utf8'));
    expect(saved.skills['linked-skill']).toEqual({ source: 'stale' });
  });

  it('creates the lock when the destination has none', async () => {
    rmSync(lockFile());
    await sync({ only: ['linked-skill'] });
    const lock = JSON.parse(readFileSync(lockFile(), 'utf8'));
    expect(lock.version).toBe(3);
    expect(Object.keys(lock.skills)).toEqual(['linked-skill']);
  });

  it('does not touch an unreadable lock', async () => {
    writeFileSync(lockFile(), '{not json');
    await sync({ only: ['linked-skill'] });
    expect(readFileSync(lockFile(), 'utf8')).toBe('{not json');
    expect(out.join('')).toContain('no es JSON válido');
  });
});

describe('sync skills: backups', () => {
  it('saves overwritten files under the session, at their absolute path, with a manifest', async () => {
    const changed = path.join(dstSkills(), 'local-skill', 'SKILL.md'); // "changed in dst" in the pair
    expect(await sync({ only: ['local-skill'] })).toBe(0);
    const dirs = sessions();
    expect(dirs).toHaveLength(1);
    const root = path.join(paths.backupsDir, dirs[0]!);
    expect(readFileSync(path.join(root, changed), 'utf8')).toBe('changed in dst\n');
    const manifest = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8'));
    expect(manifest).toMatchObject({ command: 'sync skills', source: 'laptop' });
    // Not an exact list: fixture copies that straddle a second boundary make rsync also refresh (and save) an equal file.
    expect(manifest.files).toContain(changed);
    expect(out.join('')).toContain(root);
  });

  it('reports an empty backup when nothing was overwritten', async () => {
    writeSkill(path.join(pair.src.home, '.claude', 'skills', 'fresh'));
    await sync({ only: ['fresh'] });
    expect(out.join('')).toContain('No se sobrescribió nada');
  });

  it('prunes old sessions down to backups.retention', async () => {
    const config = ctx().config;
    config.backups.retention = 1;
    for (const n of [1, 2]) {
      mkdirSync(path.join(paths.backupsDir, `2020-01-0${n}T00-00-00-000Z`), { recursive: true });
    }
    writeSkill(path.join(pair.src.home, '.claude', 'skills', 'fresh'));
    await runSyncSkills({ ...ctx({ only: ['fresh'] }), config }, { src, dst, lockDeps: quiet });
    expect(sessions()).toHaveLength(1);
  });
});

describe('sync skills: plan, dry-run and blocking', () => {
  it('--dry-run prints the plan and writes nothing (no skills, no backup session)', async () => {
    const before = [snapshot(pair.src.home), snapshot(pair.dst.home)];
    expect(await sync({ dryRun: true })).toBe(0);
    expect([snapshot(pair.src.home), snapshot(pair.dst.home)]).toEqual(before);
    expect(sessions()).toEqual([]);
    const text = out.join('');
    expect(text).toMatch(/linked-skill\s+agregar/);
    expect(text).toMatch(/local-skill\s+actualizar/);
    expect(text).toContain('--dry-run');
  });

  it('the plan never contains deletions, even with files only in the destination', async () => {
    writeFileSync(path.join(dstSkills(), 'local-skill', 'only-in-dst.txt'), 'mine');
    const [srcInv, dstInv] = await Promise.all([runInventory(src), runInventory(dst)]);
    const plan = await buildSkillPlan({ src, srcInv, dstInv, selected: srcInv.skills.map((s) => s.name) });
    expect(plan.actions.length).toBeGreaterThan(0);
    for (const action of plan.actions) {
      expect(['add', 'update', 'skip', 'divergent']).toContain(action.kind);
      for (const step of action.steps) if (step.type === 'rsync') expect(step.preview.deletions).toEqual([]);
    }
  });

  it('plans file counts from rsync -n for a skill that does not exist yet', async () => {
    const [srcInv, dstInv] = await Promise.all([runInventory(src), runInventory(dst)]);
    const plan = await buildSkillPlan({ src, srcInv, dstInv, selected: ['local-skill'] });
    const step = plan.actions[0]!.steps[0]!;
    expect(step.type === 'rsync' && step.preview.updated).toContain('SKILL.md');
  });

  it('is blocked (exit 3) while Claude Code runs in the destination: nothing is written, no backup', async () => {
    const before = snapshot(pair.dst.home);
    const code = await runSyncSkills(ctx(), { src, dst, lockDeps: { ...quiet, pgrep: async () => [4242] } }).catch((e: { exitCode: number }) => e.exitCode);
    expect(code).toBe(3);
    expect(snapshot(pair.dst.home)).toBe(before);
    expect(sessions()).toEqual([]);
  });

  it('warns but does not block when Claude Code is only an ancestor', async () => {
    const code = await sync({ only: ['local-skill'] }, { ...quiet, pgrep: async () => [50], ancestorPids: () => [50] });
    expect(code).toBe(0);
    expect(err.join('')).toContain('desde Claude Code');
  });

  it('without a TTY and without --yes it refuses to apply (exit 2) but --dry-run works', async () => {
    const code = await runSyncSkills(ctx({ yes: false }), { src, dst, lockDeps: quiet }).catch((e: { exitCode: number }) => e.exitCode);
    expect(code).toBe(2);
    expect(await runSyncSkills(ctx({ yes: false, dryRun: true }), { src, dst, lockDeps: quiet })).toBe(0);
  });

  it('rejects --only names that the source does not have', async () => {
    const error = await sync({ only: ['nope'] }).catch((e: Error) => e);
    expect((error as Error).message).toContain('nope');
  });

  it('never copies synced/ skills nor credentials', async () => {
    writeSkill(path.join(pair.src.home, '.claude', 'skills', 'synced', 'acme_jane', 'src-only-skill'));
    writeFileSync(path.join(pair.src.home, '.claude', '.credentials.json'), 'SRC-CREDS');
    const dstCreds = path.join(pair.dst.home, '.claude', '.credentials.json');
    writeFileSync(dstCreds, 'DST-CREDS');
    await sync();
    expect(existsSync(path.join(dstSkills(), 'synced', 'acme_jane', 'src-only-skill'))).toBe(false);
    expect(readFileSync(dstCreds, 'utf8')).toBe('DST-CREDS');
  });
});
