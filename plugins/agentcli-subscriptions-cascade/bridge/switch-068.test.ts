// 0.6.8, переходы между штатными мостами.
// 1) «dynamic tool request failed» у Codex в каскаде. Штатный мост объявляет `thread/identity`
// новой сессии до ответа на thread/start. Обёртка связывала нативный ID с внешним только после
// ответа, поэтому уведомление уходило с нативным ID и BB привязывал тред к нему. Вызов bb-инструмента
// (item/tool/call) обёртка уже переписывала на внешний ID, и демон BB не находил тред.
// Теперь identity открывающейся сессии уходит под внешним ID, и ID в identity и в item/tool/call
// одинаковы.
// 2) Сессия ступени не открылась, потому что её app-server на паузе (маршрут хода выбрал другую ступень):
// мост в том же ходе заново выбирает ступень и отдаёт ей то же задание; не вышло — повторяемый отказ.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createTimelineFeed } from './feed.ts';
import type { NativeSessions } from './route-contract.ts';
import { createCascadeBridge, type ServerPort } from './wrapper.ts';

type Msg = Record<string, unknown>;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function fixture(opts: { codexResumeId?: string; codexParked?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-identity-')));
  const digests: Record<string, string> = {};
  for (const [provider, pluginId] of [['claude-code', 'provider-claude-code'], ['codex', 'provider-codex']] as const) {
    const source = `// ${provider}`;
    digests[provider] = sha(source);
    mkdirSync(join(root, pluginId, digests[provider]!), { recursive: true });
    writeFileSync(join(root, pluginId, digests[provider]!, 'host.mjs'), source);
  }
  const out: Msg[] = [];
  let peek: 'claude-code' | 'codex' | (() => 'claude-code' | 'codex') = 'claude-code';
  let parked = opts.codexParked ?? 0;
  const calls: [string, Msg][] = [];
  const PARKED = 'Каскад подписок: app-server на паузе — Переход на Claude · Tru: ход повторится автоматически уже на Claude.';
  let saved: NativeSessions | null = null;
  let bridge!: ReturnType<typeof createCascadeBridge>;
  const emit = (m: unknown) => bridge.ingestInnerOutput(`${JSON.stringify(m)}\n`);
  const lines: Record<string, Msg[]> = { claude: [], codex: [] };
  const handle = (provider: 'claude' | 'codex') => (m: Msg) => {
    lines[provider]!.push(m);
    const params = (m.params ?? {}) as Msg;
    if (m.method === 'initialize') emit({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
    if (m.method === 'thread/start' && provider === 'codex' && parked > 0) {
      parked -= 1;
      // Как штатный мост Codex, когда запускатель держит app-server на паузе (runParkedCodex).
      emit({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: PARKED } });
      return;
    }
    if (m.method === 'thread/start') {
      const id = `${provider}-s1`;
      // Как штатные мосты BB: identity новой сессии — раньше ответа на thread/start.
      emit({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: params.threadId, providerThreadId: id, sessionRestorable: true } });
      emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: id, sessionRestorable: true } });
    }
    if (m.method === 'thread/resume') {
      const id = provider === 'codex' && opts.codexResumeId ? opts.codexResumeId : params.providerThreadId;
      emit({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: params.threadId, providerThreadId: id, sessionRestorable: true } });
      emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: id, sessionRestorable: true } });
    }
    if (m.method === 'turn/start') emit({ jsonrpc: '2.0', id: m.id, result: { providerTurnId: `${provider}-t` } });
  };
  const inners = { claude: handle('claude'), codex: handle('codex') };
  const port: ServerPort = {
    async call<T>(method: string, input: unknown): Promise<T> {
      const i = input as Msg;
      calls.push([method, i]);
      if (method === 'nativeSessions') { if (i.sessions) saved = i.sessions as NativeSessions; return { sessions: i.sessions ?? saved } as T; }
      if (method === 'peekProvider') { const p = typeof peek === 'function' ? peek() : peek; return { providerId: p, modelId: p === 'codex' ? 'gpt-6.2-sol' : null, stage: null } as T; }
      if (method === 'handoffBrief') return { text: 'SNAPSHOT', throughSeq: 3 } as T;
      return null as T;
    },
  };
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href,
    loadDeps: {
      cacheRoot: root,
      importModule: async url => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => (url.includes('provider-codex') ? inners.codex : inners.claude)(JSON.parse(l) as Msg) } }),
    },
    feed: createTimelineFeed({ now: () => 0 }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Msg); },
    socketDir: root,
    innerTimeoutMs: 2_000,
    noChildRecorder: true,
  });
  const options = { providerOptions: { cascade: { provider: 'claude-code', digests } } };
  const flush = () => new Promise(r => setTimeout(r, 20));
  return { bridge, out, lines, options, flush, emit, calls, setPeek: (p: typeof peek) => { peek = p; }, saved: () => saved };
}

const identities = (out: Msg[]) => out.filter(m => m.method === 'thread/identity').map(m => (m.params as Msg).providerThreadId);

test('переход на Codex: identity новой сессии до ответа thread/start уходит под внешним ID; item/tool/call — под тем же ID', async () => {
  const fx = fixture();
  const { bridge, out, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  const outer = ((out.find(m => m.id === 2)!.result) as { providerThreadId: string }).providerThreadId;
  assert.equal(outer, 'claude-s1');

  fx.setPeek('codex');
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: outer, clientRequestId: 'creq_1', input: [{ type: 'text', text: 'дальше' }], options } }));
  await fx.flush();
  assert.ok(fx.lines.codex!.some(m => m.method === 'thread/start'), 'у Codex новая сессия');
  assert.deepEqual(identities(out), ['claude-s1', 'claude-s1'], 'нативный codex-s1 наружу не уходит');

  // Codex вызывает bb-инструмент: запрос в BB — под тем же внешним ID, что и identity.
  fx.emit({ jsonrpc: '2.0', id: 'codex-call-1', method: 'item/tool/call', params: { providerThreadId: 'codex-s1', threadId: 'thr_1', turnId: 'codex-t', callId: 'call_1', tool: 'machine_status', arguments: {} } });
  const call = out.find(m => m.method === 'item/tool/call')!;
  assert.equal((call.params as Msg).providerThreadId, identities(out).at(-1));
  assert.equal((call.params as Msg).providerThreadId, 'claude-s1');
  await bridge.close();
});

test('после перехода мост пересоздал активную сессию (новый ID): BB остаётся на внешнем ID, сессия треда обновлена', async () => {
  const fx = fixture();
  const { bridge, out, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  fx.setPeek('codex');
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s1', clientRequestId: 'creq_1', input: [{ type: 'text', text: 'x' }], options } }));
  await fx.flush();
  // Штатный мост Codex сам пересоздал сессию (например, форк после смены настроек) и объявил её.
  fx.emit({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr_1', providerThreadId: 'codex-s9', sessionRestorable: true } });
  assert.equal(identities(out).at(-1), 'claude-s1');
  assert.equal(fx.saved()!.sessions.codex!.nativeId, 'codex-s9');
  fx.emit({ jsonrpc: '2.0', id: 'codex-call-2', method: 'item/tool/call', params: { providerThreadId: 'codex-s9', threadId: 'thr_1', turnId: 'codex-t', callId: 'call_2', tool: 'project_sync', arguments: {} } });
  assert.equal(((out.filter(m => m.method === 'item/tool/call').at(-1)!).params as Msg).providerThreadId, 'claude-s1');
  // Следующая команда треда уходит в новую сессию.
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/interrupt', params: { threadId: 'thr_1', providerThreadId: 'claude-s1' } }));
  await fx.flush();
  assert.equal(((fx.lines.codex!.at(-1)!).params as Msg).providerThreadId, 'codex-s9');
  await bridge.close();
});

test('тред без перехода: новый ID сессии уходит в BB как есть (BB сам перепривязывает тред)', async () => {
  const fx = fixture();
  const { bridge, out, options } = fx;
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...options, model: 'auto' } } }));
  await fx.flush();
  fx.emit({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr_1', providerThreadId: 'claude-s7', sessionRestorable: true } });
  assert.equal(identities(out).at(-1), 'claude-s7');
  fx.emit({ jsonrpc: '2.0', id: 'claude-call', method: 'item/tool/call', params: { providerThreadId: 'claude-s7', threadId: 'thr_1', turnId: null, callId: 'c', tool: 'machine_status' } });
  assert.equal(((out.filter(m => m.method === 'item/tool/call').at(-1)!).params as Msg).providerThreadId, 'claude-s7');
  await bridge.close();
});

const startTurn = (fx: ReturnType<typeof fixture>, id: number, text: string) =>
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'turn/start', params: { threadId: 'thr_1', providerThreadId: 'claude-s1', clientRequestId: `creq_${id}`, input: [{ type: 'text', text }], options: fx.options } }));

async function started(opts: Parameters<typeof fixture>[0]) {
  const fx = fixture(opts);
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_1', cwd: '/p', options: { ...fx.options, model: 'auto' } } }));
  await fx.flush();
  return fx;
}

test('сессия Codex на паузе: тот же ход заново выбирает ступень и выполняет то же задание, ошибки в BB нет', async () => {
  const fx = await started({ codexParked: 1 });
  // Первый выбор — Codex; маршрут хода (запускатель) увёл ход на другую ступень, второй выбор — Claude.
  const answers: ('claude-code' | 'codex')[] = ['codex', 'claude-code'];
  fx.setPeek(() => answers.shift() ?? 'claude-code');
  startTurn(fx, 3, 'первое задание');
  await fx.flush();
  const reply = fx.out.find(m => m.id === 3)!;
  assert.equal(reply.error, undefined, JSON.stringify(reply));
  const turns = fx.lines.claude!.filter(m => m.method === 'turn/start');
  assert.equal(turns.length, 1, 'ход выполнен в том же ходе BB');
  assert.deepEqual(((turns[0]!.params as Msg).input as { text: string }[]).map(i => i.text), ['первое задание']);
  assert.equal(fx.calls.filter(([m]) => m === 'peekProvider').length, 2);
  assert.ok(!fx.calls.some(([m]) => m === 'rememberRefusedInput'), 'задание не отложено — выполнено сразу');
  await fx.bridge.close();
});

test('сессия Codex на паузе и при повторном выборе: повторяемый отказ (автоповтор BB), задание сохранено', async () => {
  const fx = await started({ codexParked: 2 });
  fx.setPeek('codex');
  startTurn(fx, 3, 'первое задание');
  await fx.flush();
  const reply = fx.out.find(m => m.id === 3)! as { error?: { message: string; data?: { recovery?: { retryable: boolean } } } };
  assert.match(reply.error?.message ?? '', /app-server на паузе/u);
  assert.equal(reply.error?.data?.recovery?.retryable, true, 'ход повторится штатным автоповтором');
  assert.ok(fx.calls.some(([m]) => m === 'rememberRefusedInput'), 'ввод хода сохранён для повтора');
  assert.equal(fx.lines.claude!.filter(m => m.method === 'turn/start').length, 0);
  await fx.bridge.close();
});
