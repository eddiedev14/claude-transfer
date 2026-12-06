import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isAncestorOrEqual, readRepoFacts } from '../src/core/git-state';
import { LocalTransport } from '../src/transport/local';
import { git, makeGitRepo } from './helpers/fixture-home';

let root: string;
let transport: LocalTransport;

beforeAll(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-git-'));
  transport = new LocalTransport({ home: root });
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('readRepoFacts', () => {
  it('returns null for a directory that is not a repo, or does not exist', async () => {
    mkdirSync(path.join(root, 'plain'));
    expect(await readRepoFacts(transport, path.join(root, 'plain'))).toBeNull();
    expect(await readRepoFacts(transport, path.join(root, 'nope'))).toBeNull();
  });

  it('does not take a plain subdirectory of a repo for a repo', async () => {
    const repo = path.join(root, 'outer');
    makeGitRepo(repo);
    expect(await readRepoFacts(transport, path.join(repo, 'src'))).toBeNull();
  });

  it('reads HEAD and a clean tree, in a path with spaces and °', async () => {
    const repo = path.join(root, '7° Semestre', 'mi repo');
    makeGitRepo(repo);
    const facts = await readRepoFacts(transport, repo, { changeHash: true });
    expect(facts).toEqual({ head: git(repo, 'rev-parse', 'HEAD'), dirty: false, changeHash: null });
  });

  it('flags a dirty tree and gives a change hash that follows the edits', async () => {
    const repo = path.join(root, 'dirty');
    makeGitRepo(repo, { dirty: true });
    const first = await readRepoFacts(transport, repo, { changeHash: true });
    const again = await readRepoFacts(transport, repo, { changeHash: true });
    expect(first?.dirty).toBe(true);
    expect(first?.changeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(again?.changeHash).toBe(first?.changeHash);
    writeFileSync(path.join(repo, 'README.md'), 'edited\n');
    const edited = await readRepoFacts(transport, repo, { changeHash: true });
    expect(edited?.changeHash).not.toBe(first?.changeHash);
    expect((await readRepoFacts(transport, repo))?.changeHash).toBeNull();
  });

  it('never rewrites a stale index, and a rsync copy hashes like its source', async () => {
    const repo = path.join(root, 'rsynced-src');
    const copy = path.join(root, 'rsynced-dst');
    makeGitRepo(repo, { dirty: true });
    writeFileSync(path.join(repo, 'README.md'), 'edited tracked\n');
    execFileSync('rsync', ['-a', `${repo}/`, `${copy}/`]);
    // The copy's index has stat data from another inode/ctime: `git diff` would rewrite it.
    const before = statSync(path.join(copy, '.git', 'index')).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 30));
    const dstFacts = await readRepoFacts(transport, copy, { changeHash: true });
    const srcFacts = await readRepoFacts(transport, repo, { changeHash: true });
    expect(statSync(path.join(copy, '.git', 'index')).mtimeMs).toBe(before);
    expect(dstFacts?.changeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(dstFacts?.changeHash).toBe(srcFacts?.changeHash);
  });

  it('does not touch the repo (no index refresh)', async () => {
    const repo = path.join(root, 'readonly');
    makeGitRepo(repo);
    const before = git(repo, 'status', '--porcelain');
    await readRepoFacts(transport, repo, { changeHash: true });
    expect(git(repo, 'status', '--porcelain')).toBe(before);
  });
});

describe('isAncestorOrEqual', () => {
  const repo = () => path.join(root, 'history');
  let first: string;
  let second: string;
  let side: string;

  beforeAll(() => {
    makeGitRepo(repo());
    first = git(repo(), 'rev-parse', 'HEAD');
    writeFileSync(path.join(repo(), 'b.txt'), 'b\n');
    git(repo(), 'add', '-A');
    git(repo(), 'commit', '-q', '-m', 'second');
    second = git(repo(), 'rev-parse', 'HEAD');
    git(repo(), 'checkout', '-q', '-b', 'side', first);
    writeFileSync(path.join(repo(), 'c.txt'), 'c\n');
    git(repo(), 'add', '-A');
    git(repo(), 'commit', '-q', '-m', 'side');
    side = git(repo(), 'rev-parse', 'HEAD');
  });

  it('is true for the same commit and for an ancestor', async () => {
    expect(await isAncestorOrEqual(transport, repo(), second, second)).toBe(true);
    expect(await isAncestorOrEqual(transport, repo(), first, second)).toBe(true);
  });

  it('is false for a descendant and for a sibling branch', async () => {
    expect(await isAncestorOrEqual(transport, repo(), second, first)).toBe(false);
    expect(await isAncestorOrEqual(transport, repo(), side, second)).toBe(false);
  });

  it('is false when the commit does not exist in that repo, and rejects non-hash input', async () => {
    expect(await isAncestorOrEqual(transport, repo(), 'a'.repeat(40), second)).toBe(false);
    expect(await isAncestorOrEqual(transport, repo(), '--help', second)).toBe(false);
  });
});
