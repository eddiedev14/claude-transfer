import { translateHomeInText } from './paths';

type Json = unknown;

function asRecord(value: Json): Record<string, Json> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, Json>) : null;
}

/** Translates srcHome in every string value (keys are left alone). */
export function translateStrings(value: Json, srcHome: string, dstHome: string): Json {
  if (typeof value === 'string') return translateHomeInText(value, srcHome, dstHome);
  if (Array.isArray(value)) return value.map((v) => translateStrings(v, srcHome, dstHome));
  const record = asRecord(value);
  if (record === null) return value;
  return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, translateStrings(v, srcHome, dstHome)]));
}

/** Arrays merged as a union (spec §7.4.2), by dotted key path. */
const UNION_PATHS = new Set(['permissions.allow', 'permissions.deny', 'permissions.ask', 'permissions.additionalDirectories', 'additionalDirectories']);

/** Top-level keys that Plugins manages. */
const EXCLUDED_KEYS = new Set(['enabledPlugins']);

function union(dst: Json[], src: Json[]): Json[] {
  const seen = new Set(dst.map((v) => JSON.stringify(v)));
  const out = [...dst];
  for (const item of src) {
    const key = JSON.stringify(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function mergeValue(src: Json, dst: Json, keyPath: string): Json {
  const srcRecord = asRecord(src);
  const dstRecord = asRecord(dst);
  if (srcRecord !== null && dstRecord !== null) {
    const out: Record<string, Json> = { ...dstRecord };
    for (const [key, value] of Object.entries(srcRecord)) {
      const childPath = keyPath === '' ? key : `${keyPath}.${key}`;
      out[key] = key in dstRecord ? mergeValue(value, dstRecord[key], childPath) : value;
    }
    return out;
  }
  if (Array.isArray(src) && Array.isArray(dst) && UNION_PATHS.has(keyPath)) return union(dst, src);
  return src; // scalars and other arrays: the source wins
}

export interface MergeOptions {
  srcHome: string;
  dstHome: string;
}

/**
 * Deep merge of settings.json, source wins (spec §7.4.2):
 * objects merge recursively; permission arrays are a union; everything else comes
 * from the source; `enabledPlugins` is left alone; srcHome paths become dstHome.
 * Pure: neither input is modified, and keys only in the destination are kept.
 */
export function mergeSettings(src: Record<string, Json>, dst: Record<string, Json> | null, options: MergeOptions): Record<string, Json> {
  const translated = translateStrings(src, options.srcHome, options.dstHome) as Record<string, Json>;
  const incoming = Object.fromEntries(Object.entries(translated).filter(([key]) => !EXCLUDED_KEYS.has(key)));
  return mergeValue(incoming, dst ?? {}, '') as Record<string, Json>;
}
