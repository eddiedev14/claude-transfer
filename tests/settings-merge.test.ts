import { describe, expect, it } from 'vitest';
import { mergeSettings } from '../src/core/settings-merge';

const homes = { srcHome: '/home/ed', dstHome: '/home/eddie' };

describe('mergeSettings', () => {
  it('merges objects recursively and keeps keys that only exist in the destination', () => {
    const merged = mergeSettings({ env: { A: '1' }, theme: 'dark' }, { env: { B: '2' }, extra: true }, homes);
    expect(merged).toEqual({ env: { A: '1', B: '2' }, theme: 'dark', extra: true });
  });

  it('makes the source win for scalars and for arrays that are not permission lists', () => {
    const merged = mergeSettings({ model: 'opus', flags: ['a'] }, { model: 'sonnet', flags: ['b', 'c'] }, homes);
    expect(merged).toEqual({ model: 'opus', flags: ['a'] });
  });

  it('unions permissions.allow|deny|ask and additionalDirectories without duplicates, destination order first', () => {
    const src = {
      permissions: { allow: ['Bash(ls)', 'Bash(git status)'], deny: ['Read(.env)'], ask: ['Bash(rm)'], additionalDirectories: ['/x'] },
    };
    const dst = {
      permissions: { allow: ['Bash(git status)', 'Bash(mine)'], deny: [], defaultMode: 'plan', additionalDirectories: ['/y', '/x'] },
    };
    const merged = mergeSettings(src, dst, homes) as { permissions: Record<string, unknown> };
    expect(merged.permissions.allow).toEqual(['Bash(git status)', 'Bash(mine)', 'Bash(ls)']);
    expect(merged.permissions.deny).toEqual(['Read(.env)']);
    expect(merged.permissions.ask).toEqual(['Bash(rm)']);
    expect(merged.permissions.additionalDirectories).toEqual(['/y', '/x']);
    expect(merged.permissions.defaultMode).toBe('plan');
  });

  it('never takes enabledPlugins from the source and leaves the destination one alone', () => {
    const merged = mergeSettings({ enabledPlugins: { 'a@m': true }, theme: 'dark' }, { enabledPlugins: { 'b@m': false } }, homes);
    expect(merged.enabledPlugins).toEqual({ 'b@m': false });
    expect(mergeSettings({ enabledPlugins: { 'a@m': true } }, {}, homes)).toEqual({});
    expect(mergeSettings({ enabledPlugins: { 'a@m': true } }, null, homes)).toEqual({});
  });

  it('translates the source HOME in values on path boundaries, in nested values and arrays', () => {
    const merged = mergeSettings(
      {
        statusLine: { type: 'command', command: '/home/ed/.claude/status.sh' },
        hooks: { Stop: [{ hooks: [{ command: 'bash /home/ed/x.sh /home/eddie/keep /home/edward/y' }] }] },
        permissions: { additionalDirectories: ['/home/ed/proj'] },
      },
      null,
      homes,
    ) as any;
    expect(merged.statusLine.command).toBe('/home/eddie/.claude/status.sh');
    expect(merged.hooks.Stop[0].hooks[0].command).toBe('bash /home/eddie/x.sh /home/eddie/keep /home/edward/y');
    expect(merged.permissions.additionalDirectories).toEqual(['/home/eddie/proj']);
  });

  it('does not modify its inputs', () => {
    const src = { permissions: { allow: ['a'] }, p: '/home/ed/a' };
    const dst = { permissions: { allow: ['b'] } };
    const before = JSON.stringify([src, dst]);
    mergeSettings(src, dst, homes);
    expect(JSON.stringify([src, dst])).toBe(before);
  });

  it('is idempotent: merging the result again changes nothing', () => {
    const src = { theme: 'dark', permissions: { allow: ['a'] }, env: { A: '1' } };
    const once = mergeSettings(src, { permissions: { allow: ['b'] } }, homes);
    expect(mergeSettings(src, once, homes)).toEqual(once);
  });
});
