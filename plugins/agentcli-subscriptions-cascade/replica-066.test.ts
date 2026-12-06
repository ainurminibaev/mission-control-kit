// 0.6.6: приёмка 0.6.5 — выравнивание реплики iTAB шло, но BB убил его через 30 с: вызов хоста
// без `timeoutMs` получает срок BB по умолчанию (30 с), AbortSignal его не продлевает; рабочий
// процесс каскада на iTAB — SIGKILL посреди flush R. Строка о сбое не дошла до ленты ACP-треда:
// у ACP нет ID хода, и строка без хода демоном BB отбрасывалась. И ни один исход refreshReplica
// не оставлял строки в журнале.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeMutagen } from './sync/fake-mutagen.ts';
import { SyncOrchestrator, type ProjectSyncState, type SyncProjectContext } from './sync/orchestrator.ts';
import { createSyncService, syncCallTimeoutMs } from './sync/service.ts';
import { NESTED_GIT_IGNORE } from './config.ts';
import { MAC, TRU, UA, config as baseConfig } from './fixtures.ts';
import { createRouteTimeline, type RouteDelta } from './timeline/emitter.ts';

test('срок вызова хоста: Mutagen — предел шага + 15 с, остальное — 120 с; не 30 с BB по умолчанию', () => {
  assert.equal(syncCallTimeoutMs('syncMutagen', { args: [], timeoutMs: 600_000 }), 615_000);
  assert.equal(syncCallTimeoutMs('syncMutagen', { args: [], timeoutMs: 180_000 }), 195_000);
  assert.equal(syncCallTimeoutMs('syncMutagen', { args: [] }), 135_000);
  assert.equal(syncCallTimeoutMs('syncSnapshot', { root: '/x' }), 120_000);
});

test('сервис синхронизации передаёт BB timeoutMs в каждом вызове хоста', async () => {
  const seen: { method: string; options: { hostId: string; timeoutMs?: number; signal?: AbortSignal } }[] = [];
  const kv = new Map<string, unknown>();
  const bb = {
    hosts: { experimental_client: () => ({ call: async (method: string, _input: unknown, options: never) => { seen.push({ method, options }); return { exists: true }; } }) },
    log: { info() {}, warn() {}, error() {} },
    storage: { kv: { get: async (k: string) => kv.get(k), set: async (k: string, v: unknown) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } } },
    sdk: {},
  };
  const service = createSyncService(bb as never, async () => ({ config: baseConfig() }));
  assert.equal(await service.worktreeOnAnchor('/srv/projects/p/.worktrees/a', TRU), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.options.timeoutMs, 120_000, 'без timeoutMs BB обрывает вызов через 30 с');
  assert.equal(seen[0]!.options.hostId, TRU);
});

// ---- журнал: каждый исход refreshReplica ----

function context(overrides: Partial<SyncProjectContext> = {}): SyncProjectContext {
  return {
    projectId: 'proj_1', slug: 'changan-update', anchorRealPath: '/srv/projects/changan-update',
    anchor: { hostId: TRU, label: 'Tru', sharedPath: '/opt/bbfs', platform: 'linux' },
    executors: [{ hostId: MAC, label: 'iTAB', sharedPath: '/opt/bbfs', platform: 'linux' }, { hostId: UA, label: 'UA', sharedPath: '/opt/bbfs', platform: 'linux' }],
    mode: 'lazy', ignores: ['node_modules', NESTED_GIT_IGNORE], anchorSsh: () => 'tru',
    ...overrides,
  };
}

function setup(ctx: Partial<SyncProjectContext> = {}) {
  const fake = new FakeMutagen();
  const states = new Map<string, ProjectSyncState>();
  const lines: string[] = [];
  let now = 1_000_000;
  const sync = new SyncOrchestrator({
    call: fake.call,
    store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } },
    context: async () => context(ctx), now: () => now, sleep: async ms => { now += ms; }, gitWaitMs: 3_000,
    log: line => lines.push(line),
  });
  return { fake, sync, lines };
}

const T = { threadId: 'thr_neon', projectId: 'proj_1' };

test('журнал refreshReplica: успех, пропуск с причиной, отказ проверки папки, сбой flush — по строке на исход', async () => {
  const ok = setup();
  assert.equal((await ok.sync.refreshReplica(T, MAC)).ok, true);
  assert.equal(ok.lines.length, 1);
  assert.match(ok.lines[0]!, /^refreshReplica thr_neon proj_1 → host_mac: выровнена за [\d.]+ с \(.*align/u);

  for (const [label, ctx, host, why] of [
    ['опора', {}, TRU, /пропуск — машина — опора/u],
    ['тёплый', { mode: 'warm' as const }, MAC, /пропуск — режим «warm»/u],
    ['не исполнитель', {}, 'host_other', /пропуск — машина не исполнитель/u],
  ] as const) {
    const s = setup(ctx);
    await s.sync.refreshReplica(T, host);
    assert.equal(s.lines.length, 1, label);
    assert.match(s.lines[0]!, why, label);
  }

  const busy = setup();
  await busy.sync.prepareTurn({ threadId: 'thr_other', projectId: 'proj_1' }, { hostId: MAC });
  await busy.sync.refreshReplica(T, MAC);
  assert.match(busy.lines.at(-1)!, /пропуск — на машине идёт ход/u);

  const guard = setup();
  guard.fake.inspection = { ok: false, reason: 'папка проекта больше предела синхронизации (> 2 ГБ)', files: 0, bytes: 0, truncated: true };
  await guard.sync.refreshReplica(T, MAC);
  assert.match(guard.lines.at(-1)!, /отказ \(unsafe\) за [\d.]+ с — папка проекта больше предела/u);

  const flush = setup();
  flush.fake.failCommand = 'flush';
  await flush.sync.refreshReplica(T, MAC);
  assert.match(flush.lines.at(-1)!, /отказ \(error\) за [\d.]+ с — .*fake flush failed/u);
});

// ---- лента: строка без ID хода ----
// 0.6.9: привязка `attach: currentOrLast` (0.6.6) снята — строку, привязанную к прошлому ходу, демон BB
// не закрывает, и она навсегда оставалась с таймером. Строки вне хода держит обёртка (feed-069.test.ts).

test('строка ленты без ID хода — без привязки к прошлому ходу; с ID — по нему; открытие и закрытие парой', () => {
  const deltas: RouteDelta[] = [];
  let turnId: string | undefined;
  const tl = createRouteTimeline({ sink: d => { deltas.push(d); }, ask: async () => ({ action: 'dismissed' }) as never, turnId: () => turnId });
  tl.emitFailure({ message: 'Файлы на iTAB не обновлены после хода: host plugin call exceeded its deadline' });
  const open = deltas.find(d => d.kind === 'item.open');
  assert.ok(open && open.kind === 'item.open');
  assert.ok(!('attach' in open), 'без attach');
  assert.equal(open.providerTurnId, undefined);
  assert.ok(deltas.some(d => d.kind === 'item.close'));
  deltas.length = 0;
  turnId = 'turn_codex_1';
  tl.emitFailure({ message: 'другой ход' });
  const withTurn = deltas.find(d => d.kind === 'item.open');
  assert.ok(withTurn && withTurn.kind === 'item.open');
  assert.equal(withTurn.providerTurnId, 'turn_codex_1');
  const close = deltas.find(d => d.kind === 'item.close');
  assert.ok(close && close.kind === 'item.close' && close.providerTurnId === 'turn_codex_1');
});
