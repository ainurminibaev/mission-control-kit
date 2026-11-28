// 0.4.4: агент на «… подтреды только Codex» знает о задании из 4 частей до запуска подтреда
// (env, resolve), а неполное задание — мягкий отказ: ответ хода текстом, тред ждёт `bb thread tell`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNTS, MAC_CODEX, NOW, TRU, config, ok, thread } from './fixtures.ts';
import { createRouteService, descendantsEnv, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import { resolveRequest } from './resolve.ts';
import { BRIEF_TEMPLATE } from './brief.ts';
import { syntheticRefusal } from './launcher/session-relay.ts';
import type { CascadeConfig } from './contract.ts';

function cfg(): CascadeConfig {
  const c = config();
  return { ...c, steps: c.steps.map(s => ({ ...s, confirm: false })), models: [...c.models, { key: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol', providerId: 'codex', enabled: true, cells: {} }] };
}

function world(brief: string) {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_parent', { engine: thread({ threadId: 'thr_parent' }), profileId: 'auto-codex-children', lastRun: null, pendingFlushHostId: null });
  const outcome = { ok: true as const, cwd: '/opt/bbfs/app', env: {}, timings: [], notices: [] };
  const d: RouteDeps = {
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'p', hostId: TRU, parentThreadId: id === 'thr_child' ? 'thr_parent' : null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, now: () => NOW,
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome },
    threadEvents: async () => [{ seq: 1, type: 'client/turn/requested', data: { requestId: 'r', input: [{ type: 'text', text: brief }] } }],
  };
  return { routes: createRouteService(d), store };
}

test('родитель на «подтреды только Codex»: в окружении его хода — правило подтредов и требование 4 частей', async () => {
  const w = world('');
  const r = await w.routes.routeTurn({ threadId: 'thr_parent', projectId: 'p', provider: 'claude-code', requestedModel: 'auto-codex-children', cwd: '/srv/p', turnKey: 'k' });
  assert.ok(r.action === 'run', JSON.stringify(r));
  assert.equal(r.action === 'run' && r.env.BB_CASCADE_DESCENDANTS, 'subthread-codex');
  assert.match(r.action === 'run' ? r.env.BB_CASCADE_BRIEF ?? '' : '', /Критерии приёмки/u);
  assert.deepEqual(descendantsEnv('only-opus-5.5'), { BB_CASCADE_DESCENDANTS: 'only-opus-5.5' }, 'без правила Codex — без требования');
  assert.deepEqual(await w.routes.childRule('thr_parent'), { profileId: 'subthread-codex', onExhausted: 'wait' });
});

test('resolve отдаёт шаблон задания, если правило дерева требует 4 части; закреплённой ступени — нет', () => {
  const codex = resolveRequest({ config: cfg(), accounts: ACCOUNTS, hosts: [], text: 'передай Codex' });
  assert.ok('match' in codex && codex.match.brief === BRIEF_TEMPLATE, JSON.stringify(codex));
  const auto = resolveRequest({ config: cfg(), accounts: ACCOUNTS, hosts: [], text: 'Авто Opus · с Codex', briefRequired: true });
  assert.ok('match' in auto && auto.match.brief === BRIEF_TEMPLATE, 'подтред унаследует правило родителя');
  const pin = resolveRequest({ config: cfg(), accounts: ACCOUNTS, hosts: [], text: 'Codex на маке', briefRequired: true });
  assert.ok('match' in pin && pin.match.profileId === `pin:${MAC_CODEX}` && pin.match.brief === undefined, JSON.stringify(pin));
});

test('неполное задание — мягкий отказ: ответ хода текстом (не ошибка), строка ожидания; полное — ход идёт', async () => {
  const w = world('почини сборку');
  const peek = await w.routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto-codex-children' });
  assert.equal(peek.providerId, 'claude-code', 'ответ без модели — через мост Claude, сессию Codex не открываем');
  const r = await w.routes.routeTurn({ threadId: 'thr_child', projectId: 'p', provider: 'claude-code', requestedModel: 'auto-codex-children', cwd: '/srv/p', turnKey: 'k' });
  assert.ok(r.action === 'refuse' && r.retryAs === 'answer', JSON.stringify(r));
  assert.ok(r.action === 'refuse' && r.notes.some(n => n.kind === 'wait' && /Жду полное задание/u.test(n.note ?? '')));
  const lines = syntheticRefusal('answer', 'текст', 'sid', NOW).map(l => JSON.parse(l));
  assert.deepEqual(lines.map(l => [l.type, l.is_error ?? null]), [['assistant', null], ['result', false]]);
  // Codex app-server: старт сессии (session-…) задание не проверяет — сообщения ещё нет.
  const s = await world('почини сборку').routes.routeTurn({ threadId: 'thr_child', projectId: 'p', provider: 'codex', requestedModel: null, cwd: '/srv/p', turnKey: 'session-1' });
  assert.equal(s.action, 'run');
  const full = world(['/goal x; готово, когда тесты', '## Контекст', 'a', '## Как делать', '1. b', '## Критерии приёмки', '- c'].join('\n'));
  assert.equal((await full.routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto-codex-children' })).providerId, 'codex');
});

test('0.4.5: цепочка «мягкий отказ → tell с полным заданием → ход на Codex» на уровне маршрута', async () => {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_parent', { engine: thread({ threadId: 'thr_parent' }), profileId: 'auto-codex-children', lastRun: null, pendingFlushHostId: null });
  const outcome = { ok: true as const, cwd: '/opt/bbfs/app', env: {}, timings: [], notices: [] };
  let text = 'Напиши слово ок.';
  const d: RouteDeps = {
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'p', hostId: TRU, parentThreadId: id === 'thr_child' ? 'thr_parent' : null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, now: () => NOW,
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome },
    threadEvents: async () => [{ seq: 1, type: 'client/turn/requested', data: { requestId: 'r', input: [{ type: 'text', text }] } }],
  };
  const routes = createRouteService(d);
  const turn = (provider: 'claude-code' | 'codex', key: string) => routes.routeTurn({ threadId: 'thr_child', projectId: 'p', provider, requestedModel: 'auto-codex-children', cwd: '/srv/p', turnKey: key });
  // Ход 1: мост Claude, неполное задание — мягкий отказ.
  assert.equal((await routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto-codex-children' })).providerId, 'claude-code');
  const first = await turn('claude-code', 'k1');
  assert.ok(first.action === 'refuse' && first.retryAs === 'answer');
  // Ход 2: полное задание через bb thread tell. Ход пришёл в мост Claude (там жила сессия):
  // каскад отвечает «переход на Codex» автоповтором, мост выбирает Codex.
  text = ['[bb message from thread:thr_parent]', '', '/goal Ответь ок; готово, когда ответ — «ок»', '## Контекст', 'нет', '## Как делать', '1. ответь', '## Критерии приёмки', '- ответ «ок»'].join('\n');
  const second = await turn('claude-code', 'k2');
  assert.ok(second.action === 'refuse' && second.retryAs === 'limit' && /Переход на Codex/u.test(second.message), JSON.stringify(second));
  assert.equal((await routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto-codex-children' })).providerId, 'codex');
  assert.equal((await routes.retryAvailability('thr_child')).kind, 'ready');
  // Повтор уже в мосту Codex — ход на ступени Codex с профилем subthread-codex.
  const third = await turn('codex', 'k2');
  assert.ok(third.action === 'run' && third.providerId === 'codex' && third.env.BB_CASCADE_PROFILE === 'subthread-codex', JSON.stringify(third));
});
