import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Reading, Stage } from './adapter.ts';
import { claudeEventReading, codexEventReading } from './adapters.ts';
import { describeReading, healthFromReading, LimitMonitor, mergeReading, PollGate, readForReturn, readingFromPackageUsage, readingFromUsageLimits, toInstant, windowAppliesTo } from './limits.ts';
import { NOW } from './fixtures.ts';

const stage: Stage = { hostId: 'host_tru', provider: 'claude-code', profileRef: 'default', authority: 'subscription', bindingEpoch: 'e1' };
const policies = { minRemainingPercent: 1, positiveFreshSeconds: 60 };
const usage = (windows: unknown[], extra: Record<string, unknown> = {}) => ({ status: 'ok', accountKey: 'acc-1', windows, ...extra });
const iso = (ms: number) => new Date(ms).toISOString();

test('время: секунды, миллисекунды, ISO только с поясом', () => {
  assert.equal(toInstant(1_767_225_600), 1_767_225_600_000);
  assert.equal(toInstant(1_767_225_600_000), 1_767_225_600_000);
  assert.equal(toInstant('2026-12-01T21:00:00Z'), Date.parse('2026-12-01T21:00:00Z'));
  assert.equal(toInstant('2026-12-01T21:00:00'), null);
});

test('usageLimits → Reading: окна, модельная область, unknown по статусам', () => {
  const r = readingFromUsageLimits(usage([{ kind: 'five_hour', label: '5-hour limit', usedPercent: 40, resetsAt: iso(NOW + 3_600_000) }, { kind: 'model', label: 'Weekly Opus', usedPercent: 100, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW, true);
  assert.equal(r.kind, 'sample');
  if (r.kind !== 'sample') return;
  assert.equal(r.subjectRef, 'acc-1');
  assert.equal(r.windows[0]!.period, 'five-hour');
  assert.deepEqual(r.windows[1]!.scope, { kind: 'model', id: 'opus' });
  assert.equal(r.windows[0]!.timeBasis, 'direct-read');
  assert.deepEqual(readingFromUsageLimits({ status: 'unauthenticated' }, stage, NOW, true), { kind: 'unknown', reason: 'auth', checkedAt: NOW });
  assert.equal((readingFromUsageLimits(usage([]), stage, NOW, true) as { reason: string }).reason, 'empty');
});

test('модельное окно блокирует только свою модель', () => {
  const r = readingFromUsageLimits(usage([{ kind: 'model', label: 'Weekly Opus', usedPercent: 100, resetsAt: iso(NOW + 86_400_000) }, { kind: 'weekly', label: 'Weekly', usedPercent: 30, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW, true);
  const opus = healthFromReading(r, 'claude-opus-5-5', { connected: true, now: NOW, policies });
  const fable = healthFromReading(r, 'claude-fable-5-2', { connected: true, now: NOW, policies });
  assert.equal(opus.exhausted, true);
  assert.equal(fable.exhausted, false);
  assert.equal(fable.unknown, false);
  if (r.kind === 'sample') assert.equal(windowAppliesTo(r.windows[0]!, null), false);
});

test('несколько блокирующих окон: возврат после самого позднего сброса', () => {
  const r = readingFromUsageLimits(usage([{ kind: 'five_hour', label: '5h', usedPercent: 100, resetsAt: iso(NOW + 3_600_000) }, { kind: 'weekly', label: 'Weekly', usedPercent: 99.6, resetsAt: iso(NOW + 5 * 86_400_000) }]), stage, NOW, true);
  assert.equal(healthFromReading(r, null, { connected: true, now: NOW, policies }).resetsAt, NOW + 5 * 86_400_000);
});

test('свежесть: старое и кэшированное показание не даёт положительного решения', () => {
  const fresh = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 10, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW - 30_000, true);
  assert.equal(healthFromReading(fresh, null, { connected: true, now: NOW, policies }).unknown, false);
  // 0.3.5: старше positiveFreshSeconds, но не старше staleOkMinutes (15) и с запасом — известна.
  assert.equal(healthFromReading(fresh, null, { connected: true, now: NOW + 120_000, policies }).unknown, false);
  assert.equal(healthFromReading(fresh, null, { connected: true, now: NOW + 16 * 60_000, policies }).unknown, true);
  assert.equal(healthFromReading(fresh, null, { connected: true, now: NOW + 120_000, policies: { ...policies, staleOkMinutes: 0 } }).unknown, true);
  const tight = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 95, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW - 30_000, true);
  // 0.4.14: порога 90 % нет — 95 % не исчерпано, недавнее показание рабочее.
  assert.equal(healthFromReading(tight, null, { connected: true, now: NOW + 120_000, policies }).unknown, false, '95 % без исчерпания — известна');
  assert.equal(healthFromReading(tight, null, { connected: true, now: NOW + 16 * 60_000, policies }).unknown, true, 'старше staleOkMinutes — неизвестна');
  const cached = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 10, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW, false);
  assert.equal(healthFromReading(cached, null, { connected: true, now: NOW, policies }).unknown, true);
  assert.equal(healthFromReading(undefined, null, { connected: false, now: NOW, policies }).available, false);
});

test('пакет vclaude: остаток в единицах, без процента окна и периодического сброса', () => {
  const raw = { usage: { fetchedAt: iso(NOW), limitUnits: 405_000_000, remainingUnits: 380_730_000, endsAt: '2026-12-27T00:00:00Z' }, error: null };
  const gateway: Stage = { ...stage, hostId: 'host_mac', authority: 'gateway', quotaSource: 'vclaude' };
  const r = readingFromPackageUsage(raw, gateway, NOW);
  assert.equal(r.kind, 'sample');
  if (r.kind !== 'sample') return;
  const w = r.windows[0]!;
  assert.deepEqual(w.remaining, { amount: 380_730_000, unit: 'ед.', estimated: false });
  assert.equal(w.resetsAt, null);
  assert.equal(w.expiresAt, Date.parse('2026-12-27T00:00:00Z'));
  const health = healthFromReading(r, null, { connected: true, now: NOW, policies });
  assert.deepEqual([health.exhausted, health.unknown], [false, false]);
  assert.match(describeReading(r, health).text, /^осталось 380,73 млн из 405 млн ед\., до 27 дек/);
  // 99,9 % пакета израсходовано, но единицы ещё есть — не исчерпано (считаем в единицах).
  const almost = readingFromPackageUsage({ usage: { ...raw.usage, remainingUnits: 400_000 } }, gateway, NOW);
  assert.equal(healthFromReading(almost, null, { connected: true, now: NOW, policies }).exhausted, false);
  const empty = readingFromPackageUsage({ usage: { ...raw.usage, remainingUnits: 0 } }, gateway, NOW);
  assert.equal(healthFromReading(empty, null, { connected: true, now: NOW, policies }).exhausted, true);
  const expired = readingFromPackageUsage({ usage: { ...raw.usage, endsAt: iso(NOW - 1) } }, gateway, NOW);
  assert.equal(healthFromReading(expired, null, { connected: true, now: NOW, policies }).exhausted, true);
  assert.equal(readingFromPackageUsage({ usage: null, error: 'нет входа' }, gateway, NOW).kind, 'unknown');
});

test('0.4.14: пакет vclaude с остатком > 0 — рабочий и по старому показанию (92 % израсходовано)', () => {
  const gateway: Stage = { ...stage, hostId: 'host_bi', authority: 'gateway', quotaSource: 'vclaude' };
  const old = NOW - 3 * 3_600_000;
  const r = readingFromPackageUsage({ usage: { fetchedAt: iso(old), limitUnits: 550_000_000, remainingUnits: 44_000_000, endsAt: iso(NOW + 30 * 86_400_000) } }, gateway, old);
  const h = healthFromReading(r, null, { connected: true, now: NOW, policies });
  assert.deepEqual([h.available, h.exhausted, h.unknown], [true, false, false]);
});

test('0.4.9: пакет vclaude, исчерпанный по старому показанию, не держит ступень — квота неизвестна', () => {
  const gateway: Stage = { ...stage, hostId: 'host_bi', authority: 'gateway', quotaSource: 'vclaude' };
  const old = NOW - 21 * 3_600_000;  // ходов не было почти сутки, пакет за это время пополнили
  const empty = readingFromPackageUsage({ usage: { fetchedAt: iso(old), limitUnits: 75_000_000, remainingUnits: 0, endsAt: iso(NOW + 30 * 86_400_000) } }, gateway, old);
  const fresh = healthFromReading(empty, null, { connected: true, now: old + 60_000, policies });
  assert.deepEqual([fresh.exhausted, fresh.unknown], [true, false]);
  const stale = healthFromReading(empty, null, { connected: true, now: NOW, policies });
  assert.deepEqual([stale.available, stale.exhausted, stale.unknown], [true, false, true]);
  assert.match(stale.reason ?? '', /пакет был исчерпан/);
  // Отказ кабинета (limitUnits 0) — так же: старый отказ не бессрочный.
  const rejected = readingFromPackageUsage({ usage: { fetchedAt: iso(old), limitUnits: 0, remainingUnits: 0 } }, gateway, old);
  assert.equal(healthFromReading(rejected, null, { connected: true, now: old + 60_000, policies }).exhausted, true);
  assert.deepEqual([healthFromReading(rejected, null, { connected: true, now: NOW, policies }).exhausted, healthFromReading(rejected, null, { connected: true, now: NOW, policies }).unknown], [false, true]);
  // Окно подписки без сброса в будущем по-прежнему держит исчерпание.
  const sub = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 100, resetsAt: iso(NOW + 86_400_000) }]), stage, old, true);
  assert.equal(healthFromReading(sub, null, { connected: true, now: NOW, policies }).exhausted, true);
});

test('merge: исчерпание держится до сброса, отказ источника его не стирает, новое поколение сбрасывает', () => {
  const ex = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 100, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW, true);
  const partial = readingFromUsageLimits(usage([{ kind: 'five_hour', label: '5h', usedPercent: 5, resetsAt: iso(NOW + 3_600_000) }]), stage, NOW + 1000, true);
  const merged = mergeReading(ex, partial, NOW + 1000);
  assert.equal(healthFromReading(merged, null, { connected: true, now: NOW + 1000, policies }).exhausted, true);
  const failed: Reading = { kind: 'unknown', reason: 'timeout', checkedAt: NOW + 2000 };
  assert.equal(healthFromReading(mergeReading(ex, failed, NOW + 2000), null, { connected: true, now: NOW + 2000, policies }).exhausted, true);
  const other = { ...partial, bindingEpoch: 'e2' } as Reading;
  assert.equal(healthFromReading(mergeReading(ex, other, NOW + 1000), null, { connected: true, now: NOW + 1000, policies }).exhausted, false);
});

test('rejected от провайдера блокирует до retryAt', () => {
  const r = claudeEventReading(stage, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: (NOW + 600_000) / 1000, utilization: 1.02 } }, NOW)!;
  const h = healthFromReading(r, null, { connected: true, now: NOW, policies });
  assert.deepEqual([h.exhausted, h.resetsAt], [true, NOW + 600_000]);
});

test('события Claude: строка статуса и spend_limit шлюза', () => {
  const r = claudeEventReading(stage, { rate_limits: { five_hour: { used_percentage: 12, resets_at: (NOW + 3_600_000) / 1000 }, spend_limit: { used_percentage: 30, limit_usd: 100, used_usd: 30, period: 'monthly' } } }, NOW);
  assert.equal(r?.kind, 'sample');
  if (r?.kind !== 'sample') return;
  assert.deepEqual(r.windows.map(w => [w.windowId, w.origin]), [['statusline:five_hour', 'statusline'], ['spend:monthly', 'statusline']]);
  assert.deepEqual(r.windows[1]!.remaining, { amount: 70, unit: 'USD', estimated: true });
  assert.equal(claudeEventReading(stage, { type: 'assistant' }, NOW), null);
});

test('события Codex: account/rateLimits/updated', () => {
  const r = codexEventReading({ ...stage, provider: 'codex' }, { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 55, windowDurationMins: 300, resetsAt: (NOW + 3_600_000) / 1000 }, secondary: null } } }, NOW);
  assert.equal(r?.kind === 'sample' && r.windows.length, 1);
  assert.equal(r?.kind === 'sample' && r.windows[0]!.period, 'five-hour');
});

test('монитор объединяет параллельные чтения и игнорирует старое поколение', async () => {
  let calls = 0;
  const adapter = {
    provider: 'claude-code', supports: () => ({ poll: true, events: true }),
    read: async (s: Stage) => { calls++; await new Promise(r => setTimeout(r, 5)); return readingFromUsageLimits(usage([{ kind: 'weekly', label: 'W', usedPercent: 10, resetsAt: iso(NOW + 86_400_000) }]), s, Date.now(), true); },
    onNativeEvent: () => null,
  };
  const monitor = new LimitMonitor(() => adapter);
  await Promise.all([monitor.refresh(stage, 1000), monitor.refresh(stage, 1000)]);
  assert.equal(calls, 1);
  assert.equal(monitor.current(stage)?.kind, 'sample');
  const slow = { ...adapter, read: () => new Promise<Reading>(() => undefined) };
  const timed = new LimitMonitor(() => slow);
  const r = await timed.refresh({ ...stage, bindingEpoch: 'e9' }, 20);
  assert.deepEqual(r && r.kind === 'unknown' && r.reason, 'timeout');
});

test('0.4.17: если опрос не уложился в бюджет, сохраняется последнее показание', async () => {
  const monitor = new LimitMonitor(() => ({
    provider: 'claude-code',
    supports: () => ({ poll: true, events: false }),
    read: () => new Promise<Reading>(() => undefined),
    onNativeEvent: () => null,
  }));
  const prior = readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly', usedPercent: 10, resetsAt: iso(NOW + 86_400_000) }]), stage, NOW, true);
  monitor.ingest(stage, prior, NOW);
  assert.deepEqual(await monitor.refresh(stage, 10), prior);
});

test('0.3.5: опоздавший ответ источника (дольше бюджета хода) сохраняется — следующий ход видит квоту', async () => {
  let release: (r: Reading) => void = () => undefined;
  const late = {
    provider: 'codex', supports: () => ({ poll: true, events: true }),
    read: () => new Promise<Reading>(resolve => { release = resolve; }),
    onNativeEvent: () => null,
  };
  const monitor = new LimitMonitor(() => late);
  const st = { ...stage, provider: 'codex', bindingEpoch: 'late' };
  const first = await monitor.refresh(st, 20);
  assert.equal(first?.kind, 'unknown', 'в бюджет не уложился');
  release(readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 70, resetsAt: iso(NOW + 86_400_000) }]), st, Date.now(), true));
  await new Promise(r => setTimeout(r, 5));
  const after = monitor.current(st);
  assert.equal(after?.kind, 'sample', 'поздний ответ сохранён');
  assert.equal(healthFromReading(after, null, { connected: true, now: Date.now(), policies }).unknown, false);
});

test('0.4.24: событие CLI без процента (rate_limit_event «allowed») не стирает известную квоту', () => {
  const snapshot = readingFromUsageLimits(usage([{ kind: 'session', label: 'Current session', usedPercent: 13 }, { kind: 'weekly', label: 'Weekly limit', usedPercent: 48 }]), stage, NOW, true);
  const event = claudeEventReading(stage, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: Math.floor(NOW / 1000) + 3600, rateLimitType: 'five_hour' } }, NOW + 5_000)!;
  const merged = mergeReading(snapshot, event, NOW + 5_000);
  assert.ok(merged.kind === 'sample');
  assert.equal(merged.windows.length, 2, 'окна снимка остались');
  assert.equal(merged.coverage, 'snapshot');
  assert.equal(merged.subjectRef, 'acc-1');
  const h = healthFromReading(merged, 'opus', { connected: true, now: NOW + 14_000, policies });
  assert.equal(h.unknown, false, h.reason ?? '');
  // Событие с процентом обновляет своё окно и тоже ничего не стирает.
  const withPercent = claudeEventReading(stage, { type: 'rate_limit_event', rate_limit_info: { status: 'allowed', utilization: 0.2, rateLimitType: 'five_hour' } }, NOW + 6_000)!;
  const again = mergeReading(merged, withPercent, NOW + 6_000);
  assert.ok(again.kind === 'sample' && again.windows.length === 3);
  // Отказ по лимиту в событии по-прежнему виден.
  const rejected = claudeEventReading(stage, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(NOW / 1000) + 3600 } }, NOW + 7_000)!;
  assert.equal(healthFromReading(mergeReading(again, rejected, NOW + 7_000), 'opus', { connected: true, now: NOW + 8_000, policies }).exhausted, true);
});

function returnMonitor(reads: (() => Promise<Reading>)[]) {
  let calls = 0;
  const monitor = new LimitMonitor(() => ({
    provider: 'claude-code', supports: () => ({ poll: true, events: true }),
    read: () => { const r = reads[Math.min(calls, reads.length - 1)]!; calls++; return r(); },
    onNativeEvent: () => null,
  }));
  return { monitor, calls: () => calls };
}
const okRead = () => Promise.resolve(readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 48 }]), stage, Date.now(), true));
const never = () => new Promise<Reading>(() => undefined);

test('0.4.24: ступень возврата — устаревшее показание перечитано, квота известна', async () => {
  const { monitor, calls } = returnMonitor([okRead]);
  monitor.ingest(stage, readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 40 }]), stage, Date.now() - 60 * 60_000, true), Date.now() - 60 * 60_000);
  const before = healthFromReading(monitor.current(stage), null, { connected: true, now: Date.now(), policies: { ...policies, staleOkMinutes: 15 } });
  assert.equal(before.unknown, true, 'старое показание — квота неизвестна');
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies: { ...policies, staleOkMinutes: 15 }, readMs: 50, retryMs: 50 });
  assert.equal(reason, null);
  assert.equal(calls(), 1);
});

test('0.4.24: ступень возврата — первое чтение ошибкой, повтор успешен', async () => {
  const { monitor, calls } = returnMonitor([() => Promise.reject(new Error('сбой')), okRead]);
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 50, retryMs: 50 });
  assert.equal(reason, null);
  assert.equal(calls(), 2, 'один повтор');
});

test('0.4.24: ступень возврата — чтение не уложилось в свой срок и повтор, причина названа', async () => {
  const { monitor } = returnMonitor([never]);
  monitor.ingest(stage, readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 40 }]), stage, Date.now() - 60 * 60_000, true), Date.now() - 60 * 60_000);
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies: { ...policies, staleOkMinutes: 15 }, readMs: 20, retryMs: 20 });
  assert.equal(reason, 'источник квоты не ответил за 0 с');
  const empty = returnMonitor([never]).monitor;
  assert.equal(await readForReturn(empty, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 20, retryMs: 20 }), 'источник квоты не ответил за 0 с');
  assert.equal(await readForReturn(empty, stage, { modelId: null, connected: false, now: () => Date.now(), policies }), 'машина не на связи');
});

const slowRead = (ms: number) => () => new Promise<Reading>(resolve => setTimeout(() => resolve(readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 48 }]), stage, Date.now(), true)), ms));

test('0.4.24: медленный источник — ответ позже первого срока, раньше суммарного: повтор дожидается ответа', async () => {
  const { monitor, calls } = returnMonitor([slowRead(90)]);
  const started = Date.now();
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 60, retryMs: 60 });
  assert.equal(reason, null, 'показание получено');
  assert.ok(Date.now() - started >= 85, 'ждал настоящий ответ, а не завершившийся тайм-аут');
  assert.equal(calls(), 1, 'повтор ждёт тот же запрос, второго не делает');
  assert.equal(monitor.current(stage)?.kind, 'sample');
});

test('0.4.24: чтение возврата при идущем фоновом опросе ждёт в свой срок, а не в срок опроса', async () => {
  const { monitor, calls } = returnMonitor([slowRead(400)]);
  void monitor.refresh(stage, 20_000);
  const started = Date.now();
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 40, retryMs: 40 });
  const waited = Date.now() - started;
  assert.ok(waited < 300, `своим сроком: ${waited} мс`);
  assert.equal(reason, 'источник квоты не ответил за 0 с');
  assert.equal(calls(), 1, 'к фоновому запросу присоединилось, нового не делало');
});

test('0.4.24: интервал опроса (vclaude) — два хода на одной ступени: при неизвестной квоте причина есть оба раза', async () => {
  const unknownRead = () => Promise.resolve<Reading>({ kind: 'unknown', reason: 'throttled', checkedAt: Date.now() });
  const { monitor, calls } = returnMonitor([unknownRead]);
  const gate = new PollGate();
  const step = { id: 'host_mac:claude-code:vclaude', quotaSource: 'vclaude' };
  const args = () => ({ modelId: null, connected: true, now: () => Date.now(), policies, readMs: 20, retryMs: 20,
    gate: { allowed: () => gate.allowed(step, Date.now()), mark: () => gate.mark(step, Date.now()) } });
  const first = await readForReturn(monitor, stage, args());
  assert.equal(first, 'источник ограничил запросы');
  const second = await readForReturn(monitor, stage, args());
  assert.equal(second, 'источник квоты опрашивается не чаще раза в 5 мин, свежего показания нет');
  assert.equal(calls(), 1, 'источник с интервалом: быстрый отказ без повторного запроса; второй ход — без чтения');
  // Квота известна — интервал не мешает решению, причины нет.
  const known = returnMonitor([okRead]).monitor;
  const g2 = new PollGate();
  const a2 = { ...args(), gate: { allowed: () => g2.allowed(step, Date.now()), mark: () => g2.mark(step, Date.now()) } };
  assert.equal(await readForReturn(known, stage, a2), null);
  monitor.ingest(stage, readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 10 }]), stage, Date.now(), true), Date.now());
  assert.equal(await readForReturn(monitor, stage, args()), null, 'свежая известная квота — интервал не мешает');
});

test('0.4.24: быстрый отказ источника с интервалом опроса — повторного запроса нет, причина сразу; без интервала повтор остаётся', async () => {
  const fail = () => Promise.resolve<Reading>({ kind: 'unknown', reason: 'throttled', checkedAt: Date.now() });
  const gated = returnMonitor([fail]);
  const gate = new PollGate();
  const step = { id: 'host_mac:claude-code:vclaude', quotaSource: 'vclaude' };
  const started = Date.now();
  const reason = await readForReturn(gated.monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 2_000, retryMs: 2_000,
    gate: { allowed: () => gate.allowed(step, Date.now()), mark: () => gate.mark(step, Date.now()) } });
  assert.equal(reason, 'источник ограничил запросы');
  assert.equal(gated.calls(), 1);
  assert.ok(Date.now() - started < 500, 'без лишнего ожидания');
  const open = returnMonitor([fail, okRead]);
  const plain = new PollGate();
  const provider = { id: 'host_tru:claude-code:*', quotaSource: 'provider' };
  assert.equal(await readForReturn(open.monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 50, retryMs: 50,
    gate: { allowed: () => plain.allowed(provider, Date.now()), mark: () => plain.mark(provider, Date.now()) } }), null);
  assert.equal(open.calls(), 2, 'источник без интервала — повтор');
});

test('0.4.24: интервал опроса закрыт общим опросом (10 мс), но запрос идёт — возврат ждёт его в свой срок (60 + 60 мс), ответ через 90 мс получен, запрос один', async () => {
  const { monitor, calls } = returnMonitor([slowRead(90)]);
  const gate = new PollGate();
  const step = { id: 'host_mac:claude-code:vclaude', quotaSource: 'vclaude' };
  // Штатный предварительный опрос: отмечает интервал и ждёт в общем бюджете.
  gate.mark(step, Date.now());
  await monitor.refresh(stage, 10);
  assert.equal(monitor.current(stage)?.kind, 'unknown', 'общий бюджет кончился раньше ответа');
  const reason = await readForReturn(monitor, stage, { modelId: null, connected: true, now: () => Date.now(), policies, readMs: 60, retryMs: 60,
    gate: { allowed: () => gate.allowed(step, Date.now()), mark: () => gate.mark(step, Date.now()) } });
  assert.equal(reason, null, 'показание получено');
  assert.equal(monitor.current(stage)?.kind, 'sample');
  assert.equal(calls(), 1, 'один запрос к источнику');
});

test('0.4.24: поздняя ошибка раннего (зависшего) запроса не заменяет более свежее показание', async () => {
  let n = 0;
  const monitor = new LimitMonitor(() => ({
    provider: 'claude-code', supports: () => ({ poll: true, events: true }), onNativeEvent: () => null,
    read: (s: Stage) => (++n === 1
      ? new Promise<Reading>((_, reject) => setTimeout(() => reject(new Error('поздний сбой')), 80))
      : Promise.resolve(readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 20 }]), s, Date.now(), true))),
  }), 99, 20);
  await monitor.refresh(stage, 5);
  await new Promise(r => setTimeout(r, 30));          // первый запрос «завис», ключ освобождён
  await monitor.refresh(stage, 50);
  assert.equal(monitor.current(stage)?.kind, 'sample');
  await new Promise(r => setTimeout(r, 80));          // первый запрос кончился ошибкой
  assert.equal(monitor.current(stage)?.kind, 'sample', 'свежее показание осталось');
  assert.equal(n, 2);
});

test('0.6.25: свежее прямое чтение BB снимает исчерпание Codex из старого события хода', () => {
  const codex: Stage = { ...stage, provider: 'codex' };
  const event = codexEventReading(codex, { method: 'account/rateLimits/updated', params: { rateLimits: {
    primary: { usedPercent: 99, windowDurationMins: 300, resetsAt: Math.floor((NOW + 5 * 3_600_000) / 1000) } } } }, NOW)!;
  const weekly = [{ kind: 'weekly', label: 'Weekly limit', usedPercent: 26, resetsAt: iso(NOW + 5 * 86_400_000) }];
  // Снимок из кэша BB (не прямое чтение) событие не снимает — исчерпание держится.
  const cached = mergeReading(event, readingFromUsageLimits(usage(weekly), codex, NOW + 60_000, false), NOW + 60_000);
  assert.equal(healthFromReading(cached, null, { connected: true, now: NOW + 60_000, policies }).exhausted, true);
  // Прямое чтение новее события — ступень снова доступна.
  const direct = mergeReading(event, readingFromUsageLimits(usage(weekly), codex, NOW + 60_000, true), NOW + 60_000);
  assert.equal(healthFromReading(direct, null, { connected: true, now: NOW + 60_000, policies }).exhausted, false);
  // Событие новее прямого чтения остаётся.
  const later = codexEventReading(codex, { method: 'account/rateLimits/updated', params: { rateLimits: {
    primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Math.floor((NOW + 5 * 3_600_000) / 1000) } } } }, NOW + 120_000)!;
  const both = mergeReading(direct, later, NOW + 120_000);
  assert.equal(healthFromReading(both, null, { connected: true, now: NOW + 120_000, policies }).exhausted, true);
});

test('0.6.26: общее чтение — своё время данных; старше 15 минут — квота неизвестна', () => {
  const at = (min: number) => iso(NOW - min * 60_000);
  const read = (min: number) => readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 93, resetsAt: iso(NOW + 3_600_000) },
    { kind: 'model', label: 'Fable', usedPercent: 28, resetsAt: iso(NOW + 3_600_000), observedAt: at(300) }], { observedAt: at(min) }), stage, NOW, true);
  const health = (r: Reading, model: string) => healthFromReading(r, model, { connected: true, now: NOW, policies });
  assert.equal(health(read(12), 'claude-opus-5-5').unknown, false);
  assert.equal(health(read(16), 'claude-opus-5-5').unknown, true);
  assert.equal(health(read(1), 'claude-fable-5-2').unknown, true, 'окно Fable старое — не выдаётся за свежее');
});

test('0.6.26: отказ в ходе важнее снимка, снятого раньше; более новый снимок отказ снимает', () => {
  const snap = (ms: number) => readingFromUsageLimits(usage([{ kind: 'weekly', label: 'Weekly limit', usedPercent: 93, resetsAt: iso(NOW + 3_600_000) }], { observedAt: iso(ms) }), stage, ms, true);
  const refused = claudeEventReading(stage, { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: (NOW + 1_800_000) / 1000, rateLimitType: 'five_hour' } }, NOW)!;
  const held = mergeReading(mergeReading(snap(NOW - 600_000), refused, NOW), snap(NOW - 300_000), NOW + 1_000);
  const health = (r: Reading, now: number) => healthFromReading(r, 'claude-opus-5-5', { connected: true, now, policies });
  assert.equal(health(held, NOW + 1_000).exhausted, true, 'старый снимок отказ не снимает');
  assert.equal(health(mergeReading(held, snap(NOW + 60_000), NOW + 61_000), NOW + 61_000).exhausted, false, 'новый снимок снимает');
  assert.equal(health(mergeReading(held, snap(NOW - 300_000), NOW + 1_801_000), NOW + 1_801_000).exhausted, false, 'после сброса отказ не держится');
});
