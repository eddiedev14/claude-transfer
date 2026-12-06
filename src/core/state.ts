import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { ToolPaths } from '../config';

/**
 * Record of the last synchronization of one repo pair (spec §7.5.5 step 8). It is what
 * tells "the destination is as we left it" from "somebody worked there" (spec §7.5.3).
 */
const RecordSchema = z.object({
  source: z.string(),
  srcPath: z.string(),
  dstPath: z.string(),
  /** Destination HEAD after the copy. */
  head: z.string().nullable(),
  /** Hash of the destination's uncommitted changes after the copy; null when clean. */
  changeHash: z.string().nullable(),
  syncedAt: z.string(),
  claudeVersion: z.string().nullable(),
});

// Unknown keys are ignored: the file may come from a newer version of the tool.
const StateSchema = z.object({
  version: z.literal(1),
  records: z.array(RecordSchema),
});

export type SyncRecord = z.infer<typeof RecordSchema>;
export type SyncState = z.infer<typeof StateSchema>;

export interface RecordKey {
  source: string;
  srcPath: string;
  dstPath: string;
}

const sameKey = (r: RecordKey, k: RecordKey): boolean => r.source === k.source && r.srcPath === k.srcPath && r.dstPath === k.dstPath;

/**
 * Reads state.json. A missing or unreadable file is an empty state: the divergence rules
 * then fall back to the "no record" branch, which is the conservative one.
 */
export function loadState(paths: ToolPaths): SyncState {
  try {
    const parsed = StateSchema.safeParse(JSON.parse(readFileSync(paths.stateFile, 'utf8')));
    if (parsed.success) return parsed.data;
  } catch {
    // Missing or not JSON.
  }
  return { version: 1, records: [] };
}

export function findRecord(state: SyncState, key: RecordKey): SyncRecord | null {
  return state.records.find((r) => sameKey(r, key)) ?? null;
}

/** Inserts or replaces the record of one pair and writes the file atomically (tmp + rename). */
export function saveRecord(paths: ToolPaths, record: SyncRecord): void {
  const state = loadState(paths);
  const records = [...state.records.filter((r) => !sameKey(r, record)), record];
  const text = `${JSON.stringify({ version: 1, records }, null, 2)}\n`;
  JSON.parse(text);
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(paths.stateDir, `.state.json.${process.pid}.tmp`);
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, paths.stateFile);
}
