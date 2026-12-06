import { describe, expect, it } from 'vitest';
import {
  assertNoDeletions,
  checkRsyncResult,
  countPlan,
  nothingRunnableMessage,
  parseItemize,
  parsePartialErrors,
  partialWarnings,
  renderPlan,
  RsyncConnectionLostError,
  RsyncFailedError,
  runnableActions,
  type Plan,
} from '../src/core/plan';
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

describe('rsync partial transfers (exit 23/24)', () => {
  const permission = [
    'rsync: [sender] opendir "/src/repo/mysql-data" failed: Permission denied (13)',
    'rsync: [sender] send_files failed to open "/src/repo/secret.key": Permission denied (13)',
    'rsync: [sender] readlink_stat("/src/repo/odd") failed: Permission denied (13)',
    'file has vanished: "/src/repo/tmp/x.lock"',
    'rsync error: some files/attrs were not transferred (see previous errors) (code 23) at main.c(1381) [sender=3.2.8]',
  ].join('\n');

  it('extracts the affected paths from stderr', () => {
    const { unreadable, vanished } = parsePartialErrors(permission);
    expect(unreadable).toEqual(['/src/repo/mysql-data', '/src/repo/secret.key', '/src/repo/odd']);
    expect(vanished).toEqual(['/src/repo/tmp/x.lock']);
  });

  it('decodes the octal escapes rsync prints for non-ASCII paths outside a UTF-8 locale', () => {
    const stderr = 'rsync: [sender] opendir "/src/7\\#302\\#260 Semestre/repo/mysql-data" failed: Permission denied (13)';
    expect(parsePartialErrors(stderr).unreadable).toEqual(['/src/7° Semestre/repo/mysql-data']);
  });

  it('23 and 24 are partial successes with Spanish warnings that suggest repos.excludes', () => {
    const partial = checkRsyncResult('/src/repo/', { exitCode: 23, stderr: permission })!;
    expect(partial.exitCode).toBe(23);
    const text = partialWarnings(partial).join('\n');
    expect(text).toContain('«mysql-data»');
    expect(text).toContain('repos.excludes');
    expect(text).toContain('«tmp/x.lock»');
    expect(checkRsyncResult('/src/repo/', { exitCode: 24, stderr: 'file has vanished: "/src/repo/a"' })!.vanished).toEqual(['/src/repo/a']);
    expect(checkRsyncResult('/src/repo/', { exitCode: 0, stderr: '' })).toBeNull();
  });

  it('an error on the transfer root itself is not partial (nothing could be listed)', () => {
    const stderr = 'rsync: [sender] change_dir "/src/repo" failed: No such file or directory (2)\nrsync error: some files/attrs were not transferred (see previous errors) (code 23)';
    expect(() => checkRsyncResult('/src/repo/', { exitCode: 23, stderr })).toThrow(RsyncFailedError);
  });

  it('12, 30 and 35 mean the link died: a Spanish "connection lost" error with a connection hint (not "no pude leer")', () => {
    for (const exitCode of [12, 30, 35]) {
      const error = (() => {
        try {
          checkRsyncResult('/src/repo/', { exitCode, stderr: 'rsync error: error in rsync protocol data stream (code 12) at io.c(228)' });
        } catch (e) {
          return e as RsyncConnectionLostError;
        }
        throw new Error('did not throw');
      })();
      expect(error).toBeInstanceOf(RsyncConnectionLostError);
      expect(error).not.toBeInstanceOf(RsyncFailedError); // never a per-item skip: it would hit every item
      expect(error.message).toContain('se perdió la conexión con el origen a mitad de la copia');
      expect(error.message).toContain('lo ya copiado no se repite');
      expect(error.hint).toContain('encendido');
      expect(error.exitCode).toBe(1);
    }
  });

  it('other exit codes fail with a hint that matches the cause', () => {
    const failure = (stderr: string, exitCode = 11) => {
      try {
        checkRsyncResult('/src/repo/', { exitCode, stderr });
      } catch (error) {
        return error as RsyncFailedError;
      }
      throw new Error('did not throw');
    };
    expect(failure('rsync: [sender] odd failure').hint).toContain('encendido');
    const denied = failure('rsync: [receiver] mkdir "/dst" failed: Permission denied (13)');
    expect(denied.hint).toContain('permisos');
    expect(denied.hint).not.toContain('encendido');
  });
});

describe('nothingRunnableMessage', () => {
  const action = (kind: 'skip' | 'divergent' | 'add', extra: object = {}) => ({ kind, item: kind, warnings: [], steps: [], ...extra });

  it('says "up to date" only when every skip is an up-to-date one', () => {
    expect(nothingRunnableMessage({ actions: [action('skip', { upToDate: true })] })).toContain('al día');
    expect(nothingRunnableMessage({ actions: [] })).toContain('al día');
  });

  it('names divergent items and the way to apply them', () => {
    const text = nothingRunnableMessage({ actions: [action('divergent'), action('divergent'), action('skip', { upToDate: true })] });
    expect(text).not.toContain('al día');
    expect(text).toContain('2 elementos se saltaron porque divergen');
    expect(text).toContain('--force');
  });

  it('names skips that carry a problem', () => {
    const text = nothingRunnableMessage({ actions: [action('skip', { reason: 'x' })] });
    expect(text).not.toContain('al día');
    expect(text).toContain('1 elemento se saltó');
  });

  it('with --force the divergent ones are not "left out"', () => {
    expect(nothingRunnableMessage({ actions: [action('divergent')] }, { force: true })).toContain('al día');
  });
});
