/** Process exit codes (spec §4.1). */
export const ExitCode = {
  ok: 0,
  error: 1,
  aborted: 2,
  blocked: 3,
  connection: 4,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export interface FerryErrorOptions {
  exitCode?: ExitCodeValue;
  /** Next step for the user (already in Spanish, from strings.ts). */
  hint?: string;
  cause?: unknown;
}

/**
 * An error whose message is meant for the user: Spanish, with cause and next step.
 * Anything else that reaches the top level is reported generically.
 */
export class FerryError extends Error {
  readonly exitCode: ExitCodeValue;
  readonly hint?: string;

  constructor(message: string, options: FerryErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'FerryError';
    this.exitCode = options.exitCode ?? ExitCode.error;
    if (options.hint !== undefined) this.hint = options.hint;
  }
}

/** True when `DEBUG` enables claude-transfer diagnostics (stack traces allowed). */
export function isDebug(env: NodeJS.ProcessEnv): boolean {
  const value = env.DEBUG;
  if (!value) return false;
  return value
    .split(/[\s,]+/)
    .some((part) => part === '*' || part === 'claude-transfer' || part === 'claude-transfer*');
}
