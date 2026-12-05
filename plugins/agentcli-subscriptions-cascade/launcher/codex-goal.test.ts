// 0.5.0: задание с первой строкой `/goal …` — реле каскада ставит цель Codex само
// (`thread/goal/set`), а не надеется, что модель вызовет `create_goal`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { CODEX_GOAL_MAX, codexGoalObjective } from './codex-goal.ts';
import { startCodexRelay } from './codex-relay.ts';

const text = (t: string) => [{ type: 'text', text: t, text_elements: [] }];
const BRIEF = '/goal Починить X; готово, когда тест Y зелёный\n\n## Контекст\nчто-то\n## Как делать\n…\n## Критерии приёмки\n…';

test('цель из первой строки: заголовок bb thread tell, сводка каскада и блок повтора не мешают', () => {
  assert.equal(codexGoalObjective(text(BRIEF)), 'Починить X; готово, когда тест Y зелёный');
  assert.equal(codexGoalObjective(text(`[bb message from thread:thr_abc]\n\n${BRIEF}`)), 'Починить X; готово, когда тест Y зелёный');
  const handoff = '<cascade-handoff from="Claude" to="Codex" through-seq="12">\nСводка…\n/goal старая цель родителя\n</cascade-handoff>';
  assert.equal(codexGoalObjective([{ type: 'text', text: `${handoff}\n\n${BRIEF}` }, { type: 'text', text: '[Каскад: этот ход выполняется на Mac]' }]), 'Починить X; готово, когда тест Y зелёный',
    'цель — из задания, а не из строки внутри сводки');
  assert.equal(codexGoalObjective(text(`${handoff}\n\nпросто продолжай`)), null);
  assert.equal(codexGoalObjective(text('Сделай X\n/goal не первая строка')), null);
  for (const control of ['/goal pause', '/goal resume', '/goal clear', '/goal   ', '/goals x']) assert.equal(codexGoalObjective(text(control)), null, control);
  assert.equal(codexGoalObjective(text(`/goal ${'я'.repeat(CODEX_GOAL_MAX + 50)}`))!.length, CODEX_GOAL_MAX);
  assert.equal(codexGoalObjective([{ type: 'image', url: 'x' }]), null);
  assert.equal(codexGoalObjective(undefined), null);
});

test('реле: thread/goal/set уходит в app-server до turn/start, ответ мосту не пересылается, повтор той же цели — без запроса', async () => {
  const stdin = new PassThrough();
  const toChild: Record<string, any>[] = [];
  const toBridge: Record<string, any>[] = [];
  let relay!: ReturnType<typeof startCodexRelay>;
  relay = startCodexRelay({
    stdin, endChild: () => {}, bridgeCwd: '/a', stageCwd: null, prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {},
    toBridge: l => { toBridge.push(JSON.parse(l)); },
    toChild: l => {
      const m = JSON.parse(l);
      toChild.push(m);
      // Поддельный app-server: отвечает на thread/goal/set и шлёт уведомление, как настоящий.
      if (m.method === 'thread/goal/set') queueMicrotask(() => {
        relay.onChildLine(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { goal: { objective: m.params.objective, status: 'active' } } }));
        relay.onChildLine(JSON.stringify({ jsonrpc: '2.0', method: 'thread/goal/updated', params: { threadId: m.params.threadId, goal: { objective: m.params.objective, status: 'active' } } }));
      });
    },
  });
  const send = (m: unknown) => stdin.write(`${JSON.stringify(m)}\n`);
  const tick = () => new Promise(r => setTimeout(r, 20));
  send({ id: 2, method: 'turn/start', params: { threadId: 'c1', input: text(`[bb message from thread:thr_p]\n${BRIEF}`) } }); await tick();
  relay.onChildLine(JSON.stringify({ method: 'turn/completed', params: {} })); await tick();
  send({ id: 3, method: 'turn/start', params: { threadId: 'c1', input: text(BRIEF) } }); await tick();
  send({ id: 4, method: 'turn/start', params: { threadId: 'c1', input: text('ещё вопрос') } }); await tick();
  stdin.end();
  await relay.pump;
  assert.deepEqual(toChild.map(m => m.method), ['thread/goal/set', 'turn/start', 'turn/start', 'turn/start']);
  assert.deepEqual(toChild[0]!.params, { threadId: 'c1', objective: 'Починить X; готово, когда тест Y зелёный' });
  assert.ok(!toBridge.some(m => typeof m.id === 'string' && m.id.startsWith('cascade-goal-')), 'ответ на свой запрос мосту не уходит');
  assert.ok(toBridge.some(m => m.method === 'thread/goal/updated'), 'уведомление о цели мост получает (карточка цели в BB)');
});

test('реле: app-server не ответил на thread/goal/set — ход всё равно уходит', async () => {
  const stdin = new PassThrough();
  const toChild: string[] = [];
  const relay = startCodexRelay({
    stdin, endChild: () => {}, toBridge: () => {}, toChild: l => { toChild.push(JSON.parse(l).method); },
    bridgeCwd: '/a', stageCwd: null, prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {}, goalTimeoutMs: 30,
  });
  stdin.write(`${JSON.stringify({ id: 2, method: 'turn/start', params: { threadId: 'c1', input: text(BRIEF) } })}\n`);
  stdin.end();
  await relay.pump;
  assert.deepEqual(toChild, ['thread/goal/set', 'turn/start']);
});

const codexMissing = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status !== 0 ? 'нет codex на машине' : false;

test('настоящий codex app-server: задание с /goal → у Codex создана цель (thread/goal/get)', { skip: codexMissing, timeout: 60_000 }, async () => {
  // Отдельный CODEX_HOME: без входа и без истории владельца; модель не вызывается — цель ставит реле.
  const home = mkdtempSync(join(tmpdir(), 'cascade-codex-goal-'));
  const child = spawn('codex', ['app-server'], { env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'ignore'] });
  const bridgeIn = new PassThrough();
  const waiters = new Map<number, (m: Record<string, any>) => void>();
  const notes: string[] = [];
  const relay = startCodexRelay({
    stdin: bridgeIn, endChild: () => child.stdin.end(), toChild: l => child.stdin.write(`${l}\n`),
    toBridge: l => {
      const m = JSON.parse(l);
      if (typeof m.id === 'number' && waiters.has(m.id)) { waiters.get(m.id)!(m); waiters.delete(m.id); } else if (m.method) notes.push(m.method);
    },
    bridgeCwd: home, stageCwd: null, prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {},
  });
  createInterface({ input: child.stdout }).on('line', line => relay.onChildLine(line));
  let id = 0;
  const call = (method: string, params: unknown) => new Promise<Record<string, any>>((resolve, reject) => {
    const k = ++id;
    waiters.set(k, resolve);
    bridgeIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: k, method, params })}\n`);
    setTimeout(() => waiters.has(k) && reject(new Error(`${method}: нет ответа`)), 20_000).unref();
  });
  try {
    await call('initialize', { clientInfo: { name: 'cascade-test', version: '0' }, capabilities: { experimentalApi: true } });
    bridgeIn.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'initialized' })}\n`);
    const started = await call('thread/start', { cwd: home });
    const threadId = started.result?.thread?.id as string;
    assert.ok(threadId, JSON.stringify(started).slice(0, 300));
    await call('turn/start', { threadId, input: text(`[bb message from thread:thr_parent]\n\n${BRIEF}`) });
    const goal = await call('thread/goal/get', { threadId });
    assert.equal(goal.result?.goal?.objective, 'Починить X; готово, когда тест Y зелёный');
    assert.equal(goal.result?.goal?.status, 'active');
    assert.ok(notes.includes('thread/goal/updated'), notes.join(','));
  } finally {
    bridgeIn.end();
    child.kill();
    rmSync(home, { recursive: true, force: true });
  }
});
