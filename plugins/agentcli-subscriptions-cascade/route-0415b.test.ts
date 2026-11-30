// 0.4.15 (дополнение): строки ленты закрываются в том же ходе, где открыты;
// недосягаемый путь вложений на исполнителе — «пропуск со строкой», не EACCES.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createTimelineFeed } from './bridge/feed.ts';
import type { RouteNote } from './bridge/route-contract.ts';
import { createCascadeBridge, type FeedRenderer } from './bridge/wrapper.ts';
import { attachmentList, attachmentOffsets, attachmentRootProblem, copyAttachments } from './sync/attachments.ts';
import type { SyncHostCall } from './sync/orchestrator.ts';

type Delta = { kind: string; key?: { providerItemId: string }; providerTurnId?: string; item?: { payload?: { type?: string } } };
const STAGE = { machine: 'Tru', provider: 'Codex', account: 'Codex' };

/** Для каждого id строки: в каких ходах её открыли, обновили и закрыли. */
function scopes(deltas: Delta[]): Map<string, Set<string | undefined>> {
  const map = new Map<string, Set<string | undefined>>();
  for (const d of deltas) {
    if (!d.key || !d.kind.startsWith('item.')) continue;
    const set = map.get(d.key.providerItemId) ?? new Set();
    set.add(d.providerTurnId);
    map.set(d.key.providerItemId, set);
  }
  return map;
}

test('0.4.15: ожидание сброса, отказ хода и автоповтор — открытие и закрытие строки в одном ходе', () => {
  const feed = createTimelineFeed({ now: () => 1_000 });
  const all: Delta[] = [];
  // Ход t4: ожидание сброса лимита, ход кончается отказом (turn.boundary).
  all.push(...feed.render('thr_1', [{ kind: 'wait', cause: 'reset', until: null, note: 'Жду сброса лимита', stepId: 's1' }], 't4') as Delta[]);
  const closing = feed.endTurn!('thr_1', 't4') as Delta[];
  assert.ok(closing.some(d => d.kind === 'item.close'), 'строка ожидания закрыта до конца хода');
  all.push(...closing);
  // Ход t5 (автоповтор): снова ожидание — новая строка, а не завершение старой.
  const next = feed.render('thr_1', [{ kind: 'wait', cause: 'reset', until: null, note: 'Жду сброса лимита', stepId: 's1' }], 't5') as Delta[];
  assert.ok(next.some(d => d.kind === 'item.open'));
  assert.ok(!next.some(d => d.kind === 'item.close'), 'старая строка уже закрыта в t4');
  all.push(...next, ...feed.render('thr_1', [{ kind: 'run', stage: STAGE, stepId: 's1' }], 't5') as Delta[]);
  for (const [id, turns] of scopes(all)) assert.equal(turns.size, 1, `строка ${id} в одном ходе: ${[...turns].join(',')}`);
  // Нечего закрывать — пусто.
  assert.deepEqual(feed.endTurn!('thr_1', 't5'), []);
  assert.deepEqual(feed.endTurn!('thr_нет', 't5'), []);
});

test('0.4.15: строка перехода с повторами связи (reconnecting) закрывается в своём ходе при обрыве', () => {
  const feed = createTimelineFeed({ now: () => 1_000 });
  const all: Delta[] = [];
  const prep = (attempt: number): RouteNote => ({
    kind: 'prep', reason: 'start', from: null, to: STAGE, stepId: 's1', steps: [], phase: 'связь', elapsedMs: 0,
    reconnect: { machine: 'iTAB BI', attempt, of: 3, startedAt: 1_000, nextAt: 11_000 },
  });
  all.push(...feed.render('thr_1', [prep(1)], 't1') as Delta[]);
  all.push(...feed.render('thr_1', [prep(2)], 't1') as Delta[]);
  all.push(...feed.endTurn!('thr_1', 't1') as Delta[]);
  all.push(...feed.render('thr_1', [prep(1)], 't2') as Delta[]);
  all.push(...feed.render('thr_1', [{ kind: 'run', stage: STAGE, stepId: 's1' }], 't2') as Delta[]);
  const map = scopes(all);
  assert.equal(map.size, 2, 'две строки перехода — по одной на ход');
  for (const turns of map.values()) assert.equal(turns.size, 1);
});

test('0.4.15: строка, открытая без ID хода (мост Claude), не получает ID при закрытии в другом ходе', () => {
  const feed = createTimelineFeed({ now: () => 1_000 });
  const opened = feed.render('thr_1', [{ kind: 'wait', cause: 'reset', until: null, stepId: 's1' }], undefined) as Delta[];
  const closed = feed.render('thr_1', [{ kind: 'run', stage: STAGE, stepId: 's1' }], 't9') as Delta[];
  const id = opened.find(d => d.kind === 'item.open')!.key!.providerItemId;
  const close = closed.find(d => d.kind === 'item.close' && d.key?.providerItemId === id)!;
  assert.equal(close.providerTurnId, undefined, 'закрытие — с тем же ходом, что открытие');
});

test('0.4.15: обёртка вставляет закрытие строк перед turn.boundary штатного моста', () => {
  const out: { method?: string; params?: { deltas?: Delta[] } }[] = [];
  const calls: string[] = [];
  const feed: FeedRenderer = {
    render: () => [],
    endTurn: (threadId, turnId) => { calls.push(`${threadId}:${turnId}`); return [{ kind: 'item.close', key: { providerItemId: 'cascade:w' } }]; },
  };
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/plugin-host-artifacts/agentcli-subscriptions-cascade/d/host.mjs').href,
    loadDeps: { cacheRoot: '/cache', hash: () => 'x', importModule: async () => { throw new Error('нет'); } },
    feed, server: { call: async () => { throw new Error('нет'); } },
    write: line => { out.push(JSON.parse(line)); },
    socketDir: realpathSync(tmpdir()),
  });
  bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr_1', deltas: [{ kind: 'provider.error', message: 'x' }, { kind: 'turn.boundary', status: 'failed' }] } })}\n`);
  bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr_1', deltas: [{ kind: 'item.open' }] } })}\n`);
  assert.deepEqual(out[0]!.params!.deltas!.map(d => d.kind), ['provider.error', 'item.close', 'turn.boundary']);
  assert.deepEqual(out[1]!.params!.deltas!.map(d => d.kind), ['item.open'], 'без конца хода — без закрытий');
  assert.deepEqual(calls, ['thr_1:undefined']);
});

// ---- Вложения: путь хранилища недосягаем на исполнителе ----

const notRoot = typeof process.getuid === 'function' && process.getuid() !== 0;

test('0.4.15: путь под закрытой папкой — причина вместо EACCES, перенос пропущен', { skip: !notRoot && 'под root права не проверить' }, async () => {
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'cascade-att-')));
  const locked = join(base, 'locked');
  await mkdir(locked, { mode: 0o700 });
  const root = join(locked, '.bb-machines', 'thread-storage', 'thr_abc', 'Attachments');
  await chmod(locked, 0o000);
  try {
    assert.match(await attachmentRootProblem(root) ?? '', /нет прав на .*locked \(EACCES\)/u);
    const answer = await attachmentOffsets(root, [{ path: 'a.png', size: 3, mtimeMs: 1 }]);
    assert.deepEqual(answer.offsets, [null]);
    assert.match(answer.unreachable ?? '', /EACCES/u);
    // На стороне-источнике закрытая папка — «пути нет», а не исключение.
    assert.deepEqual(await attachmentList(root, null), { files: [], skipped: 0, next: null });
  } finally { await chmod(locked, 0o700); }
});

test('0.4.15: copyAttachments не падает, когда исполнитель сообщает о недосягаемом пути', async () => {
  const methods: string[] = [];
  const call: SyncHostCall = async (_host, method) => {
    methods.push(method);
    if (method === 'syncAttachmentList') return { files: [{ path: 'a.png', size: 3, mtimeMs: 1 }], skipped: 0, next: null } as never;
    if (method === 'syncAttachmentOffsets') return { offsets: [null], unreachable: 'нет прав на /root (EACCES)' } as never;
    throw new Error(`не ожидался ${method}`);
  };
  const result = await copyAttachments(call, 'tru', 'itab', '/root/.bb-machines/x/thread-storage/thr_abc/Attachments');
  assert.deepEqual(result, { bytes: 0, files: 0, skipped: 0, unreachable: 'нет прав на /root (EACCES)' });
  assert.deepEqual(methods, ['syncAttachmentList', 'syncAttachmentOffsets'], 'чтения и записи нет');
});

test('0.4.15: доступный путь — проблем нет, папки создаются как раньше', async () => {
  const base = realpathSync(await mkdtemp(join(tmpdir(), 'cascade-att-')));
  const root = join(base, 'thread-storage', 'thr_abc', 'Attachments');
  assert.equal(await attachmentRootProblem(root), null);
  await writeFile(join(base, 'file'), 'x');
  assert.match(await attachmentRootProblem(join(base, 'file', 'thread-storage', 'thr_abc', 'Attachments')) ?? '', /не папка/u);
});
