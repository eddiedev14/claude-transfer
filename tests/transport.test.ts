import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalTransport } from '../src/transport/local';
import { buildRsyncArgs } from '../src/transport/rsync';
import { SshTransport, buildSshOptionArgs, classifySshFailure } from '../src/transport/ssh';
import { TransportError } from '../src/transport/types';

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-tr-'));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

describe('LocalTransport', () => {
  it('runs commands with the fake HOME', async () => {
    const t = new LocalTransport({ home: tmp });
    const result = await t.exec(['sh', '-c', 'printf %s "$HOME"']);
    expect(result).toMatchObject({ stdout: tmp, exitCode: 0 });
  });

  it('returns non-zero exit codes instead of throwing', async () => {
    const t = new LocalTransport({ home: tmp });
    expect((await t.exec(['sh', '-c', 'echo oops >&2; exit 3'])).exitCode).toBe(3);
  });

  it('closes stdin when none is given (a command that reads stdin gets EOF)', async () => {
    const t = new LocalTransport({ home: tmp });
    expect((await t.exec(['cat'], { timeoutMs: 5000 })).stdout).toBe('');
  });

  it('runs a Python script from stdin with arguments, isolated (-I)', async () => {
    const t = new LocalTransport({ home: tmp });
    const result = await t.runPython('import sys; print(sys.flags.isolated, sys.argv[1:])', ['--a', 'b c']);
    expect(result.stdout.trim()).toBe("1 ['--a', 'b c']");
  });

  it('kills a command on timeout with a TransportError', async () => {
    const t = new LocalTransport({ home: tmp });
    await expect(t.exec(['sleep', '5'], { timeoutMs: 100 })).rejects.toMatchObject({ kind: 'timeout' });
  });

  it('reports a missing binary as a spawn error', async () => {
    const t = new LocalTransport({ home: tmp });
    await expect(t.exec(['definitely-not-a-command-xyz'])).rejects.toMatchObject({ kind: 'spawn' });
  });

  it('pulls with rsync, keeping symlinks and handling spaces and °', async () => {
    const src = path.join(tmp, 'src dir °');
    const dest = path.join(tmp, 'dest');
    mkdirSync(src, { recursive: true });
    mkdirSync(dest);
    writeFileSync(path.join(src, 'a b.txt'), 'hello');
    execFileSync('ln', ['-s', 'a b.txt', path.join(src, 'link')]);
    const t = new LocalTransport({ home: tmp });
    const result = await t.rsyncPull([`${src}/`], `${dest}/`);
    expect(result.exitCode).toBe(0);
    expect(readFileSync(path.join(dest, 'a b.txt'), 'utf8')).toBe('hello');
    expect(execFileSync('readlink', [path.join(dest, 'link')], { encoding: 'utf8' }).trim()).toBe('a b.txt');
  });
});

describe('buildRsyncArgs', () => {
  it('builds the flags from the spec', () => {
    expect(buildRsyncArgs({ progress: true, excludes: ['node_modules', '.git/index.lock'], backupDir: '/b/x', dryRun: true, itemize: true })).toEqual([
      '-a', '--info=progress2', '--partial', '-n', '--itemize-changes',
      '--exclude=node_modules', '--exclude=.git/index.lock', '--backup', '--backup-dir=/b/x',
    ]);
  });

  it.each(['--delete', '--delete-after', '--delete-excluded', '--del', '--remove-source-files'])('refuses %s (never delete)', (flag) => {
    expect(() => buildRsyncArgs({ extraArgs: [flag] })).toThrowError(/nunca borra/);
  });

  it('allows harmless extra flags', () => {
    expect(buildRsyncArgs({ extraArgs: ['--chmod=D700'] })).toContain('--chmod=D700');
  });
});

describe('SSH options', () => {
  const target = { host: 'h.local', user: 'u', port: 2222, identityFile: '~/.ssh/id_ed25519' };

  it('uses BatchMode, a ControlMaster socket, a connect timeout, port and identity', () => {
    const args = buildSshOptionArgs(target, { cacheDir: '/cache/ct' });
    const joined = args.join(' ');
    expect(joined).toContain('BatchMode=yes');
    expect(joined).toContain('ConnectTimeout=8');
    expect(joined).toContain('ControlMaster=auto');
    expect(joined).toContain('ControlPath=/cache/ct/cm-%C');
    expect(joined).toContain('ControlPersist=120');
    expect(args).toEqual(expect.arrayContaining(['-p', '2222', '-i', path.join(os.homedir(), '.ssh/id_ed25519')]));
  });

  it('drops BatchMode only when asked', () => {
    expect(buildSshOptionArgs(target, { cacheDir: '/c', batchMode: false }).join(' ')).not.toContain('BatchMode');
  });

  it('quotes a ControlPath with spaces for ssh', () => {
    const args = buildSshOptionArgs(target, { cacheDir: '/my cache' });
    expect(args).toContain('ControlPath="/my cache/cm-%C"');
  });

  it('quotes every remote argument for the remote shell', () => {
    expect(SshTransport.remoteCommand(['ls', '-la', '/home/u/7° Semestre/app con espacios', "o'neil"])).toBe(
      `ls -la '/home/u/7° Semestre/app con espacios' 'o'\\''neil'`,
    );
  });

  it('builds the rsync -e string from the same options', () => {
    const t = new SshTransport(target, { cacheDir: path.join(tmp, 'cache') });
    const shell = t.rsyncShell();
    expect(shell.startsWith('ssh ')).toBe(true);
    expect(shell).toContain('BatchMode=yes');
    expect(shell).toContain('-p 2222');
  });
});

describe('classifySshFailure', () => {
  it.each([
    ['ssh: connect to host h port 22: Connection refused', 'refused'],
    ['ssh: connect to host h port 22: Connection timed out', 'timeout'],
    ['ssh: connect to host h port 22: No route to host', 'timeout'],
    ['ssh: Could not resolve hostname h: Name or service not known', 'dns'],
    ['u@h: Permission denied (publickey,password).', 'denied'],
    ['Host key verification failed.', 'hostkey-unknown'],
    ['@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.', 'hostkey-changed'],
    ['something else entirely', 'ssh-unknown'],
  ])('%j -> %s', (stderr, kind) => {
    expect(classifySshFailure(stderr)).toBe(kind);
  });

  it('TransportError carries the kind and maps connection failures to exit code 4', () => {
    const error = new TransportError('refused', 'x', { stderr: 'e' });
    expect(error.exitCode).toBe(4);
    expect(error.kind).toBe('refused');
  });
});
