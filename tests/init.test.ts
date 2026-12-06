import { describe, expect, it } from 'vitest';
import { aptInstallCommand, defaultAlias, describeRequirement, parseRequirements } from '../src/features/init';

describe('init helpers', () => {
  it('defaultAlias: short hostname, "origen" for IPs', () => {
    expect(defaultAlias('mi-laptop.local')).toBe('mi-laptop');
    expect(defaultAlias('192.168.1.20')).toBe('origen');
    expect(defaultAlias('fe80::1')).toBe('origen');
    expect(defaultAlias('host')).toBe('host');
  });

  it('parseRequirements reads the script output', () => {
    expect(parseRequirements('missing:rsync\nold:python3\nnoise\n')).toEqual([
      { tool: 'rsync', outdated: false },
      { tool: 'python3', outdated: true },
    ]);
    expect(parseRequirements('')).toEqual([]);
  });

  it('builds the apt command with unique packages', () => {
    expect(aptInstallCommand([{ tool: 'rsync', outdated: false }, { tool: 'git', outdated: false }, { tool: 'git', outdated: false }])).toBe(
      'sudo apt install -y rsync git',
    );
  });

  it('describes an outdated python', () => {
    expect(describeRequirement({ tool: 'python3', outdated: true })).toBe('python3 (3.8 o superior)');
    expect(describeRequirement({ tool: 'git', outdated: false })).toBe('git');
  });
});
