// Full dump and restore of everything this plugin keeps in bb.storage.kv:
// thread entries (`d:<threadId>`: description, recap, manual flag, …), daily
// statistics (`stats:<date>`) and any key a later version adds. Values are
// copied as they are, so unknown keys and fields survive a round trip.

export const DUMP_FORMAT = 'bb-thread-description-kv';
export const DUMP_VERSION = 1;

export interface Kv {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  list(prefix?: string): Promise<string[]>;
}

export interface Dump {
  format: typeof DUMP_FORMAT;
  version: number;
  plugin: string;
  pluginVersion: string;
  exportedAt: string;
  counts: { total: number; threads: number; stats: number; other: number };
  entries: Record<string, unknown>;
}

export interface ImportResult { written: number; skipped: number; threads: number; stats: number; other: number }

const kind = (key: string) => (key.startsWith('d:') ? 'threads' : key.startsWith('stats:') ? 'stats' : 'other');

function count(keys: string[]) {
  const counts = { total: keys.length, threads: 0, stats: 0, other: 0 };
  for (const key of keys) counts[kind(key)] += 1;
  return counts;
}

export async function exportDump(kv: Kv, meta: { plugin: string; pluginVersion: string; now?: number }): Promise<Dump> {
  const keys = [...new Set(await kv.list())].sort();
  const entries: Record<string, unknown> = {};
  for (const key of keys) {
    const value = await kv.get<unknown>(key);
    if (value !== undefined) entries[key] = value;
  }
  return {
    format: DUMP_FORMAT, version: DUMP_VERSION, plugin: meta.plugin, pluginVersion: meta.pluginVersion,
    exportedAt: new Date(meta.now ?? Date.now()).toISOString(), counts: count(Object.keys(entries)), entries,
  };
}

/** Throws with a readable reason when the text is not a dump of this plugin. */
export function parseDump(text: string): Dump {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new Error('файл не JSON'); }
  const dump = data as Partial<Dump> | null;
  if (!dump || typeof dump !== 'object' || dump.format !== DUMP_FORMAT) throw new Error(`это не дамп ${DUMP_FORMAT}`);
  if (typeof dump.version !== 'number' || dump.version > DUMP_VERSION) throw new Error(`версия дампа ${String(dump.version)} новее поддерживаемой ${DUMP_VERSION}`);
  if (!dump.entries || typeof dump.entries !== 'object' || Array.isArray(dump.entries)) throw new Error('в дампе нет entries');
  return dump as Dump;
}

/**
 * Writes the dump back. Existing keys are kept unless `overwrite` is set, so a
 * repeated import is safe and nothing newer is lost. Import never starts a
 * generation: it only writes storage.
 */
export async function importDump(kv: Kv, dump: Dump, options: { overwrite?: boolean } = {}): Promise<ImportResult> {
  const existing = new Set(await kv.list());
  const result: ImportResult = { written: 0, skipped: 0, threads: 0, stats: 0, other: 0 };
  for (const [key, value] of Object.entries(dump.entries)) {
    if (!key || value === undefined || (existing.has(key) && !options.overwrite)) { result.skipped += 1; continue; }
    await kv.set(key, value);
    result.written += 1;
    result[kind(key)] += 1;
  }
  return result;
}
