import { closeSync, openSync, readdirSync, readSync } from 'node:fs';
import path from 'node:path';
import { encodeProjectDir } from './paths';

/** Claude Code may truncate (and hash) encoded names longer than this (spec §3.2, risk R2). */
export const LONG_ENCODED_DIR = 200;

const HEAD_BYTES = 256 * 1024;
const MAX_LINES = 40;

/** First `cwd` found in the head of a session file, or null. */
function firstCwd(file: string): string | null {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const buffer = Buffer.alloc(HEAD_BYTES);
    const read = readSync(fd, buffer, 0, HEAD_BYTES, 0);
    const lines = buffer.toString('utf8', 0, read).split('\n').slice(0, MAX_LINES);
    for (const line of lines) {
      if (!line.includes('"cwd"')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown }).cwd;
        if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd;
      } catch {
        // A partial last line, or not JSON: keep looking.
      }
    }
  } finally {
    closeSync(fd);
  }
  return null;
}

function normalize(p: string): string {
  return path.posix.normalize(p).replace(/(.)\/+$/, '$1');
}

/**
 * The directory name under `<home>/.claude/projects/` to use for the project at `projectPath`
 * (spec §3.2): an existing directory whose sessions have that `cwd`, otherwise the encoded
 * name. The encoding is lossy, so existing directories are always preferred.
 */
export function resolveProjectDirName(home: string, projectPath: string): string {
  const root = path.join(home, '.claude', 'projects');
  const wanted = normalize(projectPath);
  const encoded = encodeProjectDir(wanted);
  let names: string[];
  try {
    names = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  } catch {
    return encoded;
  }
  // The encoded name first: it is the likely owner and saves reading every directory.
  const ordered = names.includes(encoded) ? [encoded, ...names.filter((n) => n !== encoded)] : names;
  for (const name of ordered) {
    let files: string[];
    try {
      files = readdirSync(path.join(root, name)).filter((f) => f.endsWith('.jsonl')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      const cwd = firstCwd(path.join(root, name, file));
      if (cwd !== null) {
        if (normalize(cwd) === wanted) return name;
        break; // one session decides for the whole directory
      }
    }
  }
  return encoded;
}
