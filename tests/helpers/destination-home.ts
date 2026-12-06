import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createFixtureHome, git, sessionLines, writeMemory, writeSession, type FixtureHome } from './fixture-home';

function clone(from: string, to: string): void {
  rmSync(to, { recursive: true, force: true });
  mkdirSync(path.dirname(to), { recursive: true });
  execFileSync('git', ['clone', '-q', from, to], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
}

function commit(dir: string, file: string): void {
  writeFileSync(path.join(dir, file), `${file}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', `add ${file}`);
}

export interface Pair {
  src: FixtureHome;
  dst: FixtureHome;
  /** Source project path -> destination path (HOME translated). */
  dstPath(srcPath: string): string;
  cleanup(): void;
}

/**
 * A source and a destination fake HOME, in different directories, with a known
 * set of differences (see the comments); everything else is identical.
 */
export function createPair(): Pair {
  const src = createFixtureHome();
  const dst = createFixtureHome();
  const dstPath = (p: string) => p.replace(src.home, dst.home);

  // Skills: extra-skill equal everywhere, local-skill changed in dst,
  // linked-skill removed from dst, only-here exists only in dst.
  for (const home of [src.home, dst.home]) {
    mkdirSync(path.join(home, '.claude', 'skills', 'extra-skill'), { recursive: true });
    writeFileSync(path.join(home, '.claude', 'skills', 'extra-skill', 'SKILL.md'), '# extra\n');
  }
  writeFileSync(path.join(dst.home, '.claude', 'skills', 'local-skill', 'SKILL.md'), 'changed in dst\n');
  rmSync(path.join(dst.home, '.claude', 'skills', 'linked-skill'), { force: true });
  mkdirSync(path.join(dst.home, '.claude', 'skills', 'only-here'), { recursive: true });
  writeFileSync(path.join(dst.home, '.claude', 'skills', 'only-here', 'SKILL.md'), '# only here\n');

  // Config: settings.json equal once HOME is translated, except `theme`;
  // keybindings.json missing in dst; CLAUDE.md different; MCP `bridge` missing in dst.
  const dstSettingsFile = path.join(dst.home, '.claude', 'settings.json');
  const dstSettings = JSON.parse(readFileSync(dstSettingsFile, 'utf8')) as Record<string, unknown>;
  dstSettings.theme = 'light';
  writeFileSync(dstSettingsFile, JSON.stringify(dstSettings));
  rmSync(path.join(dst.home, '.claude', 'keybindings.json'));
  writeFileSync(path.join(dst.home, '.claude', 'CLAUDE.md'), 'dst instructions\n');
  const dstClaudeJson = path.join(dst.home, '.claude.json');
  const claudeJson = JSON.parse(readFileSync(dstClaudeJson, 'utf8')) as { mcpServers: Record<string, unknown> };
  delete claudeJson.mcpServers.bridge;
  writeFileSync(dstClaudeJson, JSON.stringify(claudeJson));

  // Plugins: marketplace and plugin both missing in dst.
  rmSync(path.join(dst.home, '.claude', 'plugins', 'known_marketplaces.json'));
  rmSync(path.join(dst.home, '.claude', 'plugins', 'installed_plugins.json'));
  const dstSettingsAfter = JSON.parse(readFileSync(dstSettingsFile, 'utf8')) as Record<string, unknown>;
  delete dstSettingsAfter.enabledPlugins;
  writeFileSync(dstSettingsFile, JSON.stringify(dstSettingsAfter));

  // Repos
  //  app         dst = clone (same HEAD, clean)   -> updated; session 2 is behind, memory comparable=false
  //  dirty       dst = clone, clean                -> outdated (source has uncommitted work)
  //  onlyInJson  dst = clone, source commits later -> outdated (dst behind, ancestor)
  //  spaced      dst = clone + own commit          -> divergent
  //  worktree    absent in dst                     -> missing
  const { app, dirty, onlyInJson, spaced, worktree } = src.projects;
  for (const project of [app, dirty, onlyInJson, spaced]) {
    clone(project, dstPath(project));
  }
  commit(onlyInJson, 'later.txt');
  commit(dstPath(spaced), 'dst-only.txt');
  rmSync(dstPath(worktree), { recursive: true, force: true });
  rmSync(path.join(dst.home, '.claude', 'projects', worktree.replace(src.home, dst.home).replace(/[^A-Za-z0-9-]/g, '-')), { recursive: true, force: true });

  // Dst sessions for `app`: reset and write session 1 equal, session 2 shorter.
  rmSync(path.join(dst.home, '.claude', 'projects', dstPath(app).replace(/[^A-Za-z0-9-]/g, '-')), { recursive: true, force: true });
  const s1 = 'aaaaaaaa-0000-0000-0000-000000000001';
  const s2 = 'aaaaaaaa-0000-0000-0000-000000000002';
  writeSession(dst.home, dstPath(app), s1, sessionLines(dstPath(app), s1));
  writeSession(dst.home, dstPath(app), s2, sessionLines(dstPath(app), s2, 0));
  writeMemory(dst.home, dstPath(app), { 'MEMORY.md': '- [Nota](nota.md)\n' });

  return { src, dst, dstPath, cleanup: () => { src.cleanup(); dst.cleanup(); } };
}
