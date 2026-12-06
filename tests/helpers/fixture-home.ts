import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeProjectDir } from '../../src/core/paths';

const FIXTURE_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'src-home');

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', ...args], { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();
}

/** A real git repo with one commit (and optionally an uncommitted file). */
export function makeGitRepo(dir: string, options: { dirty?: boolean } = {}): void {
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  mkdirSync(path.join(dir, 'src'), { recursive: true });
  writeFileSync(path.join(dir, 'src', 'index.ts'), 'export {};\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'initial');
  if (options.dirty) writeFileSync(path.join(dir, 'wip.txt'), 'work in progress\n');
}

/**
 * Session lines with the project path as a value, as an object key and embedded
 * in text (spec §3.3, §8). Reused by the jsonl-rewrite tests in later milestones.
 */
export function sessionLines(projectPath: string, sessionId: string, extraTurns = 0): string[] {
  const lines = [
    { type: 'user', cwd: projectPath, sessionId, message: { role: 'user', content: `mira ${projectPath}/README.md` } },
    {
      type: 'assistant',
      cwd: projectPath,
      sessionId,
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', name: 'Bash', input: { file_path: `${projectPath}/src/index.ts`, command: `cat "${projectPath}/README.md"` } }],
      },
    },
    { type: 'file-history-snapshot', snapshot: { trackedFileBackups: { [`${projectPath}/src/index.ts`]: { version: 1 } } } },
  ];
  for (let i = 0; i < extraTurns; i += 1) {
    lines.push({ type: 'user', cwd: projectPath, sessionId, message: { role: 'user', content: `turno ${i}` } });
  }
  return lines.map((line) => JSON.stringify(line));
}

export function writeSession(home: string, projectPath: string, sessionId: string, lines: string[]): string {
  const dir = path.join(home, '.claude', 'projects', encodeProjectDir(projectPath));
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

export function writeMemory(home: string, projectPath: string, files: Record<string, string>): void {
  const dir = path.join(home, '.claude', 'projects', encodeProjectDir(projectPath), 'memory');
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
}

function substituteTemplates(root: string, home: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) substituteTemplates(full, home);
    else if (entry.isFile() && /\.(json|jsonl|md)$/.test(entry.name)) {
      const text = readFileSync(full, 'utf8');
      if (text.includes('{{HOME}}')) writeFileSync(full, text.replaceAll('{{HOME}}', home), { mode: statSync(full).mode });
    }
  }
}

export interface FixtureHome {
  /** Fake HOME (real path of a temp directory). */
  home: string;
  /** Absolute project paths created inside it. */
  projects: {
    app: string;
    spaced: string;
    dirty: string;
    notGit: string;
    gone: string;
    worktree: string;
    onlyInJson: string;
  };
  cleanup(): void;
}

/**
 * Builds a fake source HOME from tests/fixtures/src-home plus things that cannot live
 * in the repo (real git repos, symlinks, sessions whose names encode the temp path).
 */
export function createFixtureHome(): FixtureHome {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-test-')));
  const home = path.join(root, 'home');
  cpSync(FIXTURE_SRC, home, { recursive: true, verbatimSymlinks: true });
  substituteTemplates(home, home);

  // Relative symlink into ~/.agents, as the third-party `skills` CLI creates them.
  symlinkSync('../../.agents/skills/linked-skill', path.join(home, '.claude', 'skills', 'linked-skill'));

  const repos = path.join(home, 'Repos');
  const projects = {
    app: path.join(repos, 'app'),
    spaced: path.join(repos, '7° Semestre', 'app con espacios'),
    dirty: path.join(repos, 'dirty-repo'),
    notGit: path.join(repos, 'not-git'),
    gone: path.join(repos, 'gone'),
    worktree: path.join(repos, 'app-worktree'),
    onlyInJson: path.join(repos, 'only-in-json'),
  };
  makeGitRepo(projects.app);
  makeGitRepo(projects.spaced);
  makeGitRepo(projects.dirty, { dirty: true });
  makeGitRepo(projects.onlyInJson);
  mkdirSync(projects.notGit, { recursive: true });
  git(projects.app, 'worktree', 'add', '-q', '-b', 'wt', projects.worktree);

  writeSession(home, projects.app, 'aaaaaaaa-0000-0000-0000-000000000001', sessionLines(projects.app, 'aaaaaaaa-0000-0000-0000-000000000001'));
  writeSession(home, projects.app, 'aaaaaaaa-0000-0000-0000-000000000002', sessionLines(projects.app, 'aaaaaaaa-0000-0000-0000-000000000002', 4));
  writeMemory(home, projects.app, { 'MEMORY.md': '- [Nota](nota.md)\n', 'nota.md': `Vive en ${projects.app}\n` });
  writeSession(home, projects.spaced, 'bbbbbbbb-0000-0000-0000-000000000001', sessionLines(projects.spaced, 'bbbbbbbb-0000-0000-0000-000000000001'));
  // A worktree has `.git` as a file; it only becomes a candidate through a session cwd.
  writeSession(home, projects.worktree, 'ffffffff-0000-0000-0000-000000000001', sessionLines(projects.worktree, 'ffffffff-0000-0000-0000-000000000001'));
  writeSession(home, projects.dirty, 'cccccccc-0000-0000-0000-000000000001', sessionLines(projects.dirty, 'cccccccc-0000-0000-0000-000000000001'));
  writeSession(home, projects.notGit, 'dddddddd-0000-0000-0000-000000000001', sessionLines(projects.notGit, 'dddddddd-0000-0000-0000-000000000001'));
  // A session whose project directory no longer exists on disk.
  writeSession(home, projects.gone, 'eeeeeeee-0000-0000-0000-000000000001', sessionLines(projects.gone, 'eeeeeeee-0000-0000-0000-000000000001'));

  return { home, projects, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
