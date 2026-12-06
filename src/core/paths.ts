import os from 'node:os';

/**
 * Directory name Claude Code uses under ~/.claude/projects/ (spec §3.2): every
 * character outside [A-Za-z0-9-] becomes "-". The mapping is lossy.
 *
 * The regex has no `u` flag on purpose: it works per UTF-16 code unit, so a
 * character outside the BMP (an emoji) becomes two dashes, as in Claude Code's
 * own JavaScript implementation (assumption; see the M1 notes).
 * inventory.py applies the same rule.
 */
export function encodeProjectDir(absPath: string): string {
  return absPath.replace(/[^A-Za-z0-9-]/g, '-');
}

function trimTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p[end - 1] === '/') end -= 1;
  return p.slice(0, end);
}

/**
 * Translates a path under the source HOME to the destination HOME (spec §6.5).
 * The prefix must end at a path boundary: `/home/ana` does not match
 * `/home/anabel/x`. Paths outside srcHome are returned unchanged.
 */
export function translateHome(p: string, srcHome: string, dstHome: string): string {
  const src = trimTrailingSlashes(srcHome);
  const dst = trimTrailingSlashes(dstHome);
  if (src === '' || src === '/' || src === dst) return p;
  if (p === src) return dst;
  if (p.startsWith(`${src}/`)) return `${dst}${p.slice(src.length)}`;
  return p;
}

/**
 * Translates every occurrence of srcHome inside free text (a hook command, a
 * settings string). The match must sit on path boundaries on both sides, so
 * `/home/ed` does not touch `/home/eddie/x` nor `/mnt/home/ed`.
 */
export function translateHomeInText(text: string, srcHome: string, dstHome: string): string {
  const src = trimTrailingSlashes(srcHome);
  const dst = trimTrailingSlashes(dstHome);
  if (src === '' || src === '/' || src === dst) return text;
  let out = '';
  let cursor = 0;
  for (;;) {
    const at = text.indexOf(src, cursor);
    if (at === -1) return out + text.slice(cursor);
    const end = at + src.length;
    const before = at === 0 ? '' : text.charAt(at - 1);
    const after = text.charAt(end);
    const boundaryBefore = before === '' || !/[A-Za-z0-9._/-]/.test(before);
    const boundaryAfter = after === '' || !/[A-Za-z0-9._-]/.test(after);
    out += text.slice(cursor, at) + (boundaryBefore && boundaryAfter ? dst : src);
    cursor = end;
  }
}

/** Expands a leading `~` or `~/` using `home` (defaults to the current HOME). */
export function expandTilde(p: string, home: string = os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/')) return `${trimTrailingSlashes(home)}/${p.slice(2)}`;
  return p;
}

const SAFE_SHELL_WORD = /^[A-Za-z0-9_@%+=:,./-]+$/;

/**
 * Quotes one argument for a POSIX shell (single quotes). Needed for anything that
 * travels through the remote shell: real paths contain spaces and `°`.
 */
export function shellQuote(arg: string): string {
  if (arg.includes('\0')) throw new Error('shellQuote: argument contains a NUL byte');
  if (arg === '') return "''";
  if (SAFE_SHELL_WORD.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function shellJoin(argv: readonly string[]): string {
  return argv.map(shellQuote).join(' ');
}
