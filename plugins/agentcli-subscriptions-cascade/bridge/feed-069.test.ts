// 0.6.9: строка ленты «Отложено файлов iTAB BI…» висела часами с бегущим таймером. Итог finishTurn
// после хода ACP приходил, когда ход уже закончился. item.open с `attach: currentOrLast` цеплял
// строку к прошлому ходу, а item.close такой привязки не имеет: демон BB 0.51 отбрасывает закрытие
// без текущего хода. Теперь без идущего хода и без ID хода строки ждут следующего turn.open и уходят
// в нём парой «открыта — закрыта». Предупреждение — сразу в метке ступени (state.problem). На конце
// хода закрываются все открытые строки.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createTimelineFeed, labelWarning } from './feed.ts';
import type { RouteNote } from './route-contract.ts';
import { createCascadeBridge, type ServerPort } from './wrapper.ts';
import { createRouteTimeline, type RouteDelta } from '../timeline/emitter.ts';

type Msg = Record<string, unknown>;
type Delta = { kind: string; key?: { providerItemId?: string }; providerTurnId?: string; attach?: string; payload?: Msg; item?: { payload?: Msg } };
const NO_SERVER: ServerPort = { call: async () => { throw new Error('нет сервера'); } };
const T = 'thr_feed';
const TO = { machine: 'Tru', provider: 'Antigravity' };

async function canListenUnix(): Promise<boolean> {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'cxp-'))), 's.sock');
  return new Promise(resolve => {
    const server = createServer();
    server.on('error', () => resolve(false));
    server.listen(path, () => server.close(() => resolve(true)));
  });
}

function fixture() {
  const out: Msg[] = [];
  const socketDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxs-')));
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/plugin-host-artifacts/agentcli-subscriptions-cascade/d/host.mjs').href,
    loadDeps: { cacheRoot: '/cache', hash: () => 'd', importModule: async () => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine() {} } }) },
    feed: createTimelineFeed({ now: () => 1_000 }),
    server: NO_SERVER,
    write: line => { out.push(JSON.parse(line) as Msg); },
    socketDir,
    noChildRecorder: true,
  });
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  bridge.start!({ pluginId: 'p', dataDir, tempDir: dataDir });
  const sock = join(socketDir, `cxf-${process.pid}.sock`);
  const tick = () => new Promise(r => setTimeout(r, 40));
  /** Штатный мост: дельты хода (turn.open / turn.boundary) идут через обёртку. */
  const inner = async (...deltas: Msg[]) => { bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: T, deltas } })}\n`); await tick(); };
  /** Запускатель / сервер: заметки маршрута через сокет ленты. */
  const notes = async (list: RouteNote[]) => {
    await new Promise<void>((resolve, reject) => {
      const c = connect(sock);
      c.on('error', reject);
      c.on('connect', () => c.end(`${JSON.stringify({ threadId: T, notes: list })}\n`, () => resolve()));
    });
    await tick();
  };
  const deltas = (): Delta[] => out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: Delta[] }).deltas);
  const close = async () => {
    await bridge.close();
    delete process.env.BB_CLAUDE_CODE_EXECUTABLE;
    delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND;
  };
  return { out, inner, notes, deltas, close };
}

/** Каждая открытая строка закрыта; закрытие — до конца своего хода. */
function assertPairedInTurns(list: Delta[]): void {
  const open = new Set<string>();
  let live = false;
  for (const d of list) {
    if (d.kind === 'turn.open') live = true;
    if (d.kind === 'turn.boundary') {
      assert.equal(open.size, 0, `к концу хода закрыты все строки: ${[...open].join(', ')}`);
      live = false;
    }
    if (d.kind === 'item.open') {
      assert.ok(live || d.providerTurnId, 'строка без ID хода открывается только в идущем ходе');
      assert.equal(d.attach, undefined, 'без привязки к прошлому ходу');
      open.add(d.key!.providerItemId!);
    }
    if (d.kind === 'item.close') {
      assert.ok(live || d.providerTurnId, 'закрытие без ID хода — только в идущем ходе');
      open.delete(d.key!.providerItemId!);
    }
  }
  assert.equal(open.size, 0, `все строки закрыты: ${[...open].join(', ')}`);
}

const stateProblems = (list: Delta[]) => list.filter(d => d.kind === 'extension.state').map(d => (d.payload?.problem as { message?: string } | undefined)?.message ?? null);

test('после хода ACP/Claude: строки ждут следующего хода, предупреждение сразу в метке ступени', async t => {
  if (!(await canListenUnix())) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = fixture();
  try {
    await fx.inner({ kind: 'turn.open' });
    await fx.inner({ kind: 'turn.boundary', status: 'completed' });
    const before = fx.deltas().length;
    await fx.notes([
      { kind: 'problem', message: 'Файлы на iTAB BI не обновлены после хода: host plugin call exceeded its deadline' },
      { kind: 'notice', message: 'Синхронизация: Отложено файлов iTAB BI: 0 изменённых, 9 удалённых — /q/2026' },
      { kind: 'notice', message: 'Профиль треда: «Авто»' },
    ]);
    const outOfTurn = fx.deltas().slice(before);
    assert.ok(!outOfTurn.some(d => d.kind.startsWith('item.')), `вне хода строк нет: ${JSON.stringify(outOfTurn)}`);
    assert.deepEqual(stateProblems(outOfTurn), [
      'Файлы на iTAB BI не обновлены после хода: host plugin call exceeded its deadline',
      'Синхронизация: Отложено файлов iTAB BI: 0 изменённых, 9 удалённых — /q/2026',
    ], 'problem и уведомление синхронизации — в метку; обычный notice — нет');

    await fx.inner({ kind: 'turn.open' });
    const all = fx.deltas();
    const opened = all.slice(before).filter(d => d.kind === 'item.open').map(d => d.item?.payload?.message);
    assert.deepEqual(opened, [
      'Файлы на iTAB BI не обновлены после хода: host plugin call exceeded its deadline',
      'Синхронизация: Отложено файлов iTAB BI: 0 изменённых, 9 удалённых — /q/2026',
      'Профиль треда: «Авто»',
    ], 'строки — в начале следующего хода');
    await fx.notes([{ kind: 'run', stage: TO, stepId: 's' }]);
    assert.equal(stateProblems(fx.deltas()).at(-1), null, 'ход на ступени начался — предупреждение снято');
    await fx.inner({ kind: 'turn.boundary', status: 'completed' });
    assertPairedInTurns(fx.deltas());
  } finally { await fx.close(); }
});

test('подготовка ACP до открытия хода: строки ждут turn.open, прогресс свёрнут до последнего, отказ не оставляет строк', async t => {
  if (!(await canListenUnix())) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = fixture();
  try {
    const prep = (phase: string): RouteNote => ({ kind: 'prep', reason: 'start', from: null, to: TO, stepId: 's', phase, elapsedMs: 1, steps: [] });
    await fx.notes([prep('синхронизация 1'), prep('синхронизация 2'), prep('синхронизация 3')]);
    await fx.notes([{ kind: 'problem', message: 'Каскад подписок: тред работает в отдельной папке (worktree) на iTAB BI' }]);
    assert.ok(!fx.deltas().some(d => d.kind.startsWith('item.')), 'до хода строк нет');
    await fx.inner({ kind: 'turn.open' });
    const opens = fx.deltas().filter(d => d.kind === 'item.open');
    assert.equal(opens.filter(d => d.item?.payload?.type === 'switch').length, 1, 'одна строка перехода');
    await fx.inner({ kind: 'turn.boundary', status: 'failed' });
    assertPairedInTurns(fx.deltas());
  } finally { await fx.close(); }
});

test('Codex (ID хода есть): строка после хода уходит сразу с ID его хода, открыта и закрыта', async t => {
  if (!(await canListenUnix())) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = fixture();
  try {
    await fx.inner({ kind: 'turn.open', providerTurnId: 'pt-1' });
    await fx.inner({ kind: 'turn.boundary', status: 'completed', providerTurnId: 'pt-1' });
    const before = fx.deltas().length;
    await fx.notes([{ kind: 'problem', message: 'Файлы на Tru не обновлены после хода: x' }]);
    const rows = fx.deltas().slice(before).filter(d => d.kind.startsWith('item.'));
    assert.deepEqual(rows.map(d => [d.kind, d.providerTurnId]), [['item.open', 'pt-1'], ['item.close', 'pt-1']]);
    assertPairedInTurns(fx.deltas());
  } finally { await fx.close(); }
});

test('конец хода закрывает все открытые строки (переход, ожидание) до turn.boundary', async t => {
  if (!(await canListenUnix())) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = fixture();
  try {
    await fx.inner({ kind: 'turn.open' });
    await fx.notes([
      { kind: 'prep', reason: 'limit', from: null, to: TO, stepId: 's', phase: 'p', elapsedMs: 1, steps: [] },
      { kind: 'wait', cause: 'recheck', until: null },
    ]);
    await fx.inner({ kind: 'turn.boundary', status: 'failed' });
    assertPairedInTurns(fx.deltas());
  } finally { await fx.close(); }
});

test('эмиттер: closeOpen закрывает все открытые строки; setProblem — в состоянии; метка берёт problem и уведомления синхронизации', () => {
  const deltas: RouteDelta[] = [];
  const tl = createRouteTimeline({ sink: d => { deltas.push(d); }, ask: async () => ({ action: 'dismissed' }) as never, now: () => 5 });
  tl.emitSwitch({ reason: 'start', from: null, to: TO });
  tl.emitWaiting({ cause: 'reset', until: 10 });
  assert.equal(tl.closeOpen('ход завершён'), 2);
  assert.equal(deltas.filter(d => d.kind === 'item.open').length, deltas.filter(d => d.kind === 'item.close').length);
  assert.equal(tl.closeOpen('ещё раз'), 0);
  tl.setProblem('Файлы на Mac не обновлены');
  const state = deltas.filter(d => d.kind === 'extension.state').at(-1);
  assert.ok(state && state.kind === 'extension.state' && state.payload.problem?.message === 'Файлы на Mac не обновлены');
  const n = deltas.length;
  tl.setProblem(null);
  tl.setProblem(null);
  assert.equal(deltas.length, n + 1, 'снять — одно состояние; повторное снятие ничего не шлёт');
  assert.equal(labelWarning({ kind: 'notice', message: 'Синхронизация: Отложено файлов' }), 'Синхронизация: Отложено файлов');
  assert.equal(labelWarning({ kind: 'notice', message: 'Переход на Codex' }), null);
  assert.equal(labelWarning({ kind: 'problem', message: 'сбой' }), 'сбой');
});
