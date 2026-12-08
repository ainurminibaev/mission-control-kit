// 0.6.14: обрыв вызова хоста из-за перезапуска рабочего процесса плагина — один повтор.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnosedRpc, WORKER_RETRY_MS } from './rpc-diagnostics.ts';

const run = (outcomes: (string | 'ok')[], signal = new AbortController().signal) => {
  const logs: string[] = [];
  const slept: number[] = [];
  let calls = 0;
  const promise = diagnosedRpc({
    hostId: 'h', method: 'syncMutagen', step: 'align', signal, log: l => logs.push(l), sleep: async ms => { slept.push(ms); },
    call: async () => { const o = outcomes[calls++]!; if (o === 'ok') return 'done'; throw new Error(o); },
  });
  return { promise, logs, slept, calls: () => calls };
};

test('0.6.14: «host plugin worker exited» (обновление плагина посреди хода) — повтор и успех', async () => {
  const r = run(['host plugin worker exited (0)', 'ok']);
  assert.equal(await r.promise, 'done');
  assert.equal(r.calls(), 2);
  assert.deepEqual(r.slept, [WORKER_RETRY_MS]);
  assert.match(r.logs[0]!, /повтор через 2 с/u);
});

test('0.6.14: повтор только один; другие ошибки не повторяются', async () => {
  const twice = run(['host plugin worker exited (0)', 'host plugin worker exited (0)']);
  await assert.rejects(twice.promise, /ошибка вызова машины/u);
  assert.equal(twice.calls(), 2);
  const other = run(['ENOENT: no such file']);
  await assert.rejects(other.promise, /ошибка вызова машины/u);
  assert.equal(other.calls(), 1);
  const aborted = new AbortController(); aborted.abort();
  const stopped = run(['host plugin worker exited (0)', 'ok'], aborted.signal);
  await assert.rejects(stopped.promise);
  assert.equal(stopped.calls(), 1, 'отменённый вызов не повторяется');
});

test('Host is not connected / Host disconnected распознаются как «машина не на связи»', async () => {
  for (const msg of ['Host is not connected', 'Host disconnected from terminal session']) {
    const r = run([msg]);
    await assert.rejects(r.promise, /^Error: машина не на связи$/u);
    assert.equal(r.calls(), 1);
  }
});
