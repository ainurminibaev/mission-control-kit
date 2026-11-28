// 0.4.2, блокер безопасности: проект с папкой `/root` на опоре начал синхронизироваться на
// iTAB (bind mount /opt/bbfs/root, сессии Mutagen, обход 1,5 млн файлов). Теперь домашний
// каталог, корень, системный путь, каталог ключей и слишком большая папка не монтируются и
// не синхронизируются; teardown снимает bind mount; подготовка ограничена по времени.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeMutagen } from './fake-mutagen.ts';
import { homeMarker, inspectProjectFolder, removeBindMount, riskyProjectPath } from './host-ops.ts';
import { FOLDER_RULES, SyncOrchestrator, type ProjectSyncState, type SyncProjectContext } from './orchestrator.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from '../bridge/route-service.ts';
import { ACCOUNTS, NOW, TRU, TRU_MAX, MAC_GW, config, exhausted, ok, thread } from '../fixtures.ts';

const T = { threadId: 'thr_a', projectId: 'proj_1' };

test('опасные пути: корень, системные, домашние каталоги и $HOME; обычная папка проекта — можно', () => {
  for (const p of ['/', '/root', '/root/', '/home', '/home/alice', '/Users/example', '/etc', '/usr', '/opt', '/srv', '/opt/bbfs']) assert.ok(riskyProjectPath(p), p);
  assert.equal(riskyProjectPath('/root'), 'домашний каталог');
  assert.ok(riskyProjectPath('/data/me', '/data/me'), '$HOME');
  for (const p of ['/srv/projects/app', '/root/projects/app', '/home/alice/code/app', '/Users/example/dev/app']) assert.equal(riskyProjectPath(p, '/home/alice'), null, p);
});

test('проверка папки: маркеры домашнего каталога на верхнем уровне и предел размера', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'guard-'));
  try {
    await mkdir(join(dir, 'src'));
    for (let i = 0; i < 5; i++) await writeFile(join(dir, 'src', `f${i}.ts`), 'x'.repeat(100));
    await mkdir(join(dir, 'node_modules'));
    for (let i = 0; i < 20; i++) await writeFile(join(dir, 'node_modules', `m${i}.js`), 'x');
    const okRes = await inspectProjectFolder(dir, ['node_modules'], { maxFiles: 10, maxBytes: 1e9 });
    assert.deepEqual([okRes.ok, okRes.files], [true, 5], 'исключённое не считается');
    const big = await inspectProjectFolder(dir, [], { maxFiles: 10, maxBytes: 1e9 });
    assert.equal(big.ok, false);
    assert.match(big.reason!, /больше предела синхронизации/u);
    // 0.4.3: проектные .claude/.codex/.bb/.secrets — не признак домашнего каталога.
    for (const d of ['.claude', '.codex', '.bb', '.secrets', '.playwright-cli']) await mkdir(join(dir, d));
    await writeFile(join(dir, '.claude', '.cc-writes'), '');
    await writeFile(join(dir, '.gitignore'), 'node_modules\n');
    const project = await inspectProjectFolder(dir, ['node_modules'], { maxFiles: 50, maxBytes: 1e9 });
    assert.equal(project.ok, true, project.reason ?? '');
    await mkdir(join(dir, '.ssh'));
    const home = await inspectProjectFolder(dir, ['node_modules'], { maxFiles: 50, maxBytes: 1e9 });
    assert.equal(home.ok, false);
    assert.match(home.reason!, /домашний каталог: на верхнем уровне есть \.ssh$/u, 'причина — точный признак');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

function orchestrator(inspection: { ok: boolean; reason: string | null }) {
  const fake = new FakeMutagen();
  fake.inspection = { ...fake.inspection, ...inspection };
  const states = new Map<string, ProjectSyncState>();
  const ctx: SyncProjectContext = {
    projectId: 'proj_1', slug: 'root', anchorRealPath: '/root',
    anchor: { hostId: 'host_tru', label: 'Tru', sharedPath: '/opt/bbfs', platform: 'linux' },
    executors: [{ hostId: 'host_itab', label: 'iTAB BI', sharedPath: '/opt/bbfs', platform: 'linux' }],
    mode: 'lazy', ignores: [], anchorSsh: () => 'tru',
  };
  const sync = new SyncOrchestrator({ call: fake.call, context: async () => ctx, store: { get: async id => structuredClone(states.get(id)), set: async (id, s) => { states.set(id, structuredClone(s)); } }, now: () => 1_000_000 });
  return { fake, sync, states };
}

test('папка — домашний каталог: на исполнителе отказ unsafe до любого mount и сессий; на опоре — реальная папка без mount', async () => {
  const o = orchestrator({ ok: false, reason: 'папка проекта /root — домашний каталог' });
  const away = await o.sync.prepareTurn(T, { hostId: 'host_itab' });
  assert.ok(!away.ok && away.reason === 'unsafe', JSON.stringify(away));
  assert.match(!away.ok ? away.message : '', /домашний каталог: на другие машины не синхронизируется/u);
  assert.deepEqual(o.fake.log, [], 'ни bind mount, ни Mutagen');
  const home = await o.sync.prepareTurn(T, { hostId: 'host_tru' });
  assert.ok(home.ok && home.cwd === '/root', JSON.stringify(home));
  assert.deepEqual(o.fake.log, [], 'на опоре тоже без bind mount');
  assert.equal(o.fake.inspectCalls, 1, 'проверка кэшируется на сутки');
});

test('маршрут: отказ unsafe уводит ход на ступени опоры со строкой в ленте', async () => {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_1', { engine: thread(), profileId: 'auto', lastRun: null, pendingFlushHostId: null });
  const calls: string[] = [];
  const d: RouteDeps = {
    loadConfig: async () => config(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, now: () => NOW,
    sync: {
      prepareTurn: async (_t, step) => {
        calls.push(step.hostId);
        return step.hostId === TRU ? { ok: true, cwd: '/root', env: {}, timings: [], notices: [] }
          : { ok: false, reason: 'unsafe', message: 'папка проекта /root — домашний каталог: на другие машины не синхронизируется', conflicts: [], timings: [], notices: [] };
      },
      finishTurn: async () => ({ ok: true, cwd: '', env: {}, timings: [], notices: [] }),
    },
  };
  // Tru исчерпан — каскад сначала выберет Mac, получит unsafe и уйдёт на опору.
  const health = { [TRU_MAX]: exhausted(NOW + 86_400_000) };
  const routes = createRouteService({ ...d, health: () => id => (health as Record<string, ReturnType<typeof ok extends infer X ? () => X : never>>)[id] ?? ok });
  const r = await routes.routeTurn({ threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code', requestedModel: 'auto', cwd: '/srv/p', turnKey: 'k' });
  assert.equal(calls[0], 'host_mac');
  assert.ok(r.action === 'refuse' || (r.action === 'run' && r.hostId === TRU), JSON.stringify(r));
  const notes = r.notes.map(n => ('message' in n ? n.message : '')).join(' | ');
  assert.match(notes, /домашний каталог: на другие машины не синхронизируется — ход только на Tru/u);
  assert.ok(!calls.slice(1).some(h => h !== TRU), 'других машин не пробует');
  assert.ok(MAC_GW);
});

test('teardown: bind mount снимается и когда снять сессии на машине не вышло', async () => {
  const o = orchestrator({ ok: true, reason: null });
  o.fake.failCommand = 'terminate';
  const r = await o.sync.teardown('proj_1', { removeMount: true });
  assert.ok(!r.ok && /bind mount снят/u.test(r.message), JSON.stringify(r));
  assert.ok(o.fake.log.includes('host_tru: syncRemoveBindMount'));
});

test('removeBindMount: занятая точка — повтор и ленивое снятие; не снялась — ошибка, а не тихий успех', async () => {
  let mounted = 2;
  const args: string[][] = [];
  const res = await removeBindMount('/opt/bbfs/x-test-nonexistent', {
    mountinfo: async () => (mounted > 0 ? '36 25 0:32 / /opt/bbfs/x-test-nonexistent rw - ext4 /dev/sda rw\n' : ''),
    umount: async a => { args.push(a); if (a[0] === '-l') mounted = 0; return { exitCode: a[0] === '-l' ? 0 : 1, stdout: '', stderr: 'target is busy' }; },
  });
  assert.equal(res.unmounted, true);
  assert.deepEqual(args.map(a => a.join(' ')), ['/opt/bbfs/x-test-nonexistent', '/opt/bbfs/x-test-nonexistent', '-l /opt/bbfs/x-test-nonexistent']);
  await assert.rejects(removeBindMount('/opt/bbfs/x-test-nonexistent', {
    mountinfo: async () => '36 25 0:32 / /opt/bbfs/x-test-nonexistent rw - ext4 /dev/sda rw\n',
    umount: async () => ({ exitCode: 1, stdout: '', stderr: 'busy' }),
  }), /umount/u);
});

test('подготовка, которая висит дольше предела, — отказ с причиной и шагом', async () => {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_1', { engine: thread(), profileId: `pin:${MAC_GW}`, lastRun: null, pendingFlushHostId: null });
  const d: RouteDeps = {
    loadConfig: async () => config(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, now: () => Date.now(), prepDeadlineMs: 300,
    sync: {
      prepareTurn: async (_t, _s, progress) => { progress?.({ kind: 'step', step: 'env-read', hostId: TRU, state: 'running', ms: 0 }); return new Promise(() => undefined); },
      finishTurn: async () => ({ ok: true, cwd: '', env: {}, timings: [], notices: [] }),
    },
  };
  const t0 = Date.now();
  const r = await createRouteService(d).routeTurn({ threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code', requestedModel: `pin:${MAC_GW}`, cwd: '/srv/p', turnKey: 'k' });
  assert.ok(Date.now() - t0 < 3_000);
  assert.ok(r.action === 'refuse' && /дольше 0 мин \(шаг: env-read\)/u.test(r.message), JSON.stringify(r));
});

test('0.4.3: признаки домашнего каталога — .ssh/.bb-machines сразу, файлы профиля — только сочетанием', () => {
  assert.equal(homeMarker(['.claude', '.codex', '.bb', '.secrets', '.gitignore', '.playwright-cli', 'src']), null, 'живая папка vseappki_copy');
  assert.match(homeMarker(['.bb-machines', 'src'])!, /\.bb-machines/u);
  assert.equal(homeMarker(['.profile', 'src']), null, 'один файл профиля — не признак');
  assert.match(homeMarker(['.bash_history', '.claude.json'])!, /\.claude\.json, \.bash_history/u);
  assert.match(homeMarker(['.cache', '.local', '.profile'])!, /\.profile, \.cache \+ \.local/u);
});

test('0.4.3: вердикт прежних правил (без rules) не действует — папка перепроверяется', async () => {
  const o = orchestrator({ ok: true, reason: null });
  o.states.set('proj_1', { version: 1, writer: null, anchorTurns: {}, inspected: { root: '/root', at: 1_000_000, ok: false, reason: 'в папке проекта /root есть .claude — похоже на домашний каталог' } });
  await o.sync.prepareTurn(T, { hostId: 'host_itab' });
  assert.equal(o.fake.inspectCalls, 1, 'старый вердикт пересчитан');
  assert.equal(o.states.get('proj_1')!.inspected!.rules, FOLDER_RULES);
});

test('0.4.6 Д14: worktree BB треда другого проекта — единица не заводится; свой, тот же проект, неизвестный владелец — можно', async () => {
  const { foreignWorkspaceOwner } = await import('./service.ts');
  const W = '/root/.bb/worktrees/thr_owner1-1/vseappki_copy';
  const projectOf = async (id: string) => ({ thr_owner1: 'proj_vse' } as Record<string, string>)[id] ?? null;
  assert.equal(await foreignWorkspaceOwner(W, 'thr_sc', 'proj_test', projectOf), 'thr_owner1');
  assert.equal(await foreignWorkspaceOwner(W, 'thr_child', 'proj_vse', projectOf), null, 'подтред в окружении родителя');
  assert.equal(await foreignWorkspaceOwner(W, 'thr_owner1', 'proj_test', projectOf), null, 'свой worktree');
  assert.equal(await foreignWorkspaceOwner('/srv/projects/x-iso', 'thr_sc', 'proj_test', projectOf), null, 'владелец по пути неизвестен');
  assert.equal(await foreignWorkspaceOwner(W, 'thr_sc', 'proj_test', async () => { throw new Error('нет связи'); }), null);
});

test('0.4.6 Д13: статус единицы после конфликта и со старыми записями проходит схему ответа syncStatus', async () => {
  const { statusWire, syncRpcContract } = await import('./service.ts');
  const output = syncRpcContract.syncStatus.output;
  const cases = [
    { mode: 'lazy', writer: { hostId: 'host_ua', threads: { thr_z: 5 } }, anchorTurns: {} },
    { mode: 'lazy', writer: { hostId: 'host_ua', threadId: 'thr_z', since: Number.NaN, threads: { thr_z: 1 }, root: '/opt/bbfs/x', pendingFlush: true }, anchorTurns: { thr_a: 1 } },
    { mode: 'нечто', writer: null },
    { mode: 'warm', writer: { hostId: 'host_ua', threadId: 'thr_z', since: 3 }, anchorTurns: undefined },
  ];
  for (const c of cases) assert.equal(output.safeParse(statusWire(c)).success, true, JSON.stringify(c));
  assert.deepEqual(statusWire(cases[0]!).writer, { hostId: 'host_ua', threadId: 'thr_z', since: 0 });
});
