import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { classifyRepo } from '../src/core/diff';
import { readRepoFacts } from '../src/core/git-state';
import type { InventoryProject } from '../src/core/inventory';
import type { SyncRecord } from '../src/core/state';
import { probeRepo } from '../src/features/status';
import { LocalTransport } from '../src/transport/local';
import { git, makeGitRepo } from './helpers/fixture-home';

let root: string;
let transport: LocalTransport;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-div-'));
  transport = new LocalTransport({ home: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function commit(dir: string, file: string): void {
  writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', file);
}

/** A source repo and a clone of it, real git repos in a temp directory. */
function pair(): { src: string; dst: string } {
  counter += 1;
  const src = path.join(root, `src ${counter}`);
  const dst = path.join(root, `dst ${counter}`);
  makeGitRepo(src);
  mkdirSync(path.dirname(dst), { recursive: true });
  execFileSync('git', ['clone', '-q', src, dst], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  return { src, dst };
}

async function project(src: string): Promise<InventoryProject> {
  const facts = await readRepoFacts(transport, src);
  return { path: src, git: { head: facts?.head ?? null, dirty: facts?.dirty ?? false } } as unknown as InventoryProject;
}

async function classify(src: string, dst: string, record: SyncRecord | null = null) {
  return classifyRepo(await probeRepo(transport, transport, await project(src), dst, record));
}

async function recordOf(src: string, dst: string): Promise<SyncRecord> {
  const facts = await readRepoFacts(transport, dst, { changeHash: true });
  return { source: 'laptop', srcPath: src, dstPath: dst, head: facts?.head ?? null, changeHash: facts?.changeHash ?? null, syncedAt: new Date().toISOString(), claudeVersion: null };
}

describe('divergence without a sync record (spec §7.5.3)', () => {
  it('missing, when the destination is not a repo', async () => {
    const { src } = pair();
    expect(await classify(src, path.join(root, 'nowhere'))).toBe('missing');
  });

  it('updated: same HEAD, both clean', async () => {
    const { src, dst } = pair();
    expect(await classify(src, dst)).toBe('updated');
  });

  it('outdated: the destination HEAD is an ancestor of the source HEAD', async () => {
    const { src, dst } = pair();
    commit(src, 'later.txt');
    expect(await classify(src, dst)).toBe('outdated');
  });

  it('divergent: the destination has a commit the source lacks', async () => {
    const { src, dst } = pair();
    commit(dst, 'mine.txt');
    expect(await classify(src, dst)).toBe('divergent');
  });

  it('divergent: both moved to different commits', async () => {
    const { src, dst } = pair();
    commit(src, 'a.txt');
    commit(dst, 'b.txt');
    expect(await classify(src, dst)).toBe('divergent');
  });

  it('divergent: the destination HEAD does not exist in the source at all', async () => {
    const { src, dst } = pair();
    git(dst, 'checkout', '-q', '--orphan', 'other');
    commit(dst, 'unrelated.txt');
    expect(await classify(src, dst)).toBe('divergent');
  });

  it('divergent: uncommitted changes in the destination', async () => {
    const { src, dst } = pair();
    writeFileSync(path.join(dst, 'wip.txt'), 'x\n');
    expect(await classify(src, dst)).toBe('divergent');
  });

  it('updated: both dirty with the very same changes', async () => {
    const { src, dst } = pair();
    writeFileSync(path.join(src, 'wip.txt'), 'same\n');
    writeFileSync(path.join(dst, 'wip.txt'), 'same\n');
    expect(await classify(src, dst)).toBe('updated');
  });
});

describe('divergence with a sync record', () => {
  it('the dirty copy we left is not "work done in the destination"', async () => {
    const { src, dst } = pair();
    writeFileSync(path.join(src, 'wip.txt'), 'wip\n');
    writeFileSync(path.join(dst, 'wip.txt'), 'wip\n');
    const record = await recordOf(src, dst);
    expect(record.changeHash).not.toBeNull();
    // The source commits its work and moves on; the destination still holds what we copied.
    commit(src, 'next.txt');
    expect(await classify(src, dst)).toBe('divergent'); // no record: dirty destination
    expect(await classify(src, dst, record)).toBe('outdated'); // with record: nobody touched it
  });

  it('divergent: a commit in the destination after the sync', async () => {
    const { src, dst } = pair();
    const record = await recordOf(src, dst);
    commit(dst, 'mine.txt');
    expect(await classify(src, dst, record)).toBe('divergent');
  });

  it('divergent: an edit to a tracked file in the destination after the sync', async () => {
    const { src, dst } = pair();
    writeFileSync(path.join(dst, 'README.md'), 'one\n');
    const record = await recordOf(src, dst);
    writeFileSync(path.join(dst, 'README.md'), 'two\n');
    expect(await classify(src, dst, record)).toBe('divergent');
  });

  it('known limit of the spec hash: editing an UNTRACKED file is not noticed (status lists only its name)', async () => {
    const { src, dst } = pair();
    writeFileSync(path.join(dst, 'wip.txt'), 'one\n');
    const record = await recordOf(src, dst);
    writeFileSync(path.join(dst, 'wip.txt'), 'two\n');
    expect(await classify(src, dst, record)).toBe('outdated');
  });

  it('a clean destination is outdated when the source moved, even if its HEAD is not an ancestor', async () => {
    const { src, dst } = pair();
    git(src, 'checkout', '-q', '--orphan', 'rewritten');
    commit(src, 'rewritten.txt'); // history rewritten in the source
    const record = await recordOf(src, dst);
    expect(await classify(src, dst, record)).toBe('outdated');
    expect(await classify(src, dst)).toBe('divergent');
  });
});

describe('repos without commits (HEAD null), real git', () => {
  /** A source and a destination that are both `git init` with no commit. */
  function unborn(): { src: string; dst: string } {
    counter += 1;
    const src = path.join(root, `unborn src ${counter}`);
    const dst = path.join(root, `unborn dst ${counter}`);
    for (const dir of [src, dst]) {
      mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
    }
    return { src, dst };
  }

  it('re-sync after the first copy is "outdated" (not divergent) while the destination was not touched', async () => {
    const { src, dst } = unborn();
    writeFileSync(path.join(src, 'index.js'), 'one\n');
    writeFileSync(path.join(dst, 'index.js'), 'one\n'); // what the first sync left
    const record = await recordOf(src, dst);
    expect(record.head).toBeNull();
    expect(record.changeHash).not.toBeNull();
    writeFileSync(path.join(src, 'x.js'), 'later\n'); // the source moved on
    expect(await classify(src, dst, record)).toBe('outdated');
    writeFileSync(path.join(dst, 'mine.js'), 'mine\n'); // somebody worked in the destination
    expect(await classify(src, dst, record)).toBe('divergent');
  });

  it('the source made its first commit since the last sync: the destination is still outdated, not another repo', async () => {
    const { src, dst } = unborn();
    writeFileSync(path.join(src, 'index.js'), 'one\n');
    writeFileSync(path.join(dst, 'index.js'), 'one\n');
    const record = await recordOf(src, dst);
    commit(src, 'first.txt');
    expect(await classify(src, dst, record)).toBe('outdated');
    expect(await classify(src, dst)).toBe('divergent'); // no record and a dirty destination: protected
  });

  it('without a record, a clean unborn destination has nothing to lose', async () => {
    const { src, dst } = unborn();
    commit(src, 'first.txt');
    expect(await classify(src, dst)).toBe('outdated');
  });
});
