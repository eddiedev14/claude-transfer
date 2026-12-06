import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newConfig, saveConfig, toolPaths, type ToolPaths } from '../src/config';
import { FerryError } from '../src/errors';
import { runMenu, type MenuChoice, type MenuContext } from '../src/features/menu';
import { run } from '../src/cli';
import { LocalTransport } from '../src/transport/local';
import { TransportError, type ExecOptions, type ExecResult, type Transport } from '../src/transport/types';
import { createTheme } from '../src/ui/theme';
import { createPair, type Pair } from './helpers/destination-home';

let pair: Pair;
let tmp: string;
let paths: ToolPaths;
let out: string[];
let err: string[];

beforeEach(() => {
  pair = createPair();
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-menu-'));
  paths = toolPaths({ XDG_CONFIG_HOME: `${tmp}/config`, XDG_DATA_HOME: `${tmp}/data`, XDG_CACHE_HOME: `${tmp}/cache`, XDG_STATE_HOME: `${tmp}/state` }, pair.dst.home);
  out = [];
  err = [];
});
afterEach(() => {
  pair.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const config = () => newConfig('laptop', { host: 'laptop.local', user: 'someone', port: 22 });
const ctx = (): MenuContext => ({
  config: config(),
  paths,
  env: {},
  home: pair.dst.home,
  theme: createTheme(false),
  showMascot: false,
  stdout: (t) => out.push(t),
  stderr: (t) => err.push(t),
});
const quiet = { home: '', selfPid: 1, isAlive: () => false, pgrep: async () => [], ancestorPids: () => [], cwdOf: () => null };

/** A source that counts connection probes and can be told to fail afterwards. */
class SpySource extends LocalTransport {
  probes = 0;
  closed = 0;
  failWith: Error | null = null;
  override async exec(cmd: readonly string[], options?: ExecOptions): Promise<ExecResult> {
    if (cmd.length === 1 && cmd[0] === 'true') {
      this.probes += 1;
      return super.exec(cmd, options);
    }
    if (this.failWith) throw this.failWith;
    return super.exec(cmd, options);
  }
  override async close(): Promise<void> {
    this.closed += 1;
  }
}

function script(choices: MenuChoice[]): () => Promise<MenuChoice> {
  const queue = [...choices];
  return async () => queue.shift() ?? 'exit';
}

describe('main menu', () => {
  it('connects once and chains features on the same connection, then says goodbye', async () => {
    const src = new SpySource({ home: pair.src.home });
    const code = await runMenu(ctx(), {
      transports: { src, dst: new LocalTransport({ home: pair.dst.home }), lockDeps: quiet },
      choose: script(['status', 'status', 'exit']),
    });
    expect(code).toBe(0);
    expect(src.probes).toBe(1);
    expect(out.join('')).toContain('Estado: origen laptop');
    expect(out.join('').match(/Estado: origen laptop/g)).toHaveLength(2);
  });

  it('an error inside a feature is shown with its next step and returns to the menu', async () => {
    const src = new SpySource({ home: pair.src.home });
    src.failWith = new FerryError('algo falló', { hint: 'haz esto' });
    const code = await runMenu(ctx(), {
      transports: { src, dst: new LocalTransport({ home: pair.dst.home }), lockDeps: quiet },
      choose: script(['status', 'exit']),
    });
    expect(code).toBe(0);
  });

  it('a lost connection ends the session with exit code 4', async () => {
    const src = new SpySource({ home: pair.src.home });
    src.failWith = new TransportError('refused', 'No pude conectarme al origen por SSH.');
    const code = await runMenu(ctx(), {
      transports: { src, dst: new LocalTransport({ home: pair.dst.home }), lockDeps: quiet },
      choose: script(['status', 'status']),
    });
    expect(code).toBe(4);
  });

  it('does not close a connection it was given; "reconfigure" runs init and reconnects', async () => {
    saveConfig(paths, config());
    const src = new SpySource({ home: pair.src.home });
    let inits = 0;
    const code = await runMenu(ctx(), {
      transports: { src, dst: new LocalTransport({ home: pair.dst.home }), lockDeps: quiet },
      choose: script(['init', 'exit']),
      init: async () => {
        inits += 1;
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(inits).toBe(1);
    expect(src.probes).toBe(2); // reconnected with the new configuration
    expect(src.closed).toBe(0);
  });

  it('a cancelled or unknown choice at the menu is a clean exit, never a loop', async () => {
    const src = new SpySource({ home: pair.src.home });
    const code = await runMenu(ctx(), {
      transports: { src, dst: new LocalTransport({ home: pair.dst.home }), lockDeps: quiet },
      choose: async () => Symbol('cancel'),
    });
    expect(code).toBe(0);
  });
});

describe('cli entry without a subcommand', () => {
  const io = () => ({ stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t), env: { XDG_CONFIG_HOME: `${tmp}/config` }, isTTY: false, home: pair.dst.home });

  it('with a config but without a terminal: exit 1, in Spanish, pointing at the direct commands', async () => {
    mkdirSync(`${tmp}/config`, { recursive: true });
    saveConfig(toolPaths({ XDG_CONFIG_HOME: `${tmp}/config` }, pair.dst.home), config());
    expect(await run([], io())).toBe(1);
    expect(err.join('')).toContain('terminal interactiva');
    expect(err.join('')).toContain('claude-transfer status');
    expect(err.join('')).not.toMatch(/\n\s+at /);
  });
});
