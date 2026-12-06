import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../src/cli';
import { newConfig, saveConfig, toolPaths } from '../src/config';
import { S } from '../src/ui/strings';

let tmp: string;
let out: string[];
let err: string[];

beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-err-'));
  out = [];
  err = [];
  const env = { XDG_CONFIG_HOME: `${tmp}/config`, XDG_CACHE_HOME: `${tmp}/cache`, XDG_STATE_HOME: `${tmp}/state`, XDG_DATA_HOME: `${tmp}/data` };
  mkdirSync(`${tmp}/cache`, { recursive: true });
  // A source that refuses connections: port 1 on this machine.
  saveConfig(toolPaths(env, tmp), newConfig('laptop', { host: '127.0.0.1', user: 'nobody', port: 1 }));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const io = (isTTY = false) => ({
  stdout: (t: string) => out.push(t),
  stderr: (t: string) => err.push(t),
  env: { XDG_CONFIG_HOME: `${tmp}/config`, XDG_CACHE_HOME: `${tmp}/cache`, XDG_STATE_HOME: `${tmp}/state`, XDG_DATA_HOME: `${tmp}/data` },
  isTTY,
  home: tmp,
});

describe('errors reach the user with a cause and a next step', () => {
  it.each([['status'], ['sync', 'skills', '--yes'], ['sync', 'repos', '--yes'], ['sync', 'config', '--yes']])(
    '%s with an unreachable source: exit 4, Spanish, next step, no stack trace',
    async (...argv) => {
      expect(await run(argv, io())).toBe(4);
      const text = err.join('');
      expect(text).toMatch(/^✖ No pude conectarme al origen por SSH/);
      expect(text).toContain('→ ');
      expect(text).toContain(S.transport.sshHints.refused);
      expect(text).not.toMatch(/\n\s+at /);
      expect(out.join('')).toBe('');
    },
  );

  it('every SSH failure kind has a next step', () => {
    for (const kind of ['refused', 'timeout', 'dns', 'denied', 'hostkey-unknown', 'hostkey-changed', 'ssh-unknown', 'spawn']) {
      expect(S.transport.sshHints[kind], kind).toBeTruthy();
    }
  });
});
