// 0.6.4: приёмка 0.6.3 — Neon на опоре Tru с моста iTAB записал файл, на iTAB его не видно:
// реплика машины моста в «Ленивом» режиме выравнивается только в начале хода на ней. Теперь
// finishTurn выравнивает реплику машины моста по опоре (R resume → flush → pause, снимок).
// И `.git` вложенных репозиториев (stradaos/.git) не синхронизируется ни одной сессией.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeMutagen } from './sync/fake-mutagen.ts';
import { SyncOrchestrator, type ProjectSyncState, type SyncProjectContext } from './sync/orchestrator.ts';
import { ignoreMatcher, ignoredPath, quarantine, walk, writeSnapshot } from './sync/host-ops.ts';
import { createArgs } from './sync/mutagen.ts';
import { NESTED_GIT_IGNORE, syncIgnores } from './config.ts';
import { ACCOUNTS, MAC, TRU, UA, config as baseConfig, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState, type SyncOutcome, type SyncPort } from './bridge/route-service.ts';
import type { CascadeConfig } from './contract.ts';

// ---- оркестратор ----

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
  const current = context(ctx);
  let now = 1_000_000;
  const sync = new SyncOrchestrator({
    call: fake.call,
    store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } },
    context: async () => current, now: () => now, sleep: async ms => { now += ms; }, gitWaitMs: 3_000,
  });
  return { fake, sync, states };
}

const steps = (log: string[]) => log.map(line => line.replace(/bbc-[0-9a-f]+-[0-9a-f]+-([wr])/g, (_, r: string) => r.toUpperCase()).replace(/ \{\{json \.\}\}/, ''));
const T = { threadId: 'thr_neon', projectId: 'proj_1' };

test('реплика машины моста после хода на опоре: карантин, R resume → flush → pause, новый снимок; писатель не ставится', async () => {
  const { fake, sync, states } = setup();
  // Раньше на iTAB уже был ход: сессии есть, снимок есть.
  assert.equal((await sync.prepareTurn(T, { hostId: MAC })).ok, true);
  assert.equal((await sync.finishTurn(T, { hostId: MAC })).ok, true);
  fake.log.length = 0;
  const r = await sync.refreshReplica(T, MAC);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ok && r.cwd, '/opt/bbfs/changan-update');
  assert.deepEqual(steps(fake.log), [
    'host_tru: syncEnsureBindMount', 'host_mac: mutagen list', 'host_mac: syncQuarantine',
    'host_mac: mutagen resume R', 'host_mac: mutagen flush R', 'host_mac: mutagen list', 'host_mac: mutagen pause R',
    'host_mac: syncSnapshot',
  ]);
  assert.equal(fake.session(MAC, 'r')!.paused, true, 'R снова на паузе («Ленивый»)');
  assert.equal(fake.session(MAC, 'w')!.paused, true, 'W не трогается');
  assert.equal(states.get('proj_1')!.writer, null, 'выравнивание — не ход: писателя нет');
  const align = r.timings.find(t => t.step === 'align')!;
  assert.deepEqual([align.from, align.to, align.ok], [TRU, MAC, true]);
});

test('реплики ещё не было: сессии создаются на паузе, выравнивание и снимок', async () => {
  const { fake, sync } = setup();
  const r = await sync.refreshReplica(T, MAC);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(steps(fake.log).includes('host_mac: mutagen create R') && steps(fake.log).includes('host_mac: mutagen create W'));
  assert.ok(!steps(fake.log).includes('host_mac: syncQuarantine'), 'новый корень — без карантина');
  assert.equal(steps(fake.log).at(-1), 'host_mac: syncSnapshot');
  assert.equal(fake.session(MAC, 'r')!.paused, true);
});

test('нечего выравнивать: опора, «Тёплый», «Выключено», на машине идёт ход — ни одного шага', async () => {
  for (const [label, ctx, host] of [['опора', {}, TRU], ['тёплый', { mode: 'warm' as const }, MAC], ['выключено', { mode: 'off' as const }, MAC], ['не исполнитель', {}, 'host_other']] as const) {
    const { fake, sync } = setup(ctx);
    const r = await sync.refreshReplica(T, host);
    assert.ok(r.ok && r.timings.length === 0, `${label}: ${JSON.stringify(r)}`);
    assert.deepEqual(fake.log, [], label);
  }
  const { fake, sync } = setup();
  assert.equal((await sync.prepareTurn({ threadId: 'thr_other', projectId: 'proj_1' }, { hostId: MAC })).ok, true);
  fake.log.length = 0;
  const busy = await sync.refreshReplica(T, MAC);
  assert.ok(busy.ok && busy.timings.length === 0, 'на iTAB идёт ход — W держит реплику, R не трогаем');
  assert.deepEqual(fake.log, []);
});

test('сбой выравнивания: отказ с причиной, R остаётся на паузе, снимок не пишется', async () => {
  const { fake, sync } = setup();
  await sync.prepareTurn(T, { hostId: MAC });
  await sync.finishTurn(T, { hostId: MAC });
  fake.log.length = 0;
  fake.failCommand = 'flush';
  const r = await sync.refreshReplica(T, MAC);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.message, /fake flush failed/u);
  assert.equal(fake.session(MAC, 'r')!.paused, true, 'R поставлен на паузу и после сбоя');
  assert.ok(!steps(fake.log).includes('host_mac: syncSnapshot'));
});

// ---- маршрут: finishTurn ----

function routeWorld(bridgeHost: string, refresh: (hostId: string) => Promise<SyncOutcome>) {
  const c: CascadeConfig = { ...baseConfig(), machines: baseConfig().machines.map(m => (m.hostId === TRU ? { ...m, anchor: true } : m)) };
  const calls: string[] = [];
  const stored: StoredThreadState = { engine: { ...thread(), projectId: 'proj_1', homeHostId: bridgeHost }, profileId: 'ch-neon', lastRun: null, pendingFlushHostId: null };
  const store = new Map([['thr_1', stored]]);
  const outcome: SyncOutcome = { ok: true, cwd: '/opt/bbfs/changan-update', env: {}, timings: [], notices: [] };
  const sync: SyncPort = {
    prepareTurn: async () => outcome, finishTurn: async () => outcome,
    refreshReplica: async (_t, hostId) => { calls.push(hostId); return refresh(hostId); },
  };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: bridgeHost, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync, now: () => 1_000,
  };
  const routes = createRouteService(deps);
  const finish = (hostId: string) => routes.finishTurn({ threadId: 'thr_1', projectId: null, stepId: `${hostId}:acp-antigravity-acp:*`, hostId, exitCode: 0, limits: [] });
  return { calls, finish };
}

const aligned = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/changan-update', env: {}, timings: [{ step: 'align', hostId, from: TRU, to: hostId, seconds: 0.4, ok: true }], notices: [] });

test('finishTurn: мост на iTAB, ход на опоре Tru — реплика iTAB выравнивается, строка в ленте', async () => {
  const w = routeWorld(MAC, async hostId => aligned(hostId));
  const out = await w.finish(TRU);
  assert.deepEqual(w.calls, [MAC]);
  assert.ok(!out.notes.some(n => n.kind === 'problem'), JSON.stringify(out.notes));
  assert.equal(out.notes.at(-1)?.kind, 'state', 'ход закрыт как обычно');
});

test('finishTurn: мост на опоре или ход на машине моста — шага нет', async () => {
  const onAnchor = routeWorld(TRU, async hostId => aligned(hostId));
  await onAnchor.finish(MAC);
  assert.deepEqual(onAnchor.calls, [], 'мост на опоре видит опорную копию сам');
  const local = routeWorld(MAC, async hostId => aligned(hostId));
  await local.finish(MAC);
  assert.deepEqual(local.calls, [], 'ход шёл на машине моста — её реплику держит W');
});

test('finishTurn: сбой выравнивания — строка в ленте, ход не ломается', async () => {
  const failed = routeWorld(MAC, async () => ({ ok: false, reason: 'error', message: 'нет связи с iTAB', conflicts: [], timings: [], notices: [] }));
  const out = await failed.finish(TRU);
  const problem = out.notes.find(n => n.kind === 'problem');
  assert.match(problem && 'message' in problem ? problem.message : '', /Файлы на .+ не обновлены после хода: нет связи с iTAB/u);
  assert.equal(out.notes.at(-1)?.kind, 'state');
  const thrown = routeWorld(MAC, async () => { throw new Error('RPC упал'); });
  const out2 = await thrown.finish(TRU);
  assert.ok(out2.notes.some(n => n.kind === 'problem' && /RPC упал/u.test(n.message)));
});

// ---- вложенный .git ----

test('вложенный .git: исключён во всех сессиях; корневой .git и рабочие файлы вложенного репозитория синхронизируются', async () => {
  const ignores = syncIgnores(baseConfig(), 'proj_1');
  assert.ok(ignores.includes(NESTED_GIT_IGNORE));
  for (const role of ['r', 'w'] as const) {
    const args = createArgs({ projectId: 'proj_1', hostId: MAC, role, alpha: 'tru:/opt/bbfs/changan-update', beta: '/opt/bbfs/changan-update', ignores });
    assert.ok(args.includes('--no-ignore-vcs'), 'корневой .git — как раньше');
    assert.equal(args[args.indexOf(NESTED_GIT_IGNORE) - 1], '--ignore', `${role}: вложенный .git исключён`);
  }
  const match = ignoreMatcher(ignores);
  for (const [path, expected] of [['.git', false], ['.git/HEAD', false], ['stradaos/.git', true], ['stradaos/.git/HEAD', true], ['a/b/c/.git', true],
    ['stradaos/src/main.ts', false], ['stradaos/.gitignore', false], ['.github/ci.yml', false]] as const) {
    assert.equal(ignoredPath(match, path), expected, path);
  }
  // Снимок и карантин на хосте видят то же, что Mutagen.
  const root = await mkdtemp(join(tmpdir(), 'nested-git-'));
  const data = await mkdtemp(join(tmpdir(), 'nested-git-data-'));
  try {
    for (const file of ['.git/HEAD', 'stradaos/.git/HEAD', 'stradaos/.git/objects/ab', 'stradaos/src/main.ts', 'README.md']) {
      await mkdir(join(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), file);
    }
    assert.deepEqual([...(await walk(root, ignores)).keys()].sort(), ['.git/HEAD', 'README.md', 'stradaos/src/main.ts']);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  }
});

test('снимок до 0.6.4 содержал вложенный .git: следующий ленивый ход не считает его удалённым и ничего не уносит в карантин', async () => {
  const root = await mkdtemp(join(tmpdir(), 'nested-q-'));
  const data = await mkdtemp(join(tmpdir(), 'nested-q-data-'));
  const qbase = await mkdtemp(join(tmpdir(), 'nested-q-base-'));
  try {
    for (const file of ['stradaos/.git/HEAD', 'stradaos/src/main.ts']) {
      await mkdir(join(root, file, '..'), { recursive: true });
      await writeFile(join(root, file), file);
    }
    await writeSnapshot(data, root, 'k', ['node_modules']);
    const q = await quarantine(data, root, 'k', ['node_modules', NESTED_GIT_IGNORE], qbase);
    assert.deepEqual([q.changed, q.deleted, q.dir], [0, 0, null]);
    assert.deepEqual(await readdir(qbase), []);
  } finally {
    for (const dir of [root, data, qbase]) await rm(dir, { recursive: true, force: true });
  }
});
