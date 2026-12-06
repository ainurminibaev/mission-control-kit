// 0.6.7: матрица 0.6.6, пункт 6. Мост на iTAB, на iTAB открыт тёплый хвост (ход со ступенью iTAB
// закончился, W ещё работает). Если W остановить, refreshReplica пропускал выравнивание
// («реплику держит W»): файл с Tru на iTAB не приходил, в ленте не было ни строки. Теперь при
// хвосте W проверяется: стоит — возобновляется со строкой, затем flush и проверка; нет W или
// сбой — отказ с причиной.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeMutagen } from './sync/fake-mutagen.ts';
import { SyncOrchestrator, type ProjectSyncState, type SyncProjectContext } from './sync/orchestrator.ts';
import { sessionName } from './sync/mutagen.ts';
import { NESTED_GIT_IGNORE } from './config.ts';
import { MAC, TRU, UA } from './fixtures.ts';

function context(): SyncProjectContext {
  return {
    projectId: 'proj_1', slug: 'cascade-tree-test', anchorRealPath: '/srv/projects/cascade-tree-test',
    anchor: { hostId: TRU, label: 'Tru', sharedPath: '/opt/bbfs', platform: 'linux' },
    executors: [{ hostId: MAC, label: 'iTAB', sharedPath: '/opt/bbfs', platform: 'linux' }, { hostId: UA, label: 'UA', sharedPath: '/opt/bbfs', platform: 'linux' }],
    mode: 'lazy', ignores: ['node_modules', NESTED_GIT_IGNORE], anchorSsh: () => 'tru', tailMs: 30 * 60_000,
  };
}

/** Ход со ступенью iTAB закончился — тёплый хвост на iTAB, W работает. */
async function withTail() {
  const fake = new FakeMutagen();
  const states = new Map<string, ProjectSyncState>();
  const lines: string[] = [];
  let now = 1_000_000;
  const sync = new SyncOrchestrator({
    call: fake.call,
    store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } },
    context: async () => context(), now: () => now, sleep: async ms => { now += ms; }, gitWaitMs: 3_000,
    log: line => lines.push(line),
  });
  const executor = { threadId: 'thr_codex_itab', projectId: 'proj_1' };
  assert.equal((await sync.prepareTurn(executor, { hostId: MAC })).ok, true);
  assert.equal((await sync.finishTurn(executor, { hostId: MAC })).ok, true);
  assert.equal(states.get('proj_1')!.tail?.hostId, MAC, 'тёплый хвост на iTAB');
  assert.equal(fake.session(MAC, 'w')!.paused, false, 'W хвоста работает');
  fake.log.length = 0;
  return { fake, sync, states, lines };
}

const steps = (log: string[]) => log.map(line => line.replace(/bbc-[0-9a-f]+-[0-9a-f]+-([wr])/g, (_, r: string) => r.toUpperCase()).replace(/ \{\{json \.\}\}/, ''));
const NEON = { threadId: 'thr_neon', projectId: 'proj_1' };

test('хвост, W работает: flush W и проверка вместо молчаливого пропуска; R и хвост не трогаются', async () => {
  const { fake, sync, states, lines } = await withTail();
  const r = await sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ok && r.cwd, '/opt/bbfs/cascade-tree-test');
  const log = steps(fake.log);
  assert.ok(log.includes('host_mac: mutagen flush W'), log.join('\n'));
  assert.ok(!log.some(l => / R$/u.test(l)), 'R не трогается');
  assert.equal(fake.session(MAC, 'w')!.paused, false, 'W хвоста работает дальше');
  assert.equal(states.get('proj_1')!.tail?.hostId, MAC, 'хвост остаётся');
  assert.ok(r.timings.some(t => t.step === 'align' && t.ok));
  assert.match(lines.at(-1)!, /выровнена за/u);
});

test('хвост, W стоит (пауза руками): возобновляется, строка в ленте, flush', async () => {
  const { fake, sync } = await withTail();
  fake.session(MAC, 'w')!.paused = true;
  const r = await sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, true, JSON.stringify(r));
  const log = steps(fake.log);
  assert.ok(log.indexOf('host_mac: mutagen resume W') >= 0 && log.indexOf('host_mac: mutagen resume W') < log.indexOf('host_mac: mutagen flush W'), log.join('\n'));
  assert.equal(fake.session(MAC, 'w')!.paused, false);
  assert.ok(r.notices.some(n => /W тёплого хвоста стояла — возобновлена/u.test(n)), JSON.stringify(r.notices));
});

test('хвост без W или сбой flush: отказ с причиной, в журнале — отказ', async () => {
  const gone = await withTail();
  gone.fake.sessions.get(MAC)!.delete(sessionName('proj_1', MAC, 'w'));
  const r = await gone.sync.refreshReplica(NEON, MAC);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.message, /тёплый хвост без сессии W — реплика не обновлена/u);
  assert.match(gone.lines.at(-1)!, /отказ \(error\)/u);

  const failing = await withTail();
  failing.fake.failCommand = 'flush';
  const f = await failing.sync.refreshReplica(NEON, MAC);
  assert.equal(f.ok, false);
  assert.match(f.ok ? '' : f.message, /fake flush failed/u);
});
