// 0.6.1: Codex на чужой ступени — личность треда и значения своей машины.
// Агент — настоящий node-процесс (фальшивый терминал BB), CLI — node-скрипт «codex»,
// который возвращает каждую полученную строку и своё окружение.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AGENT_SOURCE } from './agent-source.ts';
import { remoteEnv } from './cli-args.ts';
import { runLauncher } from './main.ts';
import { runRemote } from './remote.ts';
import type { TerminalApi, TerminalOutput } from './terminal-api.ts';

const collect = () => { const parts: Buffer[] = []; return { parts, write(d: Buffer | string) { parts.push(Buffer.from(d)); }, text: () => Buffer.concat(parts).toString() }; };

function fakeTerminalApi(env: NodeJS.ProcessEnv): TerminalApi {
  const terminals = new Map<string, { child: ChildProcess; chunks: Buffer[]; exited: boolean; exitCode: number | null }>();
  return {
    async create({ id, cwd }) {
      const child = spawn(process.execPath, ['-e', AGENT_SOURCE], { cwd: existsSync(cwd) ? cwd : undefined, env, stdio: ['pipe', 'pipe', 'inherit'] });
      const t = { child, chunks: [] as Buffer[], exited: false, exitCode: null as number | null };
      child.stdout!.on('data', (d: Buffer) => t.chunks.push(d));
      child.stdin!.on('error', () => {});
      child.on('exit', code => { t.exited = true; t.exitCode = code; });
      terminals.set(id, t);
      return { id };
    },
    async input(id, data) { terminals.get(id)!.child.stdin!.write(data); },
    async output(id, sinceSeq): Promise<TerminalOutput> {
      const t = terminals.get(id)!;
      const chunks = t.chunks.slice(sinceSeq).map((d, i) => ({ seq: sinceSeq + i, dataBase64: d.toString('base64') }));
      return { chunks, nextSeq: t.chunks.length, truncated: false, status: t.exited ? 'exited' : 'running', exitCode: t.exitCode };
    },
    async close(id) { const t = terminals.get(id); if (t && !t.exited) t.child.kill(); },
  };
}

/** Машина ступени: свой HOME с bb, свой адрес сервера, папка проекта и фальшивый codex. */
function stageMachine() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-stage-id-')));
  const bin = join(root, 'bin');
  const home = join(root, 'stage-home');
  const cwd = join(root, 'stage-proj');
  mkdirSync(bin); mkdirSync(cwd); mkdirSync(home);
  writeFileSync(join(bin, 'codex.cjs'), `let rest = '';
const env = () => ({ BB_THREAD_ID: process.env.BB_THREAD_ID ?? null, BB_THREAD_STORAGE: process.env.BB_THREAD_STORAGE ?? null, BB_SERVER_URL: process.env.BB_SERVER_URL ?? null, BB_CLI: process.env.BB_CLI ?? null, BB_HOST_DAEMON_PORT: process.env.BB_HOST_DAEMON_PORT ?? null });
process.stdin.on('data', d => { rest += d; const lines = rest.split('\\n'); rest = lines.pop();
  for (const line of lines) process.stdout.write(JSON.stringify({ got: line, env: env() }) + '\\n'); });
process.stdin.on('end', () => process.exit(0));
`);
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\nexec '${process.execPath}' '${join(bin, 'codex.cjs')}' "$@"\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const bbCli = join(home, '.bb-machines', 'srv', 'app-versions', '0.51.0', 'node_modules', 'bb-app', 'host-daemon', 'dist', 'bb');
  const terminalEnv: NodeJS.ProcessEnv = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home,
    BB_SERVER_URL: 'http://127.0.0.1:49729', BB_CLI: bbCli, BB_HOST_DAEMON_PORT: '38889', BB_TERMINAL_SESSION_ID: 'term_x',
  };
  return { root, cwd, home, bbCli, terminalEnv, storage: (thread: string) => join(home, '.bb-machines', 'srv', 'thread-storage', thread) };
}

// Пути машины моста (iTAB): на ступени их нет.
const BRIDGE_STORAGE = '/home/bb/.bb-machines/bridge/thread-storage/thr_s3';
const BRIDGE_GIT = '/home/bb/main-checkout/.git/worktrees/r81';
const bridgeSet = {
  'shell_environment_policy.set.BB_THREAD_ID': 'thr_s3', 'shell_environment_policy.set.BB_PROJECT_ID': 'proj_1',
  'shell_environment_policy.set.BB_ENVIRONMENT_ID': 'env_1', 'shell_environment_policy.set.BB_THREAD_STORAGE': BRIDGE_STORAGE,
  'shell_environment_policy.set.BB_CLI': '/home/bb/.bb/bin/bb', 'shell_environment_policy.set.BB_SERVER_URL': 'http://127.0.0.1:41111',
  'shell_environment_policy.set.BB_HOST_DAEMON_PORT': '41112',
};

test('0.6.1: агент переводит строки Codex на свою машину — хранилище, bb, корни песочницы; личность треда та же', async () => {
  const st = stageMachine();
  const storage = st.storage('thr_s3');
  const long = 'Задание: '.repeat(2000); // кадры I по 3000 байт режут кириллицу посреди символа
  const lines = [
    { jsonrpc: '2.0', id: 1, method: 'thread/start', params: { cwd: st.cwd, sandbox: 'workspace-write', config: { ...bridgeSet, 'sandbox_workspace_write.writable_roots': [BRIDGE_STORAGE, BRIDGE_GIT, st.cwd], 'memories.use_memories': true } } },
    { jsonrpc: '2.0', id: 2, method: 'turn/start', params: { threadId: 'c1', input: [{ type: 'text', text: long }], sandboxPolicy: { type: 'workspaceWrite', writableRoots: [st.cwd, BRIDGE_STORAGE, BRIDGE_GIT, BRIDGE_STORAGE], networkAccess: true } } },
    { jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'c1', input: [], sandboxPolicy: { type: 'dangerFullAccess' } } },
  ].map(l => JSON.stringify(l));
  const stdin = new PassThrough();
  const stdout = collect();
  stdin.end(`${lines.join('\n')}\nnot json\n`);
  const result = await runRemote({
    api: fakeTerminalApi(st.terminalEnv), hostId: 'host_tru', cwd: st.cwd, command: 'codex', args: ['app-server'],
    env: remoteEnv({ BB_THREAD_ID: 'thr_s3', BB_PROJECT_ID: 'proj_1', BB_ENVIRONMENT_ID: 'env_1', BB_THREAD_STORAGE: BRIDGE_STORAGE, BB_SERVER_URL: 'http://127.0.0.1:41111' }),
    session: null, stdin, stdout, stderr: collect(), stageRewrite: 'codex',
    pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 0);
  const seen = stdout.text().trim().split('\n').map(l => JSON.parse(l) as { got: string; env: Record<string, string | null> });
  assert.equal(seen.length, 4);
  // Окружение app-server на ступени: личность треда от запускателя, bb и хранилище — свои.
  assert.deepEqual(seen[0]!.env, { BB_THREAD_ID: 'thr_s3', BB_THREAD_STORAGE: storage, BB_SERVER_URL: 'http://127.0.0.1:49729', BB_CLI: st.bbCli, BB_HOST_DAEMON_PORT: '38889' });
  assert.ok(existsSync(storage), 'хранилище треда создано на ступени (данные BB — по пути bb в app-versions)');
  const start = JSON.parse(seen[0]!.got);
  assert.deepEqual(start.params.config, {
    'shell_environment_policy.set.BB_THREAD_ID': 'thr_s3', 'shell_environment_policy.set.BB_PROJECT_ID': 'proj_1', 'shell_environment_policy.set.BB_ENVIRONMENT_ID': 'env_1',
    'shell_environment_policy.set.BB_THREAD_STORAGE': storage, 'shell_environment_policy.set.BB_CLI': st.bbCli,
    'shell_environment_policy.set.BB_SERVER_URL': 'http://127.0.0.1:49729', 'shell_environment_policy.set.BB_HOST_DAEMON_PORT': '38889',
    'sandbox_workspace_write.writable_roots': [storage, st.cwd], 'memories.use_memories': true,
  });
  const turn = JSON.parse(seen[1]!.got);
  assert.deepEqual(turn.params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [st.cwd, storage], networkAccess: true }, 'git-каталог моста отброшен, хранилище — своё, без повторов');
  assert.equal(turn.params.input[0].text, long, 'кириллица на границе кадров не испорчена');
  assert.equal(seen[2]!.got, lines[2], 'строка без путей моста идёт байт в байт');
  assert.equal(seen[3]!.got, 'not json');
});

test('0.6.1: без stageRewrite (Claude) агент передаёт ввод как есть', async () => {
  const st = stageMachine();
  const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { config: bridgeSet } });
  const stdin = new PassThrough();
  const stdout = collect();
  stdin.end(`${line}\n`);
  const result = await runRemote({
    api: fakeTerminalApi(st.terminalEnv), hostId: 'host_tru', cwd: st.cwd, command: 'codex', args: [],
    env: {}, session: null, stdin, stdout, stderr: collect(), pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 0);
  assert.equal(JSON.parse(stdout.text().trim()).got, line);
});

test('0.6.1: Codex без BB_THREAD_ID у запускателя — тред от моста доходит до app-server на чужой ступени', async t => {
  const st = stageMachine();
  const bridgeCwd = join(st.root, 'bridge-proj');
  mkdirSync(bridgeCwd);
  const sock = join(st.root, 'bridge.sock');
  const bridge = createServer(socket => {
    socket.setEncoding('utf8');
    socket.on('data', chunk => { if (String(chunk).includes('"whoami":"codex"')) socket.end(`${JSON.stringify({ threadId: 'thr_s3', serverUrl: 'http://bb.test' })}\n`); else socket.end(); });
  });
  const ok = await new Promise<boolean>(resolve => { bridge.on('error', () => resolve(false)); bridge.listen(sock, () => resolve(true)); });
  if (!ok) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  try {
    const api = fakeTerminalApi(st.terminalEnv);
    const route = { action: 'run', stepId: 'host_tru:codex:*', hostId: 'host_tru', providerId: 'codex', modelId: null, local: false, cwd: st.cwd, env: { BB_CASCADE_STEP: 'host_tru:codex:*' }, stage: { machine: 'Tru' }, notes: [] };
    // Сервер каскада и REST терминала BB — через один fetch; терминал — фальшивый с настоящим агентом.
    const fetchImpl = (async (url: string, init: RequestInit = {}) => {
      const u = new URL(String(url));
      const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
      const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
      if (u.pathname.includes('/rpc/')) return json({ ok: true, result: u.pathname.endsWith('/routeTurn') ? route : { notes: [], note: null } });
      const m = /^\/api\/v1\/terminals(?:\/([^/]+)\/(input|output|close))?$/u.exec(u.pathname);
      if (!m) throw new Error(`неожиданный адрес ${u.pathname}`);
      if (!m[1]) { const target = body.target as { hostId: string; cwd: string }; return json(await api.create({ id: String(body.id), hostId: target.hostId, cwd: target.cwd, argv: [], title: '' })); }
      if (m[2] === 'input') { await api.input(m[1], Buffer.from(String(body.dataBase64), 'base64')); return json({}); }
      if (m[2] === 'output') return json(await api.output(m[1], Number(u.searchParams.get('sinceSeq'))));
      await api.close(m[1]);
      return json({});
    }) as unknown as typeof fetch;
    const stdin = new PassThrough();
    const stdout = collect();
    stdin.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/start', params: { cwd: bridgeCwd, config: bridgeSet } })}\n`);
    const code = await runLauncher({
      // Как у штатного моста Codex: ни BB_THREAD_ID, ни BB_SERVER_URL, тред — от моста каскада.
      env: { PATH: process.env.PATH, CASCADE_LAUNCHER_PROVIDER: 'codex', CASCADE_FEED_SOCKET: sock },
      argv: ['app-server'], cwd: bridgeCwd, fetch: fetchImpl, stdin, stdout, stderr: collect(), now: Date.now,
    });
    assert.equal(code, 0);
    const seen = stdout.text().trim().split('\n').map(l => JSON.parse(l) as { got: string; env: Record<string, string | null> });
    assert.equal(seen[0]!.env.BB_THREAD_ID, 'thr_s3', 'личность треда в окружении app-server на ступени');
    assert.equal(seen[0]!.env.BB_SERVER_URL, 'http://127.0.0.1:49729', 'bb ступени ходит к своему демону');
    const sent = JSON.parse(seen[0]!.got);
    // codex на ступени получил путь ступени; его ответ реле переводит обратно на путь моста.
    assert.equal(sent.params.cwd, bridgeCwd);
    assert.equal(sent.params.config['shell_environment_policy.set.BB_THREAD_ID'], 'thr_s3');
    assert.equal(sent.params.config['shell_environment_policy.set.BB_THREAD_STORAGE'], st.storage('thr_s3'));
  } finally { await new Promise(resolve => bridge.close(resolve)); }
});
