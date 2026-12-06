import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countInstalledPlugins, runInventory, type Inventory } from '../src/core/inventory';
import inventoryScript from '../src/remote/inventory.py';
import { LocalTransport } from '../src/transport/local';
import { createFixtureHome, makeGitRepo, writeSession, sessionLines, type FixtureHome } from './helpers/fixture-home';

let fx: FixtureHome;
let transport: LocalTransport;
let inv: Inventory;
let raw: string;

beforeAll(async () => {
  fx = createFixtureHome();
  transport = new LocalTransport({ home: fx.home });
  raw = (await transport.runPython(inventoryScript)).stdout;
  inv = await runInventory(transport);
});
afterAll(() => fx.cleanup());

describe('inventory: secrets never leave the source', () => {
  it('emits no identity, token or credential from ~/.claude.json or .credentials.json', () => {
    for (const sentinel of [
      'FAKE-OAUTH-UUID-SENTINEL',
      'fake.person@',
      'FAKE-USER-ID-SENTINEL',
      'FAKE-MACHINE-ID-SENTINEL',
      'FAKE-PRIMARY-KEY-SENTINEL',
      'FAKE-CACHE-SENTINEL',
      'FAKE-CREDENTIAL-SENTINEL',
      'FAKE-REFRESH-SENTINEL',
      'FAKE-PROJECT-MCP-SENTINEL',
    ]) {
      expect(raw, sentinel).not.toContain(sentinel);
    }
    for (const key of ['oauthAccount', 'userID', 'machineID', 'primaryApiKey', 'accessToken', 'cachedGrowthBook']) {
      expect(raw, key).not.toContain(key);
    }
  });

  it('emits no MCP secret in any form (env, headers, args, url, userinfo, top-level)', () => {
    expect(raw).not.toMatch(/SENTINEL|ghp_FAKE|sk-FAKE/);
  });
});

describe('inventory: MCP redaction', () => {
  it('empties env values and lists them in _redacted', () => {
    const github = inv.mcpServers.github!;
    expect(github.env).toEqual({ GITHUB_TOKEN: '', LOG_LEVEL: '' });
    expect(github._redacted).toEqual(expect.arrayContaining(['env.GITHUB_TOKEN', 'env.LOG_LEVEL']));
  });

  it('blanks the value after a secret-looking flag, --flag=value, and NAME=value args', () => {
    const github = inv.mcpServers.github!;
    expect(github.args).toEqual(['-y', '@example/github-mcp', '--api-key', '', '--token=', '--verbose', '-e', 'DB_PASSWORD=']);
    expect(github._redacted).toEqual(expect.arrayContaining(['args.--api-key', 'args.--token', 'args.DB_PASSWORD']));
  });

  it('empties headers and secret URL query params, keeping the rest of the URL', () => {
    const remote = inv.mcpServers.remote!;
    expect(remote.headers).toEqual({ Authorization: '' });
    expect(remote.url).toBe('https://mcp.example.invalid/sse?token=&mode=fast&api_key=');
    expect(remote._redacted).toEqual(expect.arrayContaining(['headers.Authorization', 'url.token', 'url.api_key']));
  });

  it('redacts URL passwords, "Header: value" args and secret-named top-level fields', () => {
    const bridge = inv.mcpServers.bridge!;
    expect(bridge.args).toEqual(['mcp-remote', 'https://user:@host.example.invalid/x', '--header', 'Authorization: ']);
    expect(bridge.apiKey).toBe('');
    expect(bridge._redacted).toEqual(expect.arrayContaining(['args[1].password', 'args.Authorization', 'apiKey']));
  });

  it('leaves a server without secrets untouched (plus an empty _redacted)', () => {
    expect(inv.mcpServers.plain).toEqual({ type: 'stdio', command: 'node', args: ['server.js', '--port', '3000'], _redacted: [] });
  });

  it('only exposes user-scope servers, never the ones nested in projects', () => {
    expect(Object.keys(inv.mcpServers).sort()).toEqual(['bridge', 'github', 'plain', 'remote']);
  });
});

describe('inventory: skills, plugins, config', () => {
  it('lists real and symlinked skills, never synced/', () => {
    expect(inv.skills.map((s) => s.name)).toEqual(['linked-skill', 'local-skill']);
    const linked = inv.skills.find((s) => s.name === 'linked-skill')!;
    expect(linked.kind).toBe('symlink');
    expect(linked.linkTarget).toBe('../../.agents/skills/linked-skill');
    expect(linked.resolvedPath).toBe(path.join(fx.home, '.agents', 'skills', 'linked-skill'));
    expect(linked.lock).toMatchObject({ source: 'example/skills', sourceType: 'github' });
    const local = inv.skills.find((s) => s.name === 'local-skill')!;
    expect(local).toMatchObject({ kind: 'dir', linkTarget: null, lock: null });
    expect(local.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hashes skills by content: same content, same hash; different content, different hash', async () => {
    const other = createFixtureHome();
    try {
      const again = await runInventory(new LocalTransport({ home: other.home }));
      expect(again.skills.map((s) => s.hash)).toEqual(inv.skills.map((s) => s.hash));
      writeFileSync(path.join(other.home, '.claude', 'skills', 'local-skill', 'SKILL.md'), 'changed');
      const changed = await runInventory(new LocalTransport({ home: other.home }));
      expect(changed.skills.find((s) => s.name === 'local-skill')!.hash).not.toBe(inv.skills.find((s) => s.name === 'local-skill')!.hash);
      expect(changed.skills.find((s) => s.name === 'linked-skill')!.hash).toBe(inv.skills.find((s) => s.name === 'linked-skill')!.hash);
    } finally {
      other.cleanup();
    }
  });

  it('passes plugin files and enabledPlugins through (schema of installed_plugins is unverified: R1)', () => {
    expect(Object.keys(inv.plugins.marketplaces)).toEqual(['acme-market']);
    expect(inv.plugins.enabled).toEqual({ 'demo-plugin@acme-market': true });
    expect(inv.plugins.installed).toBeTruthy();
    expect(countInstalledPlugins(inv.plugins.installed)).toBe(1);
  });

  it('lists config files, with hash/size/mtime, in ~ form', () => {
    const paths = inv.config.files.map((f) => f.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        '~/.claude/CLAUDE.md',
        '~/.claude/settings.json',
        '~/.claude/keybindings.json',
        '~/.claude/agents/reviewer.md',
        '~/.claude/commands/ship.md',
        '~/.claude/output-styles/terse.md',
      ]),
    );
    expect(paths.some((p) => p.includes('credentials'))).toBe(false);
    expect(inv.config.files[0]).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/), size: expect.any(Number), mtime: expect.any(Number) });
  });

  it('returns settings.json whole and finds hook scripts inside HOME that exist', () => {
    expect(inv.config.settings).toMatchObject({ model: 'opus', hooks: expect.any(Object), statusLine: expect.any(Object) });
    expect(inv.config.hookScripts).toEqual(['~/.claude/hooks/notify.sh', '~/.claude/statusline.sh']);
  });

  it('reads the Claude version from the install layout, null when absent', async () => {
    expect(inv.claudeVersion).toBe('2.1.337');
    const empty = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-empty-'));
    try {
      const nothing = await runInventory(new LocalTransport({ home: empty }));
      expect(nothing).toMatchObject({ claudeVersion: null, skills: [], projects: [], mcpServers: {}, home: empty });
      expect(nothing.config.settings).toBeNull();
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('inventory: projects', () => {
  const byPath = () => new Map(inv.projects.map((p) => [p.path, p]));

  it('keeps only existing git projects, from ~/.claude.json keys and session cwds (worktrees count)', () => {
    expect(inv.projects.map((p) => p.path).sort()).toEqual(
      [fx.projects.app, fx.projects.spaced, fx.projects.dirty, fx.projects.worktree, fx.projects.onlyInJson].sort(),
    );
    const paths = [...byPath().keys()];
    expect(paths).not.toContain(fx.projects.notGit);
    expect(paths).not.toContain(fx.projects.gone);
  });

  it('handles paths with spaces and °, and finds the project dir through cwd', () => {
    const spaced = byPath().get(fx.projects.spaced)!;
    expect(spaced.path).toContain('7° Semestre');
    expect(spaced.encodedDir).toBe(path.join(fx.projects.spaced).replace(/[^A-Za-z0-9-]/g, '-'));
    expect(spaced.sessions.map((s) => s.id)).toEqual(['bbbbbbbb-0000-0000-0000-000000000001']);
  });

  it('reports sessions (id, bytes, mtime, lines) and memory', () => {
    const app = byPath().get(fx.projects.app)!;
    expect(app.sessions.map((s) => s.id)).toEqual(['aaaaaaaa-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002']);
    expect(app.sessions.map((s) => s.lines)).toEqual([3, 7]);
    expect(app.sessions[0]!.bytes).toBeGreaterThan(0);
    expect(app).toMatchObject({ hasMemory: true, memoryFiles: 2, exists: true, isGit: true });
    expect(byPath().get(fx.projects.dirty)).toMatchObject({ hasMemory: false, memoryFiles: 0 });
  });

  it('reports git state: branch, head, dirty, remote', () => {
    const app = byPath().get(fx.projects.app)!;
    expect(app.git).toMatchObject({ branch: 'main', dirty: false, ahead: 0, behind: 0, hasRemote: false });
    expect(app.git.head).toMatch(/^[0-9a-f]{40}$/);
    expect(byPath().get(fx.projects.dirty)!.git.dirty).toBe(true);
    expect(byPath().get(fx.projects.worktree)!.git.branch).toBe('wt');
  });

  it('a project known only from ~/.claude.json has no sessions and a null encodedDir', () => {
    expect(byPath().get(fx.projects.onlyInJson)).toMatchObject({ sessions: [], encodedDir: null });
  });

  it('does not compute sizes unless asked, and does with --sizes honoring exclusions', async () => {
    expect(byPath().get(fx.projects.app)).toMatchObject({ sizeBytes: null, sizeBytesExcluded: null });
    mkdirSync(path.join(fx.projects.app, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(path.join(fx.projects.app, 'node_modules', 'dep', 'big.js'), 'x'.repeat(10_000));
    const sized = await runInventory(transport, { sizes: true, excludes: ['node_modules', '.git/index.lock'] });
    const app = sized.projects.find((p) => p.path === fx.projects.app)!;
    expect(app.sizeBytes).toBeGreaterThan(10_000);
    expect(app.sizeBytesExcluded).toBeLessThan(app.sizeBytes! - 9_999);
  });

  it('does not touch the repo index when reading git status', async () => {
    const index = path.join(fx.projects.dirty, '.git', 'index');
    const before = statSync(index).mtimeMs;
    await runInventory(transport);
    expect(statSync(index).mtimeMs).toBe(before);
  });
});

describe('inventory: robustness and speed', () => {
  it('skips unparseable session lines and files', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-bad-'));
    try {
      const repo = path.join(home, 'r');
      makeGitRepo(repo);
      const dir = path.join(home, '.claude', 'projects', 'x');
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 's.jsonl'), `not json "cwd"\n${JSON.stringify({ cwd: repo })}\n`);
      writeFileSync(path.join(home, '.claude.json'), '{ broken');
      const result = await runInventory(new LocalTransport({ home }));
      expect(result.projects.map((p) => p.path)).toEqual([repo]);
      expect(result.mcpServers).toEqual({});
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('runs in under 5 s with ~50 projects', async () => {
    const home = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-perf-'));
    try {
      for (let i = 0; i < 50; i += 1) {
        const repo = path.join(home, 'Repos', `proj ${i}`);
        makeGitRepo(repo, { dirty: i % 2 === 0 });
        writeSession(home, repo, `s-${i}`, sessionLines(repo, `s-${i}`, 50));
      }
      const started = Date.now();
      const result = await runInventory(new LocalTransport({ home }));
      const elapsed = Date.now() - started;
      expect(result.projects).toHaveLength(50);
      expect(elapsed).toBeLessThan(5_000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 120_000);

  it('rejects an unknown schema version with a clear error', async () => {
    const fake = {
      kind: 'local' as const,
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      runPython: async () => ({ stdout: '{"schema": 99}', stderr: '', exitCode: 0 }),
      rsyncPull: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      close: async () => {},
    };
    await expect(runInventory(fake)).rejects.toThrowError(/esquema 99/);
  });
});

