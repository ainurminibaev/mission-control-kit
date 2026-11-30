// 0.4.16 (2): исполнитель под другим пользователем BB — исходный путь хранилища треда
// (/root/.bb-machines/… на машине треда) там недосягаем. Вложения кладутся в хранилище
// треда самого исполнителя, пути во вводе CLI ступени переписываются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, utimes, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ACCOUNTS, MAC_GW, TRU, TRU_MAX, config as baseConfig, exhausted, ok } from './fixtures.ts';
import type { CascadeConfig } from './contract.ts';
import { createRouteService, type RouteDeps, type SyncOutcome } from './bridge/route-service.ts';
import { attachmentList, attachmentOffsets, attachmentRead, attachmentWrite, copyAttachments, resolveAttachmentRoot } from './sync/attachments.ts';
import type { SyncHostCall } from './sync/orchestrator.ts';
import type { AttachmentCopyReport } from './sync/attachments.ts';
import { attachmentRewriter, rewriteLines } from './launcher/main.ts';
import { startCodexRelay } from './launcher/codex-relay.ts';

const notRoot = typeof process.getuid === 'function' && process.getuid() !== 0;

/** Хост-RPC вложений как на машинах: источник и цель — одна файловая система теста. */
const hostCall: SyncHostCall = async (_host, method, input) => {
  const i = input as never as { root: string; after: string | null; files: never; file: never; offset: number; length: number; data: string };
  if (method === 'syncAttachmentList') return attachmentList(i.root, i.after) as never;
  if (method === 'syncAttachmentOffsets') return attachmentOffsets(i.root, i.files) as never;
  if (method === 'syncAttachmentRead') return attachmentRead(i.root, i.file, i.offset, i.length) as never;
  if (method === 'syncAttachmentWrite') return attachmentWrite(i.root, i.file, i.offset, i.data) as never;
  throw new Error(`не ожидался ${method}`);
};

test('0.4.16 (2): исходный путь недосягаем — вложения ложатся в хранилище треда исполнителя', { skip: !notRoot && 'под root права не проверить' }, async () => {
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'cascade-att16-')));
  // Машина треда: хранилище под закрытой папкой (как /root у BB исполнителя под другим пользователем).
  const locked = join(base, 'root');
  const root = join(locked, '.bb-machines', 'srv', 'thread-storage', 'thr_abc', 'Attachments');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'image-1.png'), 'PNG-данные');
  await utimes(join(root, 'image-1.png'), new Date(), new Date(1_700_000_000_000));
  const own = join(base, 'home', 'bb', '.bb-machines', 'srv', 'thread-storage', 'thr_abc', 'Attachments');
  // Список читает «источник» до закрытия папки; цель видит закрытую папку.
  const list = await attachmentList(root, null);
  const reads = new Map<string, string>();
  for (const file of list.files) reads.set(file.path, (await attachmentRead(root, file, 0, file.size)).data!);
  await chmod(locked, 0o000);
  try {
    const call: SyncHostCall = async (host, method, input) => {
      const i = input as { root: string; file?: { path: string } };
      if (host === 'tru' && method === 'syncAttachmentList') return list as never;
      if (host === 'tru' && method === 'syncAttachmentRead') return { data: reads.get(i.file!.path) ?? null } as never;
      return hostCall(host, method, input);
    };
    const resolved = await resolveAttachmentRoot(call, 'itab', root, async () => own);
    assert.deepEqual(resolved, { root: own, unreachable: null });
    const copied = await copyAttachments(call, 'tru', 'itab', root, undefined, resolved.root);
    assert.equal(copied.files, 1);
    assert.equal(copied.unreachable, undefined, 'больше нет «агент не увидит»');
    assert.equal(await readFile(join(own, 'image-1.png'), 'utf8'), 'PNG-данные');
    // Своё хранилище тоже недоступно — как в 0.4.15: перенос пропускается с причиной.
    const nowhere = await resolveAttachmentRoot(call, 'itab', root, async () => join(locked, 'x', 'thread-storage', 'thr_abc', 'Attachments'));
    assert.equal(nowhere.root, root);
    assert.match(nowhere.unreachable ?? '', /EACCES/u);
  } finally { await chmod(locked, 0o700); }
});

test('0.4.16 (2): исходный путь досягаем — он и остаётся, своё хранилище не спрашивается', async () => {
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'cascade-att16-')));
  const root = join(base, 'thread-storage', 'thr_abc', 'Attachments');
  let asked = false;
  const resolved = await resolveAttachmentRoot(hostCall, 'itab', root, async () => { asked = true; return null; });
  assert.deepEqual(resolved, { root, unreachable: null });
  assert.equal(asked, false);
});

const FROM = '/root/.bb-machines/srv/thread-storage/thr_abc/Attachments';
const TO = '/home/bb/.bb-machines/srv/thread-storage/thr_abc/Attachments';

test('0.4.16 (2): ссылка на вложение во вводе Claude переписана, чужие пути — нет', () => {
  const rewrite = attachmentRewriter({ from: FROM, to: TO });
  const line = JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: `[Attached image. It is on disk at ${FROM}/image-1.png — use the Read tool]` }, { type: 'text', text: '/root/.bb-machines/srv/thread-storage/thr_other/Attachments/x.png и /srv/projects/p' }] } });
  const out = JSON.parse(rewrite(line)) as { message: { content: { text: string }[] } };
  assert.equal(out.message.content[0]!.text, `[Attached image. It is on disk at ${TO}/image-1.png — use the Read tool]`);
  assert.equal(out.message.content[1]!.text, '/root/.bb-machines/srv/thread-storage/thr_other/Attachments/x.png и /srv/projects/p');
  assert.equal(attachmentRewriter(null)(line), line);
  assert.equal(rewrite('не JSON'), 'не JSON');
});

test('0.4.16 (2): поток ввода одиночного хода — путь в строке, разрезанной на куски, переписан', async () => {
  const source = new PassThrough();
  const out = rewriteLines(source, attachmentRewriter({ from: FROM, to: TO }));
  const parts: string[] = [];
  out.on('data', d => parts.push(String(d)));
  const done = new Promise(resolve => out.on('end', resolve));
  const line = `${JSON.stringify({ type: 'user', text: `${FROM}/a.png` })}\n`;
  source.write(line.slice(0, 25));
  source.write(line.slice(25));
  source.end('{"tail":1}');
  await done;
  assert.equal(parts.join(''), `${JSON.stringify({ type: 'user', text: `${TO}/a.png` })}\n{"tail":1}`);
});

test('0.4.16 (2): реле Codex переводит пути вложений туда и обратно', async () => {
  const stdin = new PassThrough();
  const toChild: string[] = [];
  const toBridge: string[] = [];
  const relay = startCodexRelay({
    stdin, toChild: line => toChild.push(line), endChild: () => {}, toBridge: line => toBridge.push(line),
    bridgeCwd: '/srv/projects/p', stageCwd: '/opt/bbfs/p', attachmentPaths: { from: FROM, to: TO },
    prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log: () => {},
  });
  stdin.end(`${JSON.stringify({ id: 1, method: 'turn/start', params: { input: [{ type: 'localImage', path: `${FROM}/a.png` }], cwd: '/srv/projects/p' } })}\n`);
  await relay.pump;
  const sent = JSON.parse(toChild[0]!) as { params: { input: { path: string }[]; cwd: string } };
  assert.equal(sent.params.input[0]!.path, `${TO}/a.png`);
  assert.equal(sent.params.cwd, '/opt/bbfs/p');
  relay.onChildLine(JSON.stringify({ method: 'item/completed', params: { path: `${TO}/a.png` } }));
  assert.equal((JSON.parse(toBridge[0]!) as { params: { path: string } }).params.path, `${FROM}/a.png`);
});

// ---- Маршрут: пути для запускателя и строка о переносе ----

function cfg(): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' } };
}
const okAt = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [{ step: 'flush', hostId, from: TRU, to: hostId, seconds: 1, ok: true }], notices: [] });

function service(report: (n: number) => AttachmentCopyReport | null, extra: Partial<RouteDeps['sync']> = {}) {
  const saved = new Map<string, unknown>();
  let n = 0;
  return createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS,
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => saved.get(id) as never, save: async (id, s) => { saved.set(id, s); },
    sync: { prepareTurn: async (_t, s) => okAt(s.hostId), finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }), copyThreadAttachments: async () => report(n++), ...extra },
    now: () => Date.parse('2026-11-30T12:00:00Z'), sleep: async () => {},
  });
}
const turn = (deferAttachments = false) => ({ threadId: 'thr_abc', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/proj', deferAttachments });
const relocated = (first: boolean): AttachmentCopyReport => ({ bytes: 10, files: first ? 1 : 0, ms: 5, warning: null, relocated: { from: FROM, to: TO }, relocatedFirst: first });

test('0.4.16 (2): ход на исполнителе — пути вложений в маршруте; строка «переложены» только при первом переносе', async () => {
  const svc = service(n => relocated(n === 0));
  const first = await svc.routeTurn(turn());
  assert.equal(first.action === 'run' && first.stepId, MAC_GW);
  assert.ok(first.action === 'run');
  assert.deepEqual(first.attachmentPaths, { from: FROM, to: TO });
  const line = (r: typeof first) => r.action === 'run' ? r.notes.filter(n => n.kind === 'notice' && /Вложения переложены/u.test(n.message)) : [];
  assert.equal(line(first).length, 1);
  assert.ok((line(first)[0] as { message: string }).message.startsWith(`Вложения переложены в ${TO} на Mac`));
  assert.ok(!first.notes.some(n => n.kind === 'notice' && /агент не увидит/u.test(n.message)));
  const second = await svc.routeTurn(turn());
  assert.ok(second.action === 'run');
  assert.deepEqual(second.attachmentPaths, { from: FROM, to: TO }, 'пути переводятся на каждом ходе');
  assert.equal(line(second).length, 0, 'строка — не на каждом ходе');
});

test('0.4.16 (2): Codex (перенос на ходе) — пути из attachmentPaths; исходный путь досягаем — без перевода', async () => {
  const codex = service(() => null, { attachmentPaths: async () => ({ from: FROM, to: TO }) });
  const out = await codex.routeTurn(turn(true));
  assert.ok(out.action === 'run');
  assert.deepEqual(out.attachmentPaths, { from: FROM, to: TO });
  const plain = service(() => ({ bytes: 0, files: 0, ms: 1, warning: null }));
  const run = await plain.routeTurn(turn());
  assert.ok(run.action === 'run' && !run.attachmentPaths);
});
