// 0.6.22: короткий сетевой сбой SSH между машиной и опорой (Connection timed out) при
// выравнивании реплики после хода — один повтор через паузу. Удачный повтор — успех без строки
// «отказ» в журнале (сборщик сбоев её не видит); неудачный — обычный отказ. Не сетевые ошибки
// не повторяются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeMutagen } from './sync/fake-mutagen.ts';
import { SyncOrchestrator, TRANSIENT_NETWORK, type ProjectSyncState, type SyncProjectContext } from './sync/orchestrator.ts';
import { eventFromLogLine } from './failures.ts';
import { NESTED_GIT_IGNORE } from './config.ts';
import { MAC, TRU, UA } from './fixtures.ts';

const TIMEOUT = 'unable to resume session: unable to connect to alpha: unable to handshake with agent process: unable to receive server magic number: EOF (error output: ssh: connect to host 10.0.0.1 port 22: Connection timed out)';

function context(): SyncProjectContext {
  return {
    projectId: 'proj_1', slug: 'cascade-tree-test', anchorRealPath: '/srv/projects/cascade-tree-test',
    anchor: { hostId: TRU, label: 'Tru', sharedPath: '/opt/bbfs', platform: 'linux' },
    executors: [{ hostId: MAC, label: 'iTAB', sharedPath: '/opt/bbfs', platform: 'linux' }, { hostId: UA, label: 'UA', sharedPath: '/opt/bbfs', platform: 'linux' }],
    mode: 'lazy', ignores: ['node_modules', NESTED_GIT_IGNORE], anchorSsh: () => 'tru', tailMs: 30 * 60_000,
  };
}

/** Реплика iTAB готова (ход на iTAB был, хвост закрыт), следующее выравнивание пойдёт через resume R. */
async function ready(failures: number, stderr = TIMEOUT) {
  const fake = new FakeMutagen();
  const states = new Map<string, ProjectSyncState>();
  const lines: string[] = [];
  const sleeps: number[] = [];
  let now = 1_000_000;
  // Сбой: первые `left` вызовов `sync resume` на iTAB — сетевой таймаут.
  let left = 0;
  const call = (async (hostId: string, method: string, input: { args?: string[] }) => {
    if (left > 0 && hostId === MAC && method === 'syncMutagen' && input?.args?.[0] === 'sync' && input.args[1] === 'resume') {
      left -= 1;
      return { exitCode: 1, stdout: '', stderr, seconds: 0, binary: 'mutagen' };
    }
    return (fake.call as (...a: unknown[]) => Promise<unknown>)(hostId, method, input);
  }) as unknown as typeof fake.call;
  const sync = new SyncOrchestrator({
    call,
    store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } },
    context: async () => ({ ...context(), tailMs: 0 }), now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; }, gitWaitMs: 3_000,
    log: line => lines.push(line),
  });
  const executor = { threadId: 'thr_codex_itab', projectId: 'proj_1' };
  assert.equal((await sync.prepareTurn(executor, { hostId: MAC })).ok, true);
  assert.equal((await sync.finishTurn(executor, { hostId: MAC })).ok, true);
  left = failures;
  lines.length = 0; sleeps.length = 0; fake.log.length = 0;
  return { fake, sync, lines, sleeps };
}

const NEON = { threadId: 'thr_neon', projectId: 'proj_1' };

test('образец из журнала узнаётся как сетевой сбой', () => {
  assert.ok(TRANSIENT_NETWORK.test(TIMEOUT));
  assert.ok(!TRANSIENT_NETWORK.test('копии разошлись'));
});

test('таймаут SSH один раз: повтор через 10 с, успех, в журнале нет «отказ» для сборщика', async () => {
  const { sync, lines, sleeps } = await ready(1);
  const r = await sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(sleeps.includes(10_000), JSON.stringify(sleeps));
  assert.match(lines[0], /: сеть, повтор через 10 с — /u);
  assert.match(lines.at(-1)!, /выровнена за/u);
  assert.ok(lines.every(l => eventFromLogLine(l, 0) === null), lines.join('\n'));
});

test('таймаут SSH дважды: после повтора — обычный отказ, его видит сборщик', async () => {
  const { sync, lines } = await ready(2);
  const r = await sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, false);
  assert.equal(lines.filter(l => /повтор через/u.test(l)).length, 1, 'повтор один');
  assert.match(lines.at(-1)!, /отказ \(error\)/u);
  assert.equal(eventFromLogLine(lines.at(-1)!, 0)?.kind, 'replica');
});

test('не сетевая ошибка не повторяется', async () => {
  const { sync, lines, sleeps } = await ready(1, 'fake: session is in conflict');
  const r = await sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, false);
  assert.ok(!lines.some(l => /повтор через/u.test(l)));
  assert.ok(!sleeps.includes(10_000));
});
