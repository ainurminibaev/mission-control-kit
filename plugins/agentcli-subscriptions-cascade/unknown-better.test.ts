// 0.4.2: живой случай нового треда. Первый ход нового треда на «Авто Opus · подтреды
// только Codex» ушёл на iTAB · Sonnet без попытки Opus: Tru исчерпан, Opus на iTAB
// заблокирован 402, а квота UA у холодного монитора (после переустановки ответ UA ~9 с
// дольше бюджета хода 5 с) была «неизвестна» при `onUnknown: skip`. Фаза Opus пропустила
// UA, фаза «лучшая» взяла известный Sonnet. Теперь лучшая модель на ступени с неизвестной
// квотой пробуется раньше худшей с известной.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { account, ACCOUNTS, MAC, MAC_GW, NOW, TRU, TRU_MAX, UA_PRO, config, exhausted, ok, thread, unknown } from './fixtures.ts';
import { downgradeReason, selectStep, type HealthLookup } from './engine.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import type { CascadeConfig } from './contract.ts';
import type { StepHealth } from './limits.ts';

const ACC = ACCOUNTS.map(a => (a.hostId === MAC && a.providerId === 'claude-code'
  ? account(MAC, 'claude-code', [{ id: 'opus55', displayName: 'opus55' }, { id: 'sonnet55', displayName: 'sonnet55' }]) : a));

function cfg(): CascadeConfig {
  const c = config();
  return { ...c, steps: c.steps.map(s => ({ ...s, confirm: false, onUnknown: 'skip' as const })),
    models: c.models.map(r => (r.key === 'sonnet-5.5' ? { ...r, cells: { ...r.cells, [MAC]: { modelId: 'sonnet55', source: 'manual' as const } } } : r)) };
}

const blocked402: StepHealth = { available: false, exhausted: false, unknown: false, resetsAt: null, reason: 'недоступна на этой ступени: API Error: 402' };
const live: HealthLookup = (id, m) => (id === TRU_MAX ? exhausted(NOW + 86_400_000) : id === MAC_GW && m === 'opus55' ? blocked402 : id === UA_PRO ? unknown : ok);

test('Opus на UA с неизвестной квотой пробуется раньше Sonnet на iTAB с известной', () => {
  for (const profile of ['auto', 'auto-codex-children', 'auto-no-codex']) {
    const d = selectStep({ config: cfg(), requestedModel: profile, accounts: ACC, thread: thread(), health: live, now: NOW });
    assert.ok(d.kind === 'run' && d.stepId === UA_PRO && /opus/u.test(d.modelId ?? ''), `${profile}: ${JSON.stringify(d)}`);
  }
});

test('та же модель: известная квота по-прежнему раньше неизвестной (onUnknown: skip)', () => {
  const h: HealthLookup = id => (id === TRU_MAX ? unknown : ok);
  const d = selectStep({ config: cfg(), requestedModel: 'auto', accounts: ACC, thread: thread(), health: h, now: NOW });
  assert.ok(d.kind === 'run' && d.stepId === MAC_GW && d.modelId === 'opus55', JSON.stringify(d));
});

test('причина понижения модели (0.5.0): «Opus недоступен: Tru исчерпан, Mac 402 тариф, UA … → Codex»; Sonnet вне цепочки', () => {
  const offline: StepHealth = { available: false, exhausted: false, unknown: false, resetsAt: null, reason: 'машина не на связи' };
  const h: HealthLookup = (id, m) => (id === UA_PRO ? offline : live(id, m));
  const input = { config: cfg(), requestedModel: 'auto', accounts: ACC, thread: thread(), health: h, now: NOW };
  const d = selectStep(input);
  assert.ok((d.kind === 'run' || d.kind === 'confirm') && d.providerId === 'codex', JSON.stringify(d));
  const label = (stepId: string) => ({ [TRU_MAX]: 'Tru', [MAC_GW]: 'iTAB', [UA_PRO]: 'UA' } as Record<string, string>)[stepId] ?? stepId;
  const name = (rowKey: string | null) => (rowKey ?? 'CLI').split('-')[0]!.replace(/^./u, c => c.toUpperCase());
  assert.equal(downgradeReason(input, d as never, label, name), 'Opus недоступен: Tru исчерпан, iTAB 402 тариф, UA недоступна → CLI');
  assert.equal(downgradeReason({ ...input, health: () => ok }, { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: 'claude-opus-5-5' }, label, name), null);
});

test('402 «лимит» — блок общий для ступени: новый тред видит его без своей истории', async () => {
  const blocks: string[] = [];
  const store = new Map<string, StoredThreadState>();
  store.set('thr_a', { engine: thread({ threadId: 'thr_a' }), profileId: 'auto', lastRun: null, pendingFlushHostId: null });
  const d: RouteDeps = {
    loadConfig: async () => cfg(), accounts: () => ACC, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'p', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync: null, now: () => NOW,
    blockModel: async (hostId, modelId, _reason, kind) => { blocks.push(`${hostId}|${modelId}|${kind}`); },
  };
  await createRouteService(d).turnModelUnavailable({ threadId: 'thr_a', stepId: MAC_GW, modelId: 'opus55', reason: 'API Error: 402 Лимит тарифа исчерпан' });
  assert.deepEqual(blocks, [`${MAC}|opus55|quota`]);
});

test('пакет vclaude пополнили: показание кабинета после блока «лимит» с остатком > 0 снимает блок; «только в тарифе» — нет', async () => {
  const { withObserved } = await import('./bridge/route-service.ts');
  const blockAt = NOW;
  const blocks = {
    [`${MAC_GW}|opus55`]: { until: NOW + 3_600_000, reason: '402 Лимит тарифа исчерпан', kind: 'quota' as const, at: blockAt },
    [`${MAC_GW}|fable52`]: { until: NOW + 86_400_000, reason: '402 только в тарифе Ultra 200', kind: 'plan' as const, at: blockAt },
  };
  const pkg = (at: number): StepHealth => ({ available: true, exhausted: false, unknown: false, resetsAt: null, reason: null, packageOkAt: at });
  const before = withObserved(() => pkg(blockAt - 60_000), null, NOW + 60_000, blocks);
  assert.equal(before(MAC_GW, 'opus55').exhausted, true, 'показание до блока — блок держится');
  const after = withObserved(() => pkg(blockAt + 30_000), null, NOW + 60_000, blocks);
  assert.equal(after(MAC_GW, 'opus55').exhausted, false, 'кабинет после блока показал остаток — Opus снова доступен');
  assert.equal(after(MAC_GW, 'fable52').available, false, '«только в тарифе» остатком не снимается');
});

test('показание пакета с остатком отдаёт время (packageOkAt), без остатка — нет', async () => {
  const { healthFromReading, readingFromPackageUsage } = await import('./limits.ts');
  const { policiesSchema } = await import('./contract.ts');
  const st = { hostId: MAC, provider: 'claude-code', profileRef: 'default', authority: 'gateway', quotaSource: 'vclaude', bindingEpoch: 'e' } as never;
  const read = (left: number) => readingFromPackageUsage({ usage: { fetchedAt: new Date(NOW).toISOString(), limitUnits: 475_000_000, remainingUnits: left, endsAt: null }, error: null }, st, NOW);
  assert.equal(healthFromReading(read(48_000_000), null, { connected: true, now: NOW, policies: policiesSchema.parse({}) }).packageOkAt, NOW);
  assert.equal(healthFromReading(read(0), null, { connected: true, now: NOW, policies: policiesSchema.parse({}) }).packageOkAt ?? null, null);
});
