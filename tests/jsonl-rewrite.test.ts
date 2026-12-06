import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildMappings,
  rewriteJsonDocument,
  rewriteJsonl,
  rewriteJsonValue,
  rewritePathsInText,
  rewriteTree,
  type PathMapping,
} from '../src/core/jsonl-rewrite';

const SRC = '/home/ana/Repos/7° Semestre/app';
const DST = '/home/bea/work/app';
const mappings = buildMappings({
  srcPath: SRC,
  dstPath: DST,
  srcHome: '/home/ana',
  dstHome: '/home/bea',
  srcEncodedDir: '-home-ana-Repos-7--Semestre-app',
  dstEncodedDir: '-home-bea-work-app',
});

describe('buildMappings', () => {
  it('orders project path, project dir and HOME, and drops identity pairs', () => {
    expect(mappings.map((m) => m.from)).toEqual([SRC, '/home/ana/.claude/projects/-home-ana-Repos-7--Semestre-app', '/home/ana']);
    const same = buildMappings({ srcPath: '/x/app', dstPath: '/x/app', srcHome: '/x', dstHome: '/x', srcEncodedDir: 'a', dstEncodedDir: 'a' });
    expect(same).toEqual([]);
  });

  it('keeps one mapping when the project is the HOME itself', () => {
    const m = buildMappings({ srcPath: '/home/ana', dstPath: '/home/bea', srcHome: '/home/ana', dstHome: '/home/bea', srcEncodedDir: 'a', dstEncodedDir: 'b' });
    expect(m.filter((x) => x.from === '/home/ana')).toHaveLength(1);
  });
});

describe('rewritePathsInText', () => {
  it('rewrites a path embedded in a command, with spaces and °', () => {
    expect(rewritePathsInText(`cd "${SRC}/src" && ls`, mappings)).toBe(`cd "${DST}/src" && ls`);
  });

  it('respects the path boundary: /app2 and /app.bak are not /app', () => {
    const one: PathMapping[] = [{ from: '/home/u/app', to: '/srv/app' }];
    expect(rewritePathsInText('/home/u/app2/x', one)).toBe('/home/u/app2/x');
    expect(rewritePathsInText('/home/u/app-old', one)).toBe('/home/u/app-old');
    expect(rewritePathsInText('/home/u/app.bak', one)).toBe('/home/u/app.bak');
    expect(rewritePathsInText('/home/u/appé', one)).toBe('/home/u/appé');
    expect(rewritePathsInText('/home/u/app/x', one)).toBe('/srv/app/x');
    expect(rewritePathsInText('/home/u/app', one)).toBe('/srv/app');
    expect(rewritePathsInText("open '/home/u/app'.", one)).toBe("open '/srv/app'.");
    expect(rewritePathsInText('see /home/u/app. Then', one)).toBe('see /srv/app. Then');
  });

  it('does not match when the prefix is the tail of a longer path', () => {
    expect(rewritePathsInText('/mnt/home/ana/x', mappings)).toBe('/mnt/home/ana/x');
    expect(rewritePathsInText('/home/anabel/x', mappings)).toBe('/home/anabel/x');
  });

  it('uses the most specific mapping and never rescans replaced text', () => {
    const text = `${SRC}/a and /home/ana/.claude/projects/-home-ana-Repos-7--Semestre-app/s.jsonl and /home/ana/other`;
    expect(rewritePathsInText(text, mappings)).toBe(
      `${DST}/a and /home/bea/.claude/projects/-home-bea-work-app/s.jsonl and /home/bea/other`,
    );
    // The destination of one mapping is the source of another: still a single pass.
    const chain: PathMapping[] = [
      { from: '/a', to: '/b' },
      { from: '/b', to: '/c' },
    ];
    expect(rewritePathsInText('/a /b', chain)).toBe('/b /c');
  });
});

describe('rewriteJsonValue', () => {
  it('rewrites string values and object keys, at any depth', () => {
    const value = { cwd: SRC, nested: [{ file_path: `${SRC}/x.ts` }], snapshot: { trackedFileBackups: { [`${SRC}/x.ts`]: { version: 1 } } }, n: 3, ok: true, none: null };
    const result = rewriteJsonValue(value, mappings);
    expect(result.changed).toBe(true);
    expect(result.value).toEqual({
      cwd: DST,
      nested: [{ file_path: `${DST}/x.ts` }],
      snapshot: { trackedFileBackups: { [`${DST}/x.ts`]: { version: 1 } } },
      n: 3,
      ok: true,
      none: null,
    });
  });

  it('treats a __proto__ key as plain data', () => {
    const parsed = JSON.parse('{"__proto__": {"p": "/home/ana/x"}}');
    const { value } = rewriteJsonValue(parsed, mappings);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.keys(value as object)).toEqual(['__proto__']);
  });
});

describe('rewriteJsonl', () => {
  const lines = [
    JSON.stringify({ type: 'user', cwd: SRC, message: { content: `mira ${SRC}/README.md` } }),
    JSON.stringify({ type: 'x', big: 12345678901234567890, note: 'no paths here' }),
    'esto no es json /home/ana/x',
    '',
    JSON.stringify({ k: { [`${SRC}/f`]: 1 }, cmd: `cat "${SRC}/a b.txt"` }),
  ];
  const input = `${lines.join('\n')}\n`;

  it('rewrites values, keys and embedded text; keeps order, blanks and the final newline', () => {
    const out = rewriteJsonl(input, mappings);
    const rows = out.content.split('\n');
    expect(rows).toHaveLength(lines.length + 1);
    expect(JSON.parse(rows[0]!)).toEqual({ type: 'user', cwd: DST, message: { content: `mira ${DST}/README.md` } });
    expect(JSON.parse(rows[4]!)).toEqual({ k: { [`${DST}/f`]: 1 }, cmd: `cat "${DST}/a b.txt"` });
    expect(rows[3]).toBe('');
    expect(out.content.endsWith('\n')).toBe(true);
    expect(out.changedLines).toBe(2);
  });

  it('copies lines that do not parse unchanged and counts them', () => {
    const out = rewriteJsonl(input, mappings);
    expect(out.content.split('\n')[2]).toBe('esto no es json /home/ana/x');
    expect(out.invalidLines).toBe(1);
  });

  it('leaves untouched lines byte-identical (no re-serialization, no precision loss)', () => {
    const out = rewriteJsonl(input, mappings);
    expect(out.content.split('\n')[1]).toBe(lines[1]);
  });

  it('is idempotent', () => {
    const once = rewriteJsonl(input, mappings);
    const twice = rewriteJsonl(once.content, mappings);
    expect(twice.content).toBe(once.content);
    expect(twice.changedLines).toBe(0);
  });

  it('does not relocate /app2 as if it were /app (only the HOME prefix applies to it)', () => {
    const line = JSON.stringify({ cwd: `${SRC}2`, other: `${SRC}2/x` });
    const out = JSON.parse(rewriteJsonl(`${line}\n`, mappings).content.trim()) as { cwd: string; other: string };
    expect(out.cwd).toBe('/home/bea/Repos/7° Semestre/app2');
    expect(out.other).toBe('/home/bea/Repos/7° Semestre/app2/x');
    const sameHome = buildMappings({ srcPath: '/h/app', dstPath: '/h/new', srcHome: '/h', dstHome: '/h', srcEncodedDir: 'a', dstEncodedDir: 'b' });
    const untouched = JSON.stringify({ cwd: '/h/app2' });
    expect(rewriteJsonl(`${untouched}\n`, sameHome).content).toBe(`${untouched}\n`);
  });

  it('keeps JSON escapes valid when the text has quotes and newlines', () => {
    const line = JSON.stringify({ text: `line1\n"${SRC}"\tend` });
    const out = rewriteJsonl(`${line}\n`, mappings).content;
    expect((JSON.parse(out.trim()) as { text: string }).text).toBe(`line1\n"${DST}"\tend`);
  });

  it('preserves CRLF endings', () => {
    const out = rewriteJsonl(`${JSON.stringify({ cwd: SRC })}\r\n`, mappings).content;
    expect(out.endsWith('\r\n')).toBe(true);
  });

  it('parses every line when a source path has characters JSON would escape', () => {
    const odd: PathMapping[] = [{ from: '/home/u/a"b', to: '/srv/ab' }];
    const line = JSON.stringify({ cwd: '/home/u/a"b' });
    expect(JSON.parse(rewriteJsonl(`${line}\n`, odd).content)).toEqual({ cwd: '/srv/ab' });
  });
});

describe('rewriteJsonDocument', () => {
  it('rewrites a whole document and keeps its indentation', () => {
    const doc = `{\n    "agent": "${SRC}/x"\n}\n`;
    const out = rewriteJsonDocument(doc, mappings);
    expect(out.changed).toBe(true);
    expect(out.content).toBe(`{\n    "agent": "${DST}/x"\n}\n`);
  });

  it('reports invalid JSON without touching it', () => {
    expect(rewriteJsonDocument('{nope', mappings)).toEqual({ content: '{nope', changed: false, valid: false });
  });
});

describe('rewriteTree', () => {
  let root: string;
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('rewrites jsonl, meta.json, memory .md and tool-results .txt, and keeps mtimes', () => {
    root = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-rw-'));
    mkdirSync(path.join(root, 'memory'));
    mkdirSync(path.join(root, 'abc', 'subagents'), { recursive: true });
    mkdirSync(path.join(root, 'abc', 'tool-results'), { recursive: true });
    const files = {
      'abc.jsonl': `${JSON.stringify({ cwd: SRC })}\n`,
      'abc/subagents/agent-1.jsonl': `${JSON.stringify({ cwd: SRC })}\n`,
      'abc/subagents/agent-1.meta.json': JSON.stringify({ cwd: SRC }),
      'memory/nota.md': `Vive en ${SRC}\n`,
      'memory/data.bin': `${SRC}\n`,
      'abc/tool-results/out.txt': `ls ${SRC}\n`,
    };
    const past = new Date('2024-01-02T03:04:05Z');
    for (const [rel, text] of Object.entries(files)) {
      writeFileSync(path.join(root, rel), text);
      utimesSync(path.join(root, rel), past, past);
    }
    const result = rewriteTree(root, mappings);
    expect(result.changedFiles).toBe(5);
    expect(readFileSync(path.join(root, 'memory/nota.md'), 'utf8')).toBe(`Vive en ${DST}\n`);
    expect(readFileSync(path.join(root, 'abc/tool-results/out.txt'), 'utf8')).toBe(`ls ${DST}\n`);
    expect(readFileSync(path.join(root, 'abc/subagents/agent-1.meta.json'), 'utf8')).toBe(JSON.stringify({ cwd: DST }));
    expect(readFileSync(path.join(root, 'memory/data.bin'), 'utf8')).toBe(`${SRC}\n`); // not text we know
    expect(statSync(path.join(root, 'abc.jsonl')).mtime.getTime()).toBe(past.getTime());
  });
});
