// 0.4.6 (Д2, Д7, Д14): тред app-server Codex — по процессу, а не «последний отданный тред».
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { askBridgeThread } from '../launcher/main.ts';
import { CodexOwners, installChildRecorder, RECORDER_SLOT } from './codex-owner.ts';
import { createTimelineFeed } from './feed.ts';
import { createCascadeBridge } from './wrapper.ts';

/** Так штатный мост BB 0.50 берёт регистратор: globalSlot → getBridgeRecorder → recordChildIo. */
function nativeGetRecorder(holder: Record<PropertyKey, unknown>, recordDir: string | null, make: () => unknown): { recordChildIo(child: unknown, meta: unknown): void } | null {
  let slot = holder[RECORDER_SLOT] as { recorder: unknown; resolved: boolean } | undefined;
  if (slot === undefined) { slot = { recorder: null, resolved: false }; holder[RECORDER_SLOT] = slot; }
  if (!slot.resolved) { slot.resolved = true; if (recordDir) slot.recorder = make(); }
  return slot.recorder as never;
}

test('регистратор: процесс и тред от штатного моста; прежний регистратор BB работает как раньше', () => {
  const holder: Record<PropertyKey, unknown> = {};
  const seen: [number | undefined, string | null][] = [];
  assert.equal(installChildRecorder((child, threadId) => seen.push([child.pid, threadId]), holder), true);
  // Запись IO включена в BB: штатный мост создаёт свой регистратор — он получает вызовы через обёртку.
  const original: unknown[] = [];
  const rec = nativeGetRecorder(holder, '/rec', () => ({ recordChildIo: (c: unknown, m: unknown) => original.push([c, m]), record() {}, recordRuntimeLine() {}, close() {} }));
  rec!.recordChildIo({ pid: 101 }, { threadId: 'thr_A' });
  nativeGetRecorder(holder, '/rec', () => { throw new Error('второй раз не создаётся'); })!.recordChildIo({ pid: 102 }, { threadId: null });
  assert.deepEqual(seen, [[101, 'thr_A'], [102, null]]);
  assert.equal(original.length, 2, 'регистратор BB получил оба процесса');
  // Записи IO нет (обычный случай): обёртка всё равно вызывается, прежнего регистратора нет.
  const bare: Record<PropertyKey, unknown> = {};
  const got: string[] = [];
  installChildRecorder((_c, t) => got.push(String(t)), bare);
  nativeGetRecorder(bare, null, () => null)!.recordChildIo({ pid: 7 }, { threadId: 'thr_B' });
  assert.deepEqual(got, ['thr_B']);
  // Повторная установка (второй мост в процессе) — тот же слот, новый колбэк.
  const again: string[] = [];
  installChildRecorder((_c, t) => again.push(String(t)), bare);
  nativeGetRecorder(bare, null, () => null)!.recordChildIo({ pid: 8 }, { threadId: 'thr_C' });
  assert.deepEqual([got, again], [['thr_B'], ['thr_C']]);
});

test('Д2: два треда стартуют app-server одновременно — каждый процесс получает свой тред, не «последний»', () => {
  let now = 1_000;
  const owners = new CodexOwners(() => now);
  // Мост отдал мосту Codex команды P, затем C1 (как в прогоне: одно окружение, одна секунда).
  owners.noteThread('thr_P');
  owners.noteThread('thr_C1');
  // Штатный мост поднимает app-server P позже (после await), C1 — раньше: порядок не тот.
  owners.child(2002, 'thr_C1');
  owners.child(2001, 'thr_P');
  now += 500;
  assert.deepEqual(owners.resolve({ pid: 2001 }), { threadId: 'thr_P' });
  assert.deepEqual(owners.resolve({ pid: 2002 }), { threadId: 'thr_C1' });
  // Между мостом и запускателем был shell: процесс узнаётся по pid родителя.
  assert.deepEqual(owners.resolve({ pid: 9999, ppid: 2001 }), { threadId: 'thr_P' });
});

test('Д7: служебный app-server — только если штатный мост так его записал; неизвестный процесс — отказ, не штатный запуск', () => {
  const owners = new CodexOwners(() => 0);
  owners.noteThread('thr_G');
  owners.child(3001, null);
  assert.deepEqual(owners.resolve({ pid: 3001 }), { maintenance: true });
  const unknown = owners.resolve({ pid: 3002 });
  assert.ok('error' in unknown, JSON.stringify(unknown));
  assert.equal('maintenance' in unknown, false);
  assert.equal('threadId' in unknown, false, 'чужой (недавний) тред не отдаётся');
});

test('регистратор не работает (BB изменил мост): единственный недавний тред — его, несколько — отказ, никого — отказ', () => {
  let now = 0;
  const owners = new CodexOwners(() => now, 60_000);
  assert.ok('error' in owners.resolve({ pid: 1 }));
  owners.noteThread('thr_A');
  assert.deepEqual(owners.resolve({ pid: 1 }), { threadId: 'thr_A' });
  owners.noteThread('thr_B');
  assert.match(String((owners.resolve({ pid: 1 }) as { error: string }).error), /нескольких тредов/u);
  now += 120_000;
  assert.ok('error' in owners.resolve({ pid: 1 }), 'устаревшие записи не считаются');
});

test('Д2 сквозь сокет моста: запускатель спрашивает по pid — ответ по записи штатного моста, а не по последней команде', async t => {
  const probe = join(realpathSync(mkdtempSync(join(tmpdir(), 'cxo-'))), 's.sock');
  const canListen = await new Promise<boolean>(resolve => { const s = createServer(); s.on('error', () => resolve(false)); s.listen(probe, () => s.close(() => resolve(true))); });
  if (!canListen) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  const before = { claude: process.env.BB_CLAUDE_CODE_EXECUTABLE, codex: process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND };
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade', ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href, loadDeps: { cacheRoot: '/nowhere' },
    feed: createTimelineFeed({ now: () => 1_000 }), server: { call: async () => { throw new Error('нет сервера'); } },
    write: () => {}, socketDir: dataDir,
  });
  bridge.start!({ pluginId: 'agentcli-subscriptions-cascade', dataDir, tempDir: dataDir });
  try {
    const socket = readFileSync(process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND!, 'utf8').match(/CASCADE_FEED_SOCKET=\$\{CASCADE_FEED_SOCKET:-'([^']+)'\}/u)?.[1];
    assert.ok(socket);
    // 0.4.8: свой сокет мост отдаёт дочерним процессам через окружение.
    assert.equal(process.env.CASCADE_FEED_SOCKET, socket);
    // Штатный мост Codex сообщает процессы через общий регистратор BB.
    const slot = (globalThis as unknown as Record<PropertyKey, { recorder: { recordChildIo(c: unknown, m: unknown): void } }>)[RECORDER_SLOT];
    assert.ok(slot?.recorder, 'мост каскада поставил обёртку регистратора');
    slot.recorder.recordChildIo({ pid: 4101 }, { threadId: 'thr_SC' });
    slot.recorder.recordChildIo({ pid: 4102 }, { threadId: 'thr_foreign' });
    slot.recorder.recordChildIo({ pid: 4103 }, { threadId: null });
    const env = { CASCADE_FEED_SOCKET: socket };
    const ask = async (pid: number) => { const { serverUrl: _url, ...who } = await askBridgeThread({ env, pid, ppid: 1 }); return who; };
    assert.deepEqual(await ask(4101), { threadId: 'thr_SC' });
    assert.deepEqual(await ask(4102), { threadId: 'thr_foreign' });
    assert.deepEqual(await ask(4103), { maintenance: true });
    const unknown = await askBridgeThread({ env, pid: 4199, ppid: 1 });
    assert.ok('error' in unknown, `неизвестный процесс — отказ: ${JSON.stringify(unknown)}`);
  } finally {
    await bridge.close();
    if (before.claude === undefined) delete process.env.BB_CLAUDE_CODE_EXECUTABLE; else process.env.BB_CLAUDE_CODE_EXECUTABLE = before.claude;
    if (before.codex === undefined) delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND; else process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND = before.codex;
  }
});
