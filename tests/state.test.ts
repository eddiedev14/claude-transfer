import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolPaths, type ToolPaths } from '../src/config';
import { findRecord, loadState, saveRecord, type SyncRecord } from '../src/core/state';

let root: string;
let paths: ToolPaths;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'claude-transfer-state-'));
  paths = toolPaths({}, root);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const record = (over: Partial<SyncRecord> = {}): SyncRecord => ({
  source: 'laptop',
  srcPath: '/home/a/app',
  dstPath: '/home/b/app',
  head: 'a'.repeat(40),
  changeHash: null,
  syncedAt: '2026-01-01T00:00:00.000Z',
  claudeVersion: '2.1.337',
  ...over,
});

describe('state.json', () => {
  it('is empty when missing or corrupt', () => {
    expect(loadState(paths).records).toEqual([]);
    mkdirSync(paths.stateDir, { recursive: true });
    writeFileSync(paths.stateFile, '{not json');
    expect(loadState(paths).records).toEqual([]);
  });

  it('saves one record per (source, source path, destination path) and replaces it', () => {
    saveRecord(paths, record());
    saveRecord(paths, record({ dstPath: '/home/b/other' }));
    saveRecord(paths, record({ head: 'b'.repeat(40) }));
    const state = loadState(paths);
    expect(state.records).toHaveLength(2);
    expect(findRecord(state, { source: 'laptop', srcPath: '/home/a/app', dstPath: '/home/b/app' })?.head).toBe('b'.repeat(40));
    expect(findRecord(state, { source: 'other', srcPath: '/home/a/app', dstPath: '/home/b/app' })).toBeNull();
  });

  it('writes with mode 600 and valid JSON', () => {
    saveRecord(paths, record());
    expect(statSync(paths.stateFile).mode & 0o777).toBe(0o600);
    expect(() => JSON.parse(readFileSync(paths.stateFile, 'utf8'))).not.toThrow();
  });
});
