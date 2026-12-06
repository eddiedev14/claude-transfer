import pc from 'picocolors';

export type Theme = ReturnType<typeof pc.createColors>;

/** Colors are on only for a TTY, without NO_COLOR and without TERM=dumb. */
export function colorEnabled(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  if (!isTTY) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false;
  if (env.TERM === 'dumb') return false;
  return true;
}

export function createTheme(enabled: boolean): Theme {
  return pc.createColors(enabled);
}
