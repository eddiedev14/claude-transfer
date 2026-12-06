import { z } from 'zod';
import { FerryError } from '../errors';
import inventoryScript from '../remote/inventory.py';
import type { Transport } from '../transport/types';
import { S } from '../ui/strings';

export const INVENTORY_SCHEMA = 1;

const nullableString = z.string().nullable();

const SkillSchema = z.object({
  name: z.string(),
  kind: z.enum(['dir', 'symlink']),
  linkTarget: nullableString,
  resolvedPath: nullableString,
  hash: nullableString,
  lock: z.record(z.string(), z.unknown()).nullable().default(null),
});

const ProjectSchema = z.object({
  path: z.string(),
  encodedDir: nullableString,
  exists: z.boolean(),
  isGit: z.boolean(),
  git: z.object({
    branch: nullableString,
    head: nullableString,
    dirty: z.boolean(),
    ahead: z.number(),
    behind: z.number(),
    hasRemote: z.boolean(),
  }),
  sessions: z.array(
    z.object({ id: z.string(), bytes: z.number(), mtime: z.number(), lines: z.number() }),
  ),
  hasMemory: z.boolean(),
  memoryFiles: z.number(),
  memory: z.array(z.object({ name: z.string(), hash: nullableString })).default([]),
  sizeBytes: z.number().nullable(),
  sizeBytesExcluded: z.number().nullable(),
});

// Unknown keys are ignored (zod strips them): Claude Code's formats can change (spec §3).
const InventorySchema = z.object({
  schema: z.literal(INVENTORY_SCHEMA),
  home: z.string(),
  claudeVersion: nullableString,
  skills: z.array(SkillSchema),
  plugins: z.object({
    marketplaces: z.record(z.string(), z.unknown()),
    // installed_plugins.json is passed through raw: its schema is unverified (risk R1).
    installed: z.unknown(),
    enabled: z.record(z.string(), z.unknown()),
  }),
  config: z.object({
    files: z.array(
      z.object({ path: z.string(), hash: nullableString, size: z.number(), mtime: z.number() }),
    ),
    settings: z.record(z.string(), z.unknown()).nullable(),
    hookScripts: z.array(z.string()),
  }),
  mcpServers: z.record(z.string(), z.record(z.string(), z.unknown())),
  projects: z.array(ProjectSchema),
});

export type Inventory = z.infer<typeof InventorySchema>;
export type InventoryProject = Inventory['projects'][number];
export type InventorySkill = Inventory['skills'][number];

export interface InventoryOptions {
  /** Compute project sizes (slow). */
  sizes?: boolean;
  /** Exclusion patterns for sizeBytesExcluded. */
  excludes?: readonly string[];
  timeoutMs?: number;
}

/** Runs inventory.py through a transport (source over SSH, destination locally). */
export async function runInventory(transport: Transport, options: InventoryOptions = {}): Promise<Inventory> {
  const args: string[] = [];
  if (options.sizes) args.push('--sizes');
  for (const pattern of options.excludes ?? []) args.push('--exclude', pattern);

  const result = await transport.runPython(inventoryScript, args, { timeoutMs: options.timeoutMs ?? 60_000 });
  if (result.exitCode !== 0) {
    throw new FerryError(S.transport.inventoryFailed, { hint: S.transport.inventoryHint });
  }

  let json: unknown;
  try {
    json = JSON.parse(result.stdout);
  } catch (error) {
    throw new FerryError(S.transport.inventoryInvalid, { hint: S.transport.inventoryHint, cause: error });
  }
  const schema = (json as { schema?: unknown } | null)?.schema;
  if (schema !== INVENTORY_SCHEMA) {
    throw new FerryError(S.transport.inventorySchema(schema), { hint: S.transport.inventoryHint });
  }
  const parsed = InventorySchema.safeParse(json);
  if (!parsed.success) {
    throw new FerryError(S.transport.inventoryInvalid, { hint: S.transport.inventoryHint, cause: parsed.error });
  }
  return parsed.data;
}

/**
 * Best-effort count of installed plugins. installed_plugins.json is unverified
 * (risk R1), so this tolerates several shapes; M5 replaces it with a real parser.
 */
export function countInstalledPlugins(installed: unknown): number {
  if (Array.isArray(installed)) return installed.length;
  if (installed === null || typeof installed !== 'object') return 0;
  const record = installed as Record<string, unknown>;
  const nested = record.plugins;
  if (nested !== null && typeof nested === 'object') return Object.keys(nested).length;
  return Object.keys(record).filter((key) => key !== 'version').length;
}
