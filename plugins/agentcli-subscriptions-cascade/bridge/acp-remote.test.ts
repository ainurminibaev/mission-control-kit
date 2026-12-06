// 0.6.2: Neon на другой машине, чем мост треда. Настоящий штатный ACP-мост BB (provider-acp,
// CASCADE_TEST_ACP_HOST или .scratch/bb-0.51.0/provider-acp/dist/host.js; нет файла — пропуск)
// запускает скрипт реле каскада; реле поднимает тестового ACP-агента на «чужой» машине через
// терминал BB (фальшивый REST с настоящим агентом каскада). Отдельный файл: закрытие штатного
// моста завершает процесс, следующий тест в том же файле не выполнился бы.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { fakeTerminalApi, terminalRest } from '../launcher/test-support.ts';
import { createTimelineFeed } from './feed.ts';
import { createCascadeBridge, type ServerPort } from './wrapper.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ACP_HOST = process.env.CASCADE_TEST_ACP_HOST ?? join(here, '..', '..', '..', '.scratch', 'bb-0.51.0', 'provider-acp', 'dist', 'host.js');
const AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs');
const NOW = Date.parse('2026-12-06T12:00:00Z');
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const skip = existsSync(ACP_HOST) ? false : `нет host.js штатного ACP-моста (${ACP_HOST}); задайте CASCADE_TEST_ACP_HOST`;

test('0.6.2: Neon на другой машине — штатный ACP-мост запускает реле каскада, агент работает в папке ступени', { skip }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-acp-remote-')));
  const bridgeCwd = join(root, 'bridge-proj');
  const stageCwd = join(root, 'stage-proj');
  const stageHome = join(root, 'stage-home');
  for (const d of [bridgeCwd, stageCwd, stageHome]) mkdirSync(d);
  const journal = join(root, 'agent.jsonl');
  const acpSource = readFileSync(ACP_HOST);
  const digests: Record<string, string> = { acp: sha(acpSource) };
  mkdirSync(join(root, 'provider-acp', digests.acp!), { recursive: true });
  writeFileSync(join(root, 'provider-acp', digests.acp!, 'host.mjs'), acpSource);
  // Артефакт плагина: скрипт реле запускает его как запускатель (CASCADE_LAUNCHER_MAIN=1).
  const artifact = join(root, 'self', 'x', 'host.mjs');
  mkdirSync(dirname(artifact), { recursive: true });
  writeFileSync(artifact, `import { launcherMain } from ${JSON.stringify(pathToFileURL(join(here, '..', 'launcher', 'main.ts')).href)};\nif (process.env.CASCADE_LAUNCHER_MAIN === '1') void launcherMain();\n`);

  // Сервер BB по HTTP (его зовёт запускатель-реле): RPC каскада и терминал «чужой» машины.
  const terminals = fakeTerminalApi({ PATH: process.env.PATH, HOME: stageHome });
  const rest: { method: string; body: Record<string, unknown> }[] = [];
  const http = createHttpServer((req, res) => {
    let data = '';
    req.on('data', d => { data += d; });
    req.on('end', () => void (async () => {
      const url = new URL(req.url ?? '/', 'http://bb.test');
      const body = data ? JSON.parse(data) as Record<string, unknown> : {};
      const rpc = /\/rpc\/([^/]+)$/u.exec(url.pathname);
      let answer: unknown;
      if (rpc) {
        rest.push({ method: rpc[1]!, body });
        answer = { ok: true, result: rpc[1] === 'syncTurn' ? { ok: true, message: '', cwd: stageCwd, notes: [] } : { notes: [] } };
      } else answer = await terminalRest(terminals, url, body);
      res.writeHead(answer === null ? 404 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? {}));
    })());
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  const savedUrl = process.env.BB_SERVER_URL;
  process.env.BB_SERVER_URL = `http://127.0.0.1:${(http.address() as { port: number }).port}`;

  const out: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const calls: [string, Record<string, unknown>][] = [];
  const step = 'host_tru:acp-antigravity-acp:*';
  // Машина ступени Neon: что скажут peekProvider (сессия) и routeTurn (ход).
  let peekHost = 'host_tru';
  let routeHost = 'host_tru';
  const stepOf = (host: string) => `${host}:acp-antigravity-acp:*`;
  const machineOf = (host: string) => (host === 'host_tru' ? 'Tru' : 'UA');
  const launch = { displayName: 'Тестовый Neon', command: process.execPath, args: [AGENT, journal] };
  const server: Record<string, (input: Record<string, unknown>) => unknown> = {
    nativeSessions: input => ({ sessions: input.sessions ?? null }),
    peekProvider: () => ({ providerId: 'acp', modelId: 'gemini-4-neon', stage: null, acp: { launch, stepId: stepOf(peekHost), hostId: peekHost, local: false, machine: machineOf(peekHost) } }),
    stageTurnInput: () => null,
    handoffBrief: () => ({ text: 'СВОДКА-ТРЕДА', throughSeq: 5 }),
    routeTurn: () => ({ action: 'run', stepId: stepOf(routeHost), hostId: routeHost, providerId: 'acp-antigravity-acp', modelId: 'gemini-4-neon', local: false, cwd: stageCwd, env: {},
      stage: { machine: machineOf(routeHost), provider: 'Antigravity', account: null, model: 'Gemini 4 Neon' }, notes: [] }),
    finishTurn: () => ({ notes: [] }),
  };
  const port: ServerPort = {
    async call<T>(method: string, input: unknown): Promise<T> {
      calls.push([method, input as Record<string, unknown>]);
      const handler = server[method];
      if (!handler) throw new Error(`нет ${method}`);
      return handler(input as Record<string, unknown>) as T;
    },
  };
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL(artifact).href,
    loadDeps: { cacheRoot: root, importModule: async url => await import(url) as Record<string, unknown> },
    feed: createTimelineFeed({ now: () => NOW }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
    socketDir: root,
    innerTimeoutMs: 30_000,
    noChildRecorder: true,
    log: line => logs.push(line),
  });
  const launcherLog = join(root, 'data', 'launcher', 'launcher.log');
  const waitFor = async (what: string, check: () => boolean, ms = 25_000) => {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) {
        const tail = existsSync(launcherLog) ? readFileSync(launcherLog, 'utf8').slice(-1500) : '-';
        assert.fail(`не дождались: ${what}\n${JSON.stringify(out.slice(-4)).slice(0, 1200)}\n${logs.slice(-10).join('\n').slice(0, 2000)}\nзапускатель:\n${tail}`);
      }
      await new Promise(r => setTimeout(r, 25));
    }
  };
  const options = { model: 'ch-opus.sub-neon', reasoningLevel: 'high', permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'automatic', permissionEscalation: 'ask',
    providerOptions: { cascade: { provider: 'acp', digests } } };
  const original = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  let pending = '';
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string' || !(pending || chunk.startsWith('{'))) return original(chunk, ...rest);
    const lines = (pending + chunk).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) bridge.ingestInnerOutput(`${line}\n`);
    const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  try {
    bridge.start?.({ pluginId: 'agentcli-subscriptions-cascade', dataDir: join(root, 'data'), tempDir: root });
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_itab', cwd: bridgeCwd, options, instructionMode: 'append' } }));
    await waitFor('thread/start', () => out.some(m => m.id === 2));
    assert.equal(out.find(m => m.id === 2)!.error, undefined, JSON.stringify(out.find(m => m.id === 2)));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: {
      threadId: 'thr_itab', providerThreadId: String((out.find(m => m.id === 2)!.result as Record<string, unknown>).providerThreadId), clientRequestId: 'creq_abcdefgh45', input: [{ type: 'text', text: 'WRITE hostname; pwd; ls | head -3' }], options,
    } }));
    await waitFor('ответ на turn/start', () => out.some(m => m.id === 3));
    assert.equal(out.find(m => m.id === 3)!.error, undefined, JSON.stringify(out.find(m => m.id === 3)));
    await waitFor('итог хода от реле', () => rest.some(r => r.method === 'finishTurn'));
    await waitFor('конец хода в ленте', () => JSON.stringify(out).includes('ответил'));

    // Реле: скрипт с именем команды агента, ступень и тред — в его окружении.
    assert.ok(existsSync(join(root, 'data', 'launcher', 'acp', 'node')), 'скрипт реле назван как команда агента (диалект provider-acp)');
    const sent = readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Record<string, any>; pwd: string });
    const init = sent.find(m => m.method === 'initialize')!;
    assert.deepEqual([init.params.clientCapabilities.fs, init.params.clientCapabilities.terminal], [{ readTextFile: false, writeTextFile: false }, false], 'файлы и shell — у агента на ступени');
    assert.equal(init.pwd, stageCwd, 'агент запущен в папке ступени');
    assert.equal(sent.find(m => m.method === 'session/new')!.params.cwd, stageCwd);
    assert.ok(existsSync(join(stageCwd, 'neon.txt')) && !existsSync(join(bridgeCwd, 'neon.txt')), 'правка — на ступени; домой её возвращает finishTurn');
    // BB видит пути машины треда.
    const deltas = JSON.stringify(out.filter(m => m.method === 'thread/delta'));
    assert.ok(deltas.includes(join(bridgeCwd, 'neon.txt')), 'путь правки в ленте — машины треда');
    assert.ok(!deltas.includes(stageCwd), 'путь ступени в ленту не попадает');
    // Подготовка и итог хода — запускатель (HTTP), мост каскада итог не дублирует.
    assert.deepEqual(rest.map(r => r.method).filter(m => m === 'syncTurn' || m === 'finishTurn'), ['syncTurn', 'finishTurn']);
    const finish = rest.find(r => r.method === 'finishTurn')!.body;
    assert.deepEqual([finish.threadId, finish.stepId, finish.hostId, finish.exitCode, finish.stageCwd], ['thr_itab', step, 'host_tru', 0, stageCwd]);
    assert.ok(!calls.some(([m]) => m === 'finishTurn'), 'мост каскада не пишет второй итог');
    assert.deepEqual(calls.filter(([m]) => m === 'routeTurn').map(([, i]) => i.provider), ['acp']);

    // Ход выбрал Neon другой машины, а сессия агента — на Tru: отказ с повтором, агент не трогается.
    const prompts = () => readFileSync(journal, 'utf8').trim().split('\n').filter(l => l.includes('"session/prompt"')).length;
    const providerThreadId = String((out.find(m => m.id === 2)!.result as Record<string, unknown>).providerThreadId);
    routeHost = 'host_ua';
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: {
      threadId: 'thr_itab', providerThreadId, clientRequestId: 'creq_abcdefgh46', input: [{ type: 'text', text: 'дальше' }], options,
    } }));
    await waitFor('отказ хода', () => out.some(m => m.id === 4));
    const refused = out.find(m => m.id === 4)!.error as Record<string, any>;
    assert.match(String(refused?.message), /ход перешёл на UA.*повторится в новой сессии/su, JSON.stringify(refused));
    assert.equal(prompts(), 1, 'агенту на Tru ход не ушёл');
    // Повтор: peekProvider тоже видит UA — новая сессия со сводкой треда через реле на UA.
    peekHost = 'host_ua';
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'turn/start', params: {
      threadId: 'thr_itab', providerThreadId, clientRequestId: 'creq_abcdefgh47', input: [{ type: 'text', text: 'дальше' }], options,
    } }));
    await waitFor('ответ на ход после перехода', () => out.some(m => m.id === 5));
    assert.equal(out.find(m => m.id === 5)!.error, undefined, JSON.stringify(out.find(m => m.id === 5)));
    await waitFor('итог хода на UA', () => rest.filter(r => r.method === 'finishTurn').length === 2);
    const all = readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Record<string, any> });
    assert.equal(all.filter(m => m.method === 'initialize').length, 2, 'новый агент — на новой машине');
    assert.match(JSON.stringify(all.filter(m => m.method === 'session/prompt').at(-1)!.params.prompt), /СВОДКА-ТРЕДА/u, 'новая сессия получила сводку треда');
    assert.deepEqual(rest.filter(r => r.method === 'syncTurn').map(r => r.body.hostId), ['host_tru', 'host_ua']);
    assert.deepEqual(rest.filter(r => r.method === 'finishTurn').map(r => r.body.hostId), ['host_tru', 'host_ua']);
  } finally {
    process.stdout.write = original as typeof process.stdout.write;
    bridge.onClose?.();
    await bridge.close();
    if (savedUrl === undefined) delete process.env.BB_SERVER_URL; else process.env.BB_SERVER_URL = savedUrl;
    await new Promise(resolve => http.close(resolve));
  }
});
