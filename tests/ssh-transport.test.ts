import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { runInventory } from '../src/core/inventory';
import { SshTransport } from '../src/transport/ssh';
import { createFixtureHome, type FixtureHome } from './helpers/fixture-home';

// No sshd on the test machine: a fake `ssh` that behaves like the real client from the
// caller's side (options + destination + command joined by spaces, run by a shell).
const FAKE_SSH = `#!/bin/sh
if [ -n "$FAKE_SSH_STDERR" ]; then printf '%s\\n' "$FAKE_SSH_STDERR" >&2; exit 255; fi
printf '%s\\n' "$@" >> "$FAKE_SSH_LOG"
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p|-i|-O|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
shift  # destination
exec sh -c "$*"
`;

let tmp: string;
let log: string;
let fx: FixtureHome;
let transport: SshTransport;
const oldPath = process.env.PATH;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-ssh-'));
  const bin = path.join(tmp, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'ssh'), FAKE_SSH);
  chmodSync(path.join(bin, 'ssh'), 0o755);
  log = path.join(tmp, 'ssh.log');
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.FAKE_SSH_LOG = log;
  fx = createFixtureHome();
  transport = new SshTransport({ host: 'origin.local', user: 'tester', port: 2222 }, { cacheDir: path.join(tmp, 'cache') });
});

afterAll(() => {
  process.env.PATH = oldPath;
  delete process.env.FAKE_SSH_LOG;
  delete process.env.FAKE_SSH_STDERR;
  fx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(log, '');
  delete process.env.FAKE_SSH_STDERR;
});

describe('SshTransport (fake ssh client)', () => {
  it('passes the spec options and user@host, and the command arrives intact', async () => {
    const nasty = "7° Semestre/app con espacios/it's $HOME; echo pwned";
    const result = await transport.exec(['printf', '%s', nasty]);
    expect(result).toMatchObject({ stdout: nasty, exitCode: 0 });
    const args = readFileSync(log, 'utf8').split('\n');
    expect(args).toEqual(expect.arrayContaining(['BatchMode=yes', 'ConnectTimeout=8', 'ControlMaster=auto', 'ControlPersist=120', '-p', '2222', 'tester@origin.local']));
    expect(args.some((a) => a.startsWith('ControlPath=') && a.endsWith('/cm-%C'))).toBe(true);
  });

  it('sends a script through stdin (python3 -I -)', async () => {
    const result = await transport.runPython('import sys; print(sys.argv[1:])', ['a b']);
    expect(result.stdout.trim()).toBe("['a b']");
  });

  it('exit 255 becomes a classified TransportError (exit code 4 for connection problems)', async () => {
    process.env.FAKE_SSH_STDERR = 'ssh: connect to host origin.local port 22: Connection refused';
    await expect(transport.exec(['true'])).rejects.toMatchObject({ kind: 'refused', exitCode: 4 });
    process.env.FAKE_SSH_STDERR = 'tester@origin.local: Permission denied (publickey).';
    await expect(transport.exec(['true'])).rejects.toMatchObject({ kind: 'denied' });
  });

  it('a normal non-zero exit is returned as is', async () => {
    expect((await transport.exec(['sh', '-c', 'exit 7'])).exitCode).toBe(7);
  });

  it('runs the inventory end to end through ssh', async () => {
    // The fake ssh runs on this machine, so the remote HOME is the real one: point it at the fixture.
    const previous = process.env.HOME;
    process.env.HOME = fx.home;
    try {
      const inventory = await runInventory(transport);
      expect(inventory.home).toBe(fx.home);
      expect(inventory.skills.length).toBe(2);
      expect(inventory.projects.length).toBe(5);
    } finally {
      process.env.HOME = previous;
    }
  });

  it('pulls files with rsync over -e, with spaces and °', async () => {
    const dest = path.join(tmp, 'pulled');
    mkdirSync(dest);
    const result = await transport.rsyncPull([`${fx.projects.spaced}/`], `${dest}/`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(dest, 'README.md'), 'utf8')).toBe('# repo\n');
    expect(readFileSync(log, 'utf8')).toContain('BatchMode=yes');
  });

  it('rsync -n changes nothing', async () => {
    const dest = path.join(tmp, 'dry');
    mkdirSync(dest);
    const result = await transport.rsyncPull([`${fx.projects.app}/`], `${dest}/`, { dryRun: true, itemize: true });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('README.md');
    expect(() => readFileSync(path.join(dest, 'README.md'))).toThrow();
  });
});
