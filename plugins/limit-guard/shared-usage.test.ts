import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readUsage } from './shared-usage.ts';
const direct = (calls: string[]) => async (_host: string, id: string) => { calls.push(id); return { [id]: { status: 'ok', from: 'bb' }, other: {} }; };
test('Claude — из общего чтения, Codex — напрямую', async () => {
  const calls: string[] = [];
  const usage = await readUsage({ shared: async () => ({ claude: { status: 'ok', from: 'shared' } }), direct: direct(calls) }, 'h');
  assert.deepEqual(usage, { 'claude-code': { status: 'ok', from: 'shared' }, codex: { status: 'ok', from: 'bb' } });
  assert.deepEqual(calls, ['codex']);
});
test('общего чтения нет, оно старое или непонятное — прямой запрос, как раньше', async () => {
  for (const shared of [async () => { throw new Error('unknown method'); }, async () => ({ claude: null }), async () => ({ usage: { limitUnits: 1 } }), async () => null]) {
    const calls: string[] = [];
    assert.deepEqual((await readUsage({ shared, direct: direct(calls) }, 'h'))['claude-code'], { status: 'ok', from: 'bb' });
    assert.deepEqual(calls.sort(), ['claude-code', 'codex']);
  }
});
test('ошибка BB не скрывается', async () => {
  await assert.rejects(readUsage({ shared: async () => null, direct: async () => { throw new Error('offline'); } }, 'h'), /offline/);
});
