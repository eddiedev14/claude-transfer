import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigSchema, DEFAULT_EXCLUDES, loadConfig, newConfig, requireConfig, resolveSource, saveConfig, toolPaths } from '../src/config';
import { ExitCode, FerryError } from '../src/errors';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-cfg-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('toolPaths', () => {
  it('uses XDG defaults under HOME', () => {
    const paths = toolPaths({}, '/home/u');
    expect(paths.configFile).toBe('/home/u/.config/claude-transfer/config.json');
    expect(paths.backupsDir).toBe('/home/u/.local/share/claude-transfer/backups');
    expect(paths.stateFile).toBe('/home/u/.local/state/claude-transfer/state.json');
    expect(paths.cacheDir).toBe('/home/u/.cache/claude-transfer');
  });

  it('honors absolute XDG variables and ignores relative ones', () => {
    const paths = toolPaths({ XDG_CONFIG_HOME: '/x/cfg', XDG_CACHE_HOME: 'relative' }, '/home/u');
    expect(paths.configDir).toBe('/x/cfg/claude-transfer');
    expect(paths.cacheDir).toBe('/home/u/.cache/claude-transfer');
  });
});

describe('ConfigSchema', () => {
  it('applies the defaults from the spec', () => {
    const config = newConfig('laptop', { host: 'mi-laptop.local', user: 'u' });
    expect(config.sources.laptop).toEqual({ host: 'mi-laptop.local', user: 'u', port: 22 });
    expect(config.repos.excludes).toEqual([...DEFAULT_EXCLUDES]);
    expect(config.backups.retention).toBe(10);
    expect(config.ui.mascot).toBe(true);
  });

  it.each(['-oProxyCommand=evil', 'a b', 'host;rm', ''])('rejects the host %j', (host) => {
    expect(ConfigSchema.safeParse({ version: 1, defaultSource: 'a', sources: { a: { host, user: 'u' } } }).success).toBe(false);
  });

  it('rejects a user that looks like an option', () => {
    expect(ConfigSchema.safeParse({ version: 1, defaultSource: 'a', sources: { a: { host: 'h', user: '-x' } } }).success).toBe(false);
  });

  it('rejects a defaultSource that is not a source', () => {
    expect(ConfigSchema.safeParse({ version: 1, defaultSource: 'b', sources: { a: { host: 'h', user: 'u' } } }).success).toBe(false);
  });

  it('ignores unknown keys', () => {
    const parsed = ConfigSchema.parse({ version: 1, defaultSource: 'a', sources: { a: { host: 'h', user: 'u' } }, future: true });
    expect('future' in parsed).toBe(false);
  });
});

describe('load/save', () => {
  it('returns null when there is no config and blocks (exit 3) in requireConfig', () => {
    const paths = toolPaths({ XDG_CONFIG_HOME: tmp }, tmp);
    expect(loadConfig(paths)).toBeNull();
    try {
      requireConfig(paths);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(FerryError);
      expect((error as FerryError).exitCode).toBe(ExitCode.blocked);
    }
  });

  it('round-trips atomically with private permissions', () => {
    const paths = toolPaths({ XDG_CONFIG_HOME: tmp }, tmp);
    const config = newConfig('laptop', { host: '192.168.1.20', user: 'u', port: 2222, identityFile: '~/.ssh/id_ed25519' });
    saveConfig(paths, config);
    expect(loadConfig(paths)).toEqual(config);
    expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(paths.configFile, 'utf8')).version).toBe(1);
  });

  it('reports a broken file in Spanish with a next step', () => {
    const paths = toolPaths({ XDG_CONFIG_HOME: tmp }, tmp);
    saveConfig(paths, newConfig('a', { host: 'h', user: 'u' }));
    writeFileSync(paths.configFile, '{ nope');
    expect(() => loadConfig(paths)).toThrowError(/no es válida/);
  });

  it('resolveSource picks the default or a named source, and explains unknown ones', () => {
    const config = newConfig('laptop', { host: 'h', user: 'u' });
    expect(resolveSource(config).alias).toBe('laptop');
    expect(() => resolveSource(config, 'nope')).toThrowError(/No existe el origen/);
  });
});
