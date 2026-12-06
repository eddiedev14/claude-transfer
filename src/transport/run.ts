import path from 'node:path';
import { execa } from 'execa';
import { S } from '../ui/strings';
import { TransportError, type ExecResult } from './types';

export interface RunOptions {
  input?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  onOutput?: (chunk: string) => void;
}

export const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Spawns a process with an argv array (never through a shell). A non-zero exit
 * code is returned, not thrown; timeouts and spawn failures throw TransportError.
 */
export async function runProcess(file: string, args: readonly string[], options: RunOptions = {}): Promise<ExecResult> {
  const subprocess = execa(file, [...args], {
    reject: false,
    stripFinalNewline: false,
    timeout: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    ...(options.input === undefined ? { stdin: 'ignore' as const } : { input: options.input }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  const onOutput = options.onOutput;
  if (onOutput) subprocess.stdout?.on('data', (chunk: Buffer | string) => onOutput(chunk.toString()));
  const result = await subprocess;

  const name = path.basename(file);
  if (result.timedOut) {
    throw new TransportError('timeout', S.transport.timeout(name, Math.round((options.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000)), {
      hint: S.transport.timeoutHint,
    });
  }
  if (result.exitCode === undefined) {
    throw new TransportError('spawn', S.transport.spawnFailed(name, result.shortMessage ?? 'error desconocido'), {
      hint: S.transport.spawnFailedHint(name),
    });
  }
  return {
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    exitCode: result.exitCode,
  };
}
