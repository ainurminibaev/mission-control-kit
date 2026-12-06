import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { applyPrep, beginPrep, prepNote } from '../bridge/prep-progress.ts';
import { createRouteService } from '../bridge/route-service.ts';
import { configSchema, modelRowSchema, profileSchema } from '../contract.ts';
import { ACCOUNTS, MAC, NOW, TRU, TRU_MAX, UA, UA_CODEX, config, exhausted, ok } from '../fixtures.ts';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_PAGE_SIZE, attachmentList, copyAttachments } from './attachments.ts';
import { syncHostContract } from './contract.ts';
import { FakeMutagen } from './fake-mutagen.ts';
import { syncHostHandlers } from './host-handlers.ts';
import { envModes, walk } from './host-ops.ts';
import { timingLines } from './lines.ts';
import { SYNC_NOTE } from './note-name.ts';
import { SyncOrchestrator, syncRpcStep, type ProjectSyncState, type SyncHostCall } from './orchestrator.ts';
import { writeProjectNote } from './project-note.ts';
import { diagnosedRpc } from './rpc-diagnostics.ts';
import { buildContext } from './service.ts';

const thread = { threadId: 'thr_1', projectId: 'proj_1' };
const turn = { ...thread, provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/app' };
const turnCwd = '/opt/bbfs/app';
const healthy = { ok: true as const, cwd: turnCwd, env: {}, timings: [], notices: [] };

function orchestrator(call: SyncHostCall) {
  let state: ProjectSyncState | undefined;
  return new SyncOrchestrator({
    call,
    store: { get: async () => structuredClone(state), set: async (_, next) => { state = structuredClone(next); } },
    context: async () => buildContext({ config: config(), projectId: thread.projectId, projectName: 'app', anchorSource: turn.cwd, ssh: new Map([[MAC, 'tru']]) }),
  });
}

test('A: хост-RPC замеряет само выполнение, карточка и итог показывают доставку отдельно', async () => {
  const fake = new FakeMutagen();
  const call: SyncHostCall = async (host, method, input) => {
    const out = await fake.call(host, method, input);
    if (method !== 'syncEnvModes') return out;
    await wait(25);
    return { ...out, hostMs: 5 };
  };
  let prep = beginPrep({ reason: 'start', from: null, to: { machine: 'Mac' }, stepId: 'mac' }, NOW);
  const sync = orchestrator(call);
  const result = await sync.prepareTurn(thread, { hostId: MAC }, event => {
    prep = applyPrep(prep, event, NOW + 100, label);
  });
  function label(host: string) { return host === TRU ? 'Tru' : 'Mac'; }
  assert.equal(result.ok, true, JSON.stringify(result));
  const env = result.timings.find(t => t.step === 'env-read')!;
  assert.equal(env.hostMs, 5);
  assert.ok(env.deliveryMs! >= 15);
  const slowEnoughToDisplay = { ...env, seconds: 0.5 };
  assert.match(timingLines([slowEnoughToDisplay], label)[0]!, /на машине .* с \/ доставка .* с/u);
  assert.match(prepNote(prep, NOW + 100).steps.find(t => t.label.startsWith('права .env'))!.label, /на машине .* с \/ доставка .* с/u);

  const handled = await syncHostHandlers.syncEnvModes({ root: '/nonexistent-bb-cascade-test', ignores: [] }, {} as never);
  assert.equal(typeof syncHostContract.syncEnvModes.output.parse(handled).hostMs, 'number');
});

test('B: полный отказ с ID в журнале, краткий тайм-аут в карточке, маршрут повторяет RPC', async () => {
  const fake = new FakeMutagen();
  const logs: string[] = [];
  const messages: string[] = [];
  const id = '12345678-1234-4abc-8def-1234567890ab';
  const failure = `host plugin call ${id} expired ${'x'.repeat(250)} подробности в конце`;
  let calls = 0;
  const call: SyncHostCall = (host, method, input) => {
    if (method !== 'syncEnvModes') return fake.call(host, method, input);
    return diagnosedRpc({
      hostId: host, method, step: syncRpcStep.getStore()!.step, signal: new AbortController().signal,
      log: text => logs.push(text),
      call: () => ++calls === 1 ? Promise.reject(new Error(failure)) : fake.call(host, method, input),
    });
  };
  const sync = orchestrator(call);
  const routes = createRouteService({
    loadConfig: async () => config(), accounts: () => ACCOUNTS,
    health: () => step => step === TRU_MAX ? exhausted(null) : ok,
    refreshLimits: async () => {}, observeLimit: () => {}, now: () => NOW, sleep: async () => {},
    threadInfo: async () => ({ ...thread, hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async () => undefined, save: async () => {},
    sync: {
      prepareTurn: (t, s, progress) => sync.prepareTurn(t, s, event => {
        if (event.kind === 'step' && event.state === 'failed') messages.push(event.detail!);
        progress?.(event);
      }),
      finishTurn: async () => healthy,
    },
  });
  const result = await routes.routeTurn(turn);
  assert.equal(result.action === 'run' && result.hostId, MAC, JSON.stringify(result));
  assert.equal(calls, 2);
  assert.match(logs[0]!, /step=env-read host=host_tru method=syncEnvModes/u);
  assert.ok(logs[0]!.includes(`callId=${id}`) && logs[0]!.endsWith(failure));
  assert.deepEqual(messages, ['машина не ответила за 1 с']);
});

test('C: проектные исключения, .env*, заметка для агента и идемпотентное добавление в .gitignore', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bb-cascade-note-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const conf = configSchema.parse({ ...config(), files: { projectSyncIgnores: { proj_1: ['.local'] } } });
  const ctx = (projectId: string) => buildContext({ config: conf, projectId, projectName: 'app', anchorSource: root, ssh: new Map() });
  await mkdir(join(root, '.local'));
  await mkdir(join(root, 'pkg', '.local'), { recursive: true });
  await writeFile(join(root, '.local', 'updates'), 'skip');
  await writeFile(join(root, 'pkg', '.local', 'keep'), 'nested');
  await writeFile(join(root, '.env'), 'private');
  await writeFile(join(root, 'pkg', '.env.local'), 'private');
  const forProject = ctx('proj_1');
  assert.equal((await walk(root, forProject.ignores)).has('.local/updates'), false);
  assert.equal((await walk(root, forProject.ignores)).has('pkg/.local/keep'), true);
  assert.equal((await walk(root, ctx('proj_2').ignores)).has('.local/updates'), true);
  assert.deepEqual((await envModes(root, forProject.ignores)).files.map(file => file.path).sort(), ['.env', 'pkg/.env.local']);
  assert.ok(forProject.ignores.includes('node_modules'));
  assert.equal(configSchema.safeParse({ files: { projectSyncIgnores: { p: ['.env.local'] } } }).success, false);
  const data = { root, anchor: 'Tru', ignores: forProject.ignores };
  assert.equal((await writeProjectNote({ ...data, mode: 'lazy' })).changed, true);
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), `/${SYNC_NOTE}\n`);
  assert.equal((await writeProjectNote({ ...data, mode: 'lazy' })).changed, false);
  await writeFile(join(root, '.gitignore'), 'existing-ignore');
  assert.equal((await writeProjectNote({ ...data, mode: 'warm', anchor: 'UA' })).changed, true);
  const note = await readFile(join(root, SYNC_NOTE), 'utf8');
  assert.match(note, /Опора — UA.*Тёплый/u);
  assert.match(note, /\/\.local\//u);
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), `existing-ignore\n/${SYNC_NOTE}\n`);
  assert.equal((await walk(root, forProject.ignores)).has(SYNC_NOTE), false);
});

test('D: файл больше 32 МиБ передаётся частями и докачивается после обрыва', async t => {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'bb-cascade-attachments-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const suffix = 'thread-storage/thr_1/Attachments';
  const roots = { [TRU]: join(base, 'source', suffix), [MAC]: join(base, 'executor', suffix) };
  const absolute = roots[TRU];
  for (const root of Object.values(roots)) await mkdir(join(root, 'nested'), { recursive: true });
  await writeFile(join(roots[TRU], 'nested', 'image.png'), Buffer.from([0, 1, 255]));
  await writeFile(join(roots[TRU], 'empty'), '');
  const size = 33 * 1024 * 1024 + 12;
  const source = join(roots[TRU], 'large.bin');
  const target = join(roots[MAC], 'large.bin');
  await writeFile(source, 'start');
  await truncate(source, size);
  const tail = await open(source, 'r+');
  try { await tail.write('end', size - 3); } finally { await tail.close(); }
  await symlink(source, join(roots[TRU], 'link'));
  await writeFile(join(roots[MAC], 'executor-only'), 'leave here');
  const writes: { path: string; offset: number }[] = [];
  const chunk = ATTACHMENT_CHUNK_BYTES / 2;
  let interrupt = true;
  const call: SyncHostCall = async (host, method, input) => {
    assert.equal((input as { root: string }).root, absolute);
    if (method === 'syncAttachmentWrite') {
      const part = syncHostContract.syncAttachmentWrite.input.parse(input);
      if (interrupt && part.file.path === 'large.bin' && part.offset === chunk * 3) throw new Error('connection interrupted');
      assert.ok(Buffer.byteLength(part.data, 'base64') <= chunk);
      writes.push({ path: part.file.path, offset: part.offset });
    }
    const rpc = syncHostContract[method];
    const payload = rpc.input.parse({ ...input, root: roots[host as keyof typeof roots] });
    return rpc.output.parse(await syncHostHandlers[method](payload as never, {} as never)) as never;
  };
  await assert.rejects(copyAttachments(call, TRU, MAC, absolute, chunk), /connection interrupted/u);
  await assert.rejects(stat(target), { code: 'ENOENT' });
  const before = writes.length;
  interrupt = false;
  assert.deepEqual(await copyAttachments(call, TRU, MAC, absolute, chunk), { bytes: size - chunk * 3 + 3, files: 2, skipped: 1 });
  assert.deepEqual(writes[before], { path: 'large.bin', offset: chunk * 3 });
  assert.equal((await stat(target)).size, size);
  const copied = await open(target, 'r');
  try {
    const edge = Buffer.alloc(8);
    await copied.read(edge, 0, 5, 0);
    await copied.read(edge, 5, 3, size - 3);
    assert.equal(edge.toString(), 'startend');
  } finally { await copied.close(); }
  assert.deepEqual(await readFile(join(roots[MAC], 'nested', 'image.png')), Buffer.from([0, 1, 255]));
  assert.equal((await stat(join(roots[MAC], 'empty'))).size, 0);
  assert.deepEqual(await copyAttachments(call, TRU, MAC, absolute), { bytes: 0, files: 0, skipped: 1 });
  const image = join(roots[TRU], 'nested', 'image.png');
  await writeFile(image, 'new');
  await utimes(image, new Date(), new Date(Date.now() + 2_000));
  await writeFile(join(roots[TRU], 'new.txt'), 'also new');
  assert.equal((await copyAttachments(call, TRU, MAC, absolute)).files, 2);
  assert.equal(await readFile(join(roots[MAC], 'nested', 'image.png'), 'utf8'), 'new');
  assert.equal(await readFile(join(roots[MAC], 'new.txt'), 'utf8'), 'also new');
  await rm(image);
  assert.equal((await copyAttachments(call, TRU, MAC, absolute)).files, 0);
  assert.equal(await readFile(join(roots[MAC], 'nested', 'image.png'), 'utf8'), 'new');
  assert.equal(await readFile(join(roots[MAC], 'executor-only'), 'utf8'), 'leave here');
});

test('D: все страницы вложений, включая большой список и вложенные пути', async t => {
  const tmp = await mkdtemp(join(await realpath(tmpdir()), 'bb-cascade-list-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = join(tmp, 'thread-storage/thr_1/Attachments');
  await mkdir(join(root, 'a'), { recursive: true });
  const all = ['a.txt', 'b', ...Array.from({ length: ATTACHMENT_PAGE_SIZE * 4 + 1 }, (_, i) => `a/${String(i).padStart(4, '0')}`)];
  for (const name of all) await writeFile(join(root, name), '');
  const seen: string[] = [];
  let after: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof attachmentList>> = await attachmentList(root, after);
    seen.push(...page.files.map(f => f.path));
    after = page.next;
  } while (after !== null);
  assert.deepEqual(seen, all.sort());
});

test('D и E: маршрут и закреплённый Codex копируют вложения; worktree выбирает следующую ступень опоры', async () => {
  const c = config();
  const ua = c.steps.find(s => s.id === UA_CODEX)!;
  c.models.unshift(modelRowSchema.parse({ key: 'codex-first', displayName: 'GPT-6.2 Sol', providerId: 'codex' }));
  c.policies.modelPriority.unshift('codex-first');
  c.steps = [{ ...ua, enabled: true, confirm: false }, ...c.steps.filter(s => s.id !== ua.id)];
  c.profiles.push(profileSchema.parse({ id: 'worktree-test', name: 'Worktree test' }));
  const requested = { ...turn, requestedModel: 'worktree-test' };
  const copies: string[][] = [];
  const prepared: (string | null | undefined)[] = [];
  const localNotes: (string | null | undefined)[] = [];
  const worktree = '/bb/worktrees/thr_1-1/app';
  let home = TRU;
  let realPath: string | null = null;
  let foundOnAnchor = true;
  const make = () => createRouteService({
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => () => ok,
    refreshLimits: async () => {}, observeLimit: () => {}, now: () => NOW,
    threadInfo: async () => ({ ...thread, hostId: home, parentThreadId: null, providerId: 'subscriptions-cascade', workspacePath: realPath }),
    load: async () => undefined, save: async () => {},
    sync: {
      prepareTurn: async t => { prepared.push(t.workspace); return { ...healthy, cwd: t.workspace ?? turnCwd }; },
      finishTurn: async () => healthy,
      refreshProjectNote: async t => { localNotes.push(t.workspace); return null; },
      worktreeOnAnchor: async (path, anchor) => foundOnAnchor && path === worktree && anchor === TRU,
      copyThreadAttachments: async (...args) => { copies.push(args); return { files: 1, bytes: 33 * 1024 * 1024, ms: 1_500, warning: null }; },
    },
  });
  const route = make();
  const pinned = await route.syncTurn({ ...thread, stepId: UA_CODEX, hostId: UA, phase: 'prepare' });
  assert.ok(pinned.ok);
  assert.ok(pinned.notes.some(note => note.kind === 'attachments' && note.label === 'Вложения · 33 МиБ' && note.ms === 1500));
  assert.deepEqual(copies, [[thread.threadId, TRU, UA]]);
  const ordinary = await route.routeTurn({ ...requested, provider: 'codex' });
  assert.equal(ordinary.action === 'run' && ordinary.hostId, UA, JSON.stringify(ordinary));
  assert.ok(ordinary.notes.some(note => note.kind === 'attachments' && note.label === 'Вложения · 33 МиБ'));
  assert.deepEqual(copies[1], [thread.threadId, TRU, UA], 'ordinary route copies as well');
  const nativeStartup = await make().routeTurn({ ...requested, provider: 'codex', deferAttachments: true });
  assert.equal(nativeStartup.action, 'run');
  assert.equal(copies.length, 2, 'app-server startup defers streaming to the actual turn');
  realPath = worktree;
  const local = await make().routeTurn({ ...requested, cwd: worktree });
  assert.equal(local.action === 'run' && local.stepId, TRU_MAX, JSON.stringify(local));
  assert.deepEqual(localNotes, [worktree]);
  assert.equal((await make().syncTurn({ ...thread, stepId: UA_CODEX, hostId: UA, phase: 'prepare' })).retryAs, 'limit');
  home = UA;
  const remoteBridge = await make().routeTurn({ ...requested, cwd: worktree });
  assert.equal(remoteBridge.action === 'run' && remoteBridge.hostId, TRU, JSON.stringify(remoteBridge));
  assert.deepEqual(prepared.at(-1), worktree, 'anchor uses the verified worktree, not the project checkout');
  assert.deepEqual(copies.at(-1), [thread.threadId, UA, TRU]);
  foundOnAnchor = false;
  // 0.6.8: worktree только на машине моста (UA) — ход идёт на ступень этой машины, а не отказ.
  const missing = await make().routeTurn({ ...requested, cwd: worktree });
  assert.ok(missing.notes.some(n => n.kind === 'switch' && n.stepId === UA_CODEX), JSON.stringify(missing));
  assert.deepEqual(prepared, [turn.cwd, turn.cwd, worktree], 'missing worktree never prepares the shared checkout');
  const allSteps = c.steps;
  c.steps = c.steps.map(s => s.id === UA_CODEX ? { ...s, enabled: false } : s);
  const own = await make().routeTurn({ ...requested, cwd: worktree });
  assert.ok(own.action === 'run' && own.hostId === UA && own.cwd === null, JSON.stringify(own));
  assert.equal(prepared.length, 3, 'ступень на машине моста идёт в папке треда — без подготовки реле');
  const ownCodex = await make().syncTurn({ ...thread, stepId: UA_CODEX, hostId: UA, phase: 'prepare' });
  assert.ok(ownCodex.ok && ownCodex.cwd === null, JSON.stringify(ownCodex));
  assert.equal(prepared.length, 3);
  c.steps = c.steps.map(s => s.hostId === UA ? { ...s, enabled: false } : s);
  const refused = await make().routeTurn({ ...requested, cwd: worktree });
  assert.equal(refused.action, 'refuse');
  assert.match(refused.action === 'refuse' ? refused.message : '', /отдельной папке \(worktree\) на UA/u);
  c.steps = allSteps;
  foundOnAnchor = true;
  c.steps = c.steps.filter(s => s.hostId !== TRU);
  assert.equal((await make().routeTurn({ ...requested, cwd: worktree })).action, 'refuse');
});
