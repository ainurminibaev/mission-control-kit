// 0.6.17: «Фиксер сбоев» — порог, окно, дедупликация, лимит в сутки, выключатель, задание.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FIXER_RULES, FailureWatch, emptyFixerState, eventFromLogLine, eventsFromOutput, fixerBrief, normalizeFailure,
  observeFailure, parseFixerState, redactSecrets, signatureOf, type FailureEvent, type FixerState,
} from './failures.ts';
import { policiesSchema } from './contract.ts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const ev = (at: number, over: Partial<FailureEvent> = {}): FailureEvent => ({
  kind: 'refusal', text: `Ход не запущен: Каскад подписок → синхронизация Mac: flush thr_abc${at % 7} не прошёл за ${at % 50} с (/srv/work/proj/a.txt)`,
  hostId: 'host_mac', threadId: `thr_t${at % 3}`, at, ...over,
});
function run(events: FailureEvent[], enabled = true, start: FixerState = emptyFixerState()) {
  let state = start;
  const results = events.map(e => { const r = observeFailure(state, e, { enabled }); state = r.state; return r.result; });
  return { state, results };
}

test('сигнатура: числа, ID, пути и время не различают одинаковые сбои', () => {
  const a = signatureOf(ev(T0)), b = signatureOf(ev(T0 + 3 * H + 17));
  assert.equal(a.signature, b.signature);
  assert.match(a.norm, /<id>/u);
  assert.doesNotMatch(a.norm, /\d|srv/u);
  assert.notEqual(signatureOf(ev(T0, { hostId: 'host_tru' })).signature, a.signature, 'другая машина — другая сигнатура');
  assert.notEqual(signatureOf(ev(T0, { kind: 'replica' })).signature, a.signature, 'другой вид — другая сигнатура');
  assert.equal(normalizeFailure('requestId=0f1e2d3c-1111-2222-3333-444455556666 2026-12-07T10:00:00Z'), 'requestid=<uuid> <time>');
});

test('порог: разовый сбой не запускает фиксер, второй в окне — запускает', () => {
  const { results, state } = run([ev(T0), ev(T0 + H)]);
  assert.deepEqual(results.map(r => r.action === 'skip' ? r.reason : r.action), ['below-threshold', 'spawn']);
  const spawn = results[1];
  assert.equal(spawn.action === 'spawn' && spawn.reason, 'repeat');
  assert.equal(state.spawns.length, 1);
});

test('окно 6 ч: повтор через 7 ч — снова разовый', () => {
  const { results } = run([ev(T0), ev(T0 + 7 * H)]);
  assert.deepEqual(results.map(r => r.action === 'skip' ? r.reason : r.action), ['below-threshold', 'below-threshold']);
});

test('повторы одного хода чаще 2 мин — один случай', () => {
  const { results } = run([ev(T0), ev(T0 + 30_000), ev(T0 + 90_000)]);
  assert.ok(results.every(r => r.action === 'skip' && r.reason === 'below-threshold'));
  assert.equal(run([ev(T0), ev(T0 + FIXER_RULES.burstMs)]).results[1].action, 'spawn');
});

test('дедупликация: на сигнатуру один фиксер за сутки, через 24 ч — снова', () => {
  const { results } = run([ev(T0), ev(T0 + H), ev(T0 + 2 * H), ev(T0 + 5 * H), ev(T0 + 23 * H), ev(T0 + 25 * H)]);
  assert.deepEqual(results.map(r => r.action === 'skip' ? r.reason : r.action), ['below-threshold', 'spawn', 'cooldown', 'cooldown', 'below-threshold', 'spawn']);
});

test('лимит: не больше 5 фиксеров за сутки на все сигнатуры', () => {
  const events: FailureEvent[] = [];
  for (let i = 0; i < 7; i++) {
    const text = `сбой вида ${'абвгдеж'[i]}`;
    events.push(ev(T0 + i * 10 * 60_000, { text }), ev(T0 + i * 10 * 60_000 + 3 * 60_000, { text }));
  }
  const { results, state } = run(events);
  const second = results.filter((_, i) => i % 2 === 1).map(r => r.action === 'skip' ? r.reason : r.action);
  assert.deepEqual(second, ['spawn', 'spawn', 'spawn', 'spawn', 'spawn', 'daily-cap', 'daily-cap']);
  assert.equal(state.spawns.length, 5);
  // Через сутки после первых запусков лимит освобождается.
  const later = run([ev(T0 + 25 * H, { text: 'сбой вида ж' }), ev(T0 + 25 * H + 5 * 60_000, { text: 'сбой вида ж' })], true, state);
  assert.equal(later.results[1].action, 'spawn');
});

test('выключатель: «Фиксер сбоев» выключен — ничего не копится и не запускается', () => {
  const { results, state } = run([ev(T0), ev(T0 + H), ev(T0 + 2 * H, { blocking: true })], false);
  assert.ok(results.every(r => r.action === 'skip' && r.reason === 'off'));
  assert.deepEqual(state, emptyFixerState());
  assert.equal(policiesSchema.parse({}).failureFixer, true, 'по умолчанию включён');
  assert.equal(policiesSchema.parse({ failureFixer: false }).failureFixer, false);
});

test('блокирующий отказ хода срабатывает с первого раза', () => {
  const r = run([ev(T0, { blocking: true })]).results[0];
  assert.equal(r.action, 'spawn');
  assert.equal(r.action === 'spawn' && r.reason, 'blocking');
});

test('переходные сбои не считаются: обновление плагина, отмена, выключенный каскад', () => {
  for (const text of ['sync RPC step=flush host=host_mac: stale API handle', 'routeTurn failed: экземпляр плагина отозван', 'host plugin worker exited', 'Ход не запущен: Каскад подписок → настройки: каскад выключен (режим исполнения «Выключено»)']) {
    const { results } = run([ev(T0, { text, blocking: true }), ev(T0 + H, { text, blocking: true })]);
    assert.ok(results.every(r => r.action === 'skip' && r.reason === 'transient'), text);
  }
});

test('«машина не на связи» считается, только если держится дольше 10 мин', () => {
  const text = 'Ход не запущен: Каскад подписок → синхронизация Mac: машина не на связи';
  const { results } = run([ev(T0, { text, blocking: true }), ev(T0 + 5 * 60_000, { text, blocking: true }), ev(T0 + 11 * 60_000, { text })]);
  assert.deepEqual(results.map(r => r.action === 'skip' ? r.reason : r.action), ['offline-grace', 'offline-grace', 'spawn']);
});

test('события из ответов хода: отказ с problem, лимиты не считаются, sync !ok, finish problem', () => {
  const refuse = { action: 'refuse', retryable: false, message: 'Ход не запущен: Каскад подписок → синхронизация Mac: копии разошлись', notes: [{ kind: 'problem', message: 'копии разошлись', stage: { machine: 'Mac' } }] };
  const [e] = eventsFromOutput('routeTurn', refuse, 'thr_x', T0);
  assert.equal(e.kind, 'refusal'); assert.equal(e.blocking, true); assert.equal(e.machine, 'Mac'); assert.equal(e.threadId, 'thr_x');
  assert.equal(eventsFromOutput('routeTurn', { ...refuse, retryable: true }, 'thr_x', T0)[0].blocking, false);
  assert.deepEqual(eventsFromOutput('routeTurn', { ...refuse, message: 'Ход не запущен: Каскад подписок → лимиты: всё исчерпано' }, 'thr_x', T0), []);
  assert.deepEqual(eventsFromOutput('routeTurn', { action: 'refuse', retryable: true, message: 'занята', notes: [{ kind: 'wait', cause: 'recheck' }] }, 'thr_x', T0), []);
  assert.deepEqual(eventsFromOutput('routeTurn', { action: 'run', notes: [] }, 'thr_x', T0), []);
  assert.equal(eventsFromOutput('syncTurn', { ok: false, message: 'flush не прошёл', notes: [] }, 'thr_x', T0)[0].kind, 'sync-error');
  assert.equal(eventsFromOutput('finishTurn', { notes: [{ kind: 'problem', message: 'копии разошлись' }] }, 'thr_x', T0)[0].kind, 'finish-error');
  assert.deepEqual(eventsFromOutput('finishTurn', null, null, T0), []);
});

test('строки журнала: отказ refreshReplica и итог sync RPC — сбой, повтор и успех — нет', () => {
  assert.equal(eventFromLogLine('refreshReplica thr_a proj_b → host_mac: отказ (verify) за 3.1 с — копии разошлись', T0)?.kind, 'replica');
  assert.equal(eventFromLogLine('refreshReplica thr_a proj_b → host_mac: выровнена за 3.1 с ()', T0), null);
  assert.equal(eventFromLogLine('sync RPC step=flush host=host_mac method=syncMutagen requestId=x: boom', T0)?.kind, 'sync-rpc');
  assert.equal(eventFromLogLine('sync RPC step=flush host=host_mac method=syncMutagen requestId=x: host plugin worker exited — повтор через 2 с', T0), null);
  const replica = eventFromLogLine('refreshReplica thr_a proj_b → host_mac: отказ (verify) за 3.1 с — копии разошлись', T0)!;
  assert.equal(signatureOf(replica).hostId, 'host_mac');
});

test('секреты вырезаются из выдержки и задания', () => {
  const text = 'ошибка: token=abcd1234efgh Bearer sk-ant-0123456789abcdefXYZ ghp_0123456789abcdefABCD';
  const red = redactSecrets(text);
  assert.doesNotMatch(red, /abcd1234efgh|sk-ant|ghp_0123/u);
  const { results } = run([ev(T0, { text, blocking: true })]);
  const r = results[0];
  assert.equal(r.action, 'spawn');
  const brief = r.action === 'spawn' ? fixerBrief(r.entry, { reason: r.reason, signature: r.signature, version: '0.6.17', timeZone: 'Europe/Moscow' }) : '';
  assert.doesNotMatch(brief, /abcd1234efgh|sk-ant|ghp_0123/u);
  assert.match(brief.split('\n')[0], /^\/goal .+; готово, когда /u);
  for (const part of ['## Контекст', '## Как делать', '## Критерии приёмки', 'НЕ правь код', 'bb personal-assistant owner-thread', 'Владельцу в Telegram от bb-config', 'Делать?', 'host_mac']) assert.ok(brief.includes(part), part);
});

test('состояние читается терпимо', () => {
  assert.deepEqual(parseFixerState(null), emptyFixerState());
  assert.deepEqual(parseFixerState({ v: 2 }), emptyFixerState());
  assert.deepEqual(parseFixerState({ v: 1, signatures: { a: { bad: 1 } }, spawns: [{ at: 'x' }] }), emptyFixerState());
});

function fakePorts(over: { enabled?: boolean; spawnFails?: number } = {}) {
  let stored: unknown = null;
  let fails = over.spawnFails ?? 0;
  const spawned: { title: string; prompt: string }[] = [];
  const logs: string[] = [];
  return {
    spawned, logs, stored: () => stored as FixerState,
    ports: {
      enabled: async () => over.enabled ?? true,
      load: async () => stored,
      save: async (s: FixerState) => { stored = JSON.parse(JSON.stringify(s)); },
      spawn: async (input: { title: string; prompt: string }) => {
        await new Promise(r => setTimeout(r, 5));
        if (fails-- > 0) throw new Error('BB недоступен');
        spawned.push(input); return `thr_fixer${spawned.length}`;
      },
      log: (l: string) => { logs.push(l); },
      version: async () => '0.6.17',
    },
  };
}

test('FailureWatch: одновременные повторы дают ровно один фиксер, повтор в сутки — ни одного', async () => {
  const f = fakePorts();
  const watch = new FailureWatch(f.ports);
  await watch.report(ev(T0));
  const results = await Promise.all([ev(T0 + H), ev(T0 + H + 3 * 60_000), ev(T0 + 2 * H)].map(e => watch.report(e)));
  assert.deepEqual(results.map(r => r?.action), ['spawn', 'skip', 'skip']);
  assert.equal(f.spawned.length, 1);
  assert.match(f.spawned[0].title, /^Фиксер каскада: /u);
  const state = f.stored();
  assert.equal(Object.values(state.signatures)[0].fixerThreadId, 'thr_fixer1');
  assert.equal(state.spawns[0].threadId, 'thr_fixer1');
  // Новый экземпляр (перезагрузка плагина) читает состояние из хранилища и не дублирует фиксер.
  const again = new FailureWatch(f.ports);
  assert.equal((await again.report(ev(T0 + 10 * H)))?.action, 'skip');
  assert.equal(f.spawned.length, 1);
});

test('FailureWatch: запуск не удался — следующий повтор пробует снова; выключено — ничего', async () => {
  const f = fakePorts({ spawnFails: 1 });
  const watch = new FailureWatch(f.ports);
  await watch.report(ev(T0));
  await watch.report(ev(T0 + H));
  assert.equal(f.spawned.length, 0);
  assert.ok(f.logs.some(l => /запуск не удался/u.test(l)));
  await watch.report(ev(T0 + 2 * H));
  assert.equal(f.spawned.length, 1);
  const off = fakePorts({ enabled: false });
  const w2 = new FailureWatch(off.ports);
  for (const t of [T0, T0 + H, T0 + 2 * H]) await w2.report(ev(t, { blocking: true }));
  assert.equal(off.spawned.length, 0);
  assert.equal(off.stored(), null, 'выключенный не пишет состояние');
});

test('обрыв одной машины по разным каналам (sync-rpc, finish-error) сводится в один фиксер и уважает offline-grace', () => {
  const rpc = eventFromLogLine('sync RPC step=flush host=host_ua method=syncMutagen requestId=1: Host is not connected', T0)!;
  const finished = eventsFromOutput('finishTurn', {
    notes: [
      { kind: 'problem', message: 'Файлы после хода на UA не вернулись на опору: машина не на связи', stage: { machine: 'UA' } },
      { kind: 'problem', message: 'Связь с UA: поток с машины ступени прервался: Host disconnected from terminal session', stage: { machine: 'UA' } },
      { kind: 'problem', message: 'Файлы на iTAB BI не обновлены после хода: машина не на связи', stage: { machine: 'iTAB BI' } },
    ],
  }, 'thr_sw', T0 + 1000, 'host_ua');
  assert.equal(finished.length, 2, 'строка о реплике не считается: её отказ уже пришёл из журнала (0.6.22)');
  const [finFlush, finTerm] = finished;
  assert.equal(finFlush.hostId, 'host_ua');
  assert.equal(finFlush.machine, 'UA');
  assert.equal(finTerm.hostId, 'host_ua');
  assert.equal(signatureOf(rpc).signature, 'offline|host_ua|host-offline');
  assert.equal(signatureOf(finFlush).signature, 'offline|host_ua|host-offline');
  assert.equal(signatureOf(finTerm).signature, 'offline|host_ua|host-offline');

  // Волна на T0 (3 события) не проходит offline-grace; повтор через 15 мин даёт ровно один фиксер.
  const wave2 = [
    { ...rpc, at: T0 + 15 * 60_000 },
    { ...finFlush, at: T0 + 15 * 60_000 + 1000 },
    { ...finTerm, at: T0 + 15 * 60_000 + 2000 },
  ];
  const { results, state } = run([rpc, finFlush, finTerm, ...wave2]);
  assert.deepEqual(
    results.map(r => (r.action === 'skip' ? r.reason : r.action)),
    ['offline-grace', 'offline-grace', 'offline-grace', 'spawn', 'cooldown', 'cooldown'],
  );
  assert.equal(state.spawns.length, 1);
  assert.equal(state.signatures['offline|host_ua|host-offline']?.machine, 'UA');
});

test('0.6.22: один отказ refreshReplica — одна сигнатура и один фиксер, а не два (журнал + лента)', () => {
  const msg = 'mutagen sync resume: Error: unable to resume session: unable to connect to alpha: unable to handshake with agent process: unable to receive server magic number: EOF (error output: ssh: connect to host 10.0.0.1 port 22: Connection timed out)';
  const wave = (at: number) => [
    eventFromLogLine(`refreshReplica thr_a proj_p → host_itab: отказ (error) за 6.4 с — ${msg}`, at)!,
    ...eventsFromOutput('finishTurn', { notes: [{ kind: 'problem', message: `Файлы на iTAB BI не обновлены после хода: ${msg}`, stage: { machine: 'iTAB BI' } }] }, 'thr_a', at + 100, 'host_tru'),
  ];
  const events = [...wave(T0), ...wave(T0 + 49 * 60_000)];
  assert.equal(events.length, 2, 'строка ленты не даёт второго события');
  const { results, state } = run(events);
  assert.deepEqual(results.map(r => (r.action === 'skip' ? r.reason : r.action)), ['below-threshold', 'spawn']);
  assert.equal(state.spawns.length, 1);
});
