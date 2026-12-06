import { createHash } from 'node:crypto';
import type { Transport } from '../transport/types';

export interface RepoFacts {
  head: string | null;
  dirty: boolean;
  /**
   * sha256(git status --porcelain=v1 -z + git diff HEAD --binary) (spec §7.5.3).
   * Only computed when asked for, and only meaningful when `dirty`.
   */
  changeHash: string | null;
}

const COMMIT_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const GIT_TIMEOUT_MS = 60_000;

// --no-optional-locks: reading the state must not touch the repo (index refresh). It does not cover
// `git diff`, which refreshes and rewrites a stale index (e.g. right after an rsync copy); that is why
// the change hash uses the plumbing `diff-index`, which produces the same patch and never writes.
function git(repoPath: string, ...args: string[]): string[] {
  return ['git', '--no-optional-locks', '-C', repoPath, ...args];
}

/**
 * Reads HEAD and the working-tree state of a repo through a transport.
 * Returns null when `repoPath` is not itself a git repo (a `.git` dir or file).
 */
export async function readRepoFacts(
  transport: Transport,
  repoPath: string,
  options: { changeHash?: boolean } = {},
): Promise<RepoFacts | null> {
  const marker = await transport.exec(['test', '-e', `${repoPath}/.git`], { timeoutMs: GIT_TIMEOUT_MS });
  if (marker.exitCode !== 0) return null;

  const headResult = await transport.exec(git(repoPath, 'rev-parse', 'HEAD'), { timeoutMs: GIT_TIMEOUT_MS });
  const head = headResult.exitCode === 0 && COMMIT_RE.test(headResult.stdout.trim()) ? headResult.stdout.trim() : null;

  const status = await transport.exec(git(repoPath, 'status', '--porcelain=v1', '-z'), { timeoutMs: GIT_TIMEOUT_MS });
  const dirty = status.exitCode === 0 && status.stdout.length > 0;

  let changeHash: string | null = null;
  if (options.changeHash && dirty) {
    const diff = await transport.exec(git(repoPath, 'diff-index', '-p', '--binary', '--no-ext-diff', '--no-textconv', 'HEAD'), {
      timeoutMs: GIT_TIMEOUT_MS,
    });
    changeHash = createHash('sha256').update(status.stdout).update('\0').update(diff.stdout).digest('hex');
  }
  return { head, dirty, changeHash };
}

/**
 * True when `candidate` equals or is an ancestor of `descendant`, checked in the repo
 * at `repoPath` on `transport`. A commit that does not exist there counts as false.
 */
export async function isAncestorOrEqual(
  transport: Transport,
  repoPath: string,
  candidate: string,
  descendant: string,
): Promise<boolean> {
  if (!COMMIT_RE.test(candidate) || !COMMIT_RE.test(descendant)) return false;
  if (candidate === descendant) return true;
  const result = await transport.exec(git(repoPath, 'merge-base', '--is-ancestor', candidate, descendant), {
    timeoutMs: GIT_TIMEOUT_MS,
  });
  return result.exitCode === 0;
}
