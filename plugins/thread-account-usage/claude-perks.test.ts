import test from 'node:test';
import assert from 'node:assert/strict';
import { claudeBoost, claudeResets, newerResets, resetsLeft } from './claude-perks.ts';
import { withoutClaudeGroup } from './logic.ts';
const NOW = Date.parse('2026-12-27T19:00:00Z');
const flags = { cachedFeatureFlags: { other: true, promo: { from: '2026-12-21T19:00:00Z', to: '2027-01-04T00:00:00Z', label: '2x' } } };
const profile = (ember: unknown, account = 'a') => ({ oauthAccount: { accountUuid: 'a' },
  cachedUsageUtilization: { fetchedAtMs: NOW, accountUuid: account, utilization: { cedar_ember: ember } } });

test('2x — только в срок акции; неизвестная форма — ничего', () => {
  assert.deepEqual(claudeBoost(flags, NOW), { label: '2x', until: '2027-01-04T00:00:00.000Z' });
  assert.equal(claudeBoost(flags, Date.parse('2027-01-04T00:00:00Z')), null);
  assert.equal(claudeBoost(flags, Date.parse('2026-12-20T00:00:00Z')), null);
  for (const bad of [null, {}, { cachedFeatureFlags: { a: { label: '2x' }, b: { label: 'New', from: '2026-12-21', to: '2027-01-04' } } }])
    assert.equal(claudeBoost(bad, NOW), null);
});
test('сбросы: null — не спрашивали, пусто — нет, чужой аккаунт — неизвестно, истёкшие не считаются', () => {
  assert.equal(claudeResets(profile(null)), null);
  assert.equal(resetsLeft(claudeResets(profile({ eligible: false, grants: [] })), NOW), 0);
  assert.equal(claudeResets(profile({ grants: [{}] }, 'b')), null);
  const some = claudeResets(profile({ grants: [{ expires_at: '2027-03-09T07:59:00Z' }, { expires_at: '2026-12-25T07:59:00Z' }, {}] }));
  assert.equal(resetsLeft(some, NOW), 2);
  assert.equal(resetsLeft(null, NOW), null);
});
test('из двух ответов о сбросах действует более поздний', () => {
  const a = { checkedAt: '2026-12-26T00:00:00.000Z', expiresAt: [null] }, b = { checkedAt: '2026-12-27T00:00:00.000Z', expiresAt: [] };
  assert.equal(newerResets(a, b), b); assert.equal(newerResets(b, a), b);
  assert.equal(newerResets(null, a), a); assert.equal(newerResets(a, null), a); assert.equal(newerResets(null, undefined), null);
});
test('Antigravity: группа Claude убрана, Gemini и окна без группы остаются', () => {
  const w = (label: string, scope?: string[]) => ({ label, kind: 'weekly' as const, usedPercent: 1, resetsAt: null, ...(scope ? { scope } : {}) });
  assert.deepEqual(withoutClaudeGroup([w('g', ['gemini']), w('c', ['claude', 'gpt']), w('x')]).map(x => x.label), ['g', 'x']);
});
