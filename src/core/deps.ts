import { existsSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../transport/run';

/** Package managers whose lockfiles trigger a reinstall offer (spec §7.5.6). */
export type Manager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'uv' | 'poetry';

export const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * Lockfiles in priority order, per ecosystem. A repo gets at most one installer per ecosystem:
 * two JavaScript managers (or uv and poetry) writing the same environment would fight.
 */
const JS_LOCKFILES: readonly { file: string; manager: Manager }[] = [
  { file: 'package-lock.json', manager: 'npm' },
  { file: 'pnpm-lock.yaml', manager: 'pnpm' },
  { file: 'yarn.lock', manager: 'yarn' },
  { file: 'bun.lock', manager: 'bun' },
  { file: 'bun.lockb', manager: 'bun' },
];
const PY_LOCKFILES: readonly { file: string; manager: Manager }[] = [
  { file: 'uv.lock', manager: 'uv' },
  { file: 'poetry.lock', manager: 'poetry' },
];

export interface DepsEnv {
  /** Absolute path of an executable on the destination's PATH, or null. */
  which(command: string): Promise<string | null>;
  /** Major version of `yarn`, or null when unknown. */
  yarnMajor(cwd: string): Promise<number | null>;
}

export interface DepInstall {
  repoPath: string;
  lockfile: string;
  manager: Manager;
  /** argv, without a shell. */
  command: string[];
  /** Human-readable form of `command`. */
  display: string;
  /** The manager exists on the destination. */
  available: boolean;
  /** Other lockfiles of the same ecosystem that are ignored. */
  ignored: string[];
}

export interface DepsDetection {
  installs: DepInstall[];
  /** requirements.txt without uv.lock: reported only, no venv is created (spec §7.5.6). */
  informational: { repoPath: string; file: string }[];
}

export function installCommand(manager: Manager, yarnMajor: number | null): string[] {
  switch (manager) {
    case 'npm':
      return ['npm', 'ci'];
    case 'pnpm':
      return ['pnpm', 'install', '--frozen-lockfile'];
    case 'yarn':
      return yarnMajor !== null && yarnMajor >= 2 ? ['yarn', 'install', '--immutable'] : ['yarn', 'install', '--frozen-lockfile'];
    case 'bun':
      return ['bun', 'install'];
    case 'uv':
      return ['uv', 'sync'];
    case 'poetry':
      return ['poetry', 'install'];
  }
}

/** Detects lockfiles in the root of one repo (not in subdirectories, as in the spec). */
export async function detectDeps(repoPath: string, env: DepsEnv): Promise<DepsDetection> {
  const result: DepsDetection = { installs: [], informational: [] };
  const present = (file: string) => existsSync(path.join(repoPath, file));

  for (const group of [JS_LOCKFILES, PY_LOCKFILES]) {
    const found = group.filter((entry) => present(entry.file));
    const chosen = found[0];
    if (!chosen) continue;
    // bun.lock and bun.lockb are the same manager, not a conflict.
    const ignored = found.filter((entry) => entry.manager !== chosen.manager).map((entry) => entry.file);
    const available = (await env.which(chosen.manager)) !== null;
    const major = chosen.manager === 'yarn' && available ? await env.yarnMajor(repoPath) : null;
    const command = installCommand(chosen.manager, major);
    result.installs.push({
      repoPath,
      lockfile: chosen.file,
      manager: chosen.manager,
      command,
      display: command.join(' '),
      available,
      ignored: [...new Set(ignored)],
    });
  }
  if (present('requirements.txt') && !present('uv.lock')) {
    result.informational.push({ repoPath, file: 'requirements.txt' });
  }
  return result;
}

/** `which` and `yarn --version` on the real destination, with the destination's HOME. */
export function realDepsEnv(home: string, env: NodeJS.ProcessEnv = process.env): DepsEnv {
  const childEnv: NodeJS.ProcessEnv = { ...env, HOME: home };
  return {
    async which(command) {
      for (const dir of (childEnv.PATH ?? '').split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, command);
        if (existsSync(candidate)) return candidate;
      }
      return null;
    },
    async yarnMajor(cwd) {
      try {
        const result = await runProcess('yarn', ['--version'], { cwd, env: childEnv, timeoutMs: 30_000 });
        const major = Number.parseInt(result.stdout.trim().split('.')[0] ?? '', 10);
        return Number.isFinite(major) ? major : null;
      } catch {
        return null;
      }
    },
  };
}

export interface InstallResult {
  ok: boolean;
  /** Last lines of stderr (or of the failure) when not ok. */
  detail: string;
}

/**
 * Runs one install in the repo directory: argv only, stdin closed, with a timeout. Output
 * goes to `onOutput` as it arrives. An error never throws, so one repo cannot stop the rest.
 */
export async function runInstall(
  install: DepInstall,
  options: { home: string; env?: NodeJS.ProcessEnv; onOutput?: (chunk: string) => void; timeoutMs?: number },
): Promise<InstallResult> {
  const [file, ...args] = install.command;
  if (file === undefined) return { ok: false, detail: 'empty command' };
  try {
    const result = await runProcess(file, args, {
      cwd: install.repoPath,
      env: { ...(options.env ?? process.env), HOME: options.home },
      timeoutMs: options.timeoutMs ?? INSTALL_TIMEOUT_MS,
      ...(options.onOutput ? { onOutput: options.onOutput } : {}),
    });
    if (result.exitCode === 0) return { ok: true, detail: '' };
    const tail = (result.stderr || result.stdout).trim().split('\n').slice(-5).join('\n');
    return { ok: false, detail: tail || `exit ${result.exitCode}` };
  } catch (error) {
    return { ok: false, detail: (error as Error).message };
  }
}
