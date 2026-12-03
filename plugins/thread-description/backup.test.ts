import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DUMP_FORMAT, exportDump, importDump, parseDump, type Kv } from './backup.ts';

function memory(initial: Record<string, unknown> = {}): Kv & { data: Map<string, unknown> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    get: async <T>(key: string) => data.get(key) as T | undefined,
    set: async (key: string, value: unknown) => { data.set(key, structuredClone(value)); },
    list: async (prefix = '') => [...data.keys()].filter((key) => key.startsWith(prefix)),
  };
}

const source = {
  'd:thr_a': { description: 'Чинит вход', manual: false, recap: 'Сделано', generatedAt: 1, futureField: { x: 1 } },
  'd:thr_b': { description: 'Ручное', manual: true, recap: null },
  'stats:2026-12-01': { runs: 3, tokens: 1200, measured: 3 },
  'later:something': [1, 2, 3],
};

test('export takes every key, unknown ones too, and counts them', async () => {
  const dump = await exportDump(memory(source), { plugin: 'thread-description', pluginVersion: '0.1.2', now: 0 });
  assert.equal(dump.format, DUMP_FORMAT);
  assert.deepEqual(dump.counts, { total: 4, threads: 2, stats: 1, other: 1 });
  assert.deepEqual(dump.entries, source);
  assert.equal(dump.exportedAt, '1970-01-01T00:00:00.000Z');
});

test('round trip through text restores the same storage', async () => {
  const dump = await exportDump(memory(source), { plugin: 'thread-description', pluginVersion: '0.1.2' });
  const target = memory();
  const result = await importDump(target, parseDump(JSON.stringify(dump)));
  assert.deepEqual(result, { written: 4, skipped: 0, threads: 2, stats: 1, other: 1 });
  assert.deepEqual(Object.fromEntries(target.data), source);
});

test('existing keys are kept unless overwrite; repeating import is safe', async () => {
  const dump = await exportDump(memory(source), { plugin: 'thread-description', pluginVersion: '0.1.2' });
  const target = memory({ 'stats:2026-12-01': { runs: 9 } });
  const first = await importDump(target, dump);
  assert.equal(first.skipped, 1);
  assert.deepEqual(target.data.get('stats:2026-12-01'), { runs: 9 });
  const again = await importDump(target, dump);
  assert.deepEqual(again, { written: 0, skipped: 4, threads: 0, stats: 0, other: 0 });
  const forced = await importDump(target, dump, { overwrite: true });
  assert.equal(forced.written, 4);
  assert.deepEqual(target.data.get('stats:2026-12-01'), source['stats:2026-12-01']);
});

test('a foreign or broken file is refused with a reason', () => {
  assert.throws(() => parseDump('{'), /не JSON/);
  assert.throws(() => parseDump('{"format":"other","entries":{}}'), /не дамп/);
  assert.throws(() => parseDump(JSON.stringify({ format: DUMP_FORMAT, version: 99, entries: {} })), /новее/);
  assert.throws(() => parseDump(JSON.stringify({ format: DUMP_FORMAT, version: 1 })), /entries/);
});
