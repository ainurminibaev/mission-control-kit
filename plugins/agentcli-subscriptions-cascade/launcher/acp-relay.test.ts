// 0.6.2: реле ACP — Neon на другой машине, чем мост треда.
// Юнит: перевод путей, клиентские возможности, ответ хода после итога. Сквозной ход:
// запускатель в режиме acp, фальшивый терминал BB с настоящим агентом каскада и
// фальшивым `agy` на «чужой» машине (своя папка ступени).
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { optionsFor } from '../bridge/wrapper.ts';
import { acpToBridge, acpToStage, startAcpRelay, type AcpTurnOutcome } from './acp-relay.ts';
import { ACP_ENV, runLauncher } from './main.ts';
import { fakeTerminalApi, terminalRest } from './test-support.ts';

const BRIDGE = '/home/bb/work/proj-r81';
const STAGE = '/srv/projects/stage/proj-r81';
const line = (m: Record<string, unknown>) => JSON.stringify({ jsonrpc: '2.0', ...m });

test('acpToStage: initialize без клиентских fs/terminal, cwd и пути — на ступень', () => {
  const init = JSON.parse(acpToStage(line({ id: 0, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true, _meta: { x: 1 } } } }), BRIDGE, STAGE));
  assert.deepEqual(init.params.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false, _meta: { x: 1 } });
  const created = JSON.parse(acpToStage(line({ id: 1, method: 'session/new', params: { cwd: BRIDGE, mcpServers: [] } }), BRIDGE, STAGE));
  assert.equal(created.params.cwd, STAGE);
  const prompt = JSON.parse(acpToStage(line({ id: 2, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: `посмотри ${BRIDGE}/src/a.ts` }, { type: 'resource_link', uri: `file://${BRIDGE}/b.md` }] } }), BRIDGE, STAGE));
  assert.equal(prompt.params.prompt[0].text, `посмотри ${STAGE}/src/a.ts`);
  assert.equal(prompt.params.prompt[1].uri, `file://${STAGE}/b.md`);
  const plain = line({ id: 3, method: 'session/cancel', params: { sessionId: 's' } });
  assert.equal(acpToStage(plain, BRIDGE, STAGE), plain, 'строка без путей — байт в байт');
  assert.equal(acpToStage('not json', BRIDGE, STAGE), 'not json');
});

test('acpToBridge: tool_call locations, diff и текст — на пути машины треда', () => {
  const update = line({ method: 'session/update', params: { sessionId: 's', update: {
    sessionUpdate: 'tool_call', toolCallId: 't1', title: `Edit ${STAGE}/a.ts`, locations: [{ path: `${STAGE}/a.ts`, line: 3 }],
    content: [{ type: 'diff', path: `${STAGE}/a.ts`, oldText: 'a', newText: 'b' }],
  } } });
  const back = JSON.parse(acpToBridge(update, BRIDGE, STAGE));
  assert.equal(back.params.update.locations[0].path, `${BRIDGE}/a.ts`);
  assert.equal(back.params.update.content[0].path, `${BRIDGE}/a.ts`);
  assert.equal(back.params.update.title, `Edit ${BRIDGE}/a.ts`);
  assert.equal(back.params.update.locations[0].line, 3);
  const plain = line({ id: 1, result: { sessionId: 's' } });
  assert.equal(acpToBridge(plain, BRIDGE, STAGE), plain);
  assert.equal(acpToBridge(plain, BRIDGE, BRIDGE), plain, 'та же папка — без перевода');
});

test('реле: ответ на session/prompt — после итога хода; порядок сообщений сохраняется', async () => {
  const toBridge: string[] = [];
  const events: string[] = [];
  let release!: () => void;
  const finished: AcpTurnOutcome[] = [];
  let t = 1_000;
  const relay = startAcpRelay({
    toChild: () => {}, toBridge: l => { toBridge.push(l); events.push(`bridge:${JSON.parse(l).id ?? JSON.parse(l).method}`); },
    bridgeCwd: BRIDGE, stageCwd: STAGE, now: () => t,
    finish: async outcome => { events.push('finish'); finished.push(outcome); await new Promise<void>(r => { release = r; }); events.push('finished'); },
  });
  relay.onBridgeLine(line({ id: 7, method: 'session/prompt', params: { sessionId: 's', prompt: [] } }));
  assert.equal(relay.pendingTurns(), 1);
  t = 4_000;
  relay.onChildLine(line({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk' } } }));
  relay.onChildLine(line({ id: 7, result: { stopReason: 'end_turn' } }));
  relay.onChildLine(line({ method: 'session/update', params: { update: { sessionUpdate: 'available_commands_update' } } }));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(events, ['bridge:session/update', 'finish'], 'ответ хода и всё после него ждут итога');
  release();
  await relay.drained();
  assert.deepEqual(events, ['bridge:session/update', 'finish', 'finished', 'bridge:7', 'bridge:session/update']);
  assert.deepEqual(finished, [{ error: null, stopReason: 'end_turn', durationMs: 3_000, transportError: null }]);
  assert.equal(relay.pendingTurns(), 0);
});

test('реле: ошибка квоты в ответе и обрыв агента — итог с ошибкой, мосту — ответ-ошибка', async () => {
  const toBridge: Record<string, any>[] = [];
  const finished: AcpTurnOutcome[] = [];
  const relay = startAcpRelay({ toChild: () => {}, toBridge: l => toBridge.push(JSON.parse(l)), bridgeCwd: BRIDGE, stageCwd: STAGE, now: () => 0, finish: async o => { finished.push(o); } });
  relay.onBridgeLine(line({ id: 'a', method: 'session/prompt', params: {} }));
  relay.onChildLine(line({ id: 'a', error: { code: 429, message: 'RESOURCE_EXHAUSTED: quota' } }));
  relay.onBridgeLine(line({ id: 'b', method: 'session/prompt', params: {} }));
  relay.abort('связь с машиной ступени оборвалась');
  await relay.drained();
  assert.deepEqual(finished.map(f => [f.error, f.transportError]), [['RESOURCE_EXHAUSTED: quota', null], ['связь с машиной ступени оборвалась', 'связь с машиной ступени оборвалась']]);
  assert.deepEqual(toBridge.map(m => [m.id, m.error?.code]), [['a', 429], ['b', -32603]]);
});

test('optionsFor: Neon другой машины — запуск реле каскада, агент и ступень — в env; своя машина — как раньше', () => {
  const launch = { displayName: 'Antigravity', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] };
  const remote = optionsFor({ permissionMode: 'auto' }, 'acp', 'gemini-4-neon', { launch, stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', local: false, machine: 'Tru' }, { command: '/data/launcher/acp/agy', env: { [ACP_ENV.thread]: 'thr_itab', BB_SERVER_URL: 'http://127.0.0.1:41111' } });
  assert.deepEqual((remote.providerOptions as Record<string, unknown>).acpLaunchSpec, {
    displayName: 'Antigravity', command: '/data/launcher/acp/agy', args: ['acp', '--dangerously-skip-permissions'],
    env: { [ACP_ENV.thread]: 'thr_itab', BB_SERVER_URL: 'http://127.0.0.1:41111', [ACP_ENV.command]: '/root/.local/bin/agy', [ACP_ENV.step]: 'host_tru:acp-antigravity-acp:*', [ACP_ENV.host]: 'host_tru', [ACP_ENV.machine]: 'Tru' },
  });
  assert.equal(remote.permissionMode, 'full', 'режим full — как у Neon своей машины');
  const local = optionsFor({}, 'acp', null, { launch, stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', local: true }, null);
  assert.deepEqual((local.providerOptions as Record<string, unknown>).acpLaunchSpec, { displayName: 'Antigravity', command: '/root/.local/bin/agy', args: launch.args, env: {} });
});

// --- Сквозной ход: мост на машине треда → запускатель acp → терминал BB → agy на ступени ---

/** «Чужая» машина: папка ступени и фальшивый agy (пишет файл в свою папку, отвечает путями ступени). */
function stageMachine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-acp-relay-')));
  const bin = join(root, 'bin');
  const home = join(root, 'stage-home');
  const stageCwd = join(root, 'stage-proj');
  const bridgeCwd = join(root, 'bridge-proj');
  for (const d of [bin, home, stageCwd, bridgeCwd]) mkdirSync(d);
  writeFileSync(join(bin, 'agy.cjs'), `const fs = require('fs'), path = require('path');
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let rest = '', cwd = null;
process.stdin.on('data', d => { rest += d; const lines = rest.split('\\n'); rest = lines.pop();
  for (const line of lines) { const m = JSON.parse(line);
    if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [],
      _seen: { clientCapabilities: m.params.clientCapabilities, argv: process.argv.slice(2), pwd: process.cwd(), pwd64: Buffer.from(process.cwd()).toString('base64'), thread: process.env.BB_THREAD_ID ?? null } } });
    else if (m.method === 'session/new') { cwd = m.params.cwd; send({ id: m.id, result: { sessionId: 'neon-1', _seen: { cwd } } }); }
    else if (m.method === 'session/prompt') {
      const text = m.params.prompt.map(p => p.text || '').join(' ');
      if (text.includes('DIE')) process.exit(3);
      const file = path.join(cwd, 'neon.txt');
      fs.writeFileSync(file, 'правка с машины ступени');
      send({ method: 'session/update', params: { sessionId: 'neon-1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Write ' + file, locations: [{ path: file }] } } });
      if (text.includes('QUOTA')) send({ id: m.id, error: { code: 429, message: 'RESOURCE_EXHAUSTED: quota' } });
      else send({ id: m.id, result: { stopReason: 'end_turn' } });
    } } });
process.stdin.on('end', () => process.exit(0));
`);
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, 'agy.cjs')}' "$@"\n`);
  chmodSync(join(bin, 'agy'), 0o755);
  const terminalEnv: NodeJS.ProcessEnv = { PATH: `${bin}:${process.env.PATH}`, HOME: home, BB_SERVER_URL: 'http://127.0.0.1:49729' };
  return { root, stageCwd, bridgeCwd, terminalEnv };
}

async function relayTurn(prompt: string) {
  const st = stageMachine();
  const api = fakeTerminalApi(st.terminalEnv);
  const calls: { method: string; body: Record<string, unknown>; at: number }[] = [];
  let seq = 0;
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    const u = new URL(String(url));
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    const rpc = /\/rpc\/([^/]+)$/u.exec(u.pathname);
    if (rpc) {
      calls.push({ method: rpc[1]!, body, at: seq += 1 });
      if (rpc[1] === 'syncTurn') return json({ ok: true, result: { ok: true, message: '', cwd: st.stageCwd, notes: [] } });
      return json({ ok: true, result: { notes: [] } });
    }
    const answer = await terminalRest(api, u, body);
    if (answer === null) throw new Error(`неожиданный адрес ${u.pathname}`);
    return json(answer);
  }) as unknown as typeof fetch;
  const stdin = new PassThrough();
  const replies: Record<string, any>[] = [];
  let pending = '';
  const stdout = { write(d: Buffer | string) {
    pending += String(d);
    const lines = pending.split('\n');
    pending = lines.pop() ?? '';
    for (const l of lines) if (l.trim()) { const m = JSON.parse(l); replies.push({ ...m, _at: seq += 1 }); }
    if (replies.some(r => r.id === 3)) stdin.end();
    return true;
  } };
  stdin.write(`${line({ id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false } } })}\n`);
  stdin.write(`${line({ id: 2, method: 'session/new', params: { cwd: st.bridgeCwd, mcpServers: [] } })}\n`);
  stdin.write(`${line({ id: 3, method: 'session/prompt', params: { sessionId: 'neon-1', prompt: [{ type: 'text', text: prompt }] } })}\n`);
  const code = await runLauncher({
    env: {
      PATH: process.env.PATH, CASCADE_LAUNCHER_PROVIDER: 'acp', [ACP_ENV.thread]: 'thr_itab', BB_SERVER_URL: 'http://bb.test',
      [ACP_ENV.command]: 'agy', [ACP_ENV.step]: 'host_tru:acp-antigravity-acp:*', [ACP_ENV.host]: 'host_tru', [ACP_ENV.machine]: 'Tru',
    },
    argv: ['acp', '--dangerously-skip-permissions'], cwd: st.bridgeCwd, fetch: fetchImpl, stdin, stdout: stdout as unknown as NodeJS.WritableStream, stderr: { write() { return true; } } as unknown as NodeJS.WritableStream, now: Date.now,
  });
  return { st, code, calls, replies };
}

test('сквозной ход: agy на чужой машине — папка ступени, fs=false, пути моста в ответе, итог хода до ответа', async () => {
  const { st, calls, replies } = await relayTurn('hostname; pwd; ls | head -3');
  assert.deepEqual(calls.map(c => c.method), ['syncTurn', 'finishTurn']);
  assert.deepEqual(calls[0]!.body, { threadId: 'thr_itab', stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', phase: 'prepare', async: true });
  const init = replies.find(r => r.id === 1)!;
  assert.deepEqual(init.result._seen.clientCapabilities, { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, 'файлы и shell — у агента на ступени');
  assert.deepEqual(init.result._seen.argv, ['acp', '--dangerously-skip-permissions'], 'флаг agy сохраняется и на ступени');
  assert.equal(init.result._seen.pwd, st.bridgeCwd, 'агент запущен в папке ступени; в ответе мосту — путь машины треда');
  assert.equal(Buffer.from(init.result._seen.pwd64, 'base64').toString(), st.stageCwd, 'процесс agy — в папке ступени');
  assert.equal(init.result._seen.thread, 'thr_itab', 'личность треда — у агента на ступени');
  // Агент получил папку ступени, мост видит папку машины треда.
  assert.equal(replies.find(r => r.id === 2)!.result._seen.cwd, st.bridgeCwd);
  assert.equal(readFileSync(join(st.stageCwd, 'neon.txt'), 'utf8'), 'правка с машины ступени', 'файл записан на ступени (домой его вернёт finishTurn)');
  assert.ok(!existsSync(join(st.bridgeCwd, 'neon.txt')), 'реле само файлы не пишет');
  const update = replies.find(r => r.method === 'session/update')!;
  assert.deepEqual(update.params.update.locations, [{ path: join(st.bridgeCwd, 'neon.txt') }]);
  assert.equal(update.params.update.title, `Write ${join(st.bridgeCwd, 'neon.txt')}`);
  const done = replies.find(r => r.id === 3)!;
  assert.deepEqual(done.result, { stopReason: 'end_turn' });
  const finish = calls.find(c => c.method === 'finishTurn')!;
  assert.ok(finish.at < done._at, 'файлы домой и итог — до ответа мосту');
  assert.deepEqual({ ...finish.body, durationMs: 0 }, {
    threadId: 'thr_itab', projectId: null, stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', exitCode: 0, durationMs: 0, limits: [],
    transportError: null, sessionOnStage: false, stageCwd: st.stageCwd,
  });
});

test('сквозной ход: квота Google — итог с лимитом gemini, ошибка мосту', async () => {
  const { calls, replies } = await relayTurn('QUOTA');
  const finish = calls.find(c => c.method === 'finishTurn')!;
  assert.equal(finish.body.exitCode, 1);
  assert.deepEqual((finish.body.limits as any[]).map(l => [l.status, l.windowType]), [['rejected', 'gemini']]);
  assert.equal(replies.find(r => r.id === 3)!.error.code, 429);
});

test('сквозной ход: агент на машине ступени пропал — итог с ошибкой связи (ступень уходит), мосту — ответ-ошибка', async () => {
  const { code, calls, replies } = await relayTurn('DIE');
  assert.equal(code, 3);
  const finish = calls.find(c => c.method === 'finishTurn')!;
  assert.equal(finish.body.exitCode, 1);
  assert.match(String(finish.body.transportError), /агент на машине ступени завершился \(код 3\)/u);
  const reply = replies.find(r => r.id === 3)!;
  assert.equal(reply.error.code, -32603);
  assert.match(reply.error.message, /Neon \(Tru\)/u);
});
