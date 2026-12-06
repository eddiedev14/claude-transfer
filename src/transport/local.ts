import { runProcess } from './run';
import { buildRsyncArgs } from './rsync';
import type { ExecOptions, ExecResult, RsyncOptions, RsyncResult, Transport } from './types';

export interface LocalTransportOptions {
  /** HOME exposed to child processes: the real one, or a fake one in tests. */
  home: string;
}

/**
 * Runs everything on this machine against a given HOME. It is the destination's
 * transport, and the stand-in for the source in tests (fake HOME).
 */
export class LocalTransport implements Transport {
  readonly kind = 'local' as const;
  private readonly home: string;

  constructor(options: LocalTransportOptions) {
    this.home = options.home;
  }

  private env(): NodeJS.ProcessEnv {
    return { ...process.env, HOME: this.home };
  }

  async exec(cmd: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const [file, ...args] = cmd;
    if (file === undefined) throw new Error('LocalTransport.exec: empty command');
    return runProcess(file, args, {
      env: this.env(),
      cwd: this.home,
      ...(options.stdin === undefined ? {} : { input: options.stdin }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  }

  runPython(script: string, args: readonly string[] = [], options: Omit<ExecOptions, 'stdin'> = {}): Promise<ExecResult> {
    return this.exec(['python3', '-I', '-', ...args], { ...options, stdin: script });
  }

  async rsyncPull(remotePaths: readonly string[], localDest: string, options: RsyncOptions = {}): Promise<RsyncResult> {
    const args = [...buildRsyncArgs(options), ...remotePaths, localDest];
    return runProcess('rsync', args, {
      env: this.env(),
      ...(options.onOutput === undefined ? {} : { onOutput: options.onOutput }),
      timeoutMs: options.timeoutMs ?? 24 * 60 * 60 * 1000,
    });
  }

  async close(): Promise<void> {
    // Nothing to close.
  }
}
