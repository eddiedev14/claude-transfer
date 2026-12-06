import { S } from './strings';
import type { Theme } from './theme';

export type FerryMood = 'normal' | 'celebrating';

/** Ferry's ASCII art: 5 lines, max 40 columns (spec §4.3). */
export const FERRY_ART: Record<FerryMood, readonly string[]> = {
  normal: [
    '       ~',
    '      _|_',
    '  ___|o_o|___',
    '  \\____v____/',
    ' ~~~~~~~~~~~~~~~~~',
  ],
  celebrating: [
    '   *  \\|/  *',
    '      _|_',
    '  ___|^_^|___',
    '  \\____w____/',
    ' ~~~~~~~~~~~~~~~~~',
  ],
};

export function renderFerry(mood: FerryMood, theme: Theme): string {
  const lines = FERRY_ART[mood];
  const last = lines.length - 1;
  return lines.map((line, i) => (i === last ? theme.blue(line) : theme.cyan(line))).join('\n');
}

export function pickPhrase(phrases: readonly string[], rng: () => number = Math.random): string {
  const index = Math.min(phrases.length - 1, Math.floor(rng() * phrases.length));
  return phrases[index] ?? '';
}

export function greeting(rng?: () => number): string {
  return pickPhrase(S.ferry.greetings, rng);
}

export function celebration(rng?: () => number): string {
  return pickPhrase(S.ferry.celebrations, rng);
}

/** Mascot off with `ui.mascot: false`, NO_COLOR, or without a TTY (spec §4.3). */
export function shouldShowMascot(options: {
  configMascot: boolean;
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
}): boolean {
  if (!options.configMascot) return false;
  if (!options.isTTY) return false;
  if (options.env.NO_COLOR !== undefined && options.env.NO_COLOR !== '') return false;
  return true;
}
