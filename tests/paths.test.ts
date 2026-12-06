import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { encodeProjectDir, expandTilde, shellJoin, shellQuote, translateHome } from '../src/core/paths';

describe('encodeProjectDir', () => {
  it('matches the example in the spec (spaces and °)', () => {
    expect(encodeProjectDir('/home/u/Repos/7° Semestre/app')).toBe('-home-u-Repos-7--Semestre-app');
  });

  it('keeps letters, digits and dashes; replaces everything else', () => {
    expect(encodeProjectDir('/a/b_c.d-e/F9')).toBe('-a-b-c-d-e-F9');
  });

  it('counts UTF-16 code units: an emoji becomes two dashes', () => {
    expect(encodeProjectDir('/x/😀')).toBe('-x---');
  });
});

describe('translateHome', () => {
  it('translates a path under the source home', () => {
    expect(translateHome('/home/ana/code/app', '/home/ana', '/home/bob')).toBe('/home/bob/code/app');
  });

  it('translates the home itself', () => {
    expect(translateHome('/home/ana', '/home/ana', '/home/bob')).toBe('/home/bob');
  });

  it('respects the path boundary: /home/ana is not a prefix of /home/anabel', () => {
    expect(translateHome('/home/anabel/x', '/home/ana', '/home/other')).toBe('/home/anabel/x');
    expect(translateHome('/home/ana/x', '/home/ana', '/home/anabel')).toBe('/home/anabel/x');
  });

  it('handles spaces and special characters', () => {
    expect(translateHome('/home/ana/7° Semestre/my app', '/home/ana', '/home/bob')).toBe('/home/bob/7° Semestre/my app');
  });

  it('leaves paths outside the source home alone', () => {
    expect(translateHome('/opt/tool', '/home/ana', '/home/bob')).toBe('/opt/tool');
  });

  it('is the identity when both homes are equal, ignoring trailing slashes', () => {
    expect(translateHome('/home/ana/x', '/home/ana/', '/home/ana')).toBe('/home/ana/x');
  });
});

describe('expandTilde', () => {
  it('expands ~ and ~/ only at the start', () => {
    expect(expandTilde('~', '/h')).toBe('/h');
    expect(expandTilde('~/.ssh/id', '/h')).toBe('/h/.ssh/id');
    expect(expandTilde('/a/~/b', '/h')).toBe('/a/~/b');
    expect(expandTilde('~other/x', '/h')).toBe('~other/x');
  });
});

describe('shellQuote', () => {
  it('leaves safe words alone and quotes the rest', () => {
    expect(shellQuote('/home/u/app')).toBe('/home/u/app');
    expect(shellQuote('')).toBe("''");
    expect(shellQuote('a b')).toBe("'a b'");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });

  it('rejects NUL bytes', () => {
    expect(() => shellQuote('a\0b')).toThrow();
  });

  it('round-trips through a real POSIX shell', () => {
    const nasty = [
      '/home/u/Repos/7° Semestre/app con espacios',
      `quote ' and " and \` and $HOME and ; rm -rf /`,
      'tab\there',
      '*glob?[x]',
      '-leading-dash',
      'new\nline',
    ];
    const out = execFileSync('sh', ['-c', `printf '%s\\0' ${shellJoin(nasty)}`], { encoding: 'utf8' });
    expect(out.split('\0').slice(0, -1)).toEqual(nasty);
  });
});
