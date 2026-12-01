// Запускатель: кадры, аргументы CLI, агент и удалённый запуск через фальшивый
// терминал (агент — настоящий node-процесс, CLI — node-скрипт), запуск целиком
// с фальшивым сервером каскада.
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { AGENT_SOURCE } from './agent-source.ts';
import { claudeSessionInfo, claudeSessionPath, encodeClaudeProjectDir, remoteArgs, remoteEnv, replaceModel } from './cli-args.ts';
import { limitFromClaudeLine, runLauncher, startStageChild } from './main.ts';
import { chunkFrames, encodeClientFrame, LineSplitter, parseAgentLine } from './protocol.ts';
import { RemoteRunError, runRemote } from './remote.ts';
import { lineSink } from './session-relay.ts';
import { TerminalApiError, type TerminalApi, type TerminalOutput } from './terminal-api.ts';

const SID = '34dcc236-1111-4222-8333-444455556666';

test('кадры: разбор с \\r, мусор PTY, base64, порядок кусков', () => {
  assert.deepEqual(parseAgentLine('@@CX R 1\r'), { type: 'R', version: 1 });
  const o = parseAgentLine(`login banner @@CX O 5 ${Buffer.from('{"a":1}\n').toString('base64')}\r`);
  assert.equal(o?.type, 'O');
  assert.equal(o?.type === 'O' && o.data.toString(), '{"a":1}\n');
  assert.equal(parseAgentLine('просто строка оболочки'), null);
  assert.equal(parseAgentLine('@@CX O x !!!'), null);
  assert.deepEqual(parseAgentLine('@@CX X 3 -'), { type: 'X', code: 3, signal: null });
  assert.deepEqual(parseAgentLine('@@CX X - SIGTERM'), { type: 'X', code: null, signal: 'SIGTERM' });
  const frames = chunkFrames('I', Buffer.alloc(7000, 97), 3000);
  assert.equal(frames.length, 3);
  assert.ok(frames.every(f => f.startsWith('@@CX I ') && f.endsWith('\n')));
  const split = new LineSplitter();
  assert.deepEqual(split.push('ab'), []);
  assert.deepEqual(split.push('c\r\nde\n'), ['abc\r', 'de']);
  assert.equal(encodeClientFrame('C'), '@@CX C\n');
});

test('аргументы Claude: сессия, модель ступени, локальные флаги и окружение не уезжают', () => {
  assert.deepEqual(claudeSessionInfo(['-p', `--resume=${SID}`, '--permission-mode=default']), { sessionId: SID, resumes: true, ephemeral: false });
  assert.deepEqual(claudeSessionInfo(['--session-id', SID]), { sessionId: SID, resumes: false, ephemeral: false });
  assert.equal(claudeSessionInfo(['--resume', SID, '--fork-session', '--no-session-persistence']).ephemeral, true);
  assert.equal(encodeClaudeProjectDir('/opt/bbfs/my.proj'), '-opt-bbfs-my-proj');
  assert.equal(claudeSessionPath('/opt/bbfs/p', SID, { HOME: '/root' }), `/root/.claude/projects/-opt-bbfs-p/${SID}.jsonl`);
  assert.equal(claudeSessionPath('/opt/bbfs/p', SID, { CLAUDE_CONFIG_DIR: '/c' }), `/c/projects/-opt-bbfs-p/${SID}.jsonl`);
  // «auto» — ID профиля каскада, CLI его не знает: заменяется моделью ступени или убирается.
  assert.deepEqual(replaceModel(['-p', '--model', 'auto', '--verbose'], 'opus55'), ['-p', '--verbose', '--model', 'opus55']);
  assert.deepEqual(replaceModel(['--model=auto'], null), []);
  const { args, dropped } = remoteArgs(['-p', '--mcp-config', '/tmp/x.json', '--settings={"a":1}', '--strict-mcp-config', '--model', 'm']);
  assert.deepEqual(args, ['-p', '--model', 'm']);
  assert.deepEqual(dropped, ['--mcp-config', '--settings', '--strict-mcp-config']);
  const env = remoteEnv({ CLAUDE_CODE_ENTRYPOINT: 'sdk', CLAUDE_CODE_OAUTH_TOKEN: 'secret', ANTHROPIC_BASE_URL: 'https://gw', MAX_THINKING_TOKENS: '100', HOME: '/x', BB_SERVER_URL: 'http://127.0.0.1:1', BB_CLI: '/root/.bb/bin/bb', BB_HOST_DAEMON_PORT: '1' });
  assert.deepEqual(env, { CLAUDE_CODE_ENTRYPOINT: 'sdk', MAX_THINKING_TOKENS: '100' });
});

test('0.3.0 п.7: тред BB уезжает на машину ступени — ID треда, проекта, окружения, хранилище; адрес сервера и bb — нет', () => {
  const env = remoteEnv({
    BB_THREAD_ID: 'thr_abc', BB_PROJECT_ID: 'proj_x', BB_ENVIRONMENT_ID: 'env_y', BB_THREAD_STORAGE: '/root/.bb-machines/z/thread-storage/thr_abc',
    BB_SERVER_URL: 'http://127.0.0.1:4999', BB_CLI: '/root/.bb/bin/bb', BB_HOST_DAEMON_PORT: '38889', BB_API_TOKEN: 'secret', CLAUDE_CODE_OAUTH_TOKEN: 'secret',
  });
  assert.deepEqual(env, { BB_THREAD_ID: 'thr_abc', BB_PROJECT_ID: 'proj_x', BB_ENVIRONMENT_ID: 'env_y', BB_THREAD_STORAGE: '/root/.bb-machines/z/thread-storage/thr_abc' });
});

test('событие лимита Claude: rejected со сбросом в мс', () => {
  const line = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1_800_000_000, rateLimitType: 'five_hour' } });
  assert.deepEqual({ ...limitFromClaudeLine(line), raw: undefined }, { status: 'rejected', resetsAt: 1_800_000_000_000, windowType: 'five_hour', raw: undefined });
  assert.equal(limitFromClaudeLine('{"type":"assistant"}'), null);
});

// ---- Фальшивый терминал BB: агент — настоящий процесс node, вывод — куски с seq ----

interface FakeTerminal { child: ChildProcess; chunks: Buffer[]; exited: boolean; exitCode: number | null }

function fakeTerminalApi(env: NodeJS.ProcessEnv, faults: { failOutput?: number; truncate?: boolean; scrollbackBytes?: number } = {}): TerminalApi & { terminals: Map<string, FakeTerminal>; created: string[] } {
  const terminals = new Map<string, FakeTerminal>();
  const created: string[] = [];
  let failures = faults.failOutput ?? 0;
  return {
    terminals, created,
    async create({ id, cwd, argv }) {
      created.push(id);
      assert.equal(argv[0], 'sh');
      // Как в PTY, но без него: node -e <агент>, stdout — куски по мере записи.
      const child = spawn(process.execPath, ['-e', AGENT_SOURCE], { cwd: existsSync(cwd) ? cwd : undefined, env, stdio: ['pipe', 'pipe', 'inherit'] });
      const t: FakeTerminal = { child, chunks: [], exited: false, exitCode: null };
      child.stdout!.on('data', (d: Buffer) => t.chunks.push(d));
      child.stdin!.on('error', () => {});
      child.on('exit', code => { t.exited = true; t.exitCode = code; });
      terminals.set(id, t);
      return { id };
    },
    async input(id, data) { terminals.get(id)!.child.stdin!.write(data); },
    async output(id, sinceSeq): Promise<TerminalOutput> {
      if (failures > 0) { failures -= 1; throw new TerminalApiError('HTTP 504', 504, null); }
      const t = terminals.get(id)!;
      // Прокрутка BB ограничена (~4 МБ): старые куски забываются, чтение с них — truncated.
      let first = 0;
      if (faults.scrollbackBytes) {
        let kept = 0;
        for (first = t.chunks.length; first > 0 && kept + t.chunks[first - 1]!.length <= faults.scrollbackBytes; first -= 1) kept += t.chunks[first - 1]!.length;
      }
      const from = Math.max(sinceSeq, first);
      const chunks = t.chunks.slice(from).map((d, i) => ({ seq: from + i, dataBase64: d.toString('base64') }));
      return { chunks, nextSeq: t.chunks.length, truncated: Boolean(faults.truncate) || sinceSeq < first, status: t.exited ? 'exited' : 'running', exitCode: t.exitCode };
    },
    async close(id) { const t = terminals.get(id); if (t && !t.exited) t.child.kill(); },
  };
}

/** Фальшивый claude: эхо stdin, дописывает строку в файл сессии, код выхода 3. */
function fakeClaude(dir: string): string {
  const path = join(dir, 'claude');
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${join(dir, 'claude.cjs')}' "$@"\n`);
  writeFileSync(join(dir, 'claude.cjs'), `const fs = require('node:fs'), path = require('node:path');
const args = process.argv.slice(2);
const sid = (args.find(a => a.startsWith('--resume=')) || '').slice(9);
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), sid + '.jsonl');
let input = '';
process.stdin.on('data', d => { input += d; if (input.includes('\\n')) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  fs.writeFileSync(file, before + JSON.stringify({ turn: input.trim() }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'result', echo: input.trim(), args, model: args[args.indexOf('--model') + 1] ?? null, sawEnv: process.env.CLAUDE_CODE_ENTRYPOINT ?? null }) + '\\n');
  process.stderr.write('warn\\n');
  process.exit(3);
} });
`);
  chmodSync(path, 0o755);
  return path;
}

function remoteFixture() {
  // Реальный путь: Claude видит cwd без symlink (/tmp → /private/tmp на macOS).
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-remote-')));
  const bin = join(root, 'bin');
  const cwd = join(root, 'proj');
  const remoteConfig = join(root, 'remote-claude');
  mkdirSync(bin); mkdirSync(cwd);
  fakeClaude(bin);
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, CLAUDE_CONFIG_DIR: remoteConfig, BB_THREAD_ID: 'должна-исчезнуть' };
  return { root, cwd, remoteConfig, env };
}

const collect = () => { const parts: Buffer[] = []; return { parts, write(d: Buffer | string) { parts.push(Buffer.from(d)); }, text: () => Buffer.concat(parts).toString() }; };

test('удалённый запуск: поток stdout/stderr, код выхода, файл сессии туда и обратно, обрыв опроса', async () => {
  const fx = remoteFixture();
  const api = fakeTerminalApi(fx.env, { failOutput: 2 });
  const stdin = new PassThrough();
  const stdout = collect();
  const stderr = collect();
  let returned: Buffer | null = null;
  const put = Buffer.from('{"turn":"ранее на Tru"}\n');
  setTimeout(() => stdin.write('привет\n'), 50);
  const result = await runRemote({
    api, hostId: 'host_ua', cwd: fx.cwd, command: 'claude', args: [`--resume=${SID}`, '--model', 'claude-opus-5-5'],
    env: { CLAUDE_CODE_ENTRYPOINT: 'cascade' }, session: { id: SID, put, get: true },
    stdin, stdout, stderr, onSession: data => { returned = data; }, pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 3, stderr.text());
  const line = JSON.parse(stdout.text().trim()) as { echo: string; model: string; sawEnv: string };
  assert.equal(line.echo, 'привет');
  assert.equal(line.model, 'claude-opus-5-5');
  assert.equal(line.sawEnv, 'cascade');
  assert.match(stderr.text(), /warn/u);
  // На машине ступени файл сессии лёг по пути её ~/.claude, после хода вернулся дополненным.
  const remoteFile = claudeSessionPath(fx.cwd, SID, { CLAUDE_CONFIG_DIR: fx.remoteConfig });
  assert.ok(readFileSync(remoteFile, 'utf8').startsWith('{"turn":"ранее на Tru"}'));
  assert.equal(String(returned), readFileSync(remoteFile, 'utf8'));
  assert.equal(String(returned).trim().split('\n').length, 2);
});

test('0.4.18: локальная ступень сохраняет подтверждение записи до результата и кода ошибки', async () => {
  const fx = remoteFixture();
  const order: string[] = [];
  const child = startStageChild({
    env: fx.env, argv: [], cwd: fx.cwd, fetch, now: Date.now,
    stdin: new PassThrough(), stdout: collect(), stderr: collect(),
  }, 'claude-code', {
    action: 'run', local: true, cwd: fx.cwd, stepId: 'local', hostId: 'host_local', providerId: 'claude-code',
    modelId: null, stage: { machine: 'local' }, env: {}, notes: [],
  }, [`--resume=${SID}`], line => {
    assert.equal(JSON.parse(line).echo, 'текст');
    order.push('stdout');
  }, async receipt => { order.push(receipt); });
  child.write('текст', 'receipt');
  assert.equal((await child.done).code, 3);
  assert.deepEqual(order, ['receipt', 'stdout']);
});

test('0.4.18: удалённая ступень подтверждает запись до результата; повтор кадров не портит ввод', async () => {
  const fx = remoteFixture();
  const api = fakeTerminalApi(fx.env);
  const input = api.input.bind(api);
  let retried = false;
  api.input = async (id, data) => {
    await input(id, data);
    if (!retried && data.toString('latin1').includes('@@CX J ')) {
      retried = true;
      throw new TerminalApiError('ответ терминала потерян', 504, null);
    }
  };
  const sink = lineSink();
  const message = 'длинное сообщение '.repeat(400);
  const receipt = '1c5218aa-2071-46ac-af33-e034b140ddd1';
  const order: string[] = [];
  const stdout = collect();
  const run = runRemote({
    api, hostId: 'host_ua', cwd: fx.cwd, command: 'claude', args: [`--resume=${SID}`], env: {}, session: null,
    stdin: sink.stream, inputReceipt: sink.receiptFor,
    onInputWritten: async received => { assert.equal(received, receipt); order.push('written'); },
    stdout: { write(data) { order.push('stdout'); stdout.write(data); } },
    stderr: collect(), pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(resolve => setTimeout(resolve, Math.min(ms, 20))),
  });
  sink.write(message, receipt);
  assert.equal((await run).code, 3);
  assert.ok(retried);
  assert.equal(JSON.parse(stdout.text()).echo, message.trim());
  assert.equal(order[0], 'written');
  assert.equal(order.filter(item => item === 'written').length, 1);
});

test('удалённый запуск: нет папки на машине ступени — авария агента, усечённая прокрутка — авария канала', async () => {
  const fx = remoteFixture();
  await assert.rejects(runRemote({
    api: fakeTerminalApi(fx.env), hostId: 'h', cwd: join(fx.root, 'нет-такой'), command: 'claude', args: [], env: {}, session: null,
    stdin: new PassThrough(), stdout: collect(), stderr: collect(), pollMs: 10, idlePollMs: 20,
  }), (error: unknown) => error instanceof RemoteRunError && error.kind === 'agent' && /нет папки/u.test(error.message));
  await assert.rejects(runRemote({
    api: fakeTerminalApi(fx.env, { truncate: true }), hostId: 'h', cwd: fx.cwd, command: 'claude', args: [], env: {}, session: null,
    stdin: new PassThrough(), stdout: collect(), stderr: collect(), pollMs: 10, idlePollMs: 20,
  }), (error: unknown) => error instanceof RemoteRunError && error.kind === 'transport');
});

test('0.4.10: файл сессии больше прокрутки терминала возвращается целиком — агент ждёт подтверждений', async () => {
  const fx = remoteFixture();
  // Почти несжимаемая сессия (картинки в base64): gzip+base64 больше прокрутки.
  const put = Buffer.from(Array.from({ length: 40 }, () => JSON.stringify({ image: randomBytes(45_000).toString('base64') })).join('\n') + '\n');
  // Копии у запускателя нет — большой файл со ступени возвращается целиком (S-кадры).
  const remoteFile = claudeSessionPath(fx.cwd, SID, { CLAUDE_CONFIG_DIR: fx.remoteConfig });
  const run = (ackWindow?: number, pauseMs = 20, scrollbackBytes = 1_600_000) => {
    mkdirSync(join(remoteFile, '..'), { recursive: true });
    writeFileSync(remoteFile, put);
    const stdin = new PassThrough();
    let returned: Buffer | null = null;
    setTimeout(() => stdin.write('ещё\n'), 50);
    return runRemote({
      api: fakeTerminalApi(fx.env, { scrollbackBytes }), hostId: 'host_bi', cwd: fx.cwd, command: 'claude', args: [`--resume=${SID}`],
      env: {}, session: { id: SID, put: null, get: true }, stdin, stdout: collect(), stderr: collect(),
      onSession: data => { returned = data; }, pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, pauseMs))),
      ...(ackWindow === undefined ? {} : { ackWindow }),
    }).then(result => ({ result, returned: returned as Buffer | null }));
  };
  // Медленный опрос (машина ступени отвечает с задержкой) — окно всё равно держит поток.
  const { result, returned } = await run(undefined, 150);
  assert.equal(result.code, 3);
  assert.ok(returned && returned.length > put.length && returned.subarray(0, put.length).equals(put));
  // Без окна (как до 0.4.10) тот же файл обрывает ход «прокрутка усечена».
  await assert.rejects(run(0, 150, 300_000), (error: unknown) => error instanceof RemoteRunError && /прокрутка терминала усечена/u.test(error.message));
});

test('0.4.11: сессии нет у запускателя, но есть на машине ступени — агент продолжает её (--resume)', async () => {
  const fx = remoteFixture();
  const remoteFile = claudeSessionPath(fx.cwd, SID, { CLAUDE_CONFIG_DIR: fx.remoteConfig });
  mkdirSync(join(remoteFile, '..'), { recursive: true });
  writeFileSync(remoteFile, '{"turn":"раньше на BI"}\n');
  const stdin = new PassThrough();
  const stdout = collect();
  const stderr = collect();
  let returned: Buffer | null = null;
  setTimeout(() => stdin.write('дальше\n'), 50);
  const result = await runRemote({
    api: fakeTerminalApi(fx.env), hostId: 'host_bi', cwd: fx.cwd, command: 'claude', args: [`--session-id=${SID}`],
    env: {}, session: { id: SID, put: null, get: true }, stdin, stdout, stderr,
    onSession: data => { returned = data; }, pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 3);
  assert.deepEqual((JSON.parse(stdout.text().trim()) as { args: string[] }).args, [`--resume=${SID}`]);
  assert.match(stderr.text(), /продолжение \(--resume\)/u);
  assert.equal(String(returned).trim().split('\n').length, 2);
});

// 0.4.12: передача только недостающей части файла сессии — все случаи.
async function deltaRun(fx: ReturnType<typeof remoteFixture>, local: Buffer | null, stage: Buffer | null) {
  const remoteFile = claudeSessionPath(fx.cwd, SID, { CLAUDE_CONFIG_DIR: fx.remoteConfig });
  mkdirSync(join(remoteFile, '..'), { recursive: true });
  if (stage) writeFileSync(remoteFile, stage); else rmSync(remoteFile, { force: true });
  const stdin = new PassThrough();
  const logs: string[] = [];
  let returned: Buffer | null = null;
  setTimeout(() => stdin.write('новый ход\n'), 50);
  const result = await runRemote({
    api: fakeTerminalApi(fx.env), hostId: 'host_bi', cwd: fx.cwd, command: 'claude', args: [local ? `--resume=${SID}` : `--session-id=${SID}`],
    env: {}, session: { id: SID, put: local, get: true }, stdin, stdout: collect(), stderr: collect(),
    onSession: data => { returned = data; }, log: line => logs.push(line),
    pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  const stageAfter = readFileSync(remoteFile);
  const bytes = (re: RegExp) => { const m = logs.map(l => re.exec(l)).find(Boolean); return m ? Number(m[1]) : null; };
  return { result, returned: returned as Buffer | null, stageAfter, put: bytes(/^session put (\d+)B/u), get: bytes(/^session get (\d+)B/u) };
}
const turnLine = '{"turn":"новый ход"}\n';

test('0.4.12: на ступени файла нет — едет целиком, обратно только новый хвост', async () => {
  const fx = remoteFixture();
  const local = Buffer.from('{"turn":"1"}\n{"turn":"2"}\n');
  const r = await deltaRun(fx, local, null);
  assert.equal(r.result.code, 3);
  assert.equal(r.put, local.length);
  assert.equal(r.get, Buffer.byteLength(turnLine));
  assert.equal(String(r.returned), String(local) + turnLine);
  assert.ok(r.returned!.equals(r.stageAfter));
});

test('0.4.12: на ступени старое начало — едет только недостающий хвост', async () => {
  const fx = remoteFixture();
  const old = Buffer.from(`{"image":"${'x'.repeat(50_000)}"}\n`);
  const local = Buffer.concat([old, Buffer.from('{"turn":"на Tru"}\n')]);
  const r = await deltaRun(fx, local, old);
  assert.equal(r.put, local.length - old.length);
  assert.equal(r.get, Buffer.byteLength(turnLine));
  assert.equal(String(r.returned), String(local) + turnLine);
});

test('0.4.12: на ступени та же сессия (прошлый ход был там) — туда 0 байт', async () => {
  const fx = remoteFixture();
  const local = Buffer.from(`{"image":"${'y'.repeat(50_000)}"}\n`);
  const r = await deltaRun(fx, local, local);
  assert.equal(r.put, 0);
  assert.equal(r.get, Buffer.byteLength(turnLine));
  assert.equal(String(r.returned), String(local) + turnLine);
});

test('0.4.12: на ступени копия длиннее нашей (наша не вернулась) — её не затираем', async () => {
  const fx = remoteFixture();
  const local = Buffer.from('{"turn":"1"}\n');
  const stage = Buffer.from('{"turn":"1"}\n{"turn":"2 на BI"}\n');
  const r = await deltaRun(fx, local, stage);
  assert.equal(r.put, 0);
  assert.equal(String(r.returned), String(stage) + turnLine);
  assert.equal(r.get, stage.length - local.length + Buffer.byteLength(turnLine));
});

test('0.4.12: копии разошлись — едет целиком, копия ступени заменяется нашей', async () => {
  const fx = remoteFixture();
  const local = Buffer.from('{"turn":"A"}\n{"turn":"B"}\n');
  const r = await deltaRun(fx, local, Buffer.from('{"turn":"чужое"}\n'));
  assert.equal(r.put, local.length);
  assert.equal(String(r.returned), String(local) + turnLine);
});

test('0.4.12: у запускателя копии нет — на ступени сессия продолжается, обратно целиком', async () => {
  const fx = remoteFixture();
  const stage = Buffer.from('{"turn":"на BI"}\n');
  const r = await deltaRun(fx, null, stage);
  assert.equal(r.put, null);
  assert.equal(String(r.returned), String(stage) + turnLine);
  assert.equal(r.get, r.returned!.length);
});

test('0.3.0 п.7: агент на машине ступени — свой адрес сервера и bb, тред от запускателя, хранилище треда на этой машине', async () => {
  const fx = remoteFixture();
  const bin = join(fx.root, 'bin-env');
  mkdirSync(bin);
  writeFileSync(join(bin, 'showenv'), `#!/bin/sh\nenv | grep -E '^(BB_|CASCADE_)' | sort\n`);
  chmodSync(join(bin, 'showenv'), 0o755);
  const home = join(fx.root, 'mac-home');
  const bbCli = join(home, '.bb', 'npm', 'lib', 'node_modules', 'bb-app', 'host-daemon', 'dist', 'bb');
  // Окружение терминала BB на машине ступени: свой сервер, свой bb, чужой ID терминала.
  const terminalEnv = { ...fx.env, PATH: `${bin}:${fx.env.PATH}`, HOME: home, BB_SERVER_URL: 'http://127.0.0.1:49729', BB_CLI: bbCli, BB_HOST_DAEMON_PORT: '38889', BB_TERMINAL_SESSION_ID: 'term_x', CASCADE_FEED_SOCKET: '/tmp/s' };
  const stdout = collect();
  const stdin = new PassThrough();
  stdin.end();
  const result = await runRemote({
    api: fakeTerminalApi(terminalEnv), hostId: 'host_mac', cwd: fx.cwd, command: 'showenv', args: [],
    env: { ...remoteEnv({ BB_THREAD_ID: 'thr_abc', BB_PROJECT_ID: 'proj_x', BB_ENVIRONMENT_ID: 'env_y', BB_THREAD_STORAGE: '/root/.bb-machines/z/thread-storage/thr_abc', BB_SERVER_URL: 'http://127.0.0.1:4999' }), BB_CASCADE_PROFILE: 'auto', BB_CASCADE_STEP: 'host_mac:claude-code:*' },
    session: null, stdin, stdout, stderr: collect(), pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 0);
  const seen = Object.fromEntries(stdout.text().trim().split('\n').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const storage = join(home, '.bb', 'thread-storage', 'thr_abc');
  assert.deepEqual(seen, {
    BB_CASCADE_PROFILE: 'auto', BB_CASCADE_STEP: 'host_mac:claude-code:*', BB_CLI: bbCli, BB_ENVIRONMENT_ID: 'env_y', BB_HOST_DAEMON_PORT: '38889',
    BB_PROJECT_ID: 'proj_x', BB_SERVER_URL: 'http://127.0.0.1:49729', BB_THREAD_ID: 'thr_abc', BB_THREAD_STORAGE: storage,
  });
  assert.ok(existsSync(storage), 'хранилище треда создано на машине ступени');
});

// ---- Запускатель целиком: фальшивый сервер каскада, локальная ступень ----

function fakeServer(route: unknown) {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const method = String(url).split('/rpc/')[1]!;
    const input = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ method, input });
    const result = method === 'routeTurn' ? route : { notes: [] };
    return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

test('запускатель: локальная ступень — модель ступени, итог с событием лимита', async () => {
  const fx = remoteFixture();
  const bin = join(fx.root, 'bin2');
  mkdirSync(bin);
  writeFileSync(join(bin, 'claude'), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({type:'rate_limit_event',rate_limit_info:{status:'rejected',resetsAt:1800000000}})+'\\n'+JSON.stringify({args:process.argv.slice(2), cascade: Object.keys(process.env).filter(k=>k.startsWith('CASCADE_'))})+'\\n');\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const server = fakeServer({ action: 'run', stepId: 's1', hostId: 'host_tru', providerId: 'claude-code', modelId: 'claude-opus-5-5', local: true, cwd: null, env: {}, stage: { machine: 'Tru' }, notes: [] });
  const out = collect();
  const code = await runLauncher({
      env: { PATH: `${bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', BB_PROJECT_ID: 'proj_1', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'claude-code' },
      argv: ['-p', '--model', 'auto', '--output-format', 'stream-json'], cwd: fx.cwd, fetch: server.fetchImpl,
      stdin: new PassThrough(), stdout: out, stderr: collect(), now: Date.now,
  });
  assert.equal(code, 0);
  const printed = out.text().trim().split('\n').map(l => JSON.parse(l) as { args?: string[]; cascade?: string[] });
  assert.deepEqual(printed[1]!.args, ['-p', '--output-format', 'stream-json', '--model', 'claude-opus-5-5']);
  assert.deepEqual(printed[1]!.cascade, []);
  assert.deepEqual(server.calls.map(c => c.method), ['routeTurn', 'finishTurn']);
  assert.equal(server.calls[0]!.input.requestedModel, 'auto');
  const limits = server.calls[1]!.input.limits as { status: string; resetsAt: number }[];
  assert.equal(limits[0]!.status, 'rejected');
  assert.equal(limits[0]!.resetsAt, 1_800_000_000_000);
});

test('запускатель: отказ каскада — понятный текст и код 75 для повторяемого', async () => {
  const server = fakeServer({ action: 'refuse', message: 'Лимиты исчерпаны на всех ступенях — жду сброса.', retryable: true, notes: [] });
  const err = collect();
  const code = await runLauncher({
    env: { BB_THREAD_ID: 'thr_x', BB_SERVER_URL: 'http://bb.test', PATH: '/usr/bin' }, argv: ['-p'], cwd: tmpdir(), fetch: server.fetchImpl,
    stdin: new PassThrough(), stdout: collect(), stderr: err, now: Date.now,
  });
  assert.equal(code, 75);
  assert.match(err.text(), /Лимиты исчерпаны на всех ступенях/u);
});

// ---- Сессия stream-json: ступень между ходами ----

test('реле сессии: смена ступени между ходами, --resume, повтор начала сессии без лишних ответов мосту', async () => {
  const { runSessionRelay, resumeArgs } = await import('./session-relay.ts');
  assert.deepEqual(resumeArgs(['-p', `--session-id=${SID}`, '--model=auto'], SID), ['-p', '--model=auto', `--resume=${SID}`]);
  type Route = { action: 'run'; stepId: string; hostId: string; providerId: string; modelId: string | null; local: boolean; cwd: string | null; env: Record<string, string>; stage: { machine: string }; notes: never[] };
  const mk = (stepId: string, hostId: string, modelId: string | null): Route => ({ action: 'run', stepId, hostId, providerId: 'claude-code', modelId, local: hostId === 'mac', cwd: null, env: {}, stage: { machine: hostId }, notes: [] });
  const routes = [mk('ua', 'ua', 'claude-sonnet-5-5')];
  const children: { args: string[]; lines: string[]; ended: boolean; host: string }[] = [];
  const finished: string[] = [];
  const stdin = new PassThrough();
  const out: string[] = [];
  const relay = runSessionRelay(mk('mac', 'mac', null), ['--input-format', 'stream-json', `--session-id=${SID}`, '--model=auto'], SID, {
    start(route, args, onLine) {
      const record = { args, lines: [] as string[], ended: false, host: route.hostId };
      children.push(record);
      let resolveDone!: (v: { code: number; transportError: null }) => void;
      const done = new Promise<{ code: number; transportError: null }>(r => { resolveDone = r; });
      return {
        write(line) {
          record.lines.push(line);
          const m = JSON.parse(line) as { type: string; request_id?: string };
          if (m.type === 'control_request') onLine(JSON.stringify({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success' } }));
          if (m.type === 'user') setTimeout(() => onLine(JSON.stringify({ type: 'result', on: route.hostId })), 5);
        },
        end() { record.ended = true; resolveDone({ code: 0, transportError: null }); },
        kill() { resolveDone({ code: 1, transportError: null }); },
        done,
      };
    },
    routeTurn: async () => routes.shift() ?? mk('ua', 'ua', 'claude-sonnet-5-5'),
    finishTurn: async route => { finished.push(route.hostId); },
    feed: async () => {},
    limitFromLine: () => null,
    stdin, stdout: { write: (d: string) => { out.push(d); } }, stderr: { write() {} }, now: Date.now, log() {},
  });
  stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'init-1', request: { subtype: 'initialize' } })}\n`);
  stdin.write(`${JSON.stringify({ type: 'user', message: { content: 'ход 1' } })}\n`);
  await new Promise(r => setTimeout(r, 40));
  stdin.write(`${JSON.stringify({ type: 'user', message: { content: 'ход 2' } })}\n`);
  await new Promise(r => setTimeout(r, 40));
  stdin.end();
  assert.equal(await relay, 0);
  assert.equal(children.length, 2);
  assert.equal(children[0]!.host, 'mac');
  assert.ok(children[0]!.ended);
  // Вторая ступень: продолжение той же сессии, модель ступени, повтор initialize.
  assert.deepEqual(children[1]!.args, ['--input-format', 'stream-json', `--resume=${SID}`, '--model', 'claude-sonnet-5-5']);
  assert.match(children[1]!.lines[0]!, /init-1/u);
  assert.match(children[1]!.lines[1]!, /ход 2/u);
  // Мост получил ровно один ответ на initialize и два result.
  const toBridge = out.map(l => JSON.parse(l) as { type: string; on?: string });
  assert.equal(toBridge.filter(m => m.type === 'control_response').length, 1);
  assert.deepEqual(toBridge.filter(m => m.type === 'result').map(m => m.on), ['mac', 'ua']);
  assert.deepEqual(finished, ['mac', 'ua']);
});

test('ID терминала — в алфавите BB (без 0, 1, l, o)', async () => {
  const { newTerminalId } = await import('./terminal-api.ts');
  for (let i = 0; i < 200; i += 1) assert.match(newTerminalId(), /^term_[23456789abcdefghijkmnpqrstuvwxyz]{10}$/u);
});

test('файл сессии: проба со старой копией не затирает продолжение на машине ступени', async () => {
  const fx = remoteFixture();
  const put = Buffer.from('{"turn":"ранее на Tru"}\n');
  const remoteFile = claudeSessionPath(fx.cwd, SID, { CLAUDE_CONFIG_DIR: fx.remoteConfig });
  mkdirSync(join(remoteFile, '..'), { recursive: true });
  writeFileSync(remoteFile, `${put}{"turn":"ход на UA"}\n`);
  const stdin = new PassThrough();
  setTimeout(() => stdin.write('проба\n'), 50);
  await runRemote({
    api: fakeTerminalApi(fx.env), hostId: 'h', cwd: fx.cwd, command: 'claude', args: [`--resume=${SID}`], env: {},
    session: { id: SID, put, get: false }, stdin, stdout: collect(), stderr: collect(), pollMs: 10, idlePollMs: 20,
  });
  const lines = readFileSync(remoteFile, 'utf8').trim().split('\n');
  assert.deepEqual(lines.slice(0, 2), ['{"turn":"ранее на Tru"}', '{"turn":"ход на UA"}']);
});

test('сессия: --resume только если файл сессии есть; иначе тот же ID как новая сессия', async () => {
  const { resumeOrStart } = await import('./cli-args.ts');
  const { localSessionFile } = await import('./main.ts');
  assert.deepEqual(resumeOrStart(['-p', '--resume', SID, '--model=x'], () => false), ['-p', '--session-id', SID, '--model=x']);
  assert.deepEqual(resumeOrStart(['-p', `--resume=${SID}`, `--session-id=${SID}`], () => false), ['-p', `--session-id=${SID}`]);
  assert.deepEqual(resumeOrStart(['-p', `--resume=${SID}`], () => true), ['-p', `--resume=${SID}`]);
  assert.deepEqual(resumeOrStart(['-p', `--session-id=${SID}`], () => false), ['-p', `--session-id=${SID}`], 'первый ход не трогаем');
  // Файл ищется под папкой моста и папкой ступени.
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'cxh-')));
  const env = { CLAUDE_CONFIG_DIR: join(home, 'cfg') };
  assert.equal(localSessionFile({ cwd: '/work/app', env }, SID, '/opt/bbfs/app'), null);
  const onStage = claudeSessionPath('/opt/bbfs/app', SID, env);
  mkdirSync(join(onStage, '..'), { recursive: true });
  writeFileSync(onStage, '{}\n');
  assert.equal(localSessionFile({ cwd: '/work/app', env }, SID, '/opt/bbfs/app'), onStage);
});

test('реле сессии: прежний процесс не записал сессию — новая ступень стартует с --session-id', async () => {
  const { runSessionRelay } = await import('./session-relay.ts');
  type Route = { action: 'run'; stepId: string; hostId: string; providerId: string; modelId: string | null; local: boolean; cwd: string | null; env: Record<string, string>; stage: { machine: string }; notes: never[] };
  const mk = (hostId: string): Route => ({ action: 'run', stepId: hostId, hostId, providerId: 'claude-code', modelId: null, local: true, cwd: null, env: {}, stage: { machine: hostId }, notes: [] });
  const children: string[][] = [];
  const stdin = new PassThrough();
  const relay = runSessionRelay(mk('mac'), ['--input-format', 'stream-json', `--session-id=${SID}`], SID, {
    start(_route, args, onLine) {
      children.push(args);
      let resolveDone!: (v: { code: number; transportError: null }) => void;
      const done = new Promise<{ code: number; transportError: null }>(r => { resolveDone = r; });
      return { write(line) { if (JSON.parse(line).type === 'user') setTimeout(() => onLine(JSON.stringify({ type: 'result' })), 5); }, end() { resolveDone({ code: 0, transportError: null }); }, kill() {}, done };
    },
    routeTurn: async () => mk('ua'),
    sessionExists: () => false,
    finishTurn: async () => {}, feed: async () => {}, limitFromLine: () => null,
    stdin, stdout: { write() {} }, stderr: { write() {} }, now: Date.now, log() {},
  });
  stdin.write(`${JSON.stringify({ type: 'user', message: { content: '1' } })}\n`);
  await new Promise(r => setTimeout(r, 30));
  stdin.write(`${JSON.stringify({ type: 'user', message: { content: '2' } })}\n`);
  await new Promise(r => setTimeout(r, 30));
  stdin.end();
  await relay;
  assert.deepEqual(children[1], ['--input-format', 'stream-json', `--session-id=${SID}`]);
});

test('запускатель: сервер каскада не ответил — отказ 75 с понятным текстом, штатный claude не запускается', async () => {
  const bin = realpathSync(mkdtempSync(join(tmpdir(), 'cxb-')));
  const marker = join(bin, 'ran');
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  const err = collect();
  const code = await runLauncher({
    env: { PATH: `${bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'claude-code' },
    argv: ['-p', '--model', 'auto'], cwd: tmpdir(), fetch: (async () => { throw new Error('The operation was aborted due to timeout'); }) as typeof fetch,
    stdin: new PassThrough(), stdout: collect(), stderr: err, now: Date.now,
  });
  assert.equal(code, 75);
  assert.match(err.text(), /сервер каскада не ответил .* ход не запущен/u);
  assert.equal(existsSync(marker), false, 'ход не ушёл штатным путём на машину моста');
  // Служебный вызов (версия) по-прежнему идёт штатно.
  const ver = await runLauncher({
    env: { PATH: `${bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_x', CASCADE_LAUNCHER_PROVIDER: 'claude-code' },
    argv: ['--version'], cwd: tmpdir(), fetch: (async () => { throw new Error('не должен звать сервер'); }) as typeof fetch,
    stdin: new PassThrough(), stdout: collect(), stderr: collect(), now: Date.now,
  });
  assert.equal(ver, 0);
  assert.equal(existsSync(marker), true);
});

// ---- S15–S17: обрыв канала, steer и очередь, остановка хода ----

test('S15: обрыв опроса терминала посреди хода — тот же процесс CLI, вывод без повторов, ход не перезапускается', async () => {
  const fx = remoteFixture();
  const api = fakeTerminalApi(fx.env, { failOutput: 6 });
  const stdin = new PassThrough();
  const stdout = collect();
  setTimeout(() => stdin.write('ход\n'), 50);
  const result = await runRemote({
    api, hostId: 'host_ua', cwd: fx.cwd, command: 'claude', args: [`--resume=${SID}`], env: {}, session: { id: SID, put: null, get: true },
    stdin, stdout, stderr: collect(), pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  assert.equal(result.code, 3);
  assert.equal(api.created.length, 1, 'CLI запущен один раз — повторного хода нет');
  assert.equal(stdout.text().trim().split('\n').length, 1, 'кадры после обрыва не продублированы');
});

test('S17: остановка хода на чужой машине — CLI там получает SIGTERM, запуск завершается', async () => {
  const fx = remoteFixture();
  const api = fakeTerminalApi(fx.env);
  const stop = new AbortController();
  const started = Date.now();
  const result = await runRemote({
    api, hostId: 'host_ua', cwd: fx.cwd, command: process.execPath,
    args: ['-e', 'process.stdout.write("ready"); process.stdin.resume()'], env: {}, session: null,
    stdin: new PassThrough(), stdout: { write() { stop.abort(); } },
    stderr: collect(), pollMs: 10, idlePollMs: 20, signal: stop.signal,
  });
  const terminal = [...api.terminals.values()][0]!;
  assert.ok(Date.now() - started < 10_000);
  assert.equal(result.signal, 'SIGTERM', 'работающий CLI получил сигнал остановки');
  for (let i = 0; i < 50 && !terminal.exited; i += 1) await new Promise(r => setTimeout(r, 20));
  assert.equal(terminal.exited, true, 'агент на машине ступени завершился вместе с CLI');
});

test('S17: stopWith — сигнал запускателя гасит CLI ступени (и уже остановленный не трогает)', async () => {
  const { stopWith } = await import('./main.ts');
  const stop = new AbortController();
  let killed = 0;
  let finish!: () => void;
  const done = new Promise<{ code: number; transportError: null }>(r => { finish = () => r({ code: 143, transportError: null }); });
  stopWith({ signal: stop.signal }, { write() {}, end() {}, kill() { killed += 1; finish(); }, done });
  stop.abort();
  await done;
  assert.equal(killed, 1);
});

test('S16: steer в идущий ход — тому же процессу без выбора ступени; очередь — выбор ступени на каждом ходе', async () => {
  const { runSessionRelay } = await import('./session-relay.ts');
  type Route = { action: 'run'; stepId: string; hostId: string; providerId: string; modelId: string | null; local: boolean; cwd: string | null; env: Record<string, string>; stage: { machine: string }; notes: never[] };
  const mk = (hostId: string): Route => ({ action: 'run', stepId: hostId, hostId, providerId: 'claude-code', modelId: null, local: true, cwd: null, env: {}, stage: { machine: hostId }, notes: [] });
  const writes: string[] = [];
  let routeCalls = 0;
  let pendingResult: ((line: string) => void) | null = null;
  const stdin = new PassThrough();
  const relay = runSessionRelay(mk('tru'), ['--input-format', 'stream-json', `--session-id=${SID}`], SID, {
    start(_route, _args, onLine) {
      let resolveDone!: (v: { code: number; transportError: null }) => void;
      const done = new Promise<{ code: number; transportError: null }>(r => { resolveDone = r; });
      return { write(line) { writes.push(line); pendingResult = onLine; }, end() { resolveDone({ code: 0, transportError: null }); }, kill() {}, done };
    },
    routeTurn: async () => { routeCalls += 1; return mk('tru'); },
    finishTurn: async () => {}, feed: async () => {}, limitFromLine: () => null,
    stdin, stdout: { write() {} }, stderr: { write() {} }, now: Date.now, log() {},
  });
  const user = (text: string) => stdin.write(`${JSON.stringify({ type: 'user', message: { content: text } })}\n`);
  const tick = () => new Promise(r => setTimeout(r, 20));
  user('ход 1'); await tick();
  user('steer: уточнение'); await tick();          // ход ещё идёт — это steer
  assert.equal(routeCalls, 0, 'steer не выбирает ступень');
  pendingResult!(JSON.stringify({ type: 'result' })); await tick();
  user('из очереди 1'); await tick();               // новый ход
  pendingResult!(JSON.stringify({ type: 'result' })); await tick();
  user('из очереди 2'); await tick();
  pendingResult!(JSON.stringify({ type: 'result' })); await tick();
  stdin.end();
  await relay;
  assert.equal(routeCalls, 2, 'каждый ход из очереди — свой выбор ступени');
  assert.deepEqual(writes.map(w => (JSON.parse(w) as { message: { content: string } }).message.content), ['ход 1', 'steer: уточнение', 'из очереди 1', 'из очереди 2']);
});

test('реле: конец хода с исчерпанным лимитом уходит мосту только после отметки ступени', async () => {
  const { runSessionRelay } = await import('./session-relay.ts');
  type Route = { action: 'run'; stepId: string; hostId: string; providerId: string; modelId: string | null; local: boolean; cwd: string | null; env: Record<string, string>; stage: { machine: string }; notes: never[] };
  const route: Route = { action: 'run', stepId: 'tru', hostId: 'tru', providerId: 'claude-code', modelId: null, local: true, cwd: null, env: {}, stage: { machine: 'Tru' }, notes: [] };
  const order: string[] = [];
  const stdin = new PassThrough();
  const relay = runSessionRelay(route, ['--input-format', 'stream-json', `--session-id=${SID}`], SID, {
    start(_r, _a, onLine) {
      let resolveDone!: (v: { code: number; transportError: null }) => void;
      const done = new Promise<{ code: number; transportError: null }>(r => { resolveDone = r; });
      return { write() { setTimeout(() => { onLine(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } })); onLine(JSON.stringify({ type: 'result', is_error: true })); }, 5); }, end() { resolveDone({ code: 0, transportError: null }); }, kill() {}, done };
    },
    routeTurn: async () => route,
    markLimits: async () => { await new Promise(r => setTimeout(r, 30)); order.push('mark'); },
    finishTurn: async () => {}, feed: async () => {}, limitFromLine: limitFromClaudeLine,
    stdin, stdout: { write: (d: string) => { if (d.includes('"result"')) order.push('result'); } }, stderr: { write() {} }, now: Date.now, log() {},
  });
  stdin.write(`${JSON.stringify({ type: 'user', message: { content: 'ход' } })}\n`);
  await new Promise(r => setTimeout(r, 80));
  stdin.end();
  await relay;
  assert.deepEqual(order, ['mark', 'result']);
});

// ---- S3 на 0.2.4: app-server Codex мимо маршрута ----

test('Codex app-server без BB_THREAD_ID: тред от моста → routeTurn → app-server на машине ступени; тред не узнан — отказ, codex не запускается', async () => {
  const fx = remoteFixture();
  const bin = join(fx.root, 'bin-codex');
  mkdirSync(bin);
  const marker = join(fx.root, 'codex-ran');
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho "$@" > '${marker}'\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const base = { PATH: `${bin}:/usr/bin:/bin`, BB_PROJECT_ID: 'proj_1', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'codex' };

  // Тред не узнан: ни BB_THREAD_ID, ни сокета моста, ни CASCADE_THREAD_ID — отказ, штатный codex не запускается.
  const err = collect();
  const refused = await runLauncher({ env: base, argv: [], cwd: fx.cwd, fetch: (async () => { throw new Error('сервер не должен вызываться'); }) as typeof fetch, stdin: new PassThrough(), stdout: collect(), stderr: err, now: Date.now });
  assert.equal(refused, 75);
  assert.match(err.text(), /запускатель не узнал тред .* Codex не запущен мимо каскада/u);
  assert.equal(existsSync(marker), false);

  // 0.4.6 (Д2): тред из окружения (CASCADE_THREAD_ID — копия общего окружения моста) не принимается.
  const envOnly = collect();
  assert.equal(await runLauncher({ env: { ...base, CASCADE_THREAD_ID: 'thr_other' }, argv: [], cwd: fx.cwd, fetch: (async () => { throw new Error('сервер не должен вызываться'); }) as typeof fetch, stdin: new PassThrough(), stdout: collect(), stderr: envOnly, now: Date.now }), 75);
  assert.match(envOnly.text(), /запускатель не узнал тред/u);
  assert.equal(existsSync(marker), false);

  // Тред известен (BB_THREAD_ID): маршрут спрошен, ступень — Mac через терминал BB.
  const terminalCalls: string[] = [];
  const route = { action: 'run', stepId: 'host_mac:codex:*', hostId: 'host_mac', providerId: 'codex', modelId: 'gpt-6.2-sol', local: false, cwd: '/opt/bbfs/proj', env: {}, stage: { machine: 'Mac' }, notes: [] };
  const server = fakeServer(route);
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (String(url).includes('/api/v1/terminals')) { terminalCalls.push(`${init.method ?? 'GET'} ${String(init.body ?? '')}`); throw new Error('нет связи с машиной ступени (тест)'); }
    return server.fetchImpl(url, init);
  }) as unknown as typeof fetch;
  const code = await runLauncher({ env: { ...base, BB_THREAD_ID: 'thr_s3' }, argv: [], cwd: fx.cwd, fetch: fetchImpl, stdin: new PassThrough(), stdout: collect(), stderr: collect(), now: Date.now });
  assert.equal(server.calls[0]?.method, 'routeTurn');
  assert.equal(server.calls[0]?.input.threadId, 'thr_s3');
  assert.equal(server.calls[0]?.input.provider, 'codex');
  assert.ok(terminalCalls.some(c => c.includes('host_mac')), 'app-server открывается на машине ступени, а не на машине треда');
  assert.equal(existsSync(marker), false, 'локальный codex не запускался');
  assert.notEqual(code, 0);
});

test('Codex app-server без BB_SERVER_URL: адрес от моста (запасной CASCADE_SERVER_URL) → routeTurn на этот адрес', async () => {
  const fx = remoteFixture();
  const seen: string[] = [];
  const route = { action: 'refuse', retryable: true, message: 'тест: маршрут получен', notes: [] };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    seen.push(`${String(url)} ${String(init.body ?? '')}`);
    return new Response(JSON.stringify({ ok: true, result: String(url).endsWith('/routeTurn') ? route : { note: null } }), { status: 200 });
  }) as unknown as typeof fetch;
  const code = await runLauncher({
    env: { PATH: '/usr/bin:/bin', CASCADE_LAUNCHER_PROVIDER: 'codex', BB_THREAD_ID: 'thr_s3', CASCADE_SERVER_URL: 'http://127.0.0.1:4999' },
    argv: ['app-server'], cwd: fx.cwd, fetch: fetchImpl, stdin: new PassThrough(), stdout: collect(), stderr: collect(), now: Date.now,
  });
  assert.equal(code, 75, 'маршрут ответил отказом — запускатель его передал');
  const call = seen.find(s => s.includes('/rpc/routeTurn'));
  assert.ok(call?.startsWith('http://127.0.0.1:4999/api/v1/plugins/'), seen.join('\n'));
  assert.match(call!, /"threadId":"thr_s3"/u);
});

test('Codex app-server: тред и адрес сервера — через сокет моста ({whoami:"codex"})', async t => {
  const { createServer } = await import('node:net');
  const { askBridgeThread } = await import('./main.ts');
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cxw-')));
  const path = join(dir, 'b.sock');
  const server = createServer(socket => {
    socket.setEncoding('utf8');
    socket.on('data', chunk => { if (String(chunk).includes('"whoami":"codex"')) socket.end(`${JSON.stringify({ threadId: 'thr_s3', serverUrl: 'http://127.0.0.1:4999' })}\n`); });
  });
  const ok = await new Promise<boolean>(resolve => { server.on('error', () => resolve(false)); server.listen(path, () => resolve(true)); });
  if (!ok) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  try {
    assert.deepEqual(await askBridgeThread({ env: { CASCADE_FEED_SOCKET: path } }), { threadId: 'thr_s3', serverUrl: 'http://127.0.0.1:4999' });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('песочница как у штатного (0.3.0): app-server на ступени запускается без добавок каскада к песочнице и сети', async () => {
  const fx = remoteFixture();
  const bin = join(fx.root, 'bin-codex2');
  mkdirSync(bin);
  const marker = join(fx.root, 'codex-args');
  writeFileSync(join(bin, 'codex'), `#!/bin/sh\necho "$@" > '${marker}'\n`);
  chmodSync(join(bin, 'codex'), 0o755);
  const server = fakeServer({ action: 'run', stepId: 'host_tru:codex:*', hostId: 'host_tru', providerId: 'codex', modelId: null, local: true, cwd: null, env: {}, stage: { machine: 'Tru' }, notes: [] });
  const code = await runLauncher({
    env: { PATH: `${bin}:/usr/bin:/bin`, BB_THREAD_ID: 'thr_s3', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'codex' },
    argv: [], cwd: fx.cwd, fetch: server.fetchImpl, stdin: Object.assign(new PassThrough(), {}), stdout: collect(), stderr: collect(), now: Date.now,
  });
  assert.equal(code, 0);
  const args = readFileSync(marker, 'utf8').trim();
  assert.equal(args, 'app-server');
  assert.doesNotMatch(args, /sandbox/u);
});

test('0.4.19: argv агента укладывается в предел BB и собирает исходник целиком', async () => {
  const { agentArgv, AGENT_SOURCE } = await import('./agent-source.ts');
  const argv = agentArgv();
  for (const part of argv) assert.ok(part.length <= 10_000, `элемент argv длиной ${part.length}`);
  const { execFileSync } = await import('node:child_process');
  const script = argv[2].replace('exec node -e ', 'printf %s ');
  const out = execFileSync('sh', ['-c', script, ...argv.slice(3)], { encoding: 'utf8', maxBuffer: 1 << 20 });
  assert.equal(out, AGENT_SOURCE);
});
