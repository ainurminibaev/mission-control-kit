// 0.6.5: приёмка 0.6.4 — правка Neon на Tru не дошла до реплики iTAB. Проверка папки опоры не
// прошла: в корне проекта лежал .bb-machines. Его туда записал агент на ступени: реле перевело
// путь хранилища треда моста (/home/bb/.bb-machines/…) префиксом папки проекта (/home/bb →
// /srv/projects/…). refreshReplica при провале проверки молча ничего не делал. Плюс .worktrees
// (2,5 ГБ) не был исключён и один превышал предел синхронизации.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { FakeMutagen } from './sync/fake-mutagen.ts';
import { SyncOrchestrator, type ProjectSyncState, type SyncProjectContext } from './sync/orchestrator.ts';
import { inspectProjectFolder } from './sync/host-ops.ts';
import { BUILTIN_SYNC_IGNORES, NESTED_GIT_IGNORE, syncIgnores } from './config.ts';
import { ACCOUNTS, MAC, TRU, UA, config as baseConfig, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState, type SyncPort } from './bridge/route-service.ts';
import type { CascadeConfig } from './contract.ts';
import { pathMapper, reversePairs } from './launcher/path-map.ts';
import { acpToBridge, acpToStage } from './launcher/acp-relay.ts';
import { startCodexRelay } from './launcher/codex-relay.ts';

const LIMITS = { maxFiles: 200_000, maxBytes: 2e9 };

// ---- исключения: .worktrees и .bb-machines ----

test('проверка папки: .worktrees на 2,5 ГБ исключён — проверка проходит; без исключения — предел', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cascade-065-'));
  try {
    await mkdir(join(root, '.worktrees', 'feature', 'src'), { recursive: true });
    const big = join(root, '.worktrees', 'feature', 'src', 'blob.bin');
    await writeFile(big, '');
    await truncate(big, 2_500_000_000); // разреженный файл: 2,5 ГБ по размеру, на диске ~0
    await writeFile(join(root, 'README.md'), '# проект\n');
    const ignores = syncIgnores(baseConfig());
    for (const name of BUILTIN_SYNC_IGNORES) assert.ok(ignores.includes(name), `${name} — в исключениях`);
    const passed = await inspectProjectFolder(root, ignores, LIMITS);
    assert.equal(passed.ok, true, JSON.stringify(passed));
    assert.equal(passed.files, 1);
    const old = await inspectProjectFolder(root, ignores.filter(i => i !== '.worktrees'), LIMITS);
    assert.equal(old.ok, false, 'до 0.6.5 — больше предела');
    assert.match(old.reason ?? '', /предела синхронизации/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('исключения по умолчанию: и при явном списке files.ignores в настройках (сохранён до 0.6.5)', () => {
  const c = baseConfig();
  const ignores = syncIgnores({ ...c, files: { ...c.files, ignores: ['node_modules'] } });
  assert.ok(ignores.includes('.worktrees') && ignores.includes('.bb-machines') && ignores.includes(NESTED_GIT_IGNORE), JSON.stringify(ignores));
});

// ---- провал проверки папки: отказ с причиной, строка в ленте ----

function context(): SyncProjectContext {
  return {
    projectId: 'proj_1', slug: 'changan-update', anchorRealPath: '/srv/projects/changan-update',
    anchor: { hostId: TRU, label: 'Tru', sharedPath: '/opt/bbfs', platform: 'linux' },
    executors: [{ hostId: MAC, label: 'iTAB', sharedPath: '/opt/bbfs', platform: 'linux' }, { hostId: UA, label: 'UA', sharedPath: '/opt/bbfs', platform: 'linux' }],
    mode: 'lazy', ignores: ['node_modules', NESTED_GIT_IGNORE], anchorSsh: () => 'tru',
  };
}

function orchestrator() {
  const fake = new FakeMutagen();
  const states = new Map<string, ProjectSyncState>();
  let now = 1_000_000;
  const sync = new SyncOrchestrator({
    call: fake.call,
    store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } },
    context: async () => context(), now: () => now, sleep: async ms => { now += ms; }, gitWaitMs: 3_000,
  });
  return { fake, sync };
}

const HOME_REASON = 'папка проекта /srv/projects/changan-update — домашний каталог: на верхнем уровне есть .bb-machines';

test('refreshReplica: проверка папки опоры не прошла — отказ «unsafe» с причиной, Mutagen не трогается', async () => {
  const { fake, sync } = orchestrator();
  fake.inspection = { ok: false, reason: HOME_REASON, files: 0, bytes: 0, truncated: false };
  const r = await sync.refreshReplica({ threadId: 'thr_neon', projectId: 'proj_1' }, MAC);
  assert.equal(r.ok, false, 'раньше — молчаливый успех с папкой опоры');
  assert.equal(!r.ok && r.reason, 'unsafe');
  assert.match(r.ok ? '' : r.message, /домашний каталог: на верхнем уровне есть \.bb-machines/u);
  assert.ok(!fake.log.some(l => /mutagen (resume|flush|create)|syncSnapshot|syncQuarantine/u.test(l)), fake.log.join('\n'));
});

test('finishTurn: провал проверки папки при выравнивании реплики моста — строка в ленте, ход не ломается', async () => {
  const { fake, sync: orch } = orchestrator();
  fake.inspection = { ok: false, reason: HOME_REASON, files: 0, bytes: 0, truncated: false };
  const c: CascadeConfig = { ...baseConfig(), machines: baseConfig().machines.map(m => (m.hostId === TRU ? { ...m, anchor: true } : m)) };
  const stored: StoredThreadState = { engine: { ...thread(), projectId: 'proj_1', homeHostId: MAC }, profileId: 'ch-neon', lastRun: null, pendingFlushHostId: null };
  const store = new Map([['thr_1', stored]]);
  const outcome = { ok: true as const, cwd: '/srv/projects/changan-update', env: {}, timings: [], notices: [] };
  const sync: SyncPort = { prepareTurn: async () => outcome, finishTurn: async () => outcome, refreshReplica: (t, hostId) => orch.refreshReplica(t, hostId) };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: MAC, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync, now: () => 1_000,
  };
  const out = await createRouteService(deps).finishTurn({ threadId: 'thr_1', projectId: null, stepId: `${TRU}:acp-antigravity-acp:*`, hostId: TRU, exitCode: 0, limits: [] });
  const problem = out.notes.find(n => n.kind === 'problem');
  assert.match(problem && 'message' in problem ? problem.message : '', /Файлы на .+ не обновлены после хода: .*домашний каталог/u, JSON.stringify(out.notes));
  assert.equal(out.notes.at(-1)?.kind, 'state', 'ход закрыт как обычно');
});

// ---- реле: хранилище треда переводится раньше папки проекта ----

const BRIDGE = '/home/bb';
const STAGE = '/srv/projects/changan-update';
const STORAGE = { from: '/home/bb/.bb-machines/srv.example/thread-storage/thr_1', to: '/root/.bb-machines/srv.example/thread-storage/thr_1' };
const FILES = { from: `${STORAGE.from}/Attachments`, to: '/root/bbfs-attachments/thr_1' };

test('перевод путей: хранилище и вложения раньше папки проекта, за один проход, обратно — так же', () => {
  const pairs = [FILES, STORAGE, { from: BRIDGE, to: STAGE }];
  const toStage = pathMapper(pairs);
  const text = `заметки в ${STORAGE.from}/notes.md, файл ${FILES.from}/a.png, код ${BRIDGE}/src/x.ts`;
  const mapped = toStage.map(JSON.stringify({ text }));
  const value = JSON.parse(mapped).text as string;
  assert.equal(value, `заметки в ${STORAGE.to}/notes.md, файл ${FILES.to}/a.png, код ${STAGE}/src/x.ts`);
  assert.ok(!value.includes(`${STAGE}/.bb-machines`), 'до 0.6.5 хранилище уезжало в папку проекта');
  assert.equal(JSON.parse(pathMapper(reversePairs(pairs)).map(mapped)).text, text);
  assert.equal(toStage.map('{"a":1}'), '{"a":1}', 'без путей — байт в байт');
  // Переведённый путь второй раз не переводится: хранилище ступени внутри папки моста.
  const nested = pathMapper([{ from: '/root/.bb/thread-storage/thr_1', to: '/home/u/.bb/thread-storage/thr_1' }, { from: '/home/u', to: '/root' }]);
  assert.equal(nested.map('/root/.bb/thread-storage/thr_1/x и /home/u/y'), '/home/u/.bb/thread-storage/thr_1/x и /root/y');
});

test('реле ACP: путь хранилища треда моста — в хранилище ступени, не в папку проекта', () => {
  const prompt = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: `BB_THREAD_STORAGE=${STORAGE.from}; проект ${BRIDGE}` }] } });
  const staged = JSON.parse(acpToStage(prompt, BRIDGE, STAGE, [null, STORAGE])).params.prompt[0].text as string;
  assert.equal(staged, `BB_THREAD_STORAGE=${STORAGE.to}; проект ${STAGE}`);
  const update = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { locations: [{ path: `${STORAGE.to}/n.md` }, { path: `${STAGE}/a.ts` }] } } });
  const back = JSON.parse(acpToBridge(update, BRIDGE, STAGE, [null, STORAGE])).params.update.locations.map((l: { path: string }) => l.path);
  assert.deepEqual(back, [`${STORAGE.from}/n.md`, `${BRIDGE}/a.ts`]);
});

test('реле Codex: хранилище треда и вложения раньше папки проекта', async () => {
  const stdin = new PassThrough();
  const toChild: string[] = [];
  const relay = startCodexRelay({
    stdin, toChild: l => { toChild.push(l); }, endChild: () => {}, toBridge: () => {},
    bridgeCwd: BRIDGE, stageCwd: STAGE, attachmentPaths: FILES, storagePaths: STORAGE,
    prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {},
  });
  stdin.write(`${JSON.stringify({ id: 1, method: 'thread/start', params: { cwd: BRIDGE, config: { env: { BB_THREAD_STORAGE: STORAGE.from } }, files: [`${FILES.from}/a.png`] } })}\n`);
  stdin.end();
  await relay.pump;
  const params = JSON.parse(toChild[0]!).params;
  assert.equal(params.cwd, STAGE);
  assert.equal(params.config.env.BB_THREAD_STORAGE, STORAGE.to);
  assert.deepEqual(params.files, [`${FILES.to}/a.png`], 'до 0.6.5 вложения не переводились: префикс папки съедал их путь');
});
