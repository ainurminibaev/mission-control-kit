// 0.6.3: живая приёмка 0.6.2 — тред на iTAB, профиль ch-neon, ступень Neon на Tru (опора), первый
// ход: «нет папки проекта на машине ступени». syncTurn(prepare) для ступени на опоре отдавал
// cwd: null без подготовки, а реле ACP без папки ход не запускает. Теперь мост не на опоре —
// подготовка как в routeTurn (`!local`): папка проекта на опоре и синхронизация общих файлов.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CascadeConfig } from './contract.ts';
import { ACCOUNTS, MAC, TRU, config as baseConfig, ok, thread } from './fixtures.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { offerNeonStep } from './neon.ts';
import { createRouteService, type RouteDeps, type StoredThreadState, type ThreadInfo } from './bridge/route-service.ts';

const NOW = Date.parse('2026-12-06T12:00:00Z');
const TRU_NEON = `${TRU}:${NEON_PROVIDER_ID}:*`;

function cfg(): CascadeConfig {
  const c = offerNeonStep(baseConfig(), { command: '/usr/local/bin/agy', args: ['acp'] });
  return { ...c, policies: { ...c.policies, executionMode: 'provider' }, machines: c.machines.map(m => (m.hostId === TRU ? { ...m, anchor: true } : m)) };
}

/** Мост треда на `bridgeHost` (MAC — как iTAB BI), проект proj_1. */
function fixture(bridgeHost: string, info: Partial<ThreadInfo> = {}, stored?: StoredThreadState) {
  const store = new Map<string, StoredThreadState>();
  if (stored) store.set('thr_1', stored);
  const prepared: { projectId: string; workspace: string | null; hostId: string }[] = [];
  const deps: RouteDeps = {
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: bridgeHost, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false, ...info }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async (unit, to) => { prepared.push({ projectId: unit.projectId, workspace: unit.workspace ?? null, hostId: to.hostId }); return { ok: true, cwd: '/srv/projects/changan-update', env: {}, timings: [], notices: [] }; },
      finishTurn: async () => ({ ok: true, cwd: '/srv/projects/changan-update', env: {}, timings: [], notices: [] }),
      modeOf: () => 'lazy',
    },
    now: () => NOW,
  };
  return { routes: createRouteService(deps), store, prepared };
}

const prepare = (f: ReturnType<typeof fixture>) => f.routes.syncTurn({ threadId: 'thr_1', stepId: TRU_NEON, hostId: TRU, phase: 'prepare' });

test('мост на iTAB, Neon на опоре Tru, первый ход (состояния треда нет): папка проекта на опоре и синхронизация', async () => {
  const f = fixture(MAC);
  assert.ok(cfg().steps.some(s => s.id === TRU_NEON), 'ступень Neon на Tru есть');
  const r = await prepare(f);
  assert.deepEqual([r.ok, r.cwd], [true, '/srv/projects/changan-update'], JSON.stringify(r));
  assert.deepEqual(f.prepared, [{ projectId: 'proj_1', workspace: null, hostId: TRU }], 'проект — из BB, общая папка проекта на опоре');
});

test('мост на iTAB, Neon на опоре: и следующие ходы (без отложенной выгрузки) готовятся, файлы синхронизируются', async () => {
  const stored: StoredThreadState = { engine: { ...thread(), projectId: 'proj_1', homeHostId: MAC }, profileId: 'ch-neon', lastRun: null, pendingFlushHostId: null };
  const f = fixture(MAC, {}, stored);
  for (let i = 0; i < 2; i++) assert.equal((await prepare(f)).cwd, '/srv/projects/changan-update');
  assert.equal(f.prepared.length, 2);
  assert.equal(f.store.get('thr_1')!.pendingFlushHostId, null, 'опора — выгрузки домой не ждёт');
});

test('мост сам на опоре Tru — как раньше: без подготовки, cwd моста', async () => {
  const f = fixture(TRU);
  const r = await prepare(f);
  assert.deepEqual([r.ok, r.cwd], [true, null]);
  assert.deepEqual(f.prepared, []);
});

test('мост на iTAB в отдельной папке треда — отказ с причиной, а не чужой checkout на опоре', async () => {
  const f = fixture(MAC, { isolatedWorkspace: true });
  const r = await prepare(f);
  assert.equal(r.ok, false);
  assert.match(r.message, /отдельная папка треда находится на/u);
  assert.deepEqual(f.prepared, []);
});
