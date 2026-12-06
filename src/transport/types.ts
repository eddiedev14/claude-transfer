import { ExitCode, FerryError } from '../errors';

export interface ExecOptions {
  /** Text sent to the command's stdin. Without it, stdin is closed. */
  stdin?: string;
  /** Default 30 s. On expiry the process is killed and a TransportError('timeout') is thrown. */
  timeoutMs?: number;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RsyncOptions {
  /** Passed as --exclude=<pattern>. */
  excludes?: readonly string[];
  /** -n: nothing is written. */
  dryRun?: boolean;
  /** --itemize-changes, to build plans from a dry run. */
  itemize?: boolean;
  /** --backup --backup-dir=<dir>: overwritten files are moved there first. */
  backupDir?: string;
  /** --info=progress2. */
  progress?: boolean;
  /** --partial (default true). */
  partial?: boolean;
  /** Extra rsync flags. Anything that deletes (--delete*, --remove-*) is rejected. */
  extraArgs?: readonly string[];
  timeoutMs?: number;
  /** Receives stdout chunks as they arrive (progress). */
  onOutput?: (chunk: string) => void;
}

export interface RsyncResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface Transport {
  readonly kind: 'ssh' | 'local';
  /** Runs an argv on the source. Every argument is quoted for the remote shell. */
  exec(cmd: readonly string[], options?: ExecOptions): Promise<ExecResult>;
  /** Runs a Python script (sent via stdin) with `python3 -I -`. */
  runPython(script: string, args?: readonly string[], options?: Omit<ExecOptions, 'stdin'>): Promise<ExecResult>;
  /** `rsync -a` from `remotePaths` (on the source) into the local `localDest`. Never deletes. */
  rsyncPull(remotePaths: readonly string[], localDest: string, options?: RsyncOptions): Promise<RsyncResult>;
  /** Closes the multiplexed connection, if any. */
  close(): Promise<void>;
}

export type TransportErrorKind =
  | 'timeout'
  | 'spawn'
  | 'refused'
  | 'dns'
  | 'denied'
  | 'hostkey-unknown'
  | 'hostkey-changed'
  | 'ssh-unknown';

export class TransportError extends FerryError {
  readonly kind: TransportErrorKind;
  readonly stderr: string;

  constructor(kind: TransportErrorKind, message: string, options: { stderr?: string; hint?: string; cause?: unknown } = {}) {
    super(message, {
      exitCode: kind === 'timeout' || kind === 'spawn' ? ExitCode.error : ExitCode.connection,
      ...(options.hint === undefined ? {} : { hint: options.hint }),
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });
    this.name = 'TransportError';
    this.kind = kind;
    this.stderr = options.stderr ?? '';
  }
}
