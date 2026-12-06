import { execa } from 'execa';

/** Runs a command with the terminal inherited (ssh-keygen, ssh-copy-id, an ssh password prompt). */
export async function runInteractive(file: string, args: readonly string[]): Promise<number> {
  const result = await execa(file, [...args], { stdio: 'inherit', reject: false });
  return result.exitCode ?? 1;
}

/** Runs a quiet local command; returns its exit code (127 when it cannot be spawned). */
export async function runQuiet(file: string, args: readonly string[], timeoutMs = 10_000): Promise<number> {
  const result = await execa(file, [...args], { stdio: 'ignore', reject: false, timeout: timeoutMs });
  return result.exitCode ?? 127;
}
