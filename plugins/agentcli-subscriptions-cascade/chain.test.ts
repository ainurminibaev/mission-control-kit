// 0.5.0: цепочки «только вниз» — ранг Fable > Opus > Neon > Codex, профиль = цепочка треда +
// цепочка подтредов. Доказательства правил владельца: проверка цепочек, конструктор, перебор
// всех сочетаний лимитов (старт с Opus никогда не берёт Fable; «Neon → Codex» никогда не
// уходит на Claude; подтред не стартует выше родителя), старые ID и вариант Neon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_CHAINS, BUILTIN_CHAIN_IDS, LEGACY_PROFILE_MAP, NEON_PROVIDER_ID, TIERS, chainProfileId, chainProfileName, constructorPairs,
  neonModelId, neonVariant, profileProblem, segment, tierRank, validateChain, validateChainProfile, type Tier,
} from './chain.ts';
import { normalizeConfig } from './config.ts';
import type { CascadeConfig } from './contract.ts';
import { resolveProfile, selectStep, type Decision, type HealthLookup } from './engine.ts';
import { ACCOUNTS, NOW, TRU, UA, account, config, exhausted, ok, thread, unknown } from './fixtures.ts';
import type { StepHealth } from './limits.ts';
import { neonWorks, offerNeonStep } from './neon.ts';
import { descendantsOf } from './subthreads.ts';
import { constructorProfile, defaultProfiles, describeProfile } from './profiles.ts';

const LAUNCH = { displayName: 'Прямой Gemini', command: '/usr/local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] };
const NEON_ACCOUNTS = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
const withNeon = (): CascadeConfig => offerNeonStep(config(), LAUNCH);

test('ранг и отрезки: Fable > Opus > Neon > Codex, отрезок только вниз', () => {
  assert.deepEqual([...TIERS], ['fable', 'opus', 'neon', 'codex']);
  assert.deepEqual(segment('opus', 'codex'), ['opus', 'neon', 'codex']);
  assert.deepEqual(segment('codex', 'opus'), [], 'вверх отрезка нет');
});

test('проверка цепочки: пусто, вверх, пропуск, неизвестная модель — понятный текст ошибки', () => {
  assert.equal(validateChain(['opus', 'neon']), null);
  assert.equal(validateChain([]), 'Цепочка треда пуста');
  assert.match(validateChain(['opus', 'fable'])!, /^Цепочка треда идёт вверх: Opus → Fable \(только вниз: Fable > Opus > Neon > Codex\)$/u);
  assert.match(validateChain(['opus', 'codex'])!, /^Цепочка треда с пропуском: Opus → Codex \(без Neon\)$/u);
  assert.match(validateChain(['opus', 'sonnet'])!, /неизвестная модель «sonnet»/u);
  assert.match(validateChain(['neon', 'neon'], 'подтредов')!, /^Цепочка подтредов идёт вверх/u, 'повтор — тоже не вниз');
});

test('профиль: подтреды не стартуют выше треда; недопустимый профиль отклоняется с понятной ошибкой', () => {
  assert.equal(validateChainProfile({ chain: ['opus'], descendantsChain: ['neon', 'codex'] }), null);
  assert.equal(validateChainProfile({ chain: ['opus'], descendantsChain: ['opus'] }), null, 'тот же старт — можно');
  assert.equal(validateChainProfile({ chain: ['neon'], descendantsChain: ['opus', 'neon'] }), 'Цепочка подтредов начинается с Opus — выше цепочки треда (Neon)');
  assert.equal(profileProblem({ policy: 'chain', chain: ['opus', 'fable'] }), validateChain(['opus', 'fable']));
  // Недопустимый профиль в настройках: ход не идёт, причина — текст ошибки.
  const c = withNeon();
  c.profiles = [...c.profiles, { ...c.profiles[0]!, id: 'bad', name: 'Плохой', chain: ['neon'], descendantsChain: ['fable'] }];
  const d = selectStep({ config: c, requestedModel: 'bad', accounts: NEON_ACCOUNTS, now: NOW, thread: thread(), health: () => ok });
  assert.equal(d.kind, 'unavailable');
  assert.equal(d.kind === 'unavailable' && d.reason, 'invalid-profile');
  assert.match(d.kind === 'unavailable' ? d.detail ?? '' : '', /Цепочка подтредов начинается с Fable — выше цепочки треда \(Neon\)/u);
});

test('профили №1–12: точные названия и порядок, №1 по умолчанию, №1–8 — «Топ»', () => {
  const names = BUILTIN_CHAINS.map(b => chainProfileName(b.chain, b.sub));
  assert.deepEqual(names, [
    '[Только Opus] — (Neon)', '[Только Opus] — (Neon → Codex)',
    '[Opus → Neon] — (Neon)', '[Opus → Neon] — (Neon → Codex)',
    '[Только Fable] — (Neon)', '[Только Fable] — (Neon → Codex)',
    '[Fable → Opus → Neon] — (Neon)', '[Fable → Opus → Neon] — (Neon → Codex)',
    '[Opus → Neon → Codex] — (так же)', '[Opus → Neon → Codex] — (Codex)', '[Только Neon] — (так же)', '[Только Codex] — (так же)',
  ]);
  assert.deepEqual(BUILTIN_CHAINS.map(b => b.top), [...Array(8).fill(true), ...Array(4).fill(false)]);
  const profiles = defaultProfiles(config()).filter(p => !p.hidden);
  assert.deepEqual(profiles.map(p => p.name), names);
  assert.deepEqual(profiles.map(p => p.id), [...BUILTIN_CHAIN_IDS]);
  for (const p of profiles) assert.equal(profileProblem(p), null, p.name);
});

test('конструктор: только допустимые пары, имена по формуле, ID уникальны и совпадают с профилями', () => {
  const pairs = constructorPairs();
  const ids = new Set(pairs.map(p => p.id));
  assert.equal(ids.size, pairs.length, 'ID уникальны');
  // Все отрезки треда (10) × допустимые подтреды: «как тред» + отрезки, стартующие не выше.
  let expected = 0;
  for (let a = 0; a < TIERS.length; a++) for (let b = a; b < TIERS.length; b++) {
    let subs = 1;
    for (let x = a; x < TIERS.length; x++) for (let y = x; y < TIERS.length; y++) if (!(x === a && y === b)) subs++;
    expected += subs;
  }
  assert.equal(pairs.length, expected);
  for (const p of pairs) {
    assert.equal(validateChainProfile({ chain: p.chain, descendantsChain: p.sub }), null, p.name);
    assert.equal(p.name, chainProfileName(p.chain, p.sub));
    assert.equal(p.id, chainProfileId(p.chain, p.sub));
    if (p.sub) assert.ok(tierRank(p.sub[0]!) >= tierRank(p.chain[0]!), `${p.name}: подтреды не выше треда`);
  }
  for (const id of BUILTIN_CHAIN_IDS) assert.ok(ids.has(id), `${id} собирается конструктором`);
  // Недопустимую пару конструктор не собирает.
  const c = withNeon();
  const bad = constructorProfile(c, { from: 'neon', to: 'codex' }, { from: 'opus', to: 'neon' });
  assert.ok('error' in bad && /выше цепочки треда/u.test(bad.error));
  const up = constructorProfile(c, { from: 'codex', to: 'opus' }, null);
  assert.ok('error' in up);
  const again = constructorProfile(c, { from: 'opus', to: 'opus' }, { from: 'neon', to: 'neon' });
  assert.ok(!('error' in again) && again.existing, 'такой профиль уже есть — открыть его');
});

// ---------------------------------------------------------------- перебор лимитов

const STATES: StepHealth[] = [ok, unknown, exhausted(NOW + 3_600_000), exhausted(null)];

/** Все сочетания четырёх состояний на всех ступенях конфигурации. */
function* healthCombos(c: CascadeConfig): Generator<HealthLookup> {
  const steps = c.steps.map(s => s.id);
  for (let mask = 0; mask < 4 ** steps.length; mask++) {
    const h: Record<string, StepHealth> = {};
    steps.forEach((id, i) => { h[id] = STATES[Math.floor(mask / 4 ** i) % 4]!; });
    yield (id => h[id] ?? ok) as HealthLookup;
  }
}

const chosen = (c: CascadeConfig, d: Decision) => d.kind === 'run' || d.kind === 'confirm'
  ? { provider: c.steps.find(s => s.id === d.stepId)!.providerId, modelId: d.modelId ?? '' } : null;
const isFable = (m: string) => /fable/i.test(m);

test('перебор: цепочка со старта Opus и ниже никогда не берёт Fable (все профили, все лимиты)', () => {
  const c = withNeon();
  assert.ok(c.steps.some(s => s.providerId === NEON_PROVIDER_ID));
  const profiles = c.profiles.filter(p => p.policy === 'chain' && p.chain?.length && p.chain[0] !== 'fable');
  assert.ok(profiles.length >= 8);
  let runs = 0;
  for (const p of profiles) for (const health of healthCombos(c)) {
    const d = selectStep({ config: c, requestedModel: p.id, accounts: NEON_ACCOUNTS, now: NOW, thread: thread(), health });
    const pick = chosen(c, d);
    if (!pick) continue;
    runs++;
    assert.ok(!isFable(pick.modelId), `${p.name}: выбран Fable (${pick.modelId})`);
    if (p.chain![0] !== 'opus') assert.notEqual(pick.provider, 'claude-code', `${p.name}: старт ниже Opus — не Claude`);
  }
  assert.ok(runs > 1000, 'перебор действительно доходил до выбора');
});

test('перебор: «подтреды Neon → Codex» никогда не уходят на Claude; Neon исчерпан — Codex', () => {
  const c = withNeon();
  // Профили №2, 4, 6, 8 отдают подтредам правило `chain:neon-codex`.
  for (const id of [chainProfileId(['opus'], ['neon', 'codex']), chainProfileId(['fable', 'opus', 'neon'], ['neon', 'codex'])])
    assert.equal(descendantsOf(c.profiles.find(p => p.id === id)!), 'chain:neon-codex', id);
  let codex = 0;
  for (const health of healthCombos(c)) {
    const d = selectStep({ config: c, requestedModel: 'chain:neon-codex', accounts: NEON_ACCOUNTS, now: NOW, thread: thread({ isSubthread: true }), health });
    const pick = chosen(c, d);
    if (!pick) continue;
    assert.notEqual(pick.provider, 'claude-code', 'Neon → Codex: на Claude не уходит');
    if (pick.provider === 'codex') codex++;
  }
  assert.ok(codex > 0, 'Neon исчерпан — ход идёт на Codex');
});

test('если цепочка родителя начинается с Neon, потолок Neon исключает все попытки на Claude', () => {
  const c = withNeon();
  for (const p of c.profiles.filter(x => x.policy === 'chain' && !x.hidden)) for (const health of healthCombos(c)) {
    const d = selectStep({ config: c, requestedModel: p.id, accounts: NEON_ACCOUNTS, now: NOW, thread: thread({ isSubthread: true }), health, ceiling: 'neon' });
    const pick = chosen(c, d);
    if (pick) assert.notEqual(pick.provider, 'claude-code', `${p.name} под потолком Neon`);
    else if (d.kind === 'unavailable' && (p.chain as Tier[]).every(t => tierRank(t) < tierRank('neon'))) assert.equal(d.reason, 'above-ceiling', p.name);
  }
});

test('любой Neon: две машины с Neon — перебор по порядку, исчерпана одна — вторая, обе — Codex', () => {
  const c = offerNeonStep(config(), LAUNCH, [UA, TRU]);
  const neon = c.steps.filter(s => s.providerId === NEON_PROVIDER_ID);
  assert.deepEqual(neon.map(s => s.id), [`${TRU}:${NEON_PROVIDER_ID}:*`, `${UA}:${NEON_PROVIDER_ID}:*`], 'опорная машина первой');
  const order = c.steps.map(s => s.providerId);
  assert.ok(order.lastIndexOf(NEON_PROVIDER_ID) < order.indexOf('codex'), 'ступени Neon — перед Codex');
  assert.deepEqual(Object.keys(c.models.find(r => r.key === 'gemini-4-neon')!.cells).sort(), [TRU, UA].sort());
  assert.ok(neon.every(s => JSON.stringify(s.launch) === JSON.stringify(LAUNCH)), 'запуск — как в customAgents');
  const accounts = [...NEON_ACCOUNTS, account(UA, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  const spent = (...hosts: string[]): HealthLookup => id => {
    const step = c.steps.find(s => s.id === id);
    return step && hosts.some(h => h === `${step.providerId}@${step.hostId}`) ? exhausted(NOW + 3_600_000) : ok;
  };
  const pick = (health: HealthLookup, bridgeHostId: string | null = null) => {
    const d = selectStep({ config: c, requestedModel: 'chain:neon-codex', accounts, now: NOW, thread: thread({ isSubthread: true, homeHostId: bridgeHostId }), health, bridgeHostId });
    const step = d.kind === 'run' || d.kind === 'confirm' ? c.steps.find(s => s.id === d.stepId)! : null;
    return step ? `${step.providerId}@${step.hostId}` : d.kind;
  };
  const NT = `${NEON_PROVIDER_ID}@${TRU}`, NU = `${NEON_PROVIDER_ID}@${UA}`;
  // Машина моста треда не задана — перебор звена «Neon» по всем машинам.
  assert.equal(pick(spent()), NT, 'обе свободны — первая по порядку');
  assert.equal(pick(spent(NT)), NU, 'Neon на Tru исчерпан — Neon на UA');
  assert.match(pick(spent(NT, NU)), /^codex@/u, 'обе исчерпаны — следующее звено, Codex');
  // 0.6.2: ограничения «Neon только для тредов, чей мост на той же машине» больше нет —
  // Neon другой машины идёт через реле ACP (launcher/acp-relay.ts), как Codex и Claude.
  assert.equal(pick(spent(), TRU), NT, 'тред на Tru — Neon на Tru');
  assert.equal(pick(spent(NT), TRU), NU, 'тред на Tru: Neon на Tru исчерпан — Neon на UA через реле');
  assert.match(pick(spent(NT, NU), TRU), /^codex@/u, 'тред на Tru: оба Neon исчерпаны — Codex');
  assert.equal(pick(spent(NU), UA), NT, 'тред на UA: Neon на UA исчерпан — Neon на Tru через реле');
  // Отказ машины (обрыв реле → finishTurn с transportError → ступень недоступна) — следующая ступень.
  const down: StepHealth = { available: false, exhausted: false, unknown: true, resetsAt: null, reason: 'машина не на связи' };
  const offline = (host: string): HealthLookup => id => (c.steps.find(s => s.id === id)?.hostId === host && id.includes(NEON_PROVIDER_ID) ? down : ok);
  assert.equal(pick(offline(TRU), TRU), NU, 'тред на Tru: Neon на Tru недоступен — Neon на UA через реле');
  assert.equal(pick(offline(UA), UA), NT, 'тред на UA: UA не на связи — Neon на Tru через реле');
  assert.match(pick(id => (id.includes(NEON_PROVIDER_ID) ? down : ok), UA), /^codex@/u, 'обе машины Neon недоступны — Codex');
  // Каждая машина предлагается один раз; удалённая владельцем ступень не возвращается, новая машина — после прежних Neon.
  assert.equal(offerNeonStep(c, LAUNCH, [TRU, UA]), c, 'повтор — без изменений');
  const removed = { ...c, steps: c.steps.filter(s => s.id !== neon[1]!.id) };
  assert.ok(!offerNeonStep(removed, LAUNCH, [TRU, UA]).steps.some(s => s.id === neon[1]!.id));
  const later = offerNeonStep(offerNeonStep(config(), LAUNCH, [TRU]), LAUNCH, [TRU, UA]);
  assert.deepEqual(later.steps.filter(s => s.providerId === NEON_PROVIDER_ID).map(s => s.hostId), [TRU, UA]);
});

test('любой Neon: машина с Neon — где штатный каталог ACP-агента отдаёт модели Neon (ENOENT/EACCES/ошибка — нет)', () => {
  assert.equal(neonWorks([{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }]), true);
  assert.equal(neonWorks({ models: [{ id: 'gemini-4-neon' }] }), true);
  assert.equal(neonWorks({ models: [], modelLoadError: { code: 'spawn_failed', detail: 'ENOENT' } }), false);
  assert.equal(neonWorks({ models: [{ id: 'gemini-4-neon' }], modelLoadError: { code: 'auth_required' } }), false);
  assert.equal(neonWorks({ models: [{ id: 'other-model' }] }), false);
  assert.equal(neonWorks(null), false);
});

test('конец цепочки исчерпан — ход ждёт сброса, а не уходит на другую модель', () => {
  const c = withNeon();
  const health: HealthLookup = id => c.steps.find(s => s.id === id)?.providerId === 'claude-code' ? exhausted(NOW + 3_600_000) : ok;
  const d = selectStep({ config: c, requestedModel: chainProfileId(['opus']), accounts: NEON_ACCOUNTS, now: NOW, thread: thread(), health });
  assert.ok(d.kind !== 'run' && d.kind !== 'confirm', `«Только Opus» при исчерпанном Opus: ${d.kind}`);
  const desc = describeProfile(c, c.profiles.find(p => p.id === chainProfileId(['opus'], ['neon']))!, NEON_ACCOUNTS);
  assert.match(desc, /только вниз, конец исчерпан — ждёт сброса/u);
});

test('0.6.0: старые ID — профилей с ними в настройках нет, ход идёт по новому профилю из таблицы владельца', () => {
  const legacyProfiles = Object.keys(LEGACY_PROFILE_MAP).map(id => ({ id, name: 'Авто', enabled: true, policy: 'any' as const, modelKey: null, stepOrder: null, excludedSteps: [], excludedProviders: [], confirm: {} }));
  const c = normalizeConfig({ ...withNeon(), profiles: [...withNeon().profiles, ...legacyProfiles] });
  for (const [id, target] of Object.entries(LEGACY_PROFILE_MAP)) {
    assert.equal(c.profiles.some(p => p.id === id), false, `${id} убран из настроек`);
    assert.ok(BUILTIN_CHAIN_IDS.includes(target), `${id} → ${target}: один из 12 профилей`);
    const resolved = resolveProfile(c, id);
    assert.ok(!('kind' in resolved), `${id} разрешается`);
    assert.equal((resolved as { id: string }).id, target, `${id} → ${target}`);
  }
  assert.ok(c.profiles.every(p => !p.name.includes('прежний')), '«(прежний)» нигде нет');
  for (const health of healthCombos(c)) {
    const pick = chosen(c, selectStep({ config: c, requestedModel: 'auto', accounts: NEON_ACCOUNTS, now: NOW, thread: thread(), health }));
    if (pick) assert.ok(!isFable(pick.modelId), '«auto» никогда не берёт Fable');
  }
});

test('R5: effort треда → уровень рассуждения Neon; max → xhigh; по умолчанию high; модель gemini-4-neon', () => {
  assert.deepEqual(['low', 'medium', 'high', 'xhigh', 'max', undefined, 'weird'].map(e => neonVariant(e as string | undefined)),
    ['low', 'medium', 'high', 'xhigh', 'xhigh', 'high', 'high']);
  // Модель — база из каталога штатного ACP-моста; effort мост ставит опцией сессии thought_level.
  assert.equal(neonModelId('gemini-4-neon-high'), 'gemini-4-neon');
  assert.equal(neonModelId(null), 'gemini-4-neon');
});

test('ступень Neon в каталоге: ступень на опорной машине, строка модели и закреплённая ступень', () => {
  const c = withNeon();
  const neon = c.steps.find(s => s.providerId === NEON_PROVIDER_ID)!;
  assert.equal(neon.hostId, TRU);
  const tiers = c.steps.map(s => s.providerId === 'codex' ? 'codex' : s.providerId === NEON_PROVIDER_ID ? 'neon' : 'claude');
  assert.ok(tiers.indexOf('neon') < tiers.indexOf('codex'), 'Neon перед Codex');
  assert.ok(c.models.some(r => r.key === 'gemini-4-neon' && r.cells[TRU]?.modelId === 'gemini-4-neon'));
});
