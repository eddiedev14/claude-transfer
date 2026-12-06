import { describe, expect, it } from 'vitest';
import pkg from '../package.json' with { type: 'json' };
import { run } from '../src/cli';
import { celebration, FERRY_ART, greeting, pickPhrase, renderFerry, shouldShowMascot } from '../src/ui/ferry';
import { S } from '../src/ui/strings';
import { colorEnabled, createTheme } from '../src/ui/theme';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: {}, isTTY: false, home: '/nonexistent-home' },
  };
}

describe('Ferry', () => {
  it('has 2 states of 3 to 5 lines, at most 40 columns', () => {
    expect(Object.keys(FERRY_ART).sort()).toEqual(['celebrating', 'normal']);
    for (const lines of Object.values(FERRY_ART)) {
      expect(lines.length).toBeGreaterThanOrEqual(3);
      expect(lines.length).toBeLessThanOrEqual(5);
      for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
    }
    expect(FERRY_ART.normal).not.toEqual(FERRY_ART.celebrating);
  });

  it('renders plain text without colors when the theme is disabled', () => {
    expect(renderFerry('normal', createTheme(false))).toBe(FERRY_ART.normal.join('\n'));
  });

  it('picks phrases deterministically from an injected rng', () => {
    expect(pickPhrase(['a', 'b', 'c'], () => 0)).toBe('a');
    expect(pickPhrase(['a', 'b', 'c'], () => 0.999)).toBe('c');
    expect(S.ferry.greetings).toContain(greeting());
    expect(S.ferry.celebrations).toContain(celebration());
  });

  it('turns off with ui.mascot=false, NO_COLOR or no TTY', () => {
    const base = { configMascot: true, env: {}, isTTY: true };
    expect(shouldShowMascot(base)).toBe(true);
    expect(shouldShowMascot({ ...base, configMascot: false })).toBe(false);
    expect(shouldShowMascot({ ...base, env: { NO_COLOR: '1' } })).toBe(false);
    expect(shouldShowMascot({ ...base, isTTY: false })).toBe(false);
    expect(colorEnabled({ NO_COLOR: '1' }, true)).toBe(false);
    expect(colorEnabled({}, true)).toBe(true);
  });
});

describe('cli', () => {
  it('--help prints the commands and exits 0', async () => {
    const { out, io } = capture();
    expect(await run(['--help'], io)).toBe(0);
    const text = out.join('');
    for (const needle of ['init', 'status', 'sync skills', 'sync plugins', 'sync config', 'sync repos', '--dry-run', '--force']) {
      expect(text).toContain(needle);
    }
  });

  it('--version prints the package version', async () => {
    const { out, io } = capture();
    expect(await run(['--version'], io)).toBe(0);
    expect(out.join('').trim()).toBe(`claude-transfer ${pkg.version}`);
  });

  it('unknown command and option exit 1 with a Spanish message and no stack trace', async () => {
    for (const argv of [['bogus'], ['--nope'], ['sync'], ['sync', 'x']]) {
      const { err, io } = capture();
      expect(await run(argv, io)).toBe(1);
      expect(err.join('')).toMatch(/^✖ /);
      expect(err.join('')).not.toMatch(/\n\s+at /);
    }
  });

  it('sync repos without a config exits 3 (blocked), like the other sync commands', async () => {
    const { err, io } = capture();
    expect(await run(['sync', 'repos'], { ...io, home: '/nonexistent-home' })).toBe(3);
    expect(err.join('')).toMatch(/^✖ /);
  });

  it('init refuses to run without a TTY', async () => {
    const { err, io } = capture();
    expect(await run(['init'], io)).toBe(1);
    expect(err.join('')).toContain('terminal interactiva');
  });

  it('without config and without TTY exits 3 (blocked)', async () => {
    const { io } = capture();
    expect(await run([], { ...io, home: '/nonexistent-home' })).toBe(3);
  });
});
