// 0.6.10: у подтредов на Neon с режимом треда «auto» ход падал provider/error «ACP does not support
// permission mode "auto"». Путь (журналы двух тредов Механика Чана): во время хода Neon приходит
// tell → BB шлёт turn/steer; обёртка пропускала его в штатный ACP-мост с сырыми options треда,
// мост ставил сообщение в очередь и на следующем prompt сверял режим — auto → ошибка, ход failed.
// Теперь steer берёт options хода ACP, а все строки в ACP-мост проходят рубеж acpSafeLine.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createTimelineFeed } from './feed.ts';
import type { NativeSessions } from './route-contract.ts';
import { acpSafeLine, createCascadeBridge, type ServerPort } from './wrapper.ts';

type Msg = Record<string, unknown>;
const here = dirname(fileURLToPath(import.meta.url));
const ACP_HOST = process.env.CASCADE_TEST_ACP_HOST ?? join(here, '..', '..', '..', '.scratch', 'bb-0.51.0', 'provider-acp', 'dist', 'host.js');
const AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs');
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const skip = existsSync(ACP_HOST) ? false : `нет host.js штатного ACP-моста (${ACP_HOST}); задайте CASCADE_TEST_ACP_HOST`;
const AUTO = { permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'automatic', permissionEscalation: 'ask' };
const NO_AUTO = /does not support permission mode/u;

test('acpSafeLine: auto → full в options любой команды; прочие режимы и строки без options — как есть', () => {
  const steer = acpSafeLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'turn/steer', params: { threadId: 't', options: { ...AUTO, model: 'm' } } }));
  assert.equal(steer.fixed, true);
  const options = (JSON.parse(steer.line) as { params: { options: Msg } }).params.options;
  assert.deepEqual([options.permissionMode, options.permissionScope, options.approvalReviewer, options.permissionEscalation, options.model], ['full', 'full', null, null, 'm']);
  for (const line of [
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'turn/start', params: { options: { permissionMode: 'accept-edits' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'thread/stop', params: { threadId: 't' } }),
    'не JSON',
  ]) assert.deepEqual(acpSafeLine(line), { line, fixed: false });
});

test('все пути в штатный ACP-мост: ни одна строка не уходит с режимом auto', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-acp-auto-')));
  const digests: Record<string, string> = { acp: sha('// acp'), 'claude-code': sha('// claude') };
  for (const [provider, source] of [['acp', '// acp'], ['claude-code', '// claude']] as const) {
    mkdirSync(join(root, `provider-${provider}`, digests[provider]!), { recursive: true });
    writeFileSync(join(root, `provider-${provider}`, digests[provider]!, 'host.mjs'), source);
  }
  const received: Msg[] = [];
  let bridge!: ReturnType<typeof createCascadeBridge>;
  const emit = (m: unknown) => bridge.ingestInnerOutput(`${JSON.stringify(m)}\n`);
  // Заглушка ACP-моста: как настоящий, отказывает на auto; запоминает всё, что пришло.
  const acp = (m: Msg) => {
    received.push(m);
    const params = (m.params ?? {}) as Msg;
    if (m.id === undefined) return;
    if ((params.options as Msg | undefined)?.permissionMode === 'auto') { emit({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'ACP does not support permission mode "auto".' } }); return; }
    if (m.method === 'thread/start' || m.method === 'thread/resume' || m.method === 'thread/fork') emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: 'acp-s1', sessionRestorable: true } });
    else emit({ jsonrpc: '2.0', id: m.id, result: { threadId: params.threadId } });
  };
  const claude = (m: Msg) => {
    if (m.id === undefined) return;
    if (m.method === 'thread/start' || m.method === 'thread/resume') emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: 'claude-s1', sessionRestorable: true } });
    else emit({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
  };
  let saved: NativeSessions | null = null;
  const route = { launch: { displayName: 'Тестовый Neon', command: '/bin/agy', args: ['acp'] } };
  const server: Record<string, (input: Msg) => unknown> = {
    nativeSessions: input => { if (input.sessions) saved = input.sessions as NativeSessions; return { sessions: input.sessions ?? saved }; },
    peekProvider: () => ({ providerId: 'acp', modelId: 'gemini-4-neon', stage: null, acp: route }),
    handoffBrief: () => ({ text: 'СВОДКА', throughSeq: 1 }),
    stageTurnInput: () => null,
    routeTurn: () => ({ action: 'run', stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', providerId: 'acp-antigravity-acp', modelId: 'gemini-4-neon', local: true, cwd: null, env: {},
      stage: { machine: 'Tru', provider: 'Antigravity', account: null, model: 'Gemini 4 Neon' }, notes: [] }),
    finishTurn: () => ({ notes: [] }),
  };
  const port: ServerPort = { async call<T>(method: string, input: unknown): Promise<T> { const h = server[method]; if (!h) throw new Error(`нет ${method}`); return h(input as Msg) as T; } };
  const out: Msg[] = [];
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL(join(root, 'self', 'x', 'host.mjs')).href,
    loadDeps: { cacheRoot: root, importModule: async url => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => (url.includes('provider-acp') ? acp : claude)(JSON.parse(l) as Msg) } }) },
    feed: createTimelineFeed({ now: () => 1 }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Msg); },
    socketDir: root,
    innerTimeoutMs: 5_000,
    noChildRecorder: true,
  });
  const call = async (id: number, method: string, params: Msg) => {
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    const until = Date.now() + 5_000;
    while (!out.some(m => m.id === id)) {
      if (Date.now() > until) assert.fail(`нет ответа на ${method}`);
      await new Promise(r => setTimeout(r, 10));
    }
    const answer = out.find(m => m.id === id)!;
    assert.equal(answer.error, undefined, `${method}: ${JSON.stringify(answer.error)}`);
  };
  const acpOpts = { ...AUTO, model: 'ch-opus.sub-neon', providerOptions: { cascade: { provider: 'acp', digests } } };
  const claudeOpts = { ...AUTO, model: 'ch-opus.sub-neon', providerOptions: { cascade: { provider: 'claude-code', digests } } };
  try {
    await call(1, 'initialize', {});
    // 1) Тред на Claude → ход переходит на Neon: сессия ACP (служебный thread/start) и turn/start.
    await call(2, 'thread/start', { threadId: 'thr_a', cwd: root, options: claudeOpts });
    await call(3, 'turn/start', { threadId: 'thr_a', providerThreadId: 'claude-s1', clientRequestId: 'creq_aaaaaaaa22', input: [{ type: 'text', text: 'задача' }], options: claudeOpts });
    // 2) Сообщение в идущий ход Neon (tell) — turn/steer с сырыми options треда.
    await call(4, 'turn/steer', { threadId: 'thr_a', providerThreadId: 'claude-s1', clientRequestId: 'creq_aaaaaaaa23', input: [{ type: 'text', text: 'уточнение' }], options: claudeOpts });
    // 3) Возобновление после паузы и следующий ход на той же ступени.
    await call(5, 'thread/resume', { threadId: 'thr_a', providerThreadId: 'claude-s1', cwd: root, options: claudeOpts });
    await call(6, 'turn/start', { threadId: 'thr_a', providerThreadId: 'claude-s1', clientRequestId: 'creq_aaaaaaaa24', input: [{ type: 'text', text: 'ещё' }], options: claudeOpts });
    // 4) Тред сразу на Neon: старт, форк, steer без запомненного хода (обёртка перезапущена).
    await call(7, 'thread/start', { threadId: 'thr_b', cwd: root, options: acpOpts });
    await call(8, 'thread/fork', { threadId: 'thr_c', sourceProviderThreadId: 'acp-s1', cwd: root, options: acpOpts });
    await call(9, 'turn/steer', { threadId: 'thr_b', providerThreadId: 'acp-s1', clientRequestId: 'creq_bbbbbbbb22', input: [{ type: 'text', text: 'в ход' }], options: acpOpts });
    const methods = received.map(m => String(m.method ?? 'ответ'));
    for (const m of ['thread/start', 'turn/start', 'turn/steer', 'thread/resume', 'thread/fork']) assert.ok(methods.includes(m), `до ACP-моста дошёл ${m}: ${methods.join(',')}`);
    const withAuto = received.filter(m => ((m.params as Msg | undefined)?.options as Msg | undefined)?.permissionMode === 'auto');
    assert.deepEqual(withAuto.map(m => m.method), [], 'ни одной строки с auto');
    // steer хода Neon — с options этого хода: запуск агента и модель Neon, режим full.
    const steer = received.find(m => m.method === 'turn/steer' && (m.params as Msg).threadId === 'thr_a')!;
    const turn = received.find(m => m.method === 'turn/start' && (m.params as Msg).threadId === 'thr_a')!;
    assert.deepEqual((steer.params as Msg).options, (turn.params as Msg).options, 'steer — с options хода ACP');
    assert.equal(((steer.params as Msg).options as Msg).permissionMode, 'full');
    const steerB = received.find(m => m.method === 'turn/steer' && (m.params as Msg).threadId === 'thr_b')!;
    assert.ok((((steerB.params as Msg).options as Msg).providerOptions as Msg).acpLaunchSpec, 'steer без хода — запуск агента ступени из маршрута');
  } finally {
    await bridge.close();
  }
});

test('настоящий ACP-мост: tell в идущий ход Neon в режиме auto — сообщение доходит до агента, ход не падает', { skip }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-acp-steer-')));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const journal = join(root, 'agent.jsonl');
  const acpSource = readFileSync(ACP_HOST);
  const digests: Record<string, string> = { acp: sha(acpSource), 'claude-code': sha('// claude') };
  mkdirSync(join(root, 'provider-acp', digests.acp!), { recursive: true });
  writeFileSync(join(root, 'provider-acp', digests.acp!, 'host.mjs'), acpSource);
  mkdirSync(join(root, 'provider-claude-code', digests['claude-code']!), { recursive: true });
  writeFileSync(join(root, 'provider-claude-code', digests['claude-code']!, 'host.mjs'), '// claude');
  const out: Msg[] = [];
  const calls: string[] = [];
  let bridge!: ReturnType<typeof createCascadeBridge>;
  const emit = (m: unknown) => bridge.ingestInnerOutput(`${JSON.stringify(m)}\n`);
  const claude = (m: Msg) => {
    const params = (m.params ?? {}) as Msg;
    if (m.method === 'initialize') emit({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
    if (m.method === 'thread/start') emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: 'claude-s1', sessionRestorable: true } });
    if (m.method === 'turn/start') emit({ jsonrpc: '2.0', id: m.id, result: { threadId: params.threadId } });
  };
  let saved: NativeSessions | null = null;
  const server: Record<string, (input: Msg) => unknown> = {
    nativeSessions: input => { if (input.sessions) saved = input.sessions as NativeSessions; return { sessions: input.sessions ?? saved }; },
    peekProvider: () => ({ providerId: 'acp', modelId: 'gemini-4-neon', stage: null, acp: { launch: { displayName: 'Тестовый Neon', command: process.execPath, args: [AGENT, journal] } } }),
    handoffBrief: () => ({ text: 'СВОДКА', throughSeq: 1 }),
    stageTurnInput: () => null,
    routeTurn: () => ({ action: 'run', stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', providerId: 'acp-antigravity-acp', modelId: 'gemini-4-neon', local: true, cwd: null, env: {},
      stage: { machine: 'Tru', provider: 'Antigravity', account: null, model: 'Gemini 4 Neon' }, notes: [] }),
    finishTurn: () => ({ notes: [] }),
  };
  const port: ServerPort = { async call<T>(method: string, input: unknown): Promise<T> { calls.push(method); const h = server[method]; if (!h) throw new Error(`нет ${method}`); return h(input as Msg) as T; } };
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL(join(root, 'self', 'x', 'host.mjs')).href,
    loadDeps: { cacheRoot: root, importModule: async url => url.includes('provider-acp') ? await import(url) as Msg : ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => claude(JSON.parse(l) as Msg) } }) },
    feed: createTimelineFeed({ now: () => 1 }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Msg); },
    socketDir: root,
    innerTimeoutMs: 20_000,
    noChildRecorder: true,
  });
  const waitFor = async (what: string, check: () => boolean, ms = 15_000) => {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) assert.fail(`не дождались: ${what}\n${JSON.stringify(out.slice(-6)).slice(0, 1500)}`);
      await new Promise(r => setTimeout(r, 25));
    }
  };
  const options = { model: 'ch-opus.sub-neon', ...AUTO, providerOptions: { cascade: { provider: 'claude-code', digests } } };
  // Штатный мост пишет в stdout процесса — строки JSON-RPC перехватываем мосту каскада.
  const original = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  let pending = '';
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    if (typeof chunk !== 'string' || !(pending || chunk.startsWith('{'))) return original(chunk, ...rest);
    const lines = (pending + chunk).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) bridge.ingestInnerOutput(`${line}\n`);
    (rest.find(arg => typeof arg === 'function') as (() => void) | undefined)?.();
    return true;
  }) as typeof process.stdout.write;
  const prompts = () => existsSync(journal) ? readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Msg }).filter(m => m.method === 'session/prompt') : [];
  try {
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_neon', cwd, options, instructionMode: 'append' } }));
    await waitFor('thread/start', () => out.some(m => m.id === 2));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: {
      threadId: 'thr_neon', providerThreadId: 'claude-s1', clientRequestId: 'creq_steeraut23', input: [{ type: 'text', text: 'SLOW задача' }], options,
    } }));
    await waitFor('первый prompt агенту', () => prompts().length === 1);
    // Агент ещё отвечает (SLOW) — tell: turn/steer с options треда как у BB (режим auto).
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/steer', params: {
      threadId: 'thr_neon', providerThreadId: 'claude-s1', clientRequestId: 'creq_steeraut24', expectedTurnId: 'turn-bb-1', input: [{ type: 'text', text: 'дополнение владельца' }], options,
    } }));
    await waitFor('ответ на steer', () => out.some(m => m.id === 4));
    assert.equal(out.find(m => m.id === 4)!.error, undefined, JSON.stringify(out.find(m => m.id === 4)));
    await waitFor('второй prompt — сообщение из очереди', () => prompts().length === 2);
    await waitFor('конец хода', () => calls.includes('finishTurn'));
    assert.match(JSON.stringify(prompts()[1]!.params.prompt), /дополнение владельца/u);
    assert.ok(!NO_AUTO.test(JSON.stringify(out)), `нет ошибки режима auto: ${JSON.stringify(out).match(/.{200}does not support.{50}/u)?.[0] ?? ''}`);
    const deltas = out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: Msg[] }).deltas);
    assert.ok(!deltas.some(d => d.kind === 'turn.boundary' && d.status === 'failed'), 'ход не упал');
  } finally {
    process.stdout.write = original as typeof process.stdout.write;
    bridge.onClose?.();
    await bridge.close();
  }
});
