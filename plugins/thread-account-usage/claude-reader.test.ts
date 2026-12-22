import test from 'node:test';
import assert from 'node:assert/strict';
import { createClaudeReader, sharedClaudeUsage, CLAUDE_READ_MS } from './claude-reader.ts';
import type { ClaudeReading } from './claude-fallback.ts';
const T0 = Date.parse('2026-12-22T08:00:00Z'), MIN = 60_000;
const reset = '2026-12-22T21:00:00.000Z';
const ok = (used: number, email = 'a@x') => ({ status: 'ok', accountEmail: email, planLabel: 'Max', windows: [{ label: 'Weekly limit', kind: 'weekly', usedPercent: used, resetsAt: reset }] });
const denied = { status: 'error', message: "Claude Code could not read this account's plan usage.", accountEmail: 'a@x', planLabel: 'Max' };
const reading = (at: number, used: number, model = false): ClaudeReading => ({ fetchedAt: new Date(at).toISOString(), windows: [
  { label: 'Weekly limit', kind: 'weekly', usedPercent: used, resetsAt: reset }, ...(model ? [{ label: 'Fable', kind: 'model' as const, usedPercent: 28, resetsAt: reset }] : [])] });
function world(answer: () => unknown, extra: { cached?: ClaudeReading | null } = {}) {
  const w = { now: T0, reads: 0, probes: 0 };
  const read = createClaudeReader({ now: () => w.now, read: async () => { w.reads += 1; await null; return answer(); },
    fallback: async (_host, probe) => { if (probe) w.probes += 1; return { cached: extra.cached ?? null, live: probe ? reading(w.now, 93) : null }; } });
  return { w, read };
}
test('параллельные и частые вызовы — один запрос; через 5 минут — новый', async () => {
  const { w, read } = world(() => ok(50));
  await Promise.all([read('h', false), read('h', false), read('h', false)]);
  w.now += CLAUDE_READ_MS - 1; await read('h', false);
  assert.equal(w.reads, 1);
  w.now += 2; await read('h', false);
  assert.equal(w.reads, 2);
  await read('h', true);
  assert.equal(w.reads, 3, 'кнопка читает сразу');
});
test('отказ: 15 минут без запроса квоты, модель — раз в 12 минут, данные отдаются как ok со временем', async () => {
  const { w, read } = world(() => denied, { cached: reading(T0 - 300 * MIN, 90, true) });
  for (let i = 0; i < 14; i += 1) { await read('h', false); w.now += MIN; }
  assert.equal(w.reads, 1); assert.equal(w.probes, 2);
  const shared = sharedClaudeUsage(await read('h', false), w.now) as { status: string; observedAt: string; message?: string; accountEmail: string; windows: { label: string; usedPercent: number; observedAt?: string }[] };
  assert.equal(shared.status, 'ok'); assert.equal(shared.accountEmail, 'a@x'); assert.equal(shared.message, undefined);
  assert.equal(shared.observedAt, new Date(T0 + 12 * MIN).toISOString());
  assert.deepEqual(shared.windows.map(x => [x.label, x.usedPercent, x.observedAt]), [['Weekly limit', 93, undefined], ['Fable', 28, new Date(T0 - 300 * MIN).toISOString()]]);
});
test('старое чтение другим плагинам не выдаётся за действующее', () => {
  const state = { raw: denied, reading: reading(T0 - 31 * MIN, 50), models: null };
  assert.equal(sharedClaudeUsage(state, T0), denied);
});
test('другой вход на машине — прежние проценты забыты', async () => {
  let answer: unknown = ok(80);
  const { w, read } = world(() => answer);
  await read('h', false);
  answer = { ...denied, accountEmail: 'b@x' }; w.now += 6 * MIN;
  const state = await read('h', false);
  assert.equal(state.reading!.windows[0]!.usedPercent, 93, 'из ответа модели нового входа, не 80');
});
test('сбой чтения не запоминается; ошибка не об отказе остаётся ошибкой', async () => {
  let fail = true;
  const { w, read } = world(() => { if (fail) throw new Error('offline'); return { status: 'unauthenticated' }; });
  await assert.rejects(read('h', false)); fail = false;
  const state = await read('h', false);
  assert.deepEqual(sharedClaudeUsage(state, w.now), { status: 'unauthenticated' }); assert.equal(w.probes, 0);
});
