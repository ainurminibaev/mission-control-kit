// 0.5.0: ступень Antigravity (Neon) — предложение ступени, запуск из customAgents provider-acp
// (без env), закреплённая ступень и лимиты из thread-account-usage (окна Gemini).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NEON_PROVIDER_ID } from './chain.ts';
import { normalizeConfig } from './config.ts';
import { ACCOUNTS, TRU, account, config } from './fixtures.ts';
import { policiesSchema } from './contract.ts';
import { healthFromReading, mergeReading, readingFromAntigravity } from './limits.ts';
import { neonLaunchFrom, neonOffer, offerNeonStep } from './neon.ts';
import { pinnedEntries } from './pins.ts';
import type { Stage } from './adapter.ts';

const S = JSON.parse(readFileSync(new URL('./fixtures/limits-samples.json', import.meta.url), 'utf8')) as {
  receivedAt: string; antigravity: { rpc: { account: { windows: Record<string, unknown>[] } } };
};
const NOW = Date.parse(S.receivedAt);
const ACP = { values: { customAgents: [
  { id: 'gemini-antig', displayName: 'Русский Gemini', command: '/x/agy-antig', args: ['acp'] },
  { id: 'antigravity-acp', displayName: 'Прямой Gemini', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'], env: { SECRET_TOKEN: 'nope' } },
] } };

test('запуск Neon из customAgents provider-acp: команда и аргументы, env не читается', () => {
  const launch = neonLaunchFrom(ACP)!;
  assert.deepEqual(launch, { displayName: 'Прямой Gemini', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] });
  assert.ok(!JSON.stringify(launch).includes('nope'));
  assert.deepEqual(neonLaunchFrom({ customAgents: JSON.stringify(ACP.values.customAgents) }), launch, 'строка JSON тоже');
  assert.equal(neonLaunchFrom({ values: { customAgents: [{ id: 'other', command: 'x' }] } }), null);
  assert.equal(neonLaunchFrom(null), null);
});

test('ступень Neon: один раз на опорную машину, перед Codex; запуск обновляется; удалённая не возвращается', () => {
  const base = config();
  assert.equal(offerNeonStep(base, null), base, 'агента нет — ничего не меняется (повтор позже)');
  const c = offerNeonStep(base, neonLaunchFrom(ACP));
  const neon = c.steps.find(s => s.providerId === NEON_PROVIDER_ID)!;
  assert.deepEqual([neon.hostId, neon.label, neon.quotaSource, neon.onUnknown, neon.confirm], [TRU, 'Neon', 'antigravity', 'try', false]);
  assert.deepEqual(neon.launch, { displayName: 'Прямой Gemini', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] });
  assert.ok(c.offeredProfiles.includes(neonOffer(TRU)), 'метка — на машину');
  const priority = c.policies.modelPriority;
  assert.ok(priority.indexOf('gemini-4-neon') > priority.indexOf('opus-5.5') || priority.indexOf('opus-5.5') === -1);
  // Схема настроек принимает ступень с запуском.
  assert.deepEqual(normalizeConfig(JSON.parse(JSON.stringify(c))).steps.find(s => s.id === neon.id)?.launch, neon.launch);
  assert.equal(offerNeonStep(c, neonLaunchFrom(ACP)), c, 'повтор — без изменений');
  const moved = offerNeonStep(c, { command: '/opt/agy', args: ['acp'] });
  assert.deepEqual(moved.steps.find(s => s.id === neon.id)!.launch, { command: '/opt/agy', args: ['acp'] }, 'запуск обновлён');
  const removed = { ...c, steps: c.steps.filter(s => s.id !== neon.id) };
  assert.ok(!offerNeonStep(removed, neonLaunchFrom(ACP)).steps.some(s => s.providerId === NEON_PROVIDER_ID), 'удалённая владельцем не вернётся');
});

test('закреплённая ступень «Tru · Antigravity · Neon» в выборе модели', () => {
  const c = offerNeonStep(config(), neonLaunchFrom(ACP));
  const accounts = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  const names = pinnedEntries(c, accounts).map(e => e.label);
  assert.ok(names.includes('Tru · Antigravity · Neon'), names.join(' | '));
});

const stage = { hostId: TRU, provider: NEON_PROVIDER_ID, profileRef: 'default', authority: 'subscription', quotaSource: 'antigravity', bindingEpoch: 'e' } as Stage;
const policies = policiesSchema.parse({});

test('лимиты Neon: окна Gemini (неделя и 5 ч), Claude/GPT не учитываются; «неизвестное» окно пропускается', () => {
  const reading = readingFromAntigravity(S.antigravity.rpc, stage, NOW);
  assert.ok(reading.kind === 'sample');
  assert.deepEqual(reading.windows.map(w => [w.windowId, w.period, w.usedPercent]), [['weekly:Gemini · неделя', 'weekly', 25], ['five-hour:Gemini · 5 ч', 'five-hour', 6.25]]);
  const health = healthFromReading(reading, null, { connected: true, now: NOW, policies });
  assert.deepEqual([health.exhausted, health.unknown], [false, false]);
  // Недели нет (agy usage не прошёл): решает 5 ч.
  const noWeek = { account: { ...S.antigravity.rpc.account, windows: S.antigravity.rpc.account.windows.map(w => w.label === 'Gemini · неделя' ? { ...w, unknown: true, usedPercent: 0 } : w) }, error: null };
  const r2 = readingFromAntigravity(noWeek, stage, NOW);
  assert.ok(r2.kind === 'sample');
  assert.deepEqual(r2.windows.map(w => w.windowId), ['five-hour:Gemini · 5 ч']);
});

test('лимиты Neon: неделя Gemini исчерпана — ступень исчерпана до сброса недели; снимок agy — со своим временем', () => {
  const resets = '2026-12-02T17:58:55Z';
  const spent = { account: { ...S.antigravity.rpc.account, windows: S.antigravity.rpc.account.windows.map(w => w.label === 'Gemini · неделя' ? { ...w, usedPercent: 100, asOf: '2026-11-28T11:50:00.000Z' } : w) }, error: null };
  const reading = readingFromAntigravity(spent, stage, NOW);
  assert.ok(reading.kind === 'sample');
  assert.equal(reading.windows[0]!.observedAt, Date.parse('2026-11-28T11:50:00.000Z'));
  const health = healthFromReading(reading, null, { connected: true, now: NOW, policies });
  assert.equal(health.exhausted, true);
  assert.equal(health.resetsAt, Date.parse(resets));
  // Ошибка RPC / нет аккаунта — квота неизвестна (ступень onUnknown: try).
  const failed = readingFromAntigravity({ account: null, error: 'Машина недоступна' }, stage, NOW);
  assert.equal(failed.kind, 'unknown');
});

test('0.5.3: Google не пускает аккаунт машины по стране (TAU 0.4.1 blocked) — ступень недоступна, не «неизвестна» и не 0%', () => {
  const refused = { account: { plan: null, status: 'unavailable', message: 'Недоступно: Google не пускает аккаунт в этой стране',
    fetchedAt: S.receivedAt, windows: [], blocked: 'location' }, error: null };
  const reading = readingFromAntigravity(refused, stage, NOW);
  assert.deepEqual(reading, { kind: 'unknown', reason: 'region', checkedAt: NOW });
  const health = healthFromReading(reading, null, { connected: true, now: NOW, policies });
  assert.equal(health.available, false, 'машину не считаем рабочей: ступень не пробуется');
  assert.equal(health.reason, 'Недоступно: Google не пускает аккаунт в этой стране');
  // Старое исчерпание не заслоняет отказ по стране.
  const spent = readingFromAntigravity({ account: { ...S.antigravity.rpc.account, windows: S.antigravity.rpc.account.windows.map(w => ({ ...w, usedPercent: 100 })) }, error: null }, stage, NOW);
  assert.equal(mergeReading(spent, reading, NOW), reading);
  // Старый TAU без поля blocked — как раньше: «неизвестна», ступень onUnknown: try.
  const old = readingFromAntigravity({ account: { ...refused.account, blocked: undefined }, error: null }, stage, NOW);
  assert.ok(old.kind === 'unknown' && old.reason === 'source-error');
  assert.equal(healthFromReading(old, null, { connected: true, now: NOW, policies }).available, true);
});
