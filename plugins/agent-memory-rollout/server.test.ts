import assert from 'node:assert/strict';
import test from 'node:test';
import { due } from './server.ts';

const hour = 60 * 60_000;

test('checks once per hour even after failures; a newly authorized write can run immediately', () => {
  const prior = { at: 100, applied: false, code: 2, output: '' };
  assert.equal(due(undefined, false, 0), true);
  assert.equal(due(prior, false, 100 + hour - 1), false);
  assert.equal(due(prior, false, 100 + hour), true);
  assert.equal(due(prior, true, 101), true);
  assert.equal(due({ ...prior, applied: true }, true, 101), false);
  assert.equal(due({ ...prior, applied: true }, false, 101), false);
});

test('read-only rollout calls each connected machine once without invoking a write', async () => {
  const { default: plugin } = await import('./server.ts');
  const stop = new AbortController();
  const reports = new Map<string, unknown>();
  const calls: unknown[] = [];
  let start: ((signal: AbortSignal) => Promise<void>) | undefined;
  plugin({
    sdk: { hosts: { list: async () => [
      { id: 'one', status: 'connected' },
      { id: 'offline', status: 'disconnected' },
      { id: 'two', status: 'connected' },
    ] } },
    hosts: { experimental_client: () => ({
      call: async (method: string, input: { apply: boolean }, route: { hostId: string }) => {
        calls.push([method, input, route.hostId]);
        return { code: 1, output: 'Needs configuration' };
      },
    }) },
    settings: { define: (schema: { autoApply: { default: boolean } }) => {
      assert.equal(schema.autoApply.default, false);
      return { get: async () => ({}) };
    } },
    storage: { kv: {
      get: async (key: string) => reports.get(key),
      set: async (key: string, report: { code: number }) => {
        reports.set(key, report);
        if (key === 'report:two' && report.code === 1) stop.abort();
      },
    } },
    background: { service: (_name: string, service: { start: typeof start }) => { start = service.start; } },
    cli: { register: () => {} },
    log: { warn: () => stop.abort() },
  } as unknown as Parameters<typeof plugin>[0]);
  const timeout = setTimeout(() => stop.abort(), 2000);
  try {
    assert.ok(start);
    await start(stop.signal);
  } finally {
    clearTimeout(timeout);
  }
  assert.deepEqual(calls, [
    ['run', { apply: false }, 'one'],
    ['run', { apply: false }, 'two'],
  ]);
  assert.equal(reports.has('report:offline'), false);
});
