// 0.6.8: подтред с закреплённой ступенью Codex под правилом родителя «подтреды → Neon».
// peekProvider видел модель хода (pin:…codex) и правило не применял — мост открывал Codex.
// Запускатель Codex звал routeTurn без модели (app-server её не знает): правило применялось,
// ход уходил на Neon, а сессия Codex оставалась на паузе, и первое задание терялось. Модель треда
// переписывалась на правило. Теперь routeTurn без модели берёт модель треда в BB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CascadeConfig } from './contract.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { offerNeonStep } from './neon.ts';
import { ACCOUNTS, MAC_CODEX, NOW, TRU, TRU_MAX, account, config, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';

const RULE_ROOT = 'ch-opus.sub-neon';
const PIN_CODEX = `pin:${MAC_CODEX}`;
const TRU_NEON = `${TRU}:${NEON_PROVIDER_ID}:*`;
const BRIEF = ['/goal x; готово, когда тесты зелёные', '## Контекст', 'ветка', '## Как делать', '1. шаг', '## Критерии приёмки', '- тесты'].join('\n');

function world(opts: { threadModel?: (id: string) => string | null; hint?: (id: string) => string | null } = {}) {
  const c: CascadeConfig = offerNeonStep(config(), { command: '/usr/local/bin/agy', args: ['acp'] });
  const accounts = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  const store = new Map<string, StoredThreadState>();
  store.set('thr_root', {
    engine: thread({ threadId: 'thr_root' }), profileId: RULE_ROOT,
    lastRun: { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: null, at: NOW - 60_000 }, pendingFlushHostId: null,
  });
  const modelWrites: [string, string][] = [];
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => accounts, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: id === 'thr_root' ? null : 'thr_root', providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome }, now: () => NOW,
    threadEvents: async () => [{ seq: 1, type: 'client/turn/requested', data: { requestId: 'r1', input: [{ type: 'text', text: BRIEF }] } }],
    setThreadModel: async (id, model) => { modelWrites.push([id, model]); },
    ...(opts.threadModel ? { threadModel: async (id: string) => opts.threadModel!(id) } : {}),
    ...(opts.hint ? { profileHint: (id: string) => opts.hint!(id) } : {}),
  };
  return { routes: createRouteService(deps), store, modelWrites };
}

/** Ход: мост спросил peekProvider с моделью треда, запускатель выбранного провайдера зовёт routeTurn без модели. */
async function codexTurn(w: ReturnType<typeof world>, threadId: string, model: string) {
  const peek = await w.routes.peekProvider({ threadId, requestedModel: model });
  const route = await w.routes.routeTurn({ threadId, projectId: 'proj_1', provider: peek.providerId ?? 'codex', requestedModel: null, cwd: '/srv/p', turnKey: 'k1' });
  return { peek, route };
}

for (const [label, opts] of [
  ['модель треда из BB (threadModel)', { threadModel: () => PIN_CODEX }],
  ['подсказка модели (deriveProviderOptions)', { hint: () => PIN_CODEX }],
] as const) {
  test(`pin Codex у подтреда под правилом «подтреды → Neon»: мост и маршрут выбирают одну ступень — ${label}`, async () => {
    const w = world(opts);
    const { peek, route } = await codexTurn(w, 'thr_child', PIN_CODEX);
    assert.equal(peek.providerId, 'codex');
    assert.ok(route.action === 'run' && route.stepId === MAC_CODEX && route.providerId === 'codex', JSON.stringify(route).slice(0, 400));
    assert.deepEqual(w.modelWrites, [], 'закрепление подтреда не переписывается на правило родителя');
  });
}

test('подтред без явной модели по-прежнему идёт по правилу родителя (Neon), и мост, и маршрут', async () => {
  const w = world({ threadModel: () => 'auto' });
  const { peek, route } = await codexTurn(w, 'thr_child', 'auto');
  assert.equal(peek.providerId, 'acp');
  assert.ok(route.action === 'run' && route.stepId === TRU_NEON, JSON.stringify(route).slice(0, 400));
});
