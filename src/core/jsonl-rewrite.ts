import { chmodSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * Path rewriting for session files (spec §7.5.5 step 4, invariant 9).
 * JSON lines are parsed and the parsed value is walked (string values, object keys and
 * paths embedded in text); the raw line is never search-and-replaced, so JSON escaping
 * cannot break.
 */

export interface PathMapping {
  from: string;
  to: string;
}

function trimTrailingSlashes(p: string): string {
  let end = p.length;
  while (end > 1 && p[end - 1] === '/') end -= 1;
  return p.slice(0, end);
}

export interface MappingInput {
  srcPath: string;
  dstPath: string;
  srcHome: string;
  dstHome: string;
  /** Directory names under ~/.claude/projects/ on each side. */
  srcEncodedDir: string;
  dstEncodedDir: string;
}

/**
 * The three mappings of spec §7.5.5, most specific first. Identical pairs are dropped
 * (nothing to rewrite) and so are repeated `from` values (the first one wins).
 */
export function buildMappings(input: MappingInput): PathMapping[] {
  const candidates: PathMapping[] = [
    { from: trimTrailingSlashes(input.srcPath), to: trimTrailingSlashes(input.dstPath) },
    {
      from: `${trimTrailingSlashes(input.srcHome)}/.claude/projects/${input.srcEncodedDir}`,
      to: `${trimTrailingSlashes(input.dstHome)}/.claude/projects/${input.dstEncodedDir}`,
    },
    { from: trimTrailingSlashes(input.srcHome), to: trimTrailingSlashes(input.dstHome) },
  ];
  const seen = new Set<string>();
  const result: PathMapping[] = [];
  for (const mapping of candidates) {
    if (mapping.from === mapping.to || mapping.from === '' || mapping.from === '/' || seen.has(mapping.from)) continue;
    seen.add(mapping.from);
    result.push(mapping);
  }
  return result;
}

// What can be part of a file name right before or after a path prefix.
const NAME_CHAR = /[\p{L}\p{N}\p{M}_-]/u;
const BEFORE_BLOCKERS = /[\p{L}\p{N}\p{M}._/-]/u;

function boundaryBefore(text: string, at: number): boolean {
  if (at === 0) return true;
  // The previous code point, not UTF-16 unit, so an astral letter is not cut in half.
  let start = at - 1;
  const low = text.charCodeAt(start);
  if (start >= 1 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(start - 1);
    if (high >= 0xd800 && high <= 0xdbff) start -= 1;
  }
  return !BEFORE_BLOCKERS.test(text.slice(start, at));
}

function boundaryAfter(text: string, end: number): boolean {
  if (end >= text.length) return true;
  const next = String.fromCodePoint(text.codePointAt(end) ?? 0);
  if (next === '/') return true;
  if (NAME_CHAR.test(next)) return false;
  // A dot ends a sentence ("see /a/b.") but starts an extension in "/a/b.bak".
  if (next === '.') {
    const after = end + 1 >= text.length ? '' : String.fromCodePoint(text.codePointAt(end + 1) ?? 0);
    return after === '' || !(NAME_CHAR.test(after) || after === '.');
  }
  return true;
}

/**
 * Rewrites every path prefix found in free text, in one left-to-right pass: text that
 * was already replaced is never scanned again, and at one position the longest
 * (most specific) mapping wins. Matches must sit on path boundaries.
 */
export function rewritePathsInText(text: string, mappings: readonly PathMapping[]): string {
  if (mappings.length === 0 || text === '') return text;
  const ordered = [...mappings].sort((a, b) => b.from.length - a.from.length);
  let out = '';
  let cursor = 0;
  let scan = 0;
  while (scan < text.length) {
    let hit: PathMapping | undefined;
    if (text.charCodeAt(scan) === 0x2f /* "/" */) {
      for (const mapping of ordered) {
        if (text.startsWith(mapping.from, scan) && boundaryBefore(text, scan) && boundaryAfter(text, scan + mapping.from.length)) {
          hit = mapping;
          break;
        }
      }
    }
    if (hit === undefined) {
      scan += 1;
      continue;
    }
    out += text.slice(cursor, scan) + hit.to;
    scan += hit.from.length;
    cursor = scan;
  }
  return cursor === 0 ? text : out + text.slice(cursor);
}

export interface RewrittenValue {
  value: unknown;
  changed: boolean;
}

/** Walks a parsed JSON value, rewriting string values and object keys. */
export function rewriteJsonValue(value: unknown, mappings: readonly PathMapping[]): RewrittenValue {
  if (typeof value === 'string') {
    const next = rewritePathsInText(value, mappings);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const result = rewriteJsonValue(item, mappings);
      changed ||= result.changed;
      return result.value;
    });
    return { value: changed ? items : value, changed };
  }
  if (value !== null && typeof value === 'object') {
    let changed = false;
    const entries = Object.entries(value as Record<string, unknown>).map(([key, item]): [string, unknown] => {
      const newKey = rewritePathsInText(key, mappings);
      const result = rewriteJsonValue(item, mappings);
      changed ||= result.changed || newKey !== key;
      return [newKey, result.value];
    });
    // fromEntries defines own properties, so a key such as "__proto__" stays plain data.
    return { value: changed ? Object.fromEntries(entries) : value, changed };
  }
  return { value, changed: false };
}

export interface JsonlRewrite {
  content: string;
  changedLines: number;
  /** Non-empty lines that did not parse; they are copied unchanged. */
  invalidLines: number;
}

/** True when a raw line can contain a `from` verbatim (no JSON escaping would hide it). */
function needsParsing(line: string, mappings: readonly PathMapping[]): boolean {
  return mappings.some((m) => /["\\\u0000-\u001f]/.test(m.from) || line.includes(m.from));
}

/**
 * Rewrites a .jsonl: one JSON event per line. A line is only re-serialized when
 * something in it changed, so every other line stays byte-identical. Order, empty
 * lines and the final newline are preserved.
 */
export function rewriteJsonl(content: string, mappings: readonly PathMapping[]): JsonlRewrite {
  if (mappings.length === 0) return { content, changedLines: 0, invalidLines: countInvalid(content) };
  let changedLines = 0;
  let invalidLines = 0;
  const lines = content.split('\n').map((line) => {
    const carriageReturn = line.endsWith('\r') ? '\r' : '';
    const body = carriageReturn ? line.slice(0, -1) : line;
    if (body.trim() === '') return line;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      invalidLines += 1;
      return line;
    }
    if (!needsParsing(body, mappings)) return line;
    const result = rewriteJsonValue(parsed, mappings);
    if (!result.changed) return line;
    changedLines += 1;
    return JSON.stringify(result.value) + carriageReturn;
  });
  return { content: lines.join('\n'), changedLines, invalidLines };
}

function countInvalid(content: string): number {
  let invalid = 0;
  for (const line of content.split('\n')) {
    if (line.trim() === '') continue;
    try {
      JSON.parse(line);
    } catch {
      invalid += 1;
    }
  }
  return invalid;
}

export interface JsonDocumentRewrite {
  content: string;
  changed: boolean;
  valid: boolean;
}

/** Rewrites one whole JSON document (a `.meta.json`), keeping its indentation style. */
export function rewriteJsonDocument(content: string, mappings: readonly PathMapping[]): JsonDocumentRewrite {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { content, changed: false, valid: false };
  }
  const result = rewriteJsonValue(parsed, mappings);
  if (!result.changed) return { content, changed: false, valid: true };
  const indent = /^[ \t]+(?=")/m.exec(content)?.[0];
  const text = JSON.stringify(result.value, null, indent);
  return { content: content.endsWith('\n') ? `${text}\n` : text, changed: true, valid: true };
}

export interface TreeRewrite {
  /** Files whose content changed. */
  changedFiles: number;
  invalidLines: number;
  /** Files that should have been JSON and were not (left untouched). */
  invalidFiles: string[];
}

/**
 * Rewrites a staged project directory in place (spec §7.5.5 step 4): `.jsonl` by line,
 * `.meta.json` as a document, `.md` under `memory/` and `.txt` under `tool-results/`
 * as plain text. Modification times and modes are kept, because `claude --resume`
 * orders sessions by mtime. Only call it on a staging copy, never on user files.
 */
export function rewriteTree(root: string, mappings: readonly PathMapping[]): TreeRewrite {
  const result: TreeRewrite = { changedFiles: 0, invalidLines: 0, invalidFiles: [] };
  if (mappings.length === 0) return result;

  const walk = (dir: string, rel: string[]) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const nextRel = [...rel, entry.name];
      if (entry.isDirectory()) {
        walk(full, nextRel);
        continue;
      }
      if (!entry.isFile()) continue; // never follow symlinks out of the staging area
      const original = readFileSync(full, 'utf8');
      let rewritten = original;
      if (entry.name.endsWith('.meta.json')) {
        const doc = rewriteJsonDocument(original, mappings);
        if (!doc.valid) result.invalidFiles.push(nextRel.join('/'));
        rewritten = doc.content;
      } else if (entry.name.endsWith('.jsonl')) {
        const lines = rewriteJsonl(original, mappings);
        result.invalidLines += lines.invalidLines;
        rewritten = lines.content;
      } else if ((nextRel[0] === 'memory' && entry.name.endsWith('.md')) || (nextRel.includes('tool-results') && entry.name.endsWith('.txt'))) {
        rewritten = rewritePathsInText(original, mappings);
      }
      if (rewritten === original) continue;
      const stat = statSync(full);
      writeFileSync(full, rewritten);
      chmodSync(full, stat.mode & 0o7777);
      utimesSync(full, stat.atime, stat.mtime);
      result.changedFiles += 1;
    }
  };
  walk(root, []);
  return result;
}
