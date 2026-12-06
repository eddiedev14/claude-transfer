import { describe, expect, it } from 'vitest';
import { assertNoDeletions, countPlan, parseItemize, renderPlan, runnableActions, type Plan } from '../src/core/plan';
import { buildRsyncArgs } from '../src/transport/rsync';
import { createTheme } from '../src/ui/theme';

describe('parseItemize', () => {
  it('splits new files, changed files and links; ignores directories and attribute-only changes', () => {
    const out = [
      'cd+++++++++ skill/',
      '>f+++++++++ skill/SKILL.md',
      '>f.st...... skill/scripts/run.sh',
      'cL+++++++++ link -> ../../.agents/skills/x',
      '.d..t...... skill/scripts/',
      '>f..t...... touched-only.txt',
    ].join('\n');
    expect(parseItemize(out)).toEqual({
      added: ['skill/SKILL.md', 'link'],
      updated: ['skill/scripts/run.sh', 'touched-only.txt'],
      deletions: [],
    });
  });

  it('reports *deleting lines so they can be rejected', () => {
    expect(parseItemize('*deleting   old/file.txt\n').deletions).toEqual(['old/file.txt']);
  });

  it('keeps paths with spaces and °', () => {
    expect(parseItemize('>f+++++++++ 7° Semestre/a b.md\n').added).toEqual(['7° Semestre/a b.md']);
  });
});

describe('plan: never deletes', () => {
  const plan: Plan<{ preview?: { deletions: string[] } }> = {
    actions: [
      { kind: 'add', item: 'a', warnings: [], steps: [{ preview: { deletions: [] } }] },
      { kind: 'update', item: 'b', warnings: [], steps: [] },
      { kind: 'skip', item: 'c', reason: 'igual', warnings: [], steps: [] },
      { kind: 'divergent', item: 'd', reason: 'x', warnings: [], steps: [] },
    ],
  };

  it('accepts the four allowed kinds', () => {
    expect(() => assertNoDeletions(plan)).not.toThrow();
    expect(countPlan(plan)).toEqual({ add: 1, update: 1, skip: 1, divergent: 1 });
  });

  it('rejects a step that carries deletions and an unknown action kind', () => {
    const withDeletion = { actions: [{ kind: 'update', item: 'x', warnings: [], steps: [{ preview: { deletions: ['f'] } }] }] } as Plan<unknown>;
    expect(() => assertNoDeletions(withDeletion)).toThrow(/deletions/);
    const withDelete = { actions: [{ kind: 'delete', item: 'x', warnings: [], steps: [] }] } as unknown as Plan<unknown>;
    expect(() => assertNoDeletions(withDelete)).toThrow(/forbidden/);
  });

  it('rsync can never be given a deleting flag', () => {
    for (const flag of ['--delete', '--delete-after', '--del', '--remove-source-files']) {
      expect(() => buildRsyncArgs({ extraArgs: [flag] })).toThrow();
    }
  });

  it('divergent actions run only with force; skips never run', () => {
    expect(runnableActions(plan).map((a) => a.item)).toEqual(['a', 'b']);
    expect(runnableActions(plan, { force: true }).map((a) => a.item)).toEqual(['a', 'b', 'd']);
  });

  it('renders a readable table that promises no deletion', () => {
    const text = renderPlan(plan, createTheme(false));
    expect(text).toMatch(/a\s+agregar/);
    expect(text).toMatch(/c\s+saltar\s+igual/);
    expect(text).toContain('No se borra nada en el destino');
  });
});
