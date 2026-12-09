// 0.3.5: профиль — правило на всё дерево тредов (self + descendants).
// Опирается только на API 0.3.4 (route-service, config), кроме полей профиля.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { descendantsOf } from './subthreads.ts';
import type { CascadeConfig, Profile } from './contract.ts';
import { normalizeConfig } from './config.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { offerNeonStep } from './neon.ts';
import { ACCOUNTS, MAC_CODEX, NOW, TRU, TRU_MAX, UA_CODEX, account, config, exhausted, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import type { HealthLookup } from './engine.ts';
import type { StepHealth } from './limits.ts';

const PROFILE = 'auto-codex-children';
const BRIEF = ['/goal x; готово, когда тесты зелёные', '## Контекст', 'ветка', '## Как делать', '1. шаг', '## Критерии приёмки', '- тесты'].join('\n');

type Mode = 'wait' | 'fallback';
function cfg(mode: Mode | null = null, patch: (c: CascadeConfig) => CascadeConfig = c => c): CascadeConfig {
  const c = config();
  const profiles = c.profiles.map(p => (p.id === PROFILE ? { ...p, descendants: 'subthread-codex', ...(mode ? { onDescendantsExhausted: mode } : {}) } as Profile : p));
  return patch({ ...c, profiles });
}

/** Дерево: thr_root (профиль корня) → остальные по parentOf. */
function tree(c: CascadeConfig, rootProfile: string, parentOf: Record<string, string>, healthRef: { current: Record<string, StepHealth> } = { current: {} }, accounts = ACCOUNTS) {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_root', {
    engine: thread({ threadId: 'thr_root' }), profileId: rootProfile,
    lastRun: { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: null, at: NOW - 60_000 }, pendingFlushHostId: null,
  });
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  const lookup: HealthLookup = stepId => healthRef.current[stepId] ?? ok;
  let now = NOW;
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => accounts, health: () => lookup, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: parentOf[id] ?? null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome }, now: () => now,
    threadEvents: async () => [{ seq: 1, type: 'client/turn/requested', data: { requestId: 'r1', input: [{ type: 'text', text: BRIEF }] } }],
  };
  const routes = createRouteService(deps);
  let n = 0;
  return {
    store, health: healthRef, advance(ms: number) { now += ms; },
    async turn(threadId: string, requestedModel: string | null) {
      const peek = await routes.peekProvider({ threadId, requestedModel });
      return routes.routeTurn({ threadId, projectId: 'proj_1', provider: peek.providerId ?? 'claude-code', requestedModel, cwd: '/srv/p', turnKey: `k${n++}` });
    },
    routes,
  };
}

test('потомок без явного профиля (нет --model, профиль по умолчанию, профиль родителя) получает правило корня', async () => {
  for (const requested of [null, 'auto', PROFILE]) {
    const t = tree(cfg(), PROFILE, { thr_child: 'thr_root' });
    const r = await t.turn('thr_child', requested);
    assert.ok(r.action === 'run' && r.providerId === 'codex', `${String(requested)} → ${JSON.stringify(r)}`);
  }
});

const OPUS_NEON_CODEX = 'ch-opus.sub-neon-codex';
const OPUS_PIN = `pin:${TRU_MAX}:opus-5.5`;
const TRU_NEON = `${TRU}:${NEON_PROVIDER_ID}:*`;

function neonTree(parentOf: Record<string, string>, rootProfile = OPUS_NEON_CODEX) {
  const c = offerNeonStep(cfg(), { command: '/usr/local/bin/agy', args: ['acp'] });
  const accounts = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  return tree(c, rootProfile, parentOf, { current: {} }, accounts);
}

test('Только Opus · подтреды Neon → Codex: без выбора подтред начинает на Neon, после исчерпания идёт на Codex', async () => {
  const t = neonTree({ child: 'thr_root' });
  const neon = await t.turn('child', null);
  assert.ok(neon.action === 'run' && neon.stepId === TRU_NEON, JSON.stringify(neon));
  assert.equal(t.store.get('child')?.ceiling, 'opus');
  t.health.current = { [TRU_NEON]: exhausted(NOW + 3_600_000) };
  const codex = await t.turn('child', null);
  assert.ok(codex.action === 'run' && codex.providerId === 'codex', JSON.stringify(codex));
  const state = t.store.get('child')!;
  t.store.set('child', { ...state, ceiling: 'neon' });
  const opus = await t.turn('child', 'only-opus-5.5');
  assert.ok(opus.action === 'run' && opus.modelId === 'claude-opus-5-5', JSON.stringify(opus));
  assert.equal(t.store.get('child')?.ceiling, 'opus');
});

test('под Opus явные профиль и pin Opus разрешены, профиль Fable идёт по правилу родителя с причиной', async () => {
  const t = neonTree({ profile: 'thr_root', pin: 'thr_root', fable: 'thr_root' });
  for (const [id, requested] of [['profile', 'ch-opus-neon.sub-neon'], ['pin', OPUS_PIN]] as const) {
    const run = await t.turn(id, requested);
    assert.ok(run.action === 'run' && run.modelId === 'claude-opus-5-5', JSON.stringify(run));
    assert.equal(run.env.BB_CASCADE_PROFILE, requested);
  }
  const fable = await t.turn('fable', 'only-fable-5.2');
  assert.ok(fable.action === 'run' && fable.stepId === TRU_NEON, JSON.stringify(fable));
  assert.ok(fable.notes.some(n => n.kind === 'notice' && /Подтред не стартует выше родителя \(Opus\)/u.test(n.message)), JSON.stringify(fable.notes));
});

test('для внука действует самый низкий старт предка, старый сохранённый потолок не учитывается', async () => {
  const t = neonTree({ child: 'thr_root', grand: 'child', deep: 'grand' }, 'only-fable-5.2');
  const root = t.store.get('thr_root')!;
  t.store.set('child', { ...root, profileId: 'only-opus-5.5', ceiling: 'neon' });
  const opus = await t.turn('grand', OPUS_PIN);
  assert.ok(opus.action === 'run' && opus.modelId === 'claude-opus-5-5', JSON.stringify(opus));
  // 0.6.20: pin — прямой запрос модели, потолок к нему не применяется и не хранится.
  assert.equal(t.store.get('grand')?.ceiling ?? null, null);
  const fable = await t.turn('deep', `pin:${TRU_MAX}:fable-5.2`);
  assert.ok(fable.action === 'run' && fable.modelId === 'claude-fable-5-2', JSON.stringify(fable));
});

test('0.6.20: явный pin Fable под Opus запускается на Fable — прямой запрос не режется потолком', async () => {
  const t = neonTree({ child: 'thr_root', grand: 'child' });
  const fable = await t.turn('child', `pin:${TRU_MAX}:fable-5.2`);
  assert.ok(fable.action === 'run' && fable.modelId === 'claude-fable-5-2', JSON.stringify(fable));
  // Потолок потомков считается по стартам предков: pin Fable не поднимает его выше Opus корня.
  assert.equal(t.store.get('child')?.ceiling ?? null, null);
  const grand = await t.turn('grand', OPUS_PIN);
  assert.ok(grand.action === 'run' && grand.modelId === 'claude-opus-5-5', JSON.stringify(grand));
  assert.equal(t.store.get('grand')?.ceiling ?? null, null);
});

test('фактический профиль подтреда Neon → Codex задаёт потомкам потолок Neon', async () => {
  const t = neonTree({ child: 'thr_root', grand: 'child' });
  const neon = await t.turn('child', null);
  assert.ok(neon.action === 'run' && neon.stepId === TRU_NEON, JSON.stringify(neon));
  // Профиль Opus выше потолка Neon — не стартует на Opus.
  const grand = await t.turn('grand', 'only-opus-5.5');
  if (grand.action === 'run') {
    assert.notEqual(grand.modelId, 'claude-opus-5-5', JSON.stringify(grand));
    assert.ok(grand.notes.some(n => 'message' in n && /выше родителя \(Neon\)/u.test(String(n.message))), JSON.stringify(grand));
  } else {
    assert.ok(grand.action === 'refuse' && /выше (потолка подтреда|родителя) \(Neon\)/u.test(grand.message), JSON.stringify(grand));
  }
  // 0.6.20: явный pin Opus — прямой запрос, идёт на Opus.
  const pinned = await t.turn('grand', OPUS_PIN);
  assert.ok(pinned.action === 'run' && pinned.modelId === 'claude-opus-5-5', JSON.stringify(pinned));
});

test('глубина: правило корня доходит до правнука', async () => {
  const t = tree(cfg(), PROFILE, { a: 'thr_root', b: 'a', c: 'b' });
  for (const id of ['a', 'b', 'c']) {
    const r = await t.turn(id, null);
    assert.ok(r.action === 'run' && r.providerId === 'codex', `${id}: ${JSON.stringify(r)}`);
  }
});

test('режим wait (по умолчанию): Codex исчерпан везде — потомок ждёт сброса, Claude не тратится', async () => {
  const t = tree(cfg(), PROFILE, { thr_child: 'thr_root' }, { current: { [MAC_CODEX]: exhausted(NOW + 3_600_000), [UA_CODEX]: exhausted(NOW + 3_600_000) } });
  const r = await t.turn('thr_child', PROFILE);
  assert.equal(r.action, 'refuse', JSON.stringify(r));
  assert.ok(r.action === 'refuse' && r.retryable && r.notes.some(n => n.kind === 'wait' && n.cause === 'reset'), JSON.stringify(r));
  assert.equal(t.store.get('thr_child')?.lastRun ?? null, null, 'на Claude не ушёл');
  assert.equal((await t.routes.retryAvailability('thr_child')).kind, 'blocked', 'provider-retry повторит после сброса Codex');
});

test('потомок на Codex, Claude освободился — остаётся на Codex', async () => {
  const t = tree(cfg(), PROFILE, { thr_child: 'thr_root' }, { current: { [TRU_MAX]: exhausted(NOW + 3_600_000) } });
  assert.ok((await t.turn('thr_child', PROFILE)).action === 'run');
  t.health.current = {};
  t.advance(60 * 60_000);
  const r = await t.turn('thr_child', PROFILE);
  assert.ok(r.action === 'run' && r.providerId === 'codex', JSON.stringify(r));
});

test('0.5.0: режим fallback не поднимает подтред выше родителя — Codex исчерпан, подтред ждёт сброса, а не идёт на Claude', async () => {
  const t = tree(cfg('fallback'), PROFILE, { thr_child: 'thr_root' }, { current: { [MAC_CODEX]: exhausted(NOW + 600_000), [UA_CODEX]: exhausted(NOW + 600_000) } });
  const first = await t.turn('thr_child', PROFILE);
  assert.ok(!(first.action === 'run' && first.providerId === 'claude-code'), JSON.stringify(first));
  t.health.current = {};
  t.advance(11 * 60_000);
  const back = await t.turn('thr_child', PROFILE);
  assert.ok(back.action === 'run' && back.providerId === 'codex' && back.stepId === MAC_CODEX, JSON.stringify(back));
});

test('descendants — любой профиль: потомки Fable-корня идут по «[Только Opus] — (Neon)»', async () => {
  const ROOT = 'ch-fable-opus-neon.sub-neon-codex';
  const c = cfg(null, x => ({ ...x, profiles: x.profiles.map(p => {
    if (p.id !== ROOT) return p;
    const { descendantsChain: _d, ...rest } = p;
    return { ...rest, descendants: 'ch-opus.sub-neon' };
  }) }));
  const t = tree(c, ROOT, { thr_child: 'thr_root' });
  const r = await t.turn('thr_child', ROOT);
  assert.ok(r.action === 'run' && r.env.BB_CASCADE_PROFILE === 'ch-opus.sub-neon', JSON.stringify(r));
});

test('настройки 0.3.4 (`subthreads: codex`) читаются как descendants: subthread-codex, режим wait', () => {
  const c = normalizeConfig({ machines: [], steps: [], models: [], profiles: [{ id: 'own-codex-children', name: 'X', subthreads: 'codex' }] });
  const p = c.profiles.find(x => x.id === 'own-codex-children')!;
  assert.equal(descendantsOf(p), 'subthread-codex', '0.5.0: старый ID → цепочка подтредов Codex = прежнее правило');
  assert.equal(p.onDescendantsExhausted, 'wait');
  assert.equal(p.subthreads, undefined);
});
