// 0.5.0: ход на ступени Neon идёт через штатный ACP-мост BB (provider-acp) с тестовым
// ACP-агентом (fixtures/fake-acp-agent.mjs). Мост — настоящий host.js provider-acp:
// CASCADE_TEST_ACP_HOST или .scratch/bb-0.51.0/provider-acp/dist/host.js в корне репозитория
// (там его нет в Git). Нет файла — тест пропускается с причиной; остальные тесты от него не зависят.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createTimelineFeed } from './feed.ts';
import type { NativeSessions } from './route-contract.ts';
import { createCascadeBridge, isAcpQuotaError, optionsFor, type ServerPort } from './wrapper.ts';

const here = dirname(fileURLToPath(import.meta.url));
const ACP_HOST = process.env.CASCADE_TEST_ACP_HOST ?? join(here, '..', '..', '..', '.scratch', 'bb-0.51.0', 'provider-acp', 'dist', 'host.js');
const AGENT = join(here, 'fixtures', 'fake-acp-agent.mjs');
const NOW = Date.parse('2026-12-05T12:00:00Z');
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const skip = existsSync(ACP_HOST) ? false : `нет host.js штатного ACP-моста (${ACP_HOST}); задайте CASCADE_TEST_ACP_HOST`;

test('options ACP: запуск агента из customAgents без env, режим auto/full → full, accept-edits → accept-edits, модель Neon по effort (max → xhigh, по умолчанию high)', () => {
  const route = { launch: { displayName: 'Прямой Gemini', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] } };
  const low = optionsFor({ model: 'ch-opus.sub-neon', reasoningLevel: 'low', providerOptions: { cascade: { digests: {} } } }, 'acp', 'gemini-4-neon', route);
  assert.deepEqual([low.model, low.reasoningLevel], ['gemini-4-neon', 'low']);
  assert.deepEqual((low.providerOptions as Record<string, unknown>).acpLaunchSpec, { displayName: 'Прямой Gemini', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'], env: {} }, 'запуск — как в customAgents, без условий по режиму');
  const max = optionsFor({ reasoningLevel: 'max' }, 'acp', 'gemini-4-neon-high', route);
  assert.deepEqual([max.model, max.reasoningLevel], ['gemini-4-neon', 'xhigh'], 'старая ячейка с вариантом сводится к базе');
  const none = optionsFor({}, 'acp', null, route);
  assert.deepEqual([none.model, none.reasoningLevel], ['gemini-4-neon', 'high']);
  // Режим моста Neon: тред auto или full → full; accept-edits → accept-edits (решение владельца 05.12.2026).
  const mode = (o: Record<string, unknown>) => [o.permissionMode, o.permissionScope, o.approvalReviewer, o.permissionEscalation];
  const auto = optionsFor({ permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'automatic', permissionEscalation: 'ask' }, 'acp', null, route);
  assert.deepEqual(mode(auto), ['full', 'full', null, null]);
  assert.deepEqual(mode(optionsFor({ permissionMode: 'full', permissionScope: 'full', approvalReviewer: null, permissionEscalation: null }, 'acp', null, route)), ['full', 'full', null, null]);
  assert.deepEqual(mode(optionsFor({ permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask' }, 'acp', null, route)), ['accept-edits', 'workspace', 'user', 'ask']);
  for (const o of [auto, optionsFor({ permissionMode: 'accept-edits' }, 'acp', null, route)]) {
    assert.deepEqual(((o.providerOptions as Record<string, any>).acpLaunchSpec).args, ['acp', '--dangerously-skip-permissions'], 'флаг не зависит от режима');
  }
  assert.equal(optionsFor({ permissionMode: 'auto' }, 'codex', null).permissionMode, 'auto', 'другие провайдеры — без изменений');
  assert.equal(isAcpQuotaError('RESOURCE_EXHAUSTED: Gemini quota exceeded'), true);
  assert.equal(isAcpQuotaError('permission denied'), false);
});

test('ход Neon через штатный ACP-мост: тред на Claude → ход на Neon (агент, модель по effort, маршрут и итог хода)', { skip }, async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-acp-')));
  const cwd = join(root, 'project');
  mkdirSync(cwd);
  const journal = join(root, 'agent.jsonl');
  // Кэш артефактов как у демона: provider-acp/<sha>/host.mjs — настоящий мост; Claude — заглушка.
  const acpSource = readFileSync(ACP_HOST);
  const digests: Record<string, string> = { acp: sha(acpSource), 'claude-code': sha('// claude') };
  mkdirSync(join(root, 'provider-acp', digests.acp!), { recursive: true });
  writeFileSync(join(root, 'provider-acp', digests.acp!, 'host.mjs'), acpSource);
  mkdirSync(join(root, 'provider-claude-code', digests['claude-code']!), { recursive: true });
  writeFileSync(join(root, 'provider-claude-code', digests['claude-code']!, 'host.mjs'), '// claude');

  const out: Record<string, unknown>[] = [];
  const logs: string[] = [];
  const calls: [string, Record<string, unknown>][] = [];
  let bridge!: ReturnType<typeof createCascadeBridge>;
  const emit = (m: unknown) => bridge.ingestInnerOutput(`${JSON.stringify(m)}\n`);
  const claude = (m: Record<string, unknown>) => {
    const params = (m.params ?? {}) as Record<string, unknown>;
    if (m.method === 'initialize') emit({ jsonrpc: '2.0', id: m.id, result: { ok: true } });
    if (m.method === 'thread/start') emit({ jsonrpc: '2.0', id: m.id, result: { providerThreadId: 'claude-s1', sessionRestorable: true } });
    if (m.method === 'turn/start') emit({ jsonrpc: '2.0', id: m.id, result: { threadId: params.threadId } });
  };
  let saved: NativeSessions | null = null;
  const server: Record<string, (input: Record<string, unknown>) => unknown> = {
    nativeSessions: input => { if (input.sessions) saved = input.sessions as NativeSessions; return { sessions: input.sessions ?? saved }; },
    peekProvider: () => ({ providerId: 'acp', modelId: 'gemini-4-neon', stage: null, acp: { launch: { displayName: 'Тестовый Neon', command: process.execPath, args: [AGENT, journal] } } }),
    handoffBrief: () => ({ text: 'СВОДКА-ТРЕДА', throughSeq: 3 }),
    stageTurnInput: () => null,
    routeTurn: input => ({ action: 'run', stepId: 'host_tru:acp-antigravity-acp:*', hostId: 'host_tru', providerId: 'acp-antigravity-acp', modelId: 'gemini-4-neon', local: true, cwd: null, env: {},
      stage: { machine: 'Tru', provider: 'Antigravity', account: null, model: 'Gemini 4 Neon' }, notes: [], ...(input.provider === 'acp' ? {} : { action: 'refuse', message: 'не тот мост' }) }),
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
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL(join(root, 'self', 'x', 'host.mjs')).href,
    loadDeps: {
      cacheRoot: root,
      importModule: async url => url.includes('provider-acp')
        ? await import(url) as Record<string, unknown>
        : ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => claude(JSON.parse(l) as Record<string, unknown>) } }),
    },
    feed: createTimelineFeed({ now: () => NOW }),
    server: port,
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
    socketDir: root,
    innerTimeoutMs: 20_000,
    noChildRecorder: true,
    log: line => logs.push(line),
  });
  const waitFor = async (what: string, check: () => boolean, ms = 15_000) => {
    const until = Date.now() + ms;
    while (!check()) {
      if (Date.now() > until) assert.fail(`не дождались: ${what}\n${JSON.stringify(out.slice(-6)).slice(0, 1500)}\n${logs.slice(-12).join('\n').slice(0, 2500)}\n${calls.map(c => c[0]).join(',')}`);
      await new Promise(r => setTimeout(r, 25));
    }
  };
  // Параметры как у BB: режим разрешений, инструкции треда (схема штатного моста строгая).
  const options = { model: 'ch-opus.sub-neon', reasoningLevel: 'low', permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'automatic', permissionEscalation: 'ask',
    providerOptions: { cascade: { provider: 'claude-code', digests } } };
  // Штатный мост пишет в stdout процесса (в работе его перехватывает мост каскада): строки
  // JSON-RPC — мосту каскада, остальное (отчёт node:test) — как было.
  const original = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
  let pending = '';
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    // Отчёт node:test идёт двоичными кадрами — их не трогаем.
    if (typeof chunk !== 'string' || !(pending || chunk.startsWith('{'))) return original(chunk, ...rest);
    const lines = (pending + chunk).split('\n');
    pending = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) bridge.ingestInnerOutput(`${line}\n`);
    const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  }) as typeof process.stdout.write;
  try {
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    // 0.6.30: навыки BB приходят до первой сессии и должны дойти до агента Neon.
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 90, method: 'skills/configure', params: { roots: [{ id: 'bb', path: '/skills', skills: [{ name: 'design-studio', description: 'дизайн' }] }] } }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 'thr_neon', cwd, options, instructionMode: 'append' } }));
    await waitFor('thread/start', () => out.some(m => m.id === 2));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: {
      threadId: 'thr_neon', providerThreadId: 'claude-s1', clientRequestId: 'creq_abcdefgh23', input: [{ type: 'text', text: 'сделай задачу' }], options,
    } }));
    await waitFor('ответ на turn/start', () => out.some(m => m.id === 3));
    const answer = out.find(m => m.id === 3)!;
    assert.equal(answer.error, undefined, `${JSON.stringify(answer.error)}\n${logs.join("\n").slice(-2500)}`);
    await waitFor('конец хода Neon', () => calls.some(([m]) => m === 'finishTurn'));

    const sent = readFileSync(journal, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Record<string, unknown> });
    const methods = sent.map(m => m.method);
    assert.ok(methods.includes('initialize') && methods.includes('session/new'), methods.join(','));
    // R5: effort треда low → уровень рассуждения Neon low штатной опцией сессии ACP (модель gemini-4-neon уже выбрана).
    const configSet = sent.filter(m => m.method === 'session/set_config_option').map(m => `${m.params.configId}=${m.params.value}`);
    assert.ok(configSet.includes('thought_level=low'), configSet.join(','));
    assert.ok(!configSet.some(o => o.startsWith('model=') && o !== 'model=gemini-4-neon'), configSet.join(','));
    const prompt = sent.find(m => m.method === 'session/prompt')!;
    const text = JSON.stringify(prompt.params.prompt);
    assert.match(text, /СВОДКА-ТРЕДА/u, 'сводка треда при переходе Claude → Neon');
    assert.match(text, /сделай задачу/u);
    assert.match(JSON.stringify(sent), /design-studio: дизайн \(SKILL\.md: \/skills\/design-studio\/SKILL\.md\)/u, 'навыки BB в инструкциях агента (0.6.30)');
    // Маршрут хода спросил сам мост каскада (запускателя у ACP нет), итог — серверу.
    const route = calls.find(([m]) => m === 'routeTurn')![1];
    assert.deepEqual([route.provider, route.requestedModel, route.turnKey], ['acp', 'ch-opus.sub-neon', 'creq_abcdefgh23']);
    const finish = calls.find(([m]) => m === 'finishTurn')![1];
    assert.deepEqual([finish.stepId, finish.exitCode, (finish.limits as unknown[]).length], ['host_tru:acp-antigravity-acp:*', 0, 0]);
    // Ответ агента дошёл до BB от имени каскада; сессии треда: Claude и ACP.
    const deltas = out.filter(m => m.method === 'thread/delta').flatMap(m => ((m.params as Record<string, unknown>).deltas as Record<string, unknown>[]));
    assert.ok(JSON.stringify(deltas).includes('ответил'), 'текст агента в ленте');
    assert.ok(!JSON.stringify(out).includes('"providerId":"acp-'), 'ID провайдера ACP не утекает в BB');
    const sessions = saved as NativeSessions | null;
    assert.equal(sessions?.active, 'acp');
    assert.deepEqual(Object.keys(sessions?.sessions ?? {}).sort(), ['acp', 'claude-code']);

    // Ошибка квоты в ходе Neon — finishTurn с лимитом (ступень исчерпана, следующий ход ниже по цепочке).
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: {
      threadId: 'thr_neon', providerThreadId: 'claude-s1', clientRequestId: 'creq_abcdefgh34', input: [{ type: 'text', text: 'QUOTA' }], options,
    } }));
    await waitFor('второй итог хода', () => calls.filter(([m]) => m === 'finishTurn').length === 2);
    const spent = calls.filter(([m]) => m === 'finishTurn')[1]![1];
    assert.equal((spent.limits as { status: string }[])[0]?.status, 'rejected', JSON.stringify(spent));
    assert.equal(spent.exitCode, 1);
  } finally {
    process.stdout.write = original as typeof process.stdout.write;
    // Как при закрытии моста BB: штатные мосты закрываются, ACP-агент завершается.
    bridge.onClose?.();
    await bridge.close();
  }
});
