import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeCachedReading, claudeDeniedMessage, claudeEventWindows, claudeFresh, claudeQuotaDenied, newestReading } from './claude-fallback.ts';

const profile = (over: object = {}) => ({ oauthAccount: { accountUuid: 'a' }, cachedUsageUtilization: { fetchedAtMs: 1797909612359, accountUuid: 'a', utilization: {
  five_hour: { utilization: 2, resets_at: '2026-12-22T04:10:00+00:00' }, seven_day: { utilization: 93, resets_at: '2026-12-22T21:00:00+00:00' },
  limits: [null, { kind: 'weekly_all', percent: 93 }, { kind: 'weekly_scoped', percent: 28, resets_at: '2026-12-22T21:00:00+00:00', scope: { model: { display_name: 'Fable' } } }] }, ...over } });

test('отказ в квоте узнаётся, другие ошибки — нет', () => {
  assert.equal(claudeQuotaDenied({ status: 'error', message: "Claude Code could not read this account's plan usage." }), true);
  assert.equal(claudeQuotaDenied({ status: 'error', message: 'Request failed with status code 429' }), true);
  assert.equal(claudeQuotaDenied({ status: 'error', message: 'Claude Code is signed in with an API key, which cannot read plan usage.' }), false);
  assert.equal(claudeQuotaDenied({ status: 'ok', windows: [] }), false);
  assert.equal(claudeQuotaDenied(undefined), false);
});
test('сохранённый ответ Claude Code даёт все три окна и своё время', () => {
  const r = claudeCachedReading(profile())!;
  assert.equal(r.fetchedAt, new Date(1797909612359).toISOString());
  assert.deepEqual(r.windows.map(w => [w.label, w.kind, w.usedPercent]), [['Current session', 'five-hour', 2], ['Weekly limit', 'weekly', 93], ['Fable', 'model', 28]]);
});
test('чужой аккаунт и незнакомая форма — null', () => {
  assert.equal(claudeCachedReading(profile({ accountUuid: 'b' })), null);
  assert.equal(claudeCachedReading(profile({ utilization: 'new shape' })), null);
  assert.equal(claudeCachedReading(profile({ fetchedAtMs: null })), null);
  assert.equal(claudeCachedReading(null), null);
});
test('событие лимита: доля → проценты, секунды → время', () => {
  const line = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.04, resetsAt: 1797944400 }, seven_day: { utilization: 0.93, resetsAt: 1797973200 } } } });
  assert.deepEqual(claudeEventWindows(line).map(w => [w.kind, w.usedPercent, w.resetsAt]), [['five-hour', 4, '2026-12-22T13:00:00.000Z'], ['weekly', 93, '2026-12-22T21:00:00.000Z']]);
  assert.deepEqual(claudeEventWindows('not json'), []);
  assert.deepEqual(claudeEventWindows('{"type":"rate_limit_event"}'), []);
});
test('берётся самое свежее чтение, возраст назван', () => {
  const windows = claudeCachedReading(profile())!.windows;
  const older = { fetchedAt: '2026-12-22T03:00:00.000Z', windows }, newer = { fetchedAt: '2026-12-22T08:00:00.000Z', windows };
  assert.equal(newestReading(older, null, newer), newer);
  assert.equal(newestReading(null, undefined), null);
  assert.match(claudeDeniedMessage(older.fetchedAt, Date.parse('2026-12-22T08:10:00Z')), /Обновлено 5 ч назад · Anthropic не отдаёт лимиты/);
  const now = Date.parse('2026-12-22T08:10:00Z');
  assert.equal(claudeDeniedMessage(newer.fetchedAt, now, older.fetchedAt), 'Обновлено 10 мин назад, Fable — 5 ч назад');
  assert.equal(claudeFresh(newer.fetchedAt, now), true);
  assert.equal(claudeFresh(older.fetchedAt, now), false);
  assert.equal(claudeFresh(null, now), false);
  assert.match(claudeDeniedMessage(null, 0), /не отдаёт лимиты/);
});
