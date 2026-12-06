import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolPaths } from '../src/config';
import { newConfig } from '../src/config';
import { run } from '../src/cli';
import type { StatusResult } from '../src/features/status';
import { collectStatus, renderStatus, runStatus, statusToJson } from '../src/features/status';
import { LocalTransport } from '../src/transport/local';
import { createTheme } from '../src/ui/theme';
import { createPair, type Pair } from './helpers/destination-home';

let pair: Pair;
let result: StatusResult;

beforeAll(async () => {
  pair = createPair();
  result = await collectStatus(new LocalTransport({ home: pair.src.home }), new LocalTransport({ home: pair.dst.home }));
});
afterAll(() => pair.cleanup());

const byName = <T extends { name: string }>(items: T[], name: string): T => {
  const item = items.find((i) => i.name === name);
  if (!item) throw new Error(`missing ${name}`);
  return item;
};

describe('status: skills', () => {
  it('classifies new, outdated, equal and only-in-destination', () => {
    const skills = Object.fromEntries(result.report.skills.map((s) => [s.name, s.state]));
    expect(skills).toEqual({
      'extra-skill': 'equal',
      'linked-skill': 'new',
      'local-skill': 'outdated',
      'only-here': 'only-dest',
    });
  });
});

describe('status: plugins', () => {
  it('reports the missing marketplace and the plugin that is not installed', () => {
    expect(result.report.plugins.marketplaces).toEqual([{ name: 'acme-market', state: 'missing' }]);
    expect(result.report.plugins.items).toEqual([
      { id: 'demo-plugin@acme-market', state: 'not-installed', srcVersion: '1.4.0', dstVersion: null, srcEnabled: true, dstEnabled: false },
    ]);
    expect(result.report.plugins.recognized).toBe(true);
  });
});

describe('status: config', () => {
  it('lists new / different / equal files, comparing by content', () => {
    const files = Object.fromEntries(result.report.config.files.map((f) => [f.path, f.state]));
    expect(files['~/.claude/keybindings.json']).toBe('new');
    expect(files['~/.claude/CLAUDE.md']).toBe('different');
    expect(files['~/.claude/agents/reviewer.md']).toBe('equal');
    expect(files['~/.claude/commands/ship.md']).toBe('equal');
  });

  it('settings.json: only the differing first-level keys, after translating HOME (hooks/statusLine are equal)', () => {
    expect(result.report.config.settingsKeys).toEqual(['theme']);
    expect(result.report.config.files.find((f) => f.path === '~/.claude/settings.json')?.state).toBe('different');
  });

  it('lists the MCP servers missing in the destination', () => {
    const states = Object.fromEntries(result.report.config.mcp.map((m) => [m.name, m.state]));
    expect(states).toEqual({ bridge: 'missing', github: 'present', plain: 'present', remote: 'present' });
  });
});

describe('status: codebases', () => {
  const repo = (name: string) => byName(result.report.repos, name);

  it('classifies every source project against its HOME-translated destination path', () => {
    const states = Object.fromEntries(result.report.repos.map((r) => [r.name, r.state]));
    expect(states).toEqual({
      app: 'updated',
      'dirty-repo': 'outdated',
      'only-in-json': 'outdated',
      'app con espacios': 'divergent',
      'app-worktree': 'missing',
    });
    expect(repo('app').dstPath).toBe(pair.dstPath(pair.src.projects.app));
    expect(repo('app con espacios').dstPath).toContain('7° Semestre');
  });

  it('reports missing and outdated sessions', () => {
    expect(repo('app').sessions).toEqual({
      total: 2,
      missing: [],
      outdated: ['aaaaaaaa-0000-0000-0000-000000000002'],
      ahead: [],
    });
    expect(repo('app-worktree').sessions.missing).toEqual(['ffffffff-0000-0000-0000-000000000001']);
  });

  it('reports missing memory files, and only compares hashes when the HOMEs are equal', () => {
    expect(repo('app').memory).toEqual({ total: 2, missing: ['nota.md'], different: [], comparable: false });
  });

  it('flags uncommitted work in the source', () => {
    expect(repo('dirty-repo').srcDirty).toBe(true);
    expect(repo('app').srcDirty).toBe(false);
  });
});

describe('status: versions and output', () => {
  it('warns when the Claude versions differ', () => {
    expect(result.report.versions).toEqual({ source: '2.1.337', destination: '2.1.337', differ: false });
    const differing = { ...result, report: { ...result.report, versions: { source: '2.1.337', destination: '2.2.0', differ: true } } };
    expect(renderStatus(differing, 'laptop', createTheme(false))).toContain('Claude Code difiere: origen 2.1.337, destino 2.2.0');
  });

  it('renders the differences as text, counting the equal ones, without colors when disabled', () => {
    const text = renderStatus(result, 'laptop', createTheme(false));
    expect(text).toContain('Estado: origen laptop');
    expect(text).toMatch(/local-skill\s+desactualizada/);
    expect(text).toMatch(/linked-skill\s+nueva/);
    expect(text).toMatch(/only-here\s+solo en destino/);
    expect(text).toMatch(/app con espacios\s+⚠ divergente/);
    expect(text).toMatch(/app-worktree\s+no existe en destino/);
    expect(text).toContain('claves distintas: theme');
    expect(text).toContain('1 sin diferencias'); // extra-skill
    // eslint-disable-next-line no-control-regex
    expect(text).not.toMatch(/\u001b\[/);
  });

  it('never leaks a secret, even from a source with MCP secrets', () => {
    const everything = renderStatus(result, 'laptop', createTheme(false)) + JSON.stringify(statusToJson('laptop', result));
    expect(everything).not.toMatch(/SENTINEL|ghp_FAKE|sk-FAKE|oauthAccount/);
  });
});

describe('status command', () => {
  const paths = { cacheDir: '/unused' } as ToolPaths;
  const config = newConfig('laptop', { host: 'laptop.local', user: 'someone', port: 22 });

  it('--json emits the structured report on stdout and nothing else', async () => {
    const out: string[] = [];
    const code = await runStatus(
      { config, paths, home: pair.dst.home, theme: createTheme(false), stdout: (t) => out.push(t), json: true, interactive: false },
      { src: new LocalTransport({ home: pair.src.home }), dst: new LocalTransport({ home: pair.dst.home }) },
    );
    expect(code).toBe(0);
    const json = JSON.parse(out.join('')) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(['config', 'destination', 'plugins', 'repos', 'skills', 'source', 'versions']);
    expect(json.source).toEqual({ alias: 'laptop', home: pair.src.home });
    expect(json.skills).toEqual(result.report.skills);
  });

  it('is blocked (exit code 3) with no configuration', async () => {
    const err: string[] = [];
    const code = await run(['status'], {
      stdout: () => {},
      stderr: (t) => err.push(t),
      env: { XDG_CONFIG_HOME: '/nonexistent-xdg' },
      isTTY: false,
      home: '/nonexistent-home',
    });
    expect(code).toBe(3);
    expect(err.join('')).toContain('claude-transfer init');
  });

  it('writes nothing in either HOME', async () => {
    const { execFileSync } = await import('node:child_process');
    const snapshot = (home: string) => execFileSync('find', [home, '-not', '-path', '*/.git/*', '-printf', '%p %s %T@\\n'], { encoding: 'utf8' });
    const before = [snapshot(pair.src.home), snapshot(pair.dst.home)];
    await collectStatus(new LocalTransport({ home: pair.src.home }), new LocalTransport({ home: pair.dst.home }));
    expect([snapshot(pair.src.home), snapshot(pair.dst.home)]).toEqual(before);
  });
});
