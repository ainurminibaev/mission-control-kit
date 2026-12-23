// 0.6.28: тред на машине вне списка каскада. Ход молча шёл в папке опоры, файлов машины треда
// агент не видел, а ссылки вели на её пути. Теперь — отказ до старта, без подготовки файлов.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CascadeConfig } from './contract.ts';
import { ACCOUNTS, MAC, TRU, TRU_MAX, config as baseConfig, ok } from './fixtures.ts';
import { eventsFromOutput } from './failures.ts';
import { createRouteService, foreignMachineRefusal, type RouteDeps } from './bridge/route-service.ts';

const cfg = (anchor = true): CascadeConfig => {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' }, machines: c.machines.map(m => ({ ...m, anchor: anchor && m.hostId === TRU })) };
};

function world(hostId: string, c = cfg()) {
  const prepared: string[] = [];
  const outcome = { ok: true as const, cwd: '/srv/p', env: {}, timings: [], notices: [] };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'p', hostId, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async () => undefined, save: async () => {},
    sync: { prepareTurn: async (_u, to) => { prepared.push(to.hostId); return outcome; }, finishTurn: async () => outcome, modeOf: () => 'lazy' },
    now: () => Date.parse('2026-12-23T08:00:00Z'),
  };
  const routes = createRouteService(deps);
  const turn = (probe = false) => routes.routeTurn({ threadId: 'thr_1', projectId: 'p', provider: 'claude-code', requestedModel: `pin:${TRU_MAX}`, cwd: '/w/p', turnKey: 'k', ...(probe ? { probe: true } : {}) });
  return { routes, turn, prepared };
}

test('машины треда нет в каскаде — отказ с подсказкой, файлы не готовятся', async () => {
  const w = world('host_other');
  const r = await w.turn();
  assert.equal(r.action, 'refuse', JSON.stringify(r));
  if (r.action !== 'refuse') return;
  assert.equal(r.retryable, false);
  assert.match(r.message, /этой машины нет в каскаде/u);
  assert.match(r.message, /создайте тред на/u);
  assert.deepEqual(w.prepared, []);
  const s = await w.routes.syncTurn({ threadId: 'thr_1', stepId: TRU_MAX, hostId: TRU, phase: 'prepare' });
  assert.equal(s.ok, false);
  assert.match(s.message, /этой машины нет в каскаде/u);
  // Намеренный отказ не запускает «Фиксер сбоев».
  assert.deepEqual(eventsFromOutput('routeTurn', r, 'thr_1', 0), []);
  assert.deepEqual(eventsFromOutput('syncTurn', s, 'thr_1', 0), []);
  assert.deepEqual(w.prepared, []);
});

test('список моделей (проба моста) на такой машине по-прежнему отвечает', async () => {
  assert.equal((await world('host_other').turn(true)).action, 'run');
});

test('опора и машина из списка — ход идёт', async () => {
  for (const host of [TRU, MAC]) assert.equal((await world(host).turn()).action, 'run', host);
});

test('выключенная машина, неизвестная машина, нет опоры — не отказ', () => {
  const off = cfg(); off.machines = off.machines.map(m => (m.hostId === MAC ? { ...m, enabled: false } : m));
  assert.equal(foreignMachineRefusal(off, MAC), null);
  assert.equal(foreignMachineRefusal(cfg(), null), null);
  assert.equal(foreignMachineRefusal(cfg(false), 'host_other'), null);
});
