import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import plugin from './server.ts';

const HOUR = 3_600_000;
const waitFor = async (ready: () => boolean) => { for (let i = 0; i < 200 && !ready(); i++) await new Promise(r => setTimeout(r, 10)); };

async function setup(options: { bridge?: boolean; sendFails?: boolean; settings?: object } = {}) {
  const sent: { threadId: string; text: string }[] = [];
  const pushed: { title: string; body: string }[] = [];
  let attempts = 0;
  const now = Date.now();
  globalThis.fetch = (async () => new Response(JSON.stringify({ 'dist-tags': { latest: '2.2.24' }, time: { '2.2.24': '2026-01-01T00:00:00Z' }, versions: { '2.2.24': { engines: { node: '>=24' } } } }))) as typeof fetch;
  const { bb, harness } = createFakePluginHost({ pluginId: 'context-mode-rollout', settings: options.settings as never, sdk: {
    hosts: { list: async () => [{ id: 'h_full', name: 'Полная', status: 'disconnected' }, { id: 'h_ok', name: 'Исправная', status: 'connected' }] },
    providers: { list: async () => [] },
    threads: { send: async ({ threadId, input }: { threadId: string; input: { text: string }[] }) => { attempts++; if (options.sendFails) throw new Error('нет треда'); sent.push({ threadId, text: input[0]!.text }); return {}; } },
    plugins: {
      getSettings: async () => null,
      callRpc: async ({ pluginId, input }: { pluginId: string; input: never }) => {
        if (pluginId === 'telegram-projects') { if (options.bridge === false) throw new Error('нет плагина'); return { chatBindings: [{ topicId: 0, threadId: 'thr_owner' }] }; }
        pushed.push(input); return {};
      },
    },
  } as never });
  const base = { platform: 'linux', message: '', pinned: '2.2.24', offered: '2.2.24', nodeVersion: 'v24.22.3', failedVersion: null, versionBefore: '2.2.24', versionAfter: '2.2.24', clis: ['codex'], actions: [], agents: [] };
  await bb.storage.kv.set('host:h_full', { hostName: 'Полная', lastRunAt: now - 5 * HOUR, ok: false, error: null, result: { ...base, state: 'error', versionAfter: null, message: 'npm error nospc' } });
  await bb.storage.kv.set('host:h_ok', { hostName: 'Исправная', lastRunAt: now, ok: true, error: null, result: { ...base, state: 'ok' } });
  plugin(bb);
  return { bb, harness, sent, pushed, attempts: () => attempts };
}

test('владелец получает одно сообщение о машине, которая не обновляется; перезапуск не повторяет', async () => {
  const s = await setup();
  for (let i = 0; i < 2; i++) {
    const service = s.harness.behavior.runService('rollout');
    if (i === 0) await waitFor(() => s.sent.length > 0);
    await new Promise(r => setTimeout(r, 100));
    service.controller.abort();
    await service.done;
  }
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0]!.threadId, 'thr_owner');
  assert.match(s.sent[0]!.text, /Полная: не обновляется: на диске закончилось место \(сейчас не на связи\)/u);
  assert.doesNotMatch(s.sent[0]!.text, /Исправная/u);
  assert.equal(s.pushed.length, 0);
  const summary = await s.harness.behavior.callRpc('summary', null) as { target: string; machines: { state: string }[] };
  assert.deepEqual([summary.target, summary.machines.map(m => m.state)], ['2.2.24', ['problem', 'ok']]);
});

test('без Telegram-моста — уведомление BB; неотправленное не помечается; выключатель работает', async () => {
  const run = async (o: Parameters<typeof setup>[0]) => {
    const s = await setup(o);
    const service = s.harness.behavior.runService('rollout');
    await new Promise(r => setTimeout(r, 200));
    service.controller.abort();
    await service.done;
    return { ...s, marks: await s.bb.storage.kv.get('alerts-sent') };
  };
  const push = await run({ bridge: false });
  assert.equal(push.pushed.length, 1);
  const failed = await run({ sendFails: true });
  assert.equal(failed.attempts(), 1);
  assert.ok(!failed.marks || Object.keys(failed.marks).length === 0);
  const off = await run({ settings: { notify: false } });
  assert.equal(off.sent.length + off.pushed.length, 0);
  const quiet = await run({ settings: { quietMachines: 'Полная' } });
  assert.equal(quiet.sent.length + quiet.pushed.length, 0);
});
