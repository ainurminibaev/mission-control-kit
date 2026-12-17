// 0.6.23: сразу после перезапуска BB/плагина каталог моделей машин не получен (запрос упал,
// пустой список). Раньше это давало отказ «нет модели Opus 5.5 на этой машине» на всех
// ступенях и тред в error. Теперь — ожидание минуту и повтор хода (provider-retry), а через
// CATALOG_WAIT_MS без каталога — прежний отказ с причиной по ступеням.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiscoveredAccount } from './contract.ts';
import { CATALOG_WAIT_MS, selectStep } from './engine.ts';
import { catalogMissing } from './discovery.ts';
import { ACCOUNTS, NOW, TRU, TRU_MAX, config, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';

const PROFILE = 'ch-opus.sub-neon-codex';
/** Как в сбое: CLI Claude установлен, каталог пустой (запрос каталога не прошёл). */
const EMPTY: DiscoveredAccount[] = ACCOUNTS.map(a => (a.providerId === 'claude-code' ? { ...a, models: [] } : a));

test('движок: каталог Claude не получен — ожидание минуту, а не отказ «нет модели»', () => {
  const d = selectStep({ config: config(), requestedModel: PROFILE, accounts: EMPTY, thread: thread(), health: () => ok, now: NOW });
  assert.ok(d.kind === 'wait' && d.catalog === true && d.reason === 'unknown' && d.until === NOW + 60_000, JSON.stringify(d));
});

test('движок: каталог не появился за 10 минут — прежний отказ «нет ступеней»', () => {
  const d = selectStep({ config: config(), requestedModel: PROFILE, accounts: EMPTY, thread: thread({ waitingSince: NOW - CATALOG_WAIT_MS }), health: () => ok, now: NOW });
  assert.deepEqual(d, { kind: 'unavailable', reason: 'no-steps' });
});

test('движок: каталог есть, а модели в нём нет — отказ сразу, без ожидания', () => {
  const noOpus = ACCOUNTS.map(a => (a.providerId === 'claude-code' ? { ...a, models: [{ id: 'claude-haiku-5-5', displayName: 'Haiku 5.5' }] } : a));
  const d = selectStep({ config: config(), requestedModel: PROFILE, accounts: noOpus, thread: thread(), health: () => ok, now: NOW });
  assert.deepEqual(d, { kind: 'unavailable', reason: 'no-steps' });
});

test('движок: каталог вернулся — ход идёт на Tru · Opus 5.5', () => {
  const d = selectStep({ config: config(), requestedModel: PROFILE, accounts: ACCOUNTS, thread: thread({ waitingSince: NOW - 60_000 }), health: () => ok, now: NOW });
  assert.ok(d.kind === 'run' && d.stepId === TRU_MAX && d.modelId === 'claude-opus-5-5', JSON.stringify(d));
});

test('catalogMissing: установленный CLI с пустым каталогом', () => {
  assert.equal(catalogMissing(ACCOUNTS), false);
  assert.equal(catalogMissing(EMPTY), true);
  assert.equal(catalogMissing([{ installed: false, models: [] }]), false);
});

test('маршрут: каталог не получен — повторяемый отказ с повтором через минуту, provider-retry ждёт (blocked)', async () => {
  const store = new Map<string, StoredThreadState>();
  let accounts = EMPTY;
  const deps: RouteDeps = {
    loadConfig: async () => config(), accounts: () => accounts, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync: null, now: () => NOW,
  };
  const routes = createRouteService(deps);
  const r = await routes.routeTurn({ threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code', requestedModel: PROFILE, cwd: '/srv/p' });
  assert.ok(r.action === 'refuse' && r.retryable === true && r.retryAs === 'limit', JSON.stringify(r));
  assert.ok(r.action === 'refuse' && /Список моделей машин ещё не получен/u.test(r.message) && !/нет модели/u.test(r.message), r.action === 'refuse' ? r.message : '');
  const avail = await routes.retryAvailability('thr_1');
  assert.ok(avail.kind === 'blocked' && avail.retryAt === NOW + 60_000, JSON.stringify(avail));
  accounts = ACCOUNTS;
  const again = await routes.routeTurn({ threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code', requestedModel: PROFILE, cwd: '/srv/p', turnKey: 'k2' });
  assert.ok(again.action === 'run' && again.stepId === TRU_MAX, JSON.stringify(again));
});
