// 0.6.0: названия профилей «[цепочка треда] — (цепочка подтредов)», старые ID — синонимы новых
// профилей (строка «Профиль X заменён на Y», модель треда переводится), неизвестный или
// обрезанный ID — карточка выбора 2–3 ближайших профилей, подтред по правилу родителя —
// модель в BB показывает правило, а не профиль родителя (живой случай 06.12.2026).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNTS, NOW, TRU, TRU_MAX, config, ok, thread } from './fixtures.ts';
import { BUILTIN_CHAIN_IDS, LEGACY_PROFILE_MAP, chainProfileName05 } from './chain.ts';
import { normalizeConfig, NAMES_06_OFFER } from './config.ts';
import { providerModels, selectedOnlyModels } from './profiles.ts';
import { choosePrompt, createRouteService, nearestProfiles, ruleFollowLine, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import { choiceOf } from './bridge/feed.ts';
import { choiceDismissedText, parseChoiceAnswer, resolveRoute, type ChoiceAnswer, type ConfirmPorts } from './launcher/confirm.ts';
import type { RouteTurnOutput } from './bridge/route-contract.ts';
import type { CascadeConfig } from './contract.ts';

const NAMES_12 = [
  '[Только Opus] — (Neon)', '[Только Opus] — (Neon → Codex)', '[Opus → Neon] — (Neon)', '[Opus → Neon] — (Neon → Codex)',
  '[Только Fable] — (Neon)', '[Только Fable] — (Neon → Codex)', '[Fable → Opus → Neon] — (Neon)', '[Fable → Opus → Neon] — (Neon → Codex)',
  '[Opus → Neon → Codex] — (так же)', '[Opus → Neon → Codex] — (Codex)', '[Только Neon] — (так же)', '[Только Codex] — (так же)',
];

test('ровно 12 профилей с точными названиями, без «(прежний)»', () => {
  const c = config();
  const models = providerModels(c, ACCOUNTS).filter(m => !m.id.startsWith('pin:'));
  assert.deepEqual(models.map(m => m.displayName), NAMES_12);
  assert.deepEqual(models.map(m => m.id), [...BUILTIN_CHAIN_IDS]);
  assert.ok(![...models, ...selectedOnlyModels(c, models)].some(m => m.displayName.includes('(прежний)')));
});

test('старые ID остаются в каталоге скрытыми (selectedOnly) с именем профиля-замены; правила подтредов — «По правилу родителя»', () => {
  const c = config();
  const hidden = selectedOnlyModels(c, providerModels(c, ACCOUNTS));
  const byId = new Map(hidden.map(m => [m.id, m.displayName]));
  for (const [old, target] of Object.entries(LEGACY_PROFILE_MAP)) {
    assert.equal(byId.get(old), c.profiles.find(p => p.id === target)!.name, old);
  }
  assert.equal(byId.get('chain:neon-codex'), 'По правилу родителя — (Neon → Codex)');
  assert.equal(byId.get('chain:codex'), 'По правилу родителя — (Codex)');
  assert.equal(byId.get('subthread-codex'), 'По правилу родителя — (Codex)');
});

test('переименование 0.6 — один раз по метке; имя, изменённое владельцем, и «Помощник · Tru» не трогаются', () => {
  const base = config();
  const old05 = base.profiles.map(p => ({ ...p, name: chainProfileName05(p.chain as never, (p.descendantsChain ?? null) as never) }));
  const mine = { ...old05[1]!, name: 'Мой Opus с Codex' };
  const helper = { ...old05[0]!, id: 'assistant-tru', name: 'Помощник · Tru' };
  const offered = (base.offeredProfiles ?? []).filter(x => x !== NAMES_06_OFFER);
  const migrated = normalizeConfig({ ...base, offeredProfiles: offered, profiles: [old05[0]!, mine, ...old05.slice(2), helper] } as CascadeConfig);
  assert.equal(migrated.profiles[0]!.name, '[Только Opus] — (Neon)');
  assert.equal(migrated.profiles[1]!.name, 'Мой Opus с Codex', 'своё имя владельца сохранено');
  assert.equal(migrated.profiles.find(p => p.id === 'assistant-tru')!.name, 'Помощник · Tru');
  assert.ok(migrated.offeredProfiles?.includes(NAMES_06_OFFER), 'метка поставлена');
  // Метка стоит — прежнее имя, которое владелец вернул руками, больше не меняется.
  const back = { ...migrated, profiles: migrated.profiles.map((p, i) => (i === 2 ? { ...p, name: old05[2]!.name } : p)) };
  assert.equal(normalizeConfig(back).profiles[2]!.name, old05[2]!.name);
});

// ---- маршрут ----

function world(c: CascadeConfig = config(), opts: { parentOf?: Record<string, string>; rootProfile?: string; threadModel?: string | null } = {}) {
  const store = new Map<string, StoredThreadState>();
  if (opts.rootProfile) {
    store.set('thr_root', { engine: thread({ threadId: 'thr_root' }), profileId: opts.rootProfile,
      lastRun: { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: null, at: NOW - 60_000 }, pendingFlushHostId: null });
  }
  const setModel: [string, string][] = [];
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  const d: RouteDeps = {
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: opts.parentOf?.[id] ?? null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome }, now: () => NOW,
    threadEvents: async () => [{ seq: 1, type: 'client/turn/requested', data: { requestId: 'r', input: [{ type: 'text', text: '/goal x; готово, когда y\n## Контекст\nа\n## Как делать\nб\n## Критерии приёмки\nв' }] } }],
    setThreadModel: async (threadId, model) => { setModel.push([threadId, model]); },
    ...(opts.threadModel !== undefined ? { threadModel: async () => opts.threadModel ?? null } : {}),
  };
  let n = 0;
  const routes = createRouteService(d);
  // Провайдер хода — как у моста: peekProvider (иначе ход на Codex — «переход провайдера»).
  const turn = async (threadId: string, requestedModel: string | null, provider?: 'claude-code' | 'codex') => {
    const peek = provider ? null : await routes.peekProvider({ threadId, requestedModel });
    return routes.routeTurn({ threadId, projectId: 'proj_1', provider: provider ?? peek?.providerId ?? 'claude-code', requestedModel, cwd: '/srv/p', turnKey: `k${n++}` });
  };
  return { routes, store, setModel, turn };
}

const notices = (r: RouteTurnOutput) => ('notes' in r ? r.notes : []).filter(x => x.kind === 'notice').map(x => (x as { message: string }).message);

test('ход со старым ID идёт по новому профилю: строка «Профиль X заменён на Y» один раз, модель треда переводится', async () => {
  for (const [old, target] of Object.entries(LEGACY_PROFILE_MAP)) {
    const w = world();
    const r = await w.turn('thr_1', old);
    assert.ok(r.action === 'run' && r.env.BB_CASCADE_PROFILE === target, `${old}: ${JSON.stringify(r)}`);
    const name = config().profiles.find(p => p.id === target)!.name;
    assert.ok(notices(r).some(m => m.includes(`Профиль «${old}» заменён на «${name}»`)), `${old}: ${JSON.stringify(notices(r))}`);
    await new Promise(res => setImmediate(res));
    assert.deepEqual(w.setModel, [['thr_1', target]], `${old}: модель треда переведена`);
    // BB ещё не обновил модель — следующий ход тот же ID, строки уже нет.
    const again = await w.turn('thr_1', old);
    assert.ok(again.action === 'run' && !notices(again).some(m => m.includes('заменён на')), `${old}: строка один раз`);
  }
});

test('неизвестный и обрезанный ID — карточка выбора 2–3 ближайших профилей; выбор сохраняется и переводит модель треда', async () => {
  const c = config();
  const truncated = choosePrompt(c, 'ch-opus-neon.sub-');
  assert.ok(truncated && truncated.candidates.length >= 2 && truncated.candidates.length <= 3);
  assert.match(truncated.message, /\(ID обрезан\)/u);
  assert.deepEqual(nearestProfiles(c, 'ch-opus-neon.sub-').slice(0, 2).map(p => p.id), ['ch-opus-neon.sub-neon', 'ch-opus-neon.sub-neon-codex']);
  assert.equal(nearestProfiles(c, 'ch-fable-opus.sub-neon')[0]!.id, 'ch-fable-opus-neon.sub-neon', 'несуществующая цепочка — ближайшая по звеньям');
  const pin = choosePrompt(c, 'pin:host_tru:claude-code:');
  assert.ok(pin && /ID обрезан/u.test(pin.message));

  const w = world(c);
  const card = await w.turn('thr_1', 'ch-opus-neon.sub-');
  assert.ok(card.action === 'choose', JSON.stringify(card));
  if (card.action !== 'choose') return;
  const pick = card.prompt.candidates[1]!.id;
  const out = await w.routes.chooseProfile({ threadId: 'thr_1', requested: 'ch-opus-neon.sub-', profileId: pick });
  assert.equal(out.ok, true);
  assert.ok(out.notes.some(n => n.kind === 'notice' && /Профиль треда: «.+» \(выбран вместо «ch-opus-neon\.sub-»\)/u.test(n.message)), JSON.stringify(out.notes));
  assert.deepEqual(w.setModel, [['thr_1', pick]]);
  const next = await w.turn('thr_1', 'ch-opus-neon.sub-');
  assert.ok(next.action === 'run' && next.env.BB_CASCADE_PROFILE === pick, 'пока BB не обновил модель — ход по выбору, без второй карточки');
});

test('resolveRoute: выбор → ход; закрыли карточку → ответ без хода; карточки нет → запасной подбор', async () => {
  const prompt = { requested: 'x-unknown', title: 't', message: 'm', candidates: [{ id: 'ch-codex', name: 'Codex' }, { id: 'ch-neon', name: 'Neon' }] };
  const run = { action: 'run' as const, stepId: 's', hostId: 'h', providerId: 'claude-code' as const, modelId: null, local: true, cwd: null, env: {}, stage: { machine: 'Tru' }, notes: [] };
  const ports = (answer: ChoiceAnswer | null, saved: (string | null)[]): ConfirmPorts => {
    let chosen = false;
    return {
      routeTurn: async () => (chosen ? run : { action: 'choose', prompt, notes: [] }) as RouteTurnOutput,
      ask: async () => ({ action: 'unavailable', reason: '-' }), answer: async () => { throw new Error('нет'); }, feed: async () => {}, log() {},
      ...(answer ? { choose: async () => answer } : {}),
      chooseProfile: async input => { saved.push(input.profileId); chosen = true; return { ok: true, notes: [] }; },
    };
  };
  const picked: (string | null)[] = [];
  assert.equal((await resolveRoute(ports({ action: 'pick', profileId: 'ch-neon' }, picked), 'k')).action, 'run');
  assert.deepEqual(picked, ['ch-neon']);
  const closed: (string | null)[] = [];
  const refused = await resolveRoute(ports({ action: 'dismissed' }, closed), 'k');
  assert.deepEqual(refused, { action: 'refuse', retryable: false, retryAs: 'answer', message: choiceDismissedText('x-unknown'), notes: [] });
  assert.deepEqual(closed, [], 'закрыли — выбор не сохраняется');
  const fallback: (string | null)[] = [];
  assert.equal((await resolveRoute(ports(null, fallback), 'k')).action, 'run');
  assert.deepEqual(fallback, [null], 'без карточек — запасной подбор сервера');
});

test('кнопки карточки: profile-N → кандидат N; закрыли → dismissed; BB не показал → unavailable', () => {
  const candidates = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(choiceOf('profile-2', candidates, null), { action: 'pick', profileId: 'b' });
  assert.equal(choiceOf('profile-3', candidates, null), 'retry');
  assert.deepEqual(choiceOf('dismissed', candidates, null), { action: 'dismissed' });
  assert.equal((choiceOf('dismissed', candidates, 'unavailable') as ChoiceAnswer).action, 'unavailable');
  assert.deepEqual(parseChoiceAnswer({ action: 'pick', profileId: 'ch-codex' }), { action: 'pick', profileId: 'ch-codex' });
  assert.equal(parseChoiceAnswer({ foo: 1 }).action, 'unavailable');
});

test('подтред по правилу родителя (живой случай 06.12.2026): модель в BB → правило, строка «Подтред идёт по правилу родителя: (Neon → Codex)» один раз', async () => {
  const parent = 'ch-opus.sub-neon-codex';
  const w = world(config(), { parentOf: { thr_child: 'thr_root' }, rootProfile: parent });
  const r = await w.turn('thr_child', parent);
  assert.ok(r.action === 'run', JSON.stringify(r));
  assert.equal(r.action === 'run' && r.env.BB_CASCADE_PROFILE, 'chain:neon-codex');
  assert.ok(notices(r).includes('Подтред идёт по правилу родителя: (Neon → Codex)'), JSON.stringify(notices(r)));
  await new Promise(res => setImmediate(res));
  assert.deepEqual(w.setModel, [['thr_child', 'chain:neon-codex']]);
  // BB обновил модель: следующий ход приходит с ID правила — правило действует, строки нет.
  const next = await w.turn('thr_child', 'chain:neon-codex');
  assert.ok(next.action === 'run' && next.env.BB_CASCADE_PROFILE === 'chain:neon-codex', JSON.stringify(next));
  assert.ok(!notices(next).some(m => m.startsWith('Подтред идёт')));
  assert.equal(w.setModel.length, 1);
  assert.equal(ruleFollowLine(config(), 'subthread-codex'), 'Подтред идёт по правилу родителя: (Codex)');
});

test('подтред на Codex без модели в ходе: модель треда спрашивается у BB; уже на правиле — ничего не меняется', async () => {
  const parent = 'ch-opus.sub-neon-codex';
  const w = world(config(), { parentOf: { thr_child: 'thr_root' }, rootProfile: parent, threadModel: parent });
  const r = await w.turn('thr_child', null, 'codex');
  assert.ok(r.action === 'run' && notices(r).some(m => m.startsWith('Подтред идёт по правилу родителя')), JSON.stringify(r));
  await new Promise(res => setImmediate(res));
  assert.deepEqual(w.setModel, [['thr_child', 'chain:neon-codex']]);
  const same = world(config(), { parentOf: { thr_child: 'thr_root' }, rootProfile: parent, threadModel: 'chain:neon-codex' });
  const s = await same.turn('thr_child', null, 'codex');
  assert.ok(s.action === 'run' && !notices(s).some(m => m.startsWith('Подтред идёт')));
  assert.deepEqual(same.setModel, []);
});
