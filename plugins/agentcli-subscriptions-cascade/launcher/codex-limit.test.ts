// 0.4.6 (Д1, Д6, Д10): отказ хода Codex — в форме лимита Codex (автоповтор BB), а не код 75.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { codexLimitTurn, startCodexRelay } from './codex-relay.ts';
import { runLauncher } from './main.ts';

type Json = Record<string, unknown>;
const tick = () => new Promise(r => setTimeout(r, 15));
const collect = () => { const parts: Buffer[] = []; return { write(d: Buffer | string) { parts.push(Buffer.from(d)); }, text: () => Buffer.concat(parts).toString() }; };

/** Ход открыт и закрыт ошибкой usageLimitExceeded: штатный мост Codex отнесёт её к rate-limit. */
function assertLimitTurn(lines: string[], requestId: unknown, codexThread: string, message: RegExp): void {
  const parsed = lines.map(l => JSON.parse(l) as Json);
  const response = parsed.find(m => m.id === requestId)!;
  assert.ok(response, 'ответ на turn/start');
  assert.equal(response.error, undefined, 'не JSON-RPC ошибка (она — неповторяемая)');
  const turnId = ((response.result as Json).turn as Json).id;
  assert.equal(((response.result as Json).turn as Json).status, 'inProgress');
  const started = parsed.find(m => m.method === 'turn/started')!;
  assert.deepEqual([(started.params as Json).threadId, ((started.params as Json).turn as Json).id], [codexThread, turnId]);
  const error = parsed.find(m => m.method === 'error')!;
  assert.equal((error.params as Json).threadId, codexThread);
  assert.equal((error.params as Json).turnId, turnId);
  assert.equal((error.params as Json).willRetry, false);
  assert.equal(((error.params as Json).error as Json).codexErrorInfo, 'usageLimitExceeded');
  assert.match(String(((error.params as Json).error as Json).message), message);
  const completed = parsed.find(m => m.method === 'turn/completed')!;
  assert.deepEqual([((completed.params as Json).turn as Json).id, ((completed.params as Json).turn as Json).status], [turnId, 'failed']);
  const order = parsed.map(m => (m.method as string | undefined) ?? 'response');
  assert.deepEqual(order, ['response', 'turn/started', 'error', 'turn/completed']);
}

test('форма хода-лимита Codex: ответ, turn/started, error usageLimitExceeded, turn/completed failed', () => {
  assertLimitTurn(codexLimitTurn(7, 'cx-thread', 'Лимит исчерпан'), 7, 'cx-thread', /Лимит исчерпан/u);
});

test('Д6: ступень app-server исчерпана посреди жизни — следующий turn/start отказывает как лимит Codex, CLI его не получает', async () => {
  const stdin = new PassThrough();
  const toChild: string[] = [];
  const toBridge: string[] = [];
  let prepare: { ok: boolean; message: string; retryAs?: 'limit' | null } = { ok: true, message: '' };
  const relay = startCodexRelay({
    stdin, toChild: l => { toChild.push(l); }, endChild: () => {}, toBridge: l => { toBridge.push(l); },
    bridgeCwd: '/p', stageCwd: null, prepare: async () => prepare, finish: async () => {}, log() {},
  });
  const send = (m: unknown) => stdin.write(`${JSON.stringify(m)}\n`);
  send({ id: 1, method: 'turn/start', params: { threadId: 'cx-1', input: [] } }); await tick();
  relay.onChildLine(JSON.stringify({ method: 'turn/completed', params: { threadId: 'cx-1', turn: { id: 't1', status: 'completed' } } })); await tick();
  prepare = { ok: false, retryAs: 'limit', message: 'iTAB BI · Codex: лимит исчерпан до 12:00 UTC — ход повторится автоматически на следующей ступени.' };
  const before = toBridge.length;
  send({ id: 2, method: 'turn/start', params: { threadId: 'cx-1', input: [] } }); await tick();
  assert.equal(toChild.filter(l => l.includes('"id":2')).length, 0, 'ход не ушёл в app-server прежней ступени');
  assertLimitTurn(toBridge.slice(before), 2, 'cx-1', /iTAB BI · Codex: лимит исчерпан/u);
  // Синхронизация без лимита (конфликт файлов) — по-прежнему ошибка хода.
  prepare = { ok: false, message: 'Ход не запущен: синхронизация Mac: конфликт' };
  send({ id: 3, method: 'turn/start', params: { threadId: 'cx-1', input: [] } }); await tick();
  assert.match(String((JSON.parse(toBridge.at(-1)!) as { error?: { message?: string } }).error?.message), /конфликт/u);
  stdin.end();
  await relay.pump;
});

function codexBin() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cxl-')));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const marker = join(root, 'codex-ran');
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho "$@" > '${marker}'\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  return { root, bin, marker };
}

function routeServer(route: unknown) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const method = String(url).split('/rpc/')[1]!;
    calls.push(method);
    return new Response(JSON.stringify({ ok: true, result: method === 'routeTurn' ? route : { notes: [] } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('Д1/Д10: при старте app-server маршрут отказал с автоповтором — app-server «на паузе»: resume принят, ход — лимит Codex, код 0, codex не запущен', async () => {
  const fx = codexBin();
  const message = 'Ход не запущен: Каскад подписок → лимиты: Лимиты исчерпаны на всех ступенях — жду сброса. До 2026-11-29T12:00:00.000Z.';
  const server = routeServer({ action: 'refuse', retryable: true, retryAs: 'limit', message, notes: [] });
  const stdin = new PassThrough();
  const out = collect();
  const running = runLauncher({
    env: { PATH: `${fx.bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'codex' },
    argv: ['app-server'], cwd: fx.root, fetch: server.fetchImpl, stdin, stdout: out, stderr: collect(), now: Date.now,
  });
  const send = (m: unknown) => stdin.write(`${JSON.stringify(m)}\n`);
  await tick();
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  send({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'cx-9', excludeTurns: true } });
  send({ jsonrpc: '2.0', id: 3, method: 'model/list', params: {} });
  send({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: { threadId: 'cx-9', input: [] } });
  await tick();
  stdin.end();
  assert.equal(await running, 0, 'не 75: неповторяемой ошибки хода нет');
  assert.equal(existsSync(fx.marker), false, 'codex не запускался');
  const lines = out.text().trim().split('\n');
  const byId = (id: number) => lines.map(l => JSON.parse(l) as Json).find(m => m.id === id);
  assert.equal(typeof (byId(1)!.result as Json).userAgent, 'string');
  assert.deepEqual(byId(2)!.result, { thread: { id: 'cx-9' } });
  assert.ok(byId(3)!.error, 'прочие запросы — ошибка (штатный мост её прощает)');
  assertLimitTurn(lines.filter(l => !/"id":[123],/u.test(l)), 4, 'cx-9', /жду сброса/u);
});

test('отказ без автоповтора при старте app-server — как раньше: код 75 с причиной', async () => {
  const fx = codexBin();
  const server = routeServer({ action: 'refuse', retryable: true, message: 'Ход не запущен: тест', notes: [] });
  const err = collect();
  const code = await runLauncher({
    env: { PATH: `${fx.bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'codex' },
    argv: ['app-server'], cwd: fx.root, fetch: server.fetchImpl, stdin: new PassThrough(), stdout: collect(), stderr: err, now: Date.now,
  });
  assert.equal(code, 75);
  assert.match(err.text(), /тест/u);
});

test('Д3: старт app-server на ступени, которой нужно согласие, — карточка через мост; «Да» — app-server на этой ступени', async t => {
  const { createServer } = await import('node:net');
  const fx = codexBin();
  const sock = join(fx.root, 'feed.sock');
  const asked: string[] = [];
  const bridgeSocket = createServer(socket => {
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      const m = JSON.parse(String(chunk).trim().split('\n')[0]!) as { confirm?: { to?: { machine?: string } } };
      if (m.confirm) { asked.push(String(m.confirm.to?.machine)); socket.end(`${JSON.stringify({ action: 'go', scope: 'turn' })}\n`); } else socket.end();
    });
  });
  const listening = await new Promise<boolean>(resolve => { bridgeSocket.on('error', () => resolve(false)); bridgeSocket.listen(sock, () => resolve(true)); });
  if (!listening) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const prompt = { stepId: 'host_ua:codex:*', continuing: false, returning: false, from: { machine: 'iTAB BI' }, to: { machine: 'UA', provider: 'Codex' }, reason: 'лимит iTAB исчерпан', handoff: null, threadUntil: null, allowForever: true };
  let routes = 0;
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    const method = String(url).split('/rpc/')[1]!;
    calls.push(method);
    const result = method === 'routeTurn'
      ? (routes += 1) === 1 ? { action: 'confirm', prompt, providerId: 'codex', notes: [] } : { action: 'refuse', retryable: true, message: 'тест: после «Да» маршрут спрошен снова', notes: [] }
      : method === 'answerConfirmation' ? { next: 'continue', message: '', retryable: false, notes: [] } : { notes: [] };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  try {
    const err = collect();
    const code = await runLauncher({
      env: { PATH: `${fx.bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'codex', CASCADE_FEED_SOCKET: sock },
      argv: ['app-server'], cwd: fx.root, fetch: fetchImpl, stdin: new PassThrough(), stdout: collect(), stderr: err, now: Date.now,
    });
    assert.deepEqual(asked, ['UA'], 'карточка подтверждения показана');
    assert.ok(calls.includes('answerConfirmation'));
    assert.equal(routes, 2, 'после «Да» маршрут спрошен снова');
    assert.equal(code, 75);
    assert.doesNotMatch(err.text(), /ещё не подтверждена — ответьте в карточке хода/u);
  } finally { await new Promise(resolve => bridgeSocket.close(resolve)); }
});
