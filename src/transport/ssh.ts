import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { expandTilde, shellJoin, shellQuote } from '../core/paths';
import { S } from '../ui/strings';
import { runProcess } from './run';
import { buildRsyncArgs } from './rsync';
import {
  TransportError,
  type ExecOptions,
  type ExecResult,
  type RsyncOptions,
  type RsyncResult,
  type Transport,
  type TransportErrorKind,
} from './types';

export interface SshTarget {
  host: string;
  user: string;
  port: number;
  identityFile?: string | undefined;
}

export interface SshTransportOptions {
  /** Where ControlMaster sockets live (~/.cache/claude-transfer). */
  cacheDir: string;
  /** BatchMode=yes (default). Only the interactive part of `init` turns it off. */
  batchMode?: boolean;
  connectTimeoutSec?: number;
}

// ssh treats whitespace in an `-o Key=value` as a separator unless quoted.
function optionValue(value: string): string {
  return /\s/.test(value) ? `"${value}"` : value;
}

/**
 * ssh options shared by ssh and rsync -e (spec §5.1): single multiplexed
 * connection, no prompts, bounded connect time. Does not include the destination.
 */
export function buildSshOptionArgs(target: SshTarget, options: SshTransportOptions): string[] {
  const args: string[] = [];
  if (options.batchMode !== false) args.push('-o', 'BatchMode=yes');
  args.push(
    '-o', `ConnectTimeout=${options.connectTimeoutSec ?? 8}`,
    '-o', 'ControlMaster=auto',
    '-o', `ControlPath=${optionValue(path.join(options.cacheDir, 'cm-%C'))}`,
    '-o', 'ControlPersist=120',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=4',
    '-p', String(target.port),
  );
  if (target.identityFile !== undefined) args.push('-i', expandTilde(target.identityFile));
  return args;
}

export function sshDestination(target: SshTarget): string {
  return `${target.user}@${target.host}`;
}

/** Maps ssh's stderr (exit code 255) to a failure kind `init` can act on. */
export function classifySshFailure(stderr: string): TransportErrorKind {
  const text = stderr.toLowerCase();
  if (text.includes('remote host identification has changed')) return 'hostkey-changed';
  if (text.includes('host key verification failed')) return 'hostkey-unknown';
  if (text.includes('permission denied')) return 'denied';
  if (text.includes('connection refused')) return 'refused';
  if (
    text.includes('could not resolve hostname') ||
    text.includes('name or service not known') ||
    text.includes('temporary failure in name resolution')
  ) {
    return 'dns';
  }
  if (
    text.includes('timed out') ||
    text.includes('no route to host') ||
    text.includes('network is unreachable')
  ) {
    return 'timeout';
  }
  return 'ssh-unknown';
}

function lastLine(text: string): string {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? '';
}

export class SshTransport implements Transport {
  readonly kind = 'ssh' as const;

  constructor(
    private readonly target: SshTarget,
    private readonly options: SshTransportOptions,
  ) {
    mkdirSync(options.cacheDir, { recursive: true, mode: 0o700 });
  }

  private optionArgs(): string[] {
    return buildSshOptionArgs(this.target, this.options);
  }

  /** The remote command line: each argv element quoted for the remote shell. */
  static remoteCommand(cmd: readonly string[]): string {
    return shellJoin(cmd);
  }

  private fail(stderr: string): TransportError {
    const kind = classifySshFailure(stderr);
    const detail = lastLine(stderr);
    return new TransportError(kind, detail ? `${S.transport.sshFailed} (${detail})` : S.transport.sshFailed, {
      stderr,
      ...(S.transport.sshHints[kind] === undefined ? {} : { hint: S.transport.sshHints[kind] }),
    });
  }

  async exec(cmd: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const result = await runProcess(
      'ssh',
      ['-T', ...this.optionArgs(), sshDestination(this.target), SshTransport.remoteCommand(cmd)],
      {
        ...(options.stdin === undefined ? {} : { input: options.stdin }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      },
    );
    // 255 is ssh's own failure code (a remote command could return it too, but it is rare).
    if (result.exitCode === 255) throw this.fail(result.stderr);
    return result;
  }

  runPython(script: string, args: readonly string[] = [], options: Omit<ExecOptions, 'stdin'> = {}): Promise<ExecResult> {
    return this.exec(['python3', '-I', '-', ...args], { ...options, stdin: script });
  }

  /** The `-e` value for rsync: the same ssh options, one string rsync splits on whitespace. */
  rsyncShell(): string {
    return ['ssh', ...this.optionArgs()].map(shellQuote).join(' ');
  }

  async rsyncPull(remotePaths: readonly string[], localDest: string, options: RsyncOptions = {}): Promise<RsyncResult> {
    const dest = sshDestination(this.target);
    // -s (protect args): remote paths reach rsync verbatim, not through the remote shell.
    const args = [
      ...buildRsyncArgs(options),
      '-s',
      '-e', this.rsyncShell(),
      ...remotePaths.map((p) => `${dest}:${p}`),
      localDest,
    ];
    const result = await runProcess('rsync', args, {
      ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
      timeoutMs: options.timeoutMs ?? 24 * 60 * 60 * 1000,
    });
    if (result.exitCode === 255) throw this.fail(result.stderr);
    return result;
  }

  async close(): Promise<void> {
    try {
      await runProcess('ssh', ['-O', 'exit', ...this.optionArgs(), sshDestination(this.target)], { timeoutMs: 5_000 });
    } catch {
      // No master running, or ssh missing: nothing to clean up.
    }
  }
}
