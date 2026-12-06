import { describe, expect, it } from 'vitest';
import { classifyRepo, parseInstalledPlugins, type RepoProbe } from '../src/core/diff';
import type { RepoFacts } from '../src/core/git-state';
import { translateHomeInText } from '../src/core/paths';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const facts = (head: string | null, dirty = false, changeHash: string | null = null): RepoFacts => ({ head, dirty, changeHash });
const probe = (src: RepoFacts | null, dst: RepoFacts | null, dstIsAncestor: boolean | null = null): RepoProbe => ({ src, dst, dstIsAncestor });

describe('classifyRepo (no sync record)', () => {
  it('missing when the destination has no repo', () => {
    expect(classifyRepo(probe(facts(A), null))).toBe('missing');
  });

  it('updated when HEAD matches and both trees are clean', () => {
    expect(classifyRepo(probe(facts(A), facts(A)))).toBe('updated');
  });

  it('outdated when the source has uncommitted work and the destination is clean at the same HEAD', () => {
    expect(classifyRepo(probe(facts(A, true), facts(A)))).toBe('outdated');
  });

  it('divergent when the destination has uncommitted work the source lacks', () => {
    expect(classifyRepo(probe(facts(A), facts(A, true)))).toBe('divergent');
  });

  it('updated when both are dirty with the same change hash; divergent when it differs or is unknown', () => {
    expect(classifyRepo(probe(facts(A, true, 'h'), facts(A, true, 'h')))).toBe('updated');
    expect(classifyRepo(probe(facts(A, true, 'h1'), facts(A, true, 'h2')))).toBe('divergent');
    expect(classifyRepo(probe(facts(A, true), facts(A, true)))).toBe('divergent');
  });

  it('outdated when the destination HEAD is an ancestor and its tree is clean', () => {
    expect(classifyRepo(probe(facts(B), facts(A), true))).toBe('outdated');
  });

  it('divergent when the destination HEAD is not an ancestor (or that was not checked)', () => {
    expect(classifyRepo(probe(facts(B), facts(A), false))).toBe('divergent');
    expect(classifyRepo(probe(facts(B), facts(A), null))).toBe('divergent');
  });

  it('divergent when the destination is behind but has uncommitted changes', () => {
    expect(classifyRepo(probe(facts(B), facts(A, true), true))).toBe('divergent');
  });

  describe('repos without commits (HEAD null)', () => {
    it('both unborn and clean: nothing to compare, nothing to copy: updated', () => {
      expect(classifyRepo(probe(facts(null), facts(null)))).toBe('updated');
    });

    it('both unborn: a dirty destination holds its own work (divergent) unless it has the same files as the source', () => {
      expect(classifyRepo(probe(facts(null, true), facts(null, true)))).toBe('divergent');
      expect(classifyRepo(probe(facts(null, true, 'h'), facts(null, true, 'h')))).toBe('updated');
      expect(classifyRepo(probe(facts(null, true, 'h1'), facts(null, true, 'h2')))).toBe('divergent');
      expect(classifyRepo(probe(facts(null, true), facts(null)))).toBe('outdated');
    });

    it('unborn destination, source already committed: nothing of the destination can be lost unless it is dirty', () => {
      expect(classifyRepo(probe(facts(A), facts(null)))).toBe('outdated');
      expect(classifyRepo(probe(facts(A), facts(null, true)))).toBe('divergent');
    });

    it('committed destination, unborn source: not provably the same history', () => {
      expect(classifyRepo(probe(facts(null, true), facts(A)))).toBe('divergent');
    });
  });
});

describe('parseInstalledPlugins (tolerant: schema unverified, risk R1)', () => {
  it('reads { plugins: { "p@m": [ { scope, version } ] } }', () => {
    const { plugins, recognized } = parseInstalledPlugins({ version: 1, plugins: { 'a@m': [{ scope: 'user', version: '1.2.0' }] } });
    expect(recognized).toBe(true);
    expect(plugins.get('a@m')).toEqual({ version: '1.2.0' });
  });

  it('ignores non-user scopes and @builtin plugins', () => {
    const { plugins } = parseInstalledPlugins({ plugins: { 'a@m': [{ scope: 'project' }], 'b@builtin': [{ scope: 'user' }], 'c@m': { scope: 'user' } } });
    expect([...plugins.keys()]).toEqual(['c@m']);
  });

  it('accepts a flat map and an array of records', () => {
    expect([...parseInstalledPlugins({ 'a@m': { version: '1' } }).plugins.keys()]).toEqual(['a@m']);
    expect([...parseInstalledPlugins([{ id: 'a@m', version: '2' }]).plugins.keys()]).toEqual(['a@m']);
  });

  it('is recognized when empty or absent; not recognized when content is unreadable', () => {
    expect(parseInstalledPlugins(null).recognized).toBe(true);
    expect(parseInstalledPlugins({}).recognized).toBe(true);
    expect(parseInstalledPlugins({ version: 1, plugins: {} }).recognized).toBe(true);
    expect(parseInstalledPlugins('weird').recognized).toBe(false);
    expect(parseInstalledPlugins({ plugins: { nonsense: 1 } }).recognized).toBe(false);
  });
});

describe('translateHomeInText', () => {
  it('translates on path boundaries, several times, with spaces around', () => {
    expect(translateHomeInText('bash "/home/ana/x.sh" && ls /home/ana', '/home/ana', '/home/bob')).toBe('bash "/home/bob/x.sh" && ls /home/bob');
  });

  it('does not touch longer names or paths that merely contain the prefix', () => {
    expect(translateHomeInText('/home/anabel/x /mnt/home/ana/x /home/ana2', '/home/ana', '/home/bob')).toBe('/home/anabel/x /mnt/home/ana/x /home/ana2');
  });

  it('leaves ~ and $HOME alone and is a no-op for equal homes', () => {
    expect(translateHomeInText('~/a $HOME/b', '/home/ana', '/home/bob')).toBe('~/a $HOME/b');
    expect(translateHomeInText('/home/ana/a', '/home/ana', '/home/ana')).toBe('/home/ana/a');
  });

  it('handles homes with spaces', () => {
    expect(translateHomeInText('cd "/Users/Ana Maria/x"', '/Users/Ana Maria', '/home/ana')).toBe('cd "/home/ana/x"');
  });
});
