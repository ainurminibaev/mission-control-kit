// Запускатель: его путь штатный мост получает вместо CLI
// (BB_CLAUDE_CODE_EXECUTABLE; для Codex — BB_CODEX_BRIDGE_APP_SERVER_COMMAND).
// На каждый запуск CLI:
//   1. спрашивает сервер каскада (routeTurn): на какой ступени и с какой моделью;
//   2. пишет события для ленты в сокет моста (строки переключения и синхронизации);
//   3. запускает нативный CLI — здесь же или на машине ступени через терминал BB;
//   4. переносит файл сессии для --resume туда и обратно (у каждой машины свой ~/.claude);
//   5. сообщает итог (finishTurn): события лимита, сбой канала, синхронизация после хода.
// Если сервер каскада не ответил — ход НЕ запускается (код 75, понятный текст):
// штатный CLI этой машины мог бы молча уйти на исчерпанную ступень. Штатно
// (без каскада) запускаются только служебные вызовы CLI и запуск вне треда.
import { stageImages } from './stage-images.ts';
import { imageDir, remoteImages } from './remote-images.ts';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import { dirname } from 'node:path';
import {
  answerConfirmationOutputSchema, routeNoteSchema, routeTurnAsyncOutputSchema, routeTurnOutputSchema, syncTurnAsyncOutputSchema,
  type ChoosePrompt, type ConfirmPrompt, type LimitObservation, type NativeProvider, type RouteNote, type RouteTurnOutput, type RoutedTurn,
} from '../bridge/route-contract.ts';
import { parseBridgeAnswer, parseChoiceAnswer, resolveRoute, type BridgeAnswer, type ChoiceAnswer } from './confirm.ts';
import { rewriteLine, runParkedCodex, startCodexRelay } from './codex-relay.ts';
import { isAcpQuotaError, startAcpRelay } from './acp-relay.ts';
import type { PathPair } from './path-map.ts';
import { bundlesEnabled, claudeSessionInfo, claudeSessionPath, flagValue, forkSessionLines, hasConversation, probeArgs, remoteArgs, remoteEnv, replaceModel, resumeOrStart, sanitizeClaudeSettings, type RemoteArgsOverrides } from './cli-args.ts';
import { filterClaudeStdinLine, filterMcpConfigArg, type BbBridgeSpawnSpec, type CatalogSourceInfo } from './mcp-filter.ts';
import {
  collectPersonalBundles,
  DEFAULT_DELIVERY_DEADLINE_MS,
  deliveryBudget,
  deliverBundleFile,
  deliverBundleText,
  deliverSkillRoot,
  formatPersonalSkillsBlock,
  readPersonalInstructionsFor,
  type InstructionHashes,
  type SkillRpcCall,
} from '../sync/skills.ts';
import { spawn } from 'node:child_process';
import { resolveRealExecutable, runLocal } from './local.ts';
import { RemoteRunError, runRemote } from './remote.ts';
import { lineSink, runSessionRelay, syntheticRefusal, type StageChild } from './session-relay.ts';
import { httpTerminalApi } from './terminal-api.ts';
import { expandReceipt } from './input-receipt.ts';

export const LAUNCHER_ENV = {
  main: 'CASCADE_LAUNCHER_MAIN',
  provider: 'CASCADE_LAUNCHER_PROVIDER',
  self: 'CASCADE_LAUNCHER_SELF',
  feed: 'CASCADE_FEED_SOCKET',
  log: 'CASCADE_LAUNCHER_LOG',
  pluginId: 'CASCADE_PLUGIN_ID',
} as const;

/** Текст отказа, когда сервер каскада не ответил: ход не запущен. */
export function serverDownMessage(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Ход не запущен: Каскад подписок → маршрут: сервер каскада не ответил (${reason.slice(0, 200)}) — ход не запущен, чтобы не уйти на ступень без проверки лимита. Повторите ход; если повторяется — проверьте, что плагин «Каскад подписок» включён (bb plugin list).`;
}

export interface LauncherIo {
  env: NodeJS.ProcessEnv;
  argv: string[];
  cwd: string;
  fetch: typeof fetch;
  stdin: NodeJS.ReadableStream;
  stdout: { write(data: Buffer | string): unknown };
  stderr: { write(data: Buffer | string): unknown };
  now(): number;
  /** Остановка запускателя (SIGTERM от штатного моста): CLI ступени останавливается и там. */
  signal?: AbortSignal;
  /** 0.4.6: pid процесса запускателя и его родителя — мост узнаёт по ним тред app-server. */
  pid?: number;
  ppid?: number;
}

function logLine(io: LauncherIo, message: string): void {
  const file = io.env[LAUNCHER_ENV.log];
  if (!file) return;
  try { writeFileSync(file, `${new Date(io.now()).toISOString()} pid=${process.pid} ${message}\n`, { flag: 'a' }); } catch { /* лог не обязателен */ }
}

async function callServer<T>(io: LauncherIo, method: string, input: unknown, timeoutMs: number): Promise<T> {
  const base = io.env.BB_SERVER_URL;
  if (!base) throw new Error('нет BB_SERVER_URL в окружении сессии');
  const pluginId = io.env[LAUNCHER_ENV.pluginId] || 'agentcli-subscriptions-cascade';
  const response = await io.fetch(`${base.replace(/\/+$/u, '')}/api/v1/plugins/${pluginId}/rpc/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await response.json().catch(() => null) as { ok?: boolean; result?: T; error?: { message?: string } } | null;
  if (!response.ok || !json?.ok) throw new Error(json?.error?.message ?? `HTTP ${response.status}`);
  return json.result as T;
}

/** Короткие запросы по билету. Долгий перенос вложений ограничен только таймаутом отдельной части. */
async function byTicket<T>(
  io: LauncherIo, method: 'routeTurn' | 'syncTurn', input: unknown,
  schema: { parse(raw: unknown): T | { action: 'pending'; ticket: string } }, requestMs: number,
): Promise<T> {
  const pending = (reply: T | { action: 'pending'; ticket: string }): reply is { action: 'pending'; ticket: string } =>
    typeof reply === 'object' && reply !== null && 'action' in reply && reply.action === 'pending';
  let reply = schema.parse(await callServer<unknown>(io, method, { ...(input as Record<string, unknown>), async: true }, requestMs));
  while (pending(reply)) {
    reply = schema.parse(await callServer<unknown>(io, `${method}Result`, { ticket: reply.ticket }, requestMs));
  }
  return reply;
}

export function routeByTicket(io: LauncherIo, input: unknown, requestMs = 60_000): Promise<RouteTurnOutput> {
  return byTicket<RouteTurnOutput>(io, 'routeTurn', input, routeTurnAsyncOutputSchema, requestMs);
}

export async function routeWithProgress(io: LauncherIo, threadId: string, input: unknown, pollMs = 1_500): Promise<RouteTurnOutput> {
  const route = routeByTicket(io, input);
  let settled = false;
  void route.finally(() => { settled = true; }).catch(() => undefined);
  let last = '';
  const poll = async () => {
    while (!settled) {
      await Promise.race([new Promise(resolve => { const t = setTimeout(resolve, pollMs); (t as { unref?: () => void }).unref?.(); }), route.catch(() => undefined)]);
      if (settled) break;
      const progress = await callServer<{ note: unknown }>(io, 'turnProgress', { threadId }, 5_000).catch(() => null);
      const parsed = progress?.note ? routeNoteSchema.safeParse(progress.note) : null;
      if (!parsed?.success || settled) continue;
      const key = JSON.stringify(parsed.data);
      if (key === last) continue;
      last = key;
      await sendFeed(io, threadId, [parsed.data]);
    }
  };
  const poller = poll();
  try { return await route; } finally { settled = true; await poller.catch(() => undefined); }
}

/**
 * Чей это app-server Codex: спросить мост каскада (сокет ленты) по pid процесса.
 * 0.4.6 (Д2): запасного «тред из окружения» больше нет — окружение процесса — копия
 * общего окружения моста и могло нести чужой тред. Адрес сервера — общий, его можно.
 */
export type BridgeWho = ({ threadId: string } | { maintenance: true } | { error: string }) & { serverUrl?: string | null };

export function askBridgeThread(io: Pick<LauncherIo, 'env' | 'pid' | 'ppid'>, timeoutMs = 5_000): Promise<BridgeWho> {
  const path = io.env[LAUNCHER_ENV.feed];
  const fallbackServer = io.env.CASCADE_SERVER_URL ?? null;
  const fallback = (error: string): BridgeWho => ({ error, serverUrl: fallbackServer });
  if (!path) return Promise.resolve(fallback('нет сокета моста'));
  return new Promise(resolve => {
    let buffer = '';
    let settled = false;
    const finish = (value: BridgeWho) => { if (settled) return; settled = true; socket.destroy(); resolve(value); };
    const socket = connect(path);
    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish(fallback('мост не ответил')));
    socket.on('error', error => finish(fallback(error.message)));
    socket.on('data', chunk => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl === -1) return;
      try {
        const answer = JSON.parse(buffer.slice(0, nl)) as { threadId?: unknown; maintenance?: unknown; serverUrl?: unknown };
        const serverUrl = typeof answer.serverUrl === 'string' && answer.serverUrl ? answer.serverUrl : fallbackServer;
        if (typeof answer.threadId === 'string') finish({ threadId: answer.threadId, serverUrl });
        else if (answer.maintenance === true) finish({ maintenance: true, serverUrl });
        else finish({ error: typeof (answer as { error?: unknown }).error === 'string' ? String((answer as { error: string }).error).slice(0, 200) : 'непонятный ответ моста', serverUrl });
      } catch { finish({ error: 'непонятный ответ моста' }); }
    });
    socket.on('connect', () => socket.write(`${JSON.stringify({ whoami: 'codex', pid: io.pid ?? null, ppid: io.ppid ?? null })}\n`));
  });
}

/** События для ленты: в сокет моста; моста нет — молча пропускаем. */
function sendFeed(io: LauncherIo, threadId: string, notes: readonly RouteNote[]): Promise<void> {
  const path = io.env[LAUNCHER_ENV.feed];
  if (!path || notes.length === 0) return Promise.resolve();
  // 0.6.10: строки, не дошедшие до моста, видны в журнале запускателя (раньше терялись молча).
  return new Promise(resolve => {
    const socket = connect(path);
    let sent = false;
    const done = (problem: string | null) => {
      if (problem && !sent) logLine(io, `feed ${notes.map(n => n.kind).join(',')} → ${path}: не доставлено (${problem})`);
      socket.destroy();
      resolve();
    };
    socket.setTimeout(2_000, () => done('мост не принял за 2 с'));
    socket.on('error', error => done(error.message));
    socket.on('connect', () => socket.end(`${JSON.stringify({ threadId, notes })}\n`, () => { sent = true; done(null); }));
  });
}

/**
 * Карточка подтверждения: запрос мосту через тот же сокет, ответ — строкой
 * обратно. Таймаута нет: ход ждёт владельца. Нет сокета или он закрылся без
 * ответа — unavailable (ход не идёт, тред цел).
 */
export function askBridge(io: Pick<LauncherIo, 'env'>, threadId: string, prompt: ConfirmPrompt, turnKey: string): Promise<BridgeAnswer> {
  const path = io.env[LAUNCHER_ENV.feed];
  if (!path) return Promise.resolve({ action: 'unavailable', reason: 'мост каскада не дал сокет для карточки' });
  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    const finish = (answer: BridgeAnswer) => { if (settled) return; settled = true; socket.destroy(); resolve(answer); };
    const socket = connect(path);
    socket.setEncoding('utf8');
    socket.on('error', error => finish({ action: 'unavailable', reason: `сокет моста: ${error.message}` }));
    socket.on('close', () => finish({ action: 'unavailable', reason: 'мост закрыл карточку без ответа' }));
    socket.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      let value: unknown = null;
      try { value = JSON.parse(buffer.slice(0, newline)); } catch { /* ниже — unavailable */ }
      finish(parseBridgeAnswer(value));
    });
    socket.on('connect', () => socket.write(`${JSON.stringify({ threadId, turnKey, confirm: prompt })}\n`));
  });
}

/** 0.6.0: карточка выбора профиля (неизвестный ID модели треда) — тем же сокетом моста. */
export function askBridgeChoice(io: Pick<LauncherIo, 'env'>, threadId: string, prompt: ChoosePrompt, turnKey: string): Promise<ChoiceAnswer> {
  const path = io.env[LAUNCHER_ENV.feed];
  if (!path) return Promise.resolve({ action: 'unavailable', reason: 'мост каскада не дал сокет для карточки' });
  return new Promise(resolve => {
    let settled = false;
    let buffer = '';
    const finish = (answer: ChoiceAnswer) => { if (settled) return; settled = true; socket.destroy(); resolve(answer); };
    const socket = connect(path);
    socket.setEncoding('utf8');
    socket.on('error', error => finish({ action: 'unavailable', reason: `сокет моста: ${error.message}` }));
    socket.on('close', () => finish({ action: 'unavailable', reason: 'мост закрыл карточку без ответа' }));
    socket.on('data', chunk => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      let value: unknown = null;
      try { value = JSON.parse(buffer.slice(0, newline)); } catch { /* ниже — unavailable */ }
      finish(parseChoiceAnswer(value));
    });
    socket.on('connect', () => socket.write(`${JSON.stringify({ threadId, turnKey, choose: prompt })}\n`));
  });
}

async function rememberRefusedInput(io: LauncherIo, threadId: string): Promise<void> {
  await callServer(io, 'rememberRefusedInput', { threadId }, 3_000)
    .catch(error => logLine(io, `rememberRefusedInput failed: ${String(error)}`));
}

/** Решение хода с карточками подтверждения (launcher/confirm.ts). */
async function confirmTurnInput(io: LauncherIo, threadId: string, carrier: string): Promise<void> {
  // 0.4.21: одна запись может подтверждать несколько квитанций (метки текущего ввода и блока).
  for (const receipt of expandReceipt(carrier)) {
    const confirm = () => callServer(io, 'confirmTurnInput', { threadId, receipt }, 3_000);
    await confirm().catch(confirm).catch(error => logLine(io, `confirmTurnInput failed: ${String(error)}`));
  }
}

function routeWithConfirm(io: LauncherIo, threadId: string, input: { provider: NativeProvider; requestedModel: string | null; probe: boolean; deferAttachments?: boolean }): Promise<RoutedTurn> {
  const projectId = io.env.BB_PROJECT_ID ?? null;
  const turnKey = `turn-${randomUUID()}`;
  return resolveRoute({
    // Решение с прогрессом подготовки в ленте и короткими запросами по билету (синхронизация идёт минутами).
    routeTurn: (key, refreshQuota) => routeWithProgress(io, threadId, {
      threadId, projectId, provider: input.provider, requestedModel: input.requestedModel, probe: input.probe, deferAttachments: input.deferAttachments, refreshQuota, cwd: io.cwd, turnKey: key,
    }),
    ask: (prompt, key) => askBridge(io, threadId, prompt, key),
    answer: async a => answerConfirmationOutputSchema.parse(await callServer(io, 'answerConfirmation', { threadId, projectId, ...a }, 60_000)),
    choose: (prompt, key) => askBridgeChoice(io, threadId, prompt, key),
    chooseProfile: async c => {
      const out = await callServer<{ ok?: unknown; notes?: unknown }>(io, 'chooseProfile', { threadId, ...c }, 60_000).catch(error => { logLine(io, `chooseProfile failed: ${String(error)}`); return null; });
      return { ok: out?.ok === true, notes: Array.isArray(out?.notes) ? out!.notes as RouteNote[] : [] };
    },
    feed: notes => sendFeed(io, threadId, notes),
    log: line => logLine(io, line),
  }, turnKey);
}

/** Лимит из строки stream-json Claude (`rate_limit_event`). */
/** Текст ошибки исчерпания в `result` Claude Code (без rate_limit_event). */
const LIMIT_TEXT = /hit your (?:weekly |session |5-hour |daily |opus |usage )*limit|usage limit reached|(?:weekly|session) limit (?:reached|exceeded)/iu;

export function limitFromClaudeLine(line: string): LimitObservation | null {
  if (line.includes('"result"') && LIMIT_TEXT.test(line)) {
    try {
      const message = JSON.parse(line) as Record<string, unknown>;
      if (message.type === 'result' && message.is_error === true) return { status: 'rejected', resetsAt: null, windowType: 'result-text', raw: { status: 'rejected' } };
    } catch { /* не JSON */ }
  }
  if (!line.includes('rate_limit')) return null;
  let message: Record<string, unknown>;
  try { message = JSON.parse(line) as Record<string, unknown>; } catch { return null; }
  if (message.type !== 'rate_limit_event') return null;
  const info = (message.rate_limit_info ?? {}) as Record<string, unknown>;
  const status = info.status === 'allowed' || info.status === 'allowed_warning' || info.status === 'rejected' ? info.status : 'unknown';
  const resetsAt = typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) ? info.resetsAt * 1000 : null;
  return { status, resetsAt, windowType: typeof info.rateLimitType === 'string' ? info.rateLimitType : null, raw: info };
}

/**
 * Файл сессии Claude на машине моста: под папкой моста или папкой ступени
 * (локальная ступень с синхронизацией работает в общем пути). null — сессии нет.
 */
export function localSessionFile(io: Pick<LauncherIo, 'cwd' | 'env'>, sessionId: string, stageCwd: string | null): string | null {
  for (const cwd of [io.cwd, ...(stageCwd && stageCwd !== io.cwd ? [stageCwd] : [])]) {
    const path = claudeSessionPath(cwd, sessionId, io.env);
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * `adopt --native`: перед первым ходом переведённого треда копия исходной сессии
 * Claude ложится под ID сессии этого треда (на машине моста; на чужую машину её
 * везёт обычный перенос файла сессии), дальше — обычный `--resume`. Файл с уже
 * идущим разговором не трогается. Нет исходного файла — ход идёт новой сессией.
 */
export function materializeSeed(io: Pick<LauncherIo, 'cwd' | 'env'> & { log?: (line: string) => void }, route: { seedSession?: { sessionId: string } | null }, sessionId: string | null): boolean {
  const seed = route.seedSession;
  if (!seed || !sessionId || seed.sessionId === sessionId) return false;
  const target = claudeSessionPath(io.cwd, sessionId, io.env);
  try {
    if (existsSync(target) && hasConversation(readFileSync(target, 'utf8'))) return false;
    const source = localSessionFile(io, seed.sessionId, null);
    if (!source) { io.log?.(`adopt: исходной сессии ${seed.sessionId} нет на этой машине — ход идёт новой сессией`); return false; }
    const data = forkSessionLines(readFileSync(source, 'utf8'), seed.sessionId, sessionId);
    if (!data) return false;
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.cascade-${process.pid}`;
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, target);
    io.log?.(`adopt: сессия ${seed.sessionId} скопирована как ${sessionId}`);
    return true;
  } catch (error) {
    io.log?.(`adopt: копия сессии не удалась: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Окружение для локального CLI: без служебных переменных запускателя. */
function childEnv(env: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) if (!key.startsWith('CASCADE_')) out[key] = value;
  return { ...out, ...extra };
}

function realCommand(io: LauncherIo, provider: NativeProvider): string | null {
  const name = provider === 'codex' ? 'codex' : 'claude';
  const self = io.env[LAUNCHER_ENV.self];
  return resolveRealExecutable(name, io.env, self ? [self] : []);
}

/** Сервер каскада не ответил: отказ с понятной строкой в ленте, без запуска CLI. */
async function refuseServerDown(io: LauncherIo, threadId: string, error: unknown): Promise<number> {
  const text = error instanceof Error ? error.message : String(error);
  if (/generation \S+ is retired|stale API handle|was reloaded or disabled/iu.test(text)) {
    // Плагин переустановлен: штатный автоповтор (как перегрузка) уже на новой версии.
    const message = 'Плагин «Каскад подписок» обновился — ход повторится автоматически на новой версии.';
    logLine(io, `refuse (overload, плагин обновился): ${text}`);
    await sendFeed(io, threadId, [{ kind: 'problem', message }]);
    for (const line of syntheticRefusal('overload', message, claudeSessionInfo(io.argv).sessionId, io.now())) io.stdout.write(`${line}\n`);
    return 0;
  }
  const message = serverDownMessage(error);
  logLine(io, `refuse: ${message}`);
  await sendFeed(io, threadId, [{ kind: 'problem', message: message.slice(0, 300), note: 'Что сделать: повторите ход · проверьте плагин: bb plugin list' }]);
  io.stderr.write(`${message}\n`);
  return 75;
}

/** Запуск без каскада: штатный CLI этой машины, профиль каскада из аргументов убран. */
async function runFallback(io: LauncherIo, provider: NativeProvider, args: string[], reason: string): Promise<number> {
  logLine(io, `fallback: ${reason}`);
  const command = realCommand(io, provider);
  if (!command) { io.stderr.write(`cascade: не найден ${provider === 'codex' ? 'codex' : 'claude'} на этой машине\n`); return 127; }
  const result = await runLocal({ command, args: provider === 'claude-code' ? replaceModel(args, null) : args, env: childEnv(io.env) });
  return result.code;
}

export async function runLauncher(io: LauncherIo): Promise<number> {
  const provider: NativeProvider = io.env[LAUNCHER_ENV.provider] === 'codex' ? 'codex' : io.env[LAUNCHER_ENV.provider] === 'acp' ? 'acp' : 'claude-code';
  const args = io.argv;
  const threadId = io.env.BB_THREAD_ID ?? null;
  logLine(io, `start provider=${provider} thread=${threadId ?? '-'} cwd=${io.cwd} args=${JSON.stringify(args).slice(0, 600)}`);
  if (provider === 'acp') return runAcp(io, args);

  // Служебные вызовы CLI (версия, вход) и запуск вне треда — штатно.
  const service = args.includes('--version') || args[0] === 'auth' || args[0] === 'login' || args[0] === 'logout';
  if (provider === 'codex' && !service) {
    // App-server Codex: штатный мост поднимает его на тред, но без BB_THREAD_ID —
    // тред сообщает мост каскада. Без треда ход не идёт штатным путём (S3 на 0.2.4
    // ушёл в Codex на машине треда мимо маршрута).
    // Ни треда, ни адреса сервера у app-server нет: оба — от моста каскада.
    const who: BridgeWho = threadId && io.env.BB_SERVER_URL ? { threadId } : await askBridgeThread(io);
    const serverUrl = io.env.BB_SERVER_URL || who.serverUrl || null;
    const codexIo: LauncherIo = serverUrl && serverUrl !== io.env.BB_SERVER_URL ? { ...io, env: { ...io.env, BB_SERVER_URL: serverUrl } } : io;
    const thread = threadId ?? ('threadId' in who ? who.threadId : null);
    if (thread && !serverUrl) {
      const message = 'Ход не запущен: Каскад подписок → Codex: мост не сообщил адрес сервера BB — Codex не запущен мимо каскада. Повторите ход.';
      logLine(io, `refuse: ${message}`);
      io.stderr.write(`${message}\n`);
      return 75;
    }
    if (thread) return runCodex(codexIo, args, thread);
    if ('maintenance' in who) return runFallback(io, provider, args, 'служебный app-server без треда');
    const message = `Ход не запущен: Каскад подписок → Codex: запускатель не узнал тред (${'error' in who ? who.error : 'нет ответа моста'}) — Codex не запущен мимо каскада. Повторите ход.`;
    logLine(io, `refuse: ${message}`);
    io.stderr.write(`${message}\n`);
    return 75;
  }
  if (!threadId || service) {
    return runFallback(io, provider, args, threadId ? 'служебный вызов' : 'нет BB_THREAD_ID');
  }

  const session = claudeSessionInfo(args);
  const probe = session.ephemeral;
  const requestedModel = flagValue(args, '--model');
  const streamSession = flagValue(args, '--input-format') === 'stream-json' && session.sessionId !== null && !probe;
  if (streamSession && threadId) {
    // Сессия stream-json стартует на thread.start, до сообщения пользователя: ступень
    // (и карточку подтверждения) выбираем на первом сообщении, когда ход уже идёт.
    return runStreamSession(io, provider, args, threadId, session.sessionId!, requestedModel, null, true);
  }
  let route: RoutedTurn;
  try {
    route = await routeWithConfirm(io, threadId, { provider, requestedModel, probe });
  } catch (error) {
    return refuseServerDown(io, threadId, error);
  }
  await sendFeed(io, threadId, route.notes);
  if (!probe && route.action === 'refuse' && route.retryAs !== 'answer') {
    await rememberRefusedInput(io, threadId);
  }
  if (route.action === 'refuse' && route.retryAs) {
    // Штатный автоповтор BB: отказ в форме вывода CLI (лимит или перегрузка).
    logLine(io, `refuse (${route.retryAs}, автоповтор): ${route.message}`);
    for (const line of syntheticRefusal(route.retryAs, route.message, claudeSessionInfo(args).sessionId, io.now())) io.stdout.write(`${line}\n`);
    return 0;
  } else if (route.action === 'refuse') {
    logLine(io, `refuse: ${route.message}`);
    io.stderr.write(`${route.message}\n`);
    return route.retryable ? 75 : 1;
  }

  // Сессия считается созданной, только если CLI её записал: ход, упавший до
  // запуска CLI, оставляет штатному мосту `--resume` на несуществующую сессию.
  // Файлы сессий возвращаются на машину моста после каждого хода на чужой машине.
  if (!probe && route.action === 'run') materializeSeed({ ...io, log: line => logLine(io, line) }, route, session.sessionId);
  if (!probe && route.action === 'run') await pullInterruptedSession(io, threadId, session.sessionId, route);
  const sessionArgs = probe ? probeArgs(args, id => localSessionFile(io, id, null) !== null) : resumeOrStart(args, id => localSessionFile(io, id, route.action === 'run' ? route.cwd : null) !== null);
  if (sessionArgs.join('\0') !== args.join('\0')) logLine(io, `сессии ${session.sessionId} ещё нет — старт с --session-id вместо --resume`);


  const startedAt = io.now();
  const limits: LimitObservation[] = [];
  const onLine = (line: string) => { const l = limitFromClaudeLine(line); if (l) limits.push(l); };
  const turnArgs = replaceModel(sessionArgs, route.modelId);
  let exitCode: number | null = null;
  let transportError: string | null = null;
  let sessionOnStage = false;

  if (route.local) {
    const command = realCommand(io, provider);
    if (!command) { io.stderr.write('cascade: не найден claude на этой машине\n'); return 127; }
    logLine(io, `local ${command} model=${route.modelId ?? '-'}`);
    const result = await runLocal({ command, args: turnArgs, env: childEnv(io.env, route.env), cwd: route.cwd ?? undefined, onStdoutLine: onLine, stdout: io.stdout as { write(data: Buffer): unknown } });
    exitCode = result.code;
  } else {
    const remoteCwd = route.cwd ?? io.cwd;
    if (route.attachmentPaths) logLine(io, `attachments: ${route.attachmentPaths.from} → ${route.attachmentPaths.to}`);
    const stageStdin = route.attachmentPaths ? rewriteLines(io.stdin, attachmentRewriter(route.attachmentPaths)) : io.stdin;
    const localSession = session.sessionId ? claudeSessionPath(io.cwd, session.sessionId, io.env) : null;
    const found = session.sessionId ? localSessionFile(io, session.sessionId, route.cwd) : null;
    const put = claudeSessionInfo(turnArgs).resumes && found ? readFileSync(found) : null;
    const { args: filtered, dropped } = remoteArgs(turnArgs);
    if (dropped.length > 0) logLine(io, `remote: dropped local-only flags ${dropped.join(',')}`);
    const api = httpTerminalApi(io.env.BB_SERVER_URL ?? '', io.fetch);
    const stdoutSplit = { rest: '' };
    try {
      const result = await runRemote({
        api, hostId: route.hostId, cwd: remoteCwd, command: 'claude', args: filtered,
        env: { ...remoteEnv(io.env), ...route.env },
        session: session.sessionId ? { id: session.sessionId, put, get: !session.ephemeral } : null,
        ...(io.signal ? { signal: io.signal } : {}),
        stdin: stageStdin,
        stdout: { write(data: Buffer) {
          io.stdout.write(data);
          stdoutSplit.rest += data.toString('utf8');
          const lines = stdoutSplit.rest.split('\n');
          stdoutSplit.rest = lines.pop() ?? '';
          for (const line of lines) onLine(line);
        } },
        stderr: io.stderr,
        onSession: data => {
          if (!localSession) return;
          mkdirSync(dirname(localSession), { recursive: true });
          const tmp = `${localSession}.cascade-${process.pid}`;
          writeFileSync(tmp, data, { mode: 0o600 });
          renameSync(tmp, localSession);
        },
        log: line => logLine(io, line),
      });
      exitCode = result.code;
      logLine(io, `remote exit ${result.code} via ${result.terminalId}`);
    } catch (error) {
      transportError = error instanceof Error ? error.message : String(error);
      logLine(io, `remote failed: ${transportError}`);
      if (!probe && error instanceof RemoteRunError && error.kind === 'transport') {
        // 0.4.15: обрыв посреди одиночного хода — не падение, а отказ с автоповтором BB
        // (как у сессии-реле): повтор «Please continue.» пройдёт выбор и подготовку с
        // повторами связи (0.4.14). Тот же ввод заново не шлётся — ход не дублируется.
        const message = `Ход прерван: Каскад подписок → ${route.stage.machine}: связь с машиной ступени: ${transportError}. Ход повторится автоматически.`;
        for (const line of syntheticRefusal('overload', message, session.sessionId, io.now())) io.stdout.write(`${line}\n`);
        sessionOnStage = true;
        exitCode = null;
      } else {
        io.stderr.write(`Каскад подписок: ход на ${route.stage.machine} прерван — ${transportError}\n`);
        exitCode = error instanceof RemoteRunError && error.kind === 'start' ? 75 : 1;
      }
    }
  }

  try {
    const finish = await callServer<{ notes: RouteNote[] }>(io, 'finishTurn', {
      threadId, projectId: io.env.BB_PROJECT_ID ?? null, stepId: route.stepId, hostId: route.hostId, probe,
      exitCode, durationMs: io.now() - startedAt, limits: limits.slice(-20), transportError, sessionOnStage,
      stageCwd: route.local ? null : (route.cwd ?? io.cwd),
    }, 120_000);
    await sendFeed(io, threadId, finish.notes);
  } catch (error) {
    logLine(io, `finishTurn failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  // 0.4.15: отказ с автоповтором уже выведен — процесс завершается штатно.
  if (sessionOnStage) return 0;
  return exitCode ?? 1;
}

/**
 * Сессия stream-json Claude: один процесс CLI на сессию, ступень — на каждый ход.
 * Процесс стартует на thread.start (хода ещё нет): сначала — CLI машины моста только
 * для начала сессии (без сообщения лимит не тратится), ступень и карточка
 * подтверждения — на первом сообщении пользователя, как у следующих ходов.
 */
async function runStreamSession(io: LauncherIo, provider: NativeProvider, args: string[], threadId: string, sessionId: string, requestedModel: string | null,
  pendingRefusal: { kind: 'limit' | 'overload'; message: string } | null, routeFirst: boolean): Promise<number> {
  const idle: RunRoute = { action: 'run', stepId: '', hostId: '', providerId: provider, modelId: null, local: true, cwd: null, env: {}, stage: { machine: 'начало сессии' }, notes: [] };
  const sessionArgs = resumeOrStart(args, id => localSessionFile(io, id, null) !== null);
  if (sessionArgs.join('\0') !== args.join('\0')) logLine(io, `сессии ${sessionId} ещё нет — старт с --session-id вместо --resume`);
  const finishInfo = (r: RunRoute) => ({ threadId, projectId: io.env.BB_PROJECT_ID ?? null, stepId: r.stepId, hostId: r.hostId, probe: false });
  let profile = requestedModel;
  const stageOverrides = new Map<string, RemoteArgsOverrides>();
  let cachedCatalog: CatalogSourceInfo[] | null = null;
  return runSessionRelay(idle, sessionArgs, sessionId, {
    start: (r, childArgs, onLine) => stopWith(io, startStageChild(io, provider, r, childArgs, onLine, receipt => confirmTurnInput(io, threadId, receipt), stageOverrides.get(r.hostId), { catalogSources: cachedCatalog })),
    sessionExists: r => localSessionFile(io, sessionId, r.cwd) !== null,
    prepareSession: async r => {
      materializeSeed({ ...io, log: line => logLine(io, line) }, r, sessionId);
      await pullInterruptedSession(io, threadId, sessionId, r);
      if (!r.local && provider === 'claude-code') {
        if (cachedCatalog === null) cachedCatalog = await fetchCatalogSources(io, threadId);
        if (bundlesEnabled(io.env)) {
          const overrides = await prepareClaudeStageOverrides(io, threadId, r, sessionArgs);
          if (overrides) stageOverrides.set(r.hostId, overrides);
        }
      }
    },
    // Каждое новое сообщение пользователя — новый ход со своим turnKey.
    routeTurn: () => routeWithConfirm(io, threadId, { provider, requestedModel: profile, probe: false }),
    // 0.6.0: смена профиля в живой сессии (set_model моста) — профиль следующих ходов.
    setModel: model => { profile = model; },
    rememberRefusedInput: () => rememberRefusedInput(io, threadId),
    // Лимит в ходе — отметка до ответа мосту: provider-retry сразу увидит свободную ступень.
    markLimits: async (r, limits) => { await callServer(io, 'turnLimits', { threadId, stepId: r.stepId, limits: limits.slice(-20) }, 10_000); },
    markModelUnavailable: async (r, reason) => { await callServer(io, 'turnModelUnavailable', { threadId, stepId: r.stepId, modelId: r.modelId, reason }, 10_000); },
    finishTurn: async (r, info) => {
      if (!r.stepId) return; // CLI начала сессии: хода не было
      const finish = await callServer<{ notes: RouteNote[] }>(io, 'finishTurn', { ...finishInfo(r), stageCwd: r.local ? null : (r.cwd ?? io.cwd), ...info, limits: info.limits.slice(-20) }, 120_000);
      await sendFeed(io, threadId, finish.notes);
    },
    feed: notes => sendFeed(io, threadId, notes),
    limitFromLine: limitFromClaudeLine,
    images: stageImages(imageDir(io.env.BB_THREAD_STORAGE, threadId), undefined, line => logLine(io, line)),
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    now: io.now,
    log: line => logLine(io, line),
  }, { pendingRefusal, routeFirst });
}

type RunRoute = Extract<RoutedTurn, { action: 'run' }>;

/**
 * 0.4.16: вложения треда на исполнителе лежат в его собственном хранилище (исходный путь
 * там недосягаем) — в строках ввода CLI ступени префикс `from` меняется на `to`. Префикс —
 * папка Attachments именно этого треда, другие пути не трогаются.
 */
export function attachmentRewriter(paths: RunRoute['attachmentPaths']): (line: string) => string {
  if (!paths) return line => line;
  return line => rewriteLine(line, paths.from, paths.to);
}

/** Поток строк (stream-json) с переписанными путями вложений. */
export function rewriteLines(source: NodeJS.ReadableStream, rewrite: (line: string) => string): PassThrough {
  const out = new PassThrough();
  let rest = '';
  source.on('data', (chunk: Buffer | string) => {
    rest += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) out.write(`${rewrite(line)}\n`);
  });
  source.on('end', () => { if (rest) out.write(rewrite(rest)); rest = ''; out.end(); });
  source.on('error', () => out.end());
  return out;
}

/** Сроки забора сессии (0.4.16): машина только что вернулась — долго не ждём, ход ждёт нас. */
export const PULL_READY_TIMEOUT_MS = 20_000;
export const PULL_RECONNECT_MS = 15_000;

/**
 * 0.4.16: прошлый ход оборвался на другой машине, она снова на связи — до хода забираем
 * оттуда продолжение файла сессии Claude (тот же обмен, что в 0.4.12: Q с длиной и sha256,
 * хвост, проверка sha256 всего файла). Копия той машины не меняется. Наша копия ушла
 * вперёд (копии разошлись) или машина пропала — строка `fallbackNote`, как в 0.4.15.
 * Файлы проекта сюда не относятся: их переносит синхронизация.
 */
export async function pullInterruptedSession(io: LauncherIo, threadId: string, sessionId: string | null, route: RunRoute): Promise<RouteNote | null> {
  const pull = route.pullSession;
  if (!pull || !sessionId) return null;
  const found = localSessionFile(io, sessionId, null);
  const target = found ?? claudeSessionPath(io.cwd, sessionId, io.env);
  let put: Buffer | null = null;
  try { put = found ? readFileSync(found) : null; } catch { put = null; }
  let note: RouteNote | null = null;
  let gained = 0;
  try {
    const stdin = new PassThrough();
    stdin.end();
    const result = await runRemote({
      api: httpTerminalApi(io.env.BB_SERVER_URL ?? '', io.fetch), hostId: pull.hostId, cwd: pull.cwd,
      command: 'true', args: [], env: {}, session: { id: sessionId, put, get: true }, pullOnly: true,
      stdin, stdout: { write() {} }, stderr: { write: d => { logLine(io, `pull: ${String(d).trim()}`); } },
      onSession: data => {
        if (put && !(data.length > put.length && data.subarray(0, put.length).equals(put))) return;
        mkdirSync(dirname(target), { recursive: true });
        const tmp = `${target}.cascade-${process.pid}`;
        writeFileSync(tmp, data, { mode: 0o600 });
        renameSync(tmp, target);
        gained = data.length - (put?.length ?? 0);
      },
      readyTimeoutMs: PULL_READY_TIMEOUT_MS, reconnectMs: PULL_RECONNECT_MS, watchdogMs: 60_000,
      ...(io.signal ? { signal: io.signal } : {}),
      log: line => logLine(io, line),
    });
    logLine(io, `session pull from ${pull.hostId}: ${result.pulled ?? '-'} (+${gained}B)`);
    if (result.pulled === 'tail' && gained > 0) note = { kind: 'notice', message: `Забрал с ${pull.machine} незаконченную часть прошлого хода (${Math.max(1, Math.round(gained / 1024))} КБ)`.slice(0, 300) };
    else if (result.pulled === 'diverged' || result.pulled === 'error' || (result.pulled === 'tail' && gained === 0)) {
      logLine(io, `session pull: копии на ${pull.machine} и здесь разошлись или не сошлись — не затираю`);
      note = { kind: 'problem', message: pull.fallbackNote.slice(0, 300) };
    }
  } catch (error) {
    logLine(io, `session pull from ${pull.hostId} failed: ${error instanceof Error ? error.message : String(error)}`);
    note = { kind: 'problem', message: pull.fallbackNote.slice(0, 300) };
  }
  if (note) await sendFeed(io, threadId, [note]);
  return note;
}

/** CLI ступени останавливается вместе с запускателем (S17): kill доходит до машины ступени. */
export function stopWith(io: Pick<LauncherIo, 'signal'>, child: StageChild): StageChild {
  const signal = io.signal;
  if (!signal) return child;
  const onAbort = () => child.kill();
  if (signal.aborted) child.kill();
  else signal.addEventListener('abort', onAbort, { once: true });
  void child.done.finally(() => signal.removeEventListener('abort', onAbort));
  return child;
}

/**
 * Процесс CLI ступени с построчным stdin/stdout: здесь же (pipe) или на машине
 * ступени через терминал BB. Для удалённой ступени файл сессии уезжает туда
 * при --resume и возвращается при выходе процесса.
 */
export function startStageChild(io: LauncherIo, provider: NativeProvider, route: RunRoute, args: string[], onLine: (line: string) => void,
  onInputWritten?: (receipt: string) => Promise<void>, overrides?: RemoteArgsOverrides,
  remoteExtras?: { catalogSources?: readonly CatalogSourceInfo[] | null; bbBridge?: { shimPath: string; onStageData(data: Buffer): void; setReplyWriter(write: (data: Buffer) => void): void } }): StageChild {
  const split = () => {
    let rest = '';
    return {
      push(data: Buffer | string) {
        rest += typeof data === 'string' ? data : data.toString('utf8');
        const lines = rest.split('\n');
        rest = lines.pop() ?? '';
        for (const line of lines) onLine(line);
      },
      flush() { if (rest) { onLine(rest); rest = ''; } },
    };
  };
  if (route.local) {
    const command = realCommand(io, provider);
    if (!command) {
      io.stderr.write(`cascade: не найден ${provider === 'codex' ? 'codex' : 'claude'} на этой машине\n`);
      return { write() {}, end() {}, kill() {}, done: Promise.resolve({ code: 127, transportError: null }) };
    }
    logLine(io, `local ${command} model=${route.modelId ?? '-'} args=${JSON.stringify(args).slice(0, 300)}`);
    const child = spawn(command, args, { env: childEnv(io.env, route.env), cwd: route.cwd ?? undefined, stdio: ['pipe', 'pipe', 'inherit'] });
    const out = split();
    child.stdout!.on('data', (d: Buffer) => out.push(d));
    child.stdin!.on('error', () => {});
    const deliveries = new Set<Promise<void>>();
    const done = new Promise<{ code: number; transportError: string | null }>(resolve => {
      child.on('error', error => { void Promise.allSettled(deliveries).then(() => resolve({ code: 127, transportError: error.message })); });
      child.on('close', (code, signal) => {
        void Promise.allSettled(deliveries).then(() => {
          out.flush();
          resolve({ code: code ?? (signal ? 1 : 0), transportError: null });
        });
      });
    });
    return {
      write: (line, receipt) => {
        if (!child.stdin!.writable) return;
        const text = line.endsWith('\n') ? line : `${line}\n`;
        if (!receipt || !onInputWritten) { child.stdin!.write(text); return; }
        child.stdout!.pause();
        const delivery = new Promise<void>(resolve => {
          child.stdin!.write(text, error => {
            if (error) resolve();
            else void onInputWritten(receipt).then(resolve, resolve);
          });
        });
        deliveries.add(delivery);
        void delivery.then(() => {
          deliveries.delete(delivery);
          if (!deliveries.size) child.stdout!.resume();
        });
      },
      end: () => { if (!child.stdin!.writableEnded) child.stdin!.end(); },
      kill: () => { child.kill('SIGTERM'); },
      done,
    };
  }
  const session = provider === 'claude-code' ? claudeSessionInfo(args) : null;
  const localSession = session?.sessionId ? claudeSessionPath(io.cwd, session.sessionId, io.env) : null;
  const found = session?.sessionId ? localSessionFile(io, session.sessionId, route.cwd) : null;
  const put = session?.resumes && found ? readFileSync(found) : null;
  const { args: filtered, dropped } = remoteArgs(args, overrides);
  if (dropped.length > 0) logLine(io, `remote: dropped local-only flags ${dropped.join(',')}`);
  const sink = lineSink();
  const out = split();
  const controller = new AbortController();
  logLine(io, `remote ${route.hostId} cwd=${route.cwd ?? io.cwd} put=${put ? put.length : 0}B`);
  const done = runRemote({
    api: httpTerminalApi(io.env.BB_SERVER_URL ?? '', io.fetch), hostId: route.hostId, cwd: route.cwd ?? io.cwd,
    command: provider === 'codex' ? 'codex' : provider === 'acp' ? io.env[ACP_ENV.command] || 'agy' : 'claude', args: filtered, env: { ...remoteEnv(io.env), ...route.env },
    ...(provider === 'codex' ? { watchdogMs: 300_000, stageRewrite: 'codex' as const } : {}),
    ...(provider === 'acp' ? { watchdogMs: 300_000, ...(remoteExtras?.bbBridge ? { bbBridge: remoteExtras.bbBridge } : {}) } : {}),
    inputReceipt: sink.receiptFor, onInputWritten,
    session: session?.sessionId ? { id: session.sessionId, put, get: !session.ephemeral } : null,
    stdin: sink.stream, stdout: { write: (d: Buffer) => out.push(d) }, stderr: io.stderr,
    onSession: data => {
      if (!localSession) return;
      // То же правило на машине моста: более длинное продолжение не затираем.
      try {
        const current = readFileSync(localSession);
        if (current.length > data.length && current.subarray(0, data.length).equals(data)) return;
      } catch { /* файла нет */ }
      mkdirSync(dirname(localSession), { recursive: true });
      const tmp = `${localSession}.cascade-${process.pid}`;
      writeFileSync(tmp, data, { mode: 0o600 });
      renameSync(tmp, localSession);
      logLine(io, `session back ${data.length}B → ${localSession}`);
    },
    signal: controller.signal,
    log: line => logLine(io, line),
  }).then(result => { out.flush(); logLine(io, `remote exit ${result.code} via ${result.terminalId}`); return { code: result.code, transportError: null }; }, error => {
    out.flush();
    const message = error instanceof Error ? error.message : String(error);
    logLine(io, `remote failed: ${message}`);
    io.stderr.write(`Каскад подписок: ход на ${route.stage.machine} прерван — ${message}\n`);
    return { code: error instanceof RemoteRunError && error.kind === 'start' ? 75 : 1, transportError: message, sessionOnStage: error instanceof RemoteRunError && error.kind === 'transport' };
  });
  // 0.4.16: пути вложений — к хранилищу треда на исполнителе; 0.8.0: очистка MCP-секретов из initialize Claude.
  const rewrite = attachmentRewriter(provider === 'claude-code' ? route.attachmentPaths : undefined);
  if (route.attachmentPaths) logLine(io, `attachments: ${route.attachmentPaths.from} → ${route.attachmentPaths.to}`);
  const transform = (line: string): string => {
    const withAtt = rewrite(line);
    if (provider !== 'claude-code') return withAtt;
    return filterClaudeStdinLine(withAtt, { catalog: remoteExtras?.catalogSources, log: m => logLine(io, m) }).line;
  };
  return {
    write: (line, receipt) => {
      const next = transform(line);
      if (next) sink.write(next, receipt);
    },
    end: sink.end,
    kill: () => controller.abort(),
    done,
  };
}

/** Codex: app-server на всё время runtime. Ступень — на старте процесса. */
/** Аргументы codex для режима моста: без подкоманды codex стартует TUI и требует терминал. */
export function codexAppServerArgs(args: readonly string[]): string[] {
  return args.includes('app-server') ? [...args] : ['app-server', ...args];
}

async function runCodex(io: LauncherIo, rawArgs: string[], threadId: string): Promise<number> {
  // Песочница и сеть — как у штатного треда Codex: параметры моста не меняются (0.3.0).
  const args = codexAppServerArgs(rawArgs);
  // Согласие на Codex обычно даётся раньше, в ходе (мост открывает сессию Codex только после «Да»).
  // 0.4.6 (Д3): смена ступени Codex → Codex при перезапуске app-server (лимит прежней ступени)
  // требует согласия здесь — карточка через мост, как у Claude. Показать её нельзя — отказ с причиной.
  let route: RoutedTurn;
  try {
    route = await routeWithConfirm(io, threadId, { provider: 'codex', requestedModel: null, probe: false, deferAttachments: true });
  } catch (error) {
    return refuseServerDown(io, threadId, error);
  }
  await sendFeed(io, threadId, route.notes);
  if (route.action === 'refuse' && (route.retryAs === 'limit' || route.retryAs === 'overload')) {
    // 0.4.6 (Д1, Д10): переход на Claude или ожидание сброса — ход отказывает как лимит
    // Codex (автоповтор BB), app-server не поднимается. До 0.4.6 — код 75 и тред в error.
    logLine(io, `codex parked (${route.retryAs}): ${route.message}`);
    await runParkedCodex({
      stdin: io.stdin, toBridge: line => { io.stdout.write(`${line}\n`); }, message: route.message,
      rememberRefusedInput: () => rememberRefusedInput(io, threadId), log: line => logLine(io, line),
    });
    return 0;
  }
  if (route.action === 'refuse') { io.stderr.write(`${route.message}\n`); return route.retryable ? 75 : 1; }
  // 0.6.1: app-server знает свой тред (BB_THREAD_ID), даже если штатный мост его не передал
  // (тред сообщил мост каскада): от его окружения зависят MCP-серверы (env_vars) и `bb` в них.
  if (io.env.BB_THREAD_ID !== threadId) io = { ...io, env: { ...io.env, BB_THREAD_ID: threadId } };
  // Реле JSON-RPC: пути машины треда → путь ступени, синхронизация на каждый ход.
  const stageCwd = route.cwd;
  const runRoute = route;
  if (!route.local && route.storagePaths) logLine(io, `thread storage: ${route.storagePaths.from} → ${route.storagePaths.to}`);
  if (!route.local && route.homePaths?.length) logLine(io, `project paths back: ${route.homePaths.map(p => `${p.from} → ${p.to}`).join(', ')}`);
  const child = stopWith(io, startStageChild(io, 'codex', route, args, line => relay.onChildLine(line),
    receipt => confirmTurnInput(io, threadId, receipt)));
  let codexPersonalInstructions: string | null = null;
  let codexCatalogCache: CatalogSourceInfo[] | null | undefined;
  if (!route.local && bundlesEnabled(io.env) && io.env.HOME) {
    const personal = collectPersonalBundles(io.env.HOME);
    if (personal.instructionFiles.some(f => f.endsWith('AGENTS.md'))) {
      const stageHashes = await fetchStageInstructionHashes(io, threadId, runRoute.hostId);
      codexPersonalInstructions = readPersonalInstructionsFor('codex', stageHashes, io.env.HOME)?.text ?? null;
    }
  }
  const relay = startCodexRelay({
    stdin: io.stdin,
    toChild: (line, receipt) => child.write(line, receipt),
    endChild: () => child.end(),
    toBridge: line => { io.stdout.write(`${line}\n`); },
    bridgeCwd: io.cwd,
    stageCwd: stageCwd && stageCwd !== io.cwd ? stageCwd : null,
    attachmentPaths: route.local ? null : route.attachmentPaths ?? null,
    storagePaths: route.local ? null : route.storagePaths ?? null,
    homePaths: route.local ? null : route.homePaths ?? null,
    prepareFirstAttachments: !route.local,
    rememberRefusedInput: () => rememberRefusedInput(io, threadId),
    prepare: async () => {
      const r = await byTicket<{ ok: boolean; message: string; notes: RouteNote[]; retryAs?: 'limit' | null }>(
        io, 'syncTurn', { threadId, stepId: runRoute.stepId, hostId: runRoute.hostId, phase: 'prepare' }, syncTurnAsyncOutputSchema, 60_000);
      await sendFeed(io, threadId, r.notes);
      return r;
    },
    finish: async () => {
      const r = await callServer<{ notes: RouteNote[] }>(io, 'syncTurn', { threadId, stepId: runRoute.stepId, hostId: runRoute.hostId, phase: 'finish' }, 120_000);
      await sendFeed(io, threadId, r.notes);
    },
    log: line => logLine(io, line),
    whereNote: [route.whereNote, route.whereNoteMore, route.whereNoteFolder].filter(Boolean).join('\n') || null,
    personalInstructions: codexPersonalInstructions,
    getCatalogSources: route.local ? undefined : async () => {
      if (codexCatalogCache === undefined) codexCatalogCache = await fetchCatalogSources(io, threadId);
      return codexCatalogCache;
    },
    mapSkillRoots: !route.local && bundlesEnabled(io.env)
      ? roots => deliverStageSkillRoots(io, threadId, runRoute.hostId, runRoute.stage.machine, roots, 'codex')
      : undefined,
    images: route.local ? null : remoteImages(imageDir(io.env.BB_THREAD_STORAGE, threadId),
      (path, local) => fetchStageImage(io, threadId, runRoute.hostId, path, local), undefined, line => logLine(io, line)),
    // Лимит Codex из хода — сразу на сервер (ступень помечается исчерпанной, монитор узнаёт квоту).
    limits: observation => {
      void callServer(io, 'turnLimits', { threadId, stepId: runRoute.stepId, limits: [observation] }, 10_000).catch(error => logLine(io, `codex limits: ${String(error)}`));
    },
  });
  return (await child.done).code;
}

/**
 * 0.6.12: картинка с машины ступени в копию на машине треда — кусками через сервер
 * (`stageImageChunk`, хост читает только картинки до 20 МБ). Запись через временный файл.
 */
export async function fetchStageImage(io: LauncherIo, threadId: string, hostId: string, path: string, local: string): Promise<void> {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const chunk = await callServer<{ size: number | null; data: string | null }>(io, 'stageImageChunk', { threadId, hostId, path, offset }, 30_000);
    if (chunk.size === null || chunk.data === null) throw new Error('файла нет на машине ступени или это не картинка');
    const bytes = Buffer.from(chunk.data, 'base64');
    parts.push(bytes);
    offset += bytes.length;
    if (offset >= chunk.size) break;
    if (bytes.length === 0) throw new Error('файл изменился во время чтения');
  }
  mkdirSync(dirname(local), { recursive: true });
  const tmp = `${local}.part`;
  writeFileSync(tmp, Buffer.concat(parts));
  renameSync(tmp, local);
}

/** 0.6.2: окружение запускателя в режиме acp (кладёт мост каскада в acpLaunchSpec.env). */
export const ACP_ENV = { command: 'CASCADE_ACP_COMMAND', step: 'CASCADE_ACP_STEP', host: 'CASCADE_ACP_HOST', machine: 'CASCADE_ACP_MACHINE', thread: 'CASCADE_ACP_THREAD', skillRoots: 'CASCADE_ACP_SKILL_ROOTS' } as const;

function stageSkillRpc(io: LauncherIo, threadId: string, hostId: string): SkillRpcCall {
  return (method, input) => {
    const map: Record<string, string> = {
      syncSkillHas: 'stageSkillHas',
      syncSkillPut: 'stageSkillPut',
      syncSkillAssemble: 'stageSkillAssemble',
      syncBundleFile: 'stageBundleFile',
    };
    return callServer(io, map[method] ?? method, { ...input, threadId, hostId }, 60_000);
  };
}

function deliveryDeadlineMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.CASCADE_BUNDLE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_DELIVERY_DEADLINE_MS;
}

async function fetchCatalogSources(io: LauncherIo, threadId: string): Promise<CatalogSourceInfo[] | null> {
  try {
    const out = await callServer<{ ok?: boolean; sources?: CatalogSourceInfo[] }>(io, 'catalogSources', { threadId }, 15_000);
    if (out?.ok === false) return null;
    return Array.isArray(out?.sources) ? out.sources : null;
  } catch {
    return null;
  }
}

async function fetchStageInstructionHashes(io: LauncherIo, threadId: string, hostId: string): Promise<InstructionHashes | null> {
  try {
    return await callServer<InstructionHashes>(io, 'stageInstructionHashes', { threadId, hostId }, 10_000);
  } catch (error) {
    logLine(io, `instruction-hashes skipped: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function logSkippedSkills(io: LauncherIo, provider: string, skipped: ReadonlyArray<{ name: string; reason: string }>): void {
  for (const s of skipped) logLine(io, `skill(${provider}) skipped ${s.name}: ${s.reason}`);
}

async function deliverStageSkillRoots(io: LauncherIo, threadId: string, hostId: string, machine: string, roots: readonly string[], provider: 'claude-code' | 'codex' | 'acp'): Promise<string[] | null> {
  const call = stageSkillRpc(io, threadId, hostId);
  const out: string[] = [];
  const personal = io.env.HOME ? collectPersonalBundles(io.env.HOME) : { skillDirs: [], instructionFiles: [] };
  const extraDirs = provider === 'codex'
    ? personal.skillDirs.filter(d => d.includes('.codex') || d.includes('.agents'))
    : provider === 'acp'
      ? personal.skillDirs.filter(d => d.includes('.gemini') || d.includes('.agents') || d.includes('.claude'))
      : personal.skillDirs.filter(d => d.includes('.claude') || d.includes('.agents'));
  const all = [...new Set([...roots, ...extraDirs])];
  const remainingMs = deliveryBudget(deliveryDeadlineMs(io.env));
  let noticed = false;
  for (const dir of all) {
    try {
      const report = await deliverSkillRoot(call, dir, {
        deadlineMs: remainingMs(),
        onTransferStart: info => {
          if (noticed) return;
          noticed = true;
          void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: machine, ms: 0, ok: true, detail: `доставляю навыки (${info.missing}, ${(info.bytes / 1024 / 1024).toFixed(1)} МБ)…` }]);
        },
      });
      logSkippedSkills(io, provider, report.skipped);
      if (report.deliveredNames.length > 0) out.push(report.rootPath);
      if (report.partial) {
        void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: machine, ms: report.elapsedMs, ok: true, detail: `частично (${report.deliveredNames.length}/${report.totalSkills}) — остаток к следующему ходу` }]);
      }
      logLine(io, `skills(${provider}) ${dir} → ${report.rootPath} (${report.transferredSkills}/${report.totalSkills} sent, ${report.transferredBytes}B, ${report.elapsedMs}ms${report.partial ? ', partial' : ''})`);
    } catch (error) {
      logLine(io, `skills(${provider}) skipped ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out.length > 0 ? out : null;
}

async function prepareClaudeStageOverrides(io: LauncherIo, threadId: string, route: RunRoute, args: readonly string[]): Promise<RemoteArgsOverrides | null> {
  const call = stageSkillRpc(io, threadId, route.hostId);
  const pluginDirs: Record<string, string> = {};
  const extraPluginDirs: string[] = [];
  const promptFiles: Record<string, string> = {};
  const addDirs: Record<string, string> = {};
  let settings: string | null = null;
  let mcpConfig: string | null = null;
  let extraAppendSystemPromptFile: string | null = null;
  const remainingMs = deliveryBudget(deliveryDeadlineMs(io.env));
  let noticed = false;
  const onTransferStart = (info: { missing: number; bytes: number }) => {
    if (noticed) return;
    noticed = true;
    void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: route.stage.machine, ms: 0, ok: true, detail: `доставляю навыки (${info.missing}, ${(info.bytes / 1024 / 1024).toFixed(1)} МБ)…` }]);
  };

  // Личные инструкции ~/.claude/CLAUDE.md (дедуплицированы по sha256 со ступенью).
  const personal = io.env.HOME ? collectPersonalBundles(io.env.HOME) : { skillDirs: [], instructionFiles: [] };
  const stageHashes = personal.instructionFiles.some(f => f.endsWith('CLAUDE.md'))
    ? await fetchStageInstructionHashes(io, threadId, route.hostId)
    : null;
  const personalInstr = io.env.HOME ? readPersonalInstructionsFor('claude-code', stageHashes, io.env.HOME) : null;
  let mergedPersonalIntoPromptFile = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    const name = eq !== -1 ? arg.slice(0, eq) : arg;
    const value = eq !== -1 ? arg.slice(eq + 1) : args[i + 1] ?? null;
    if (!value) continue;
    if (name === '--plugin-dir' || name === '--plugin-dir-no-mcp') {
      try {
        const report = await deliverSkillRoot(call, value, { asPlugin: true, deadlineMs: remainingMs(), onTransferStart });
        logSkippedSkills(io, 'claude', report.skipped);
        if (report.deliveredNames.length > 0) pluginDirs[value] = report.rootPath;
        if (report.partial) {
          void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: route.stage.machine, ms: report.elapsedMs, ok: true, detail: `частично (${report.deliveredNames.length}/${report.totalSkills}) — остаток к следующему ходу` }]);
        }
        logLine(io, `skills(claude) ${value} → ${report.rootPath} (${report.transferredSkills}/${report.totalSkills} sent, ${report.transferredBytes}B, ${report.elapsedMs}ms${report.partial ? ', partial' : ''})`);
      } catch (error) {
        logLine(io, `skills(claude) skipped ${value}: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (name === '--settings') {
      settings = sanitizeClaudeSettings(value);
    } else if (name === '--mcp-config') {
      mcpConfig = filterMcpConfigArg(value, { log: m => logLine(io, m) }).value;
    } else if (name === '--append-system-prompt-file' || name === '--system-prompt-file') {
      try {
        if (name === '--append-system-prompt-file' && personalInstr) {
          const base = readFileSync(value, 'utf8');
          const res = await deliverBundleText(call, `${base.trimEnd()}\n\n${personalInstr.text}\n`, 'append-system-prompt.md');
          promptFiles[value] = res.path;
          mergedPersonalIntoPromptFile = true;
        } else {
          const res = await deliverBundleFile(call, value);
          promptFiles[value] = res.path;
        }
      } catch (error) {
        logLine(io, `prompt-file(claude) skipped ${value}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  if (personalInstr && !mergedPersonalIntoPromptFile) {
    try {
      const res = await deliverBundleText(call, `${personalInstr.text}\n`, 'personal-claude.md');
      extraAppendSystemPromptFile = res.path;
    } catch (error) {
      logLine(io, `personal-instructions(claude) skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (route.storagePaths?.from && route.storagePaths.to) {
    addDirs[route.storagePaths.from] = route.storagePaths.to;
  }

  // Личные навыки ~/.claude/skills и ~/.agents/skills собираются в валидный --plugin-dir с манифестом и skills/.
  for (const dir of personal.skillDirs.filter(d => d.includes('.claude') || d.includes('.agents'))) {
    try {
      const report = await deliverSkillRoot(call, dir, { asPlugin: true, deadlineMs: remainingMs(), onTransferStart });
      logSkippedSkills(io, 'claude-personal', report.skipped);
      if (report.deliveredNames.length > 0) extraPluginDirs.push(report.rootPath);
    } catch (error) {
      logLine(io, `personal-skills(claude) skipped ${dir}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (!Object.keys(pluginDirs).length && !extraPluginDirs.length && !settings && !mcpConfig && !Object.keys(promptFiles).length && !extraAppendSystemPromptFile && !Object.keys(addDirs).length) {
    return null;
  }
  return { pluginDirs, extraPluginDirs, settings, mcpConfig, promptFiles, extraAppendSystemPromptFile, addDirs };
}

/**
 * 0.6.2: реле ACP — ступень Neon на другой машине (launcher/acp-relay.ts). Штатный ACP-мост
 * запускает этот процесс вместо агента; агент (`agy acp …`) идёт на машине ступени через
 * терминал BB. Ступень и машину выбрал мост каскада (peekProvider); здесь — подготовка папки
 * ступени (syncTurn prepare), поток JSON-RPC и итог каждого хода (finishTurn: файлы домой,
 * квота, связь) до ответа мосту. Подготовку следующих ходов делает маршрут хода (routeTurn).
 */
async function runAcp(io: LauncherIo, args: string[]): Promise<number> {
  const command = io.env[ACP_ENV.command];
  const stepId = io.env[ACP_ENV.step];
  const hostId = io.env[ACP_ENV.host];
  const machine = io.env[ACP_ENV.machine] || hostId || 'машина ступени';
  const refuse = (message: string, code = 75) => { logLine(io, `refuse: ${message}`); io.stderr.write(`${message}\n`); return code; };
  if (!command || !stepId || !hostId) return refuse('Ход не запущен: Каскад подписок → Neon: мост не передал ступень для реле ACP. Повторите ход.');
  // Тред и сервер кладёт в окружение мост каскада; нет — спросить мост (как запускатель Codex).
  const known = io.env[ACP_ENV.thread] || io.env.BB_THREAD_ID || null;
  const who: BridgeWho = known && io.env.BB_SERVER_URL ? { threadId: known } : await askBridgeThread(io);
  const serverUrl = io.env.BB_SERVER_URL || who.serverUrl || null;
  const threadId = known ?? ('threadId' in who ? who.threadId : null);
  if (!threadId || !serverUrl) return refuse(`Ход не запущен: Каскад подписок → Neon: запускатель не узнал ${threadId ? 'адрес сервера BB' : 'тред'} — агент не запущен. Повторите ход.`);
  // Тред — и агенту на ступени (bb внутри знает свой тред), и вызовам сервера.
  io = { ...io, env: { ...io.env, BB_SERVER_URL: serverUrl, BB_THREAD_ID: threadId } };
  let prepared: { ok: boolean; message: string; cwd: string | null; notes: RouteNote[]; attachmentPaths?: PathPair | null; storagePaths?: PathPair | null; homePaths?: PathPair[] | null; whereNote?: string | null; whereNoteMore?: string | null; whereNoteFolder?: string | null };
  try {
    prepared = await byTicket(io, 'syncTurn', { threadId, stepId, hostId, phase: 'prepare' }, syncTurnAsyncOutputSchema, 60_000);
  } catch (error) {
    return refuseServerDown(io, threadId, error);
  }
  await sendFeed(io, threadId, prepared.notes);
  if (!prepared.ok || !prepared.cwd) return refuse(`Ход не запущен: Каскад подписок → Neon (${machine}): ${prepared.message || 'нет папки проекта на машине ступени'}`);
  const stageCwd = prepared.cwd;
  logLine(io, `acp relay ${stepId} cwd=${io.cwd} → ${hostId}:${stageCwd} command=${command}`);
  if (prepared.storagePaths) logLine(io, `thread storage: ${prepared.storagePaths.from} → ${prepared.storagePaths.to}`);
  if (prepared.homePaths?.length) logLine(io, `project paths back: ${prepared.homePaths.map(p => `${p.from} → ${p.to}`).join(', ')}`);
  const skillPairs: PathPair[] = [];
  let personalSkillsPrompt: string | null = null;
  let acpPersonalInstructions: string | null = null;
  if (bundlesEnabled(io.env)) {
    const call = stageSkillRpc(io, threadId, hostId);
    const remainingMs = deliveryBudget(deliveryDeadlineMs(io.env));
    let noticed = false;
    const onTransferStart = (info: { missing: number; bytes: number }) => {
      if (noticed) return;
      noticed = true;
      void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: machine, ms: 0, ok: true, detail: `доставляю навыки (${info.missing}, ${(info.bytes / 1024 / 1024).toFixed(1)} МБ)…` }]);
    };

    if (io.env[ACP_ENV.skillRoots]) {
      try {
        const roots = JSON.parse(io.env[ACP_ENV.skillRoots]!) as unknown;
        if (Array.isArray(roots)) {
          for (const root of roots) {
            if (typeof root !== 'string' || !root) continue;
            try {
              const report = await deliverSkillRoot(call, root, { deadlineMs: remainingMs(), onTransferStart });
              logSkippedSkills(io, 'acp', report.skipped);
              if (report.deliveredNames.length > 0) skillPairs.push({ from: root, to: report.rootPath });
              if (report.partial) {
                void sendFeed(io, threadId, [{ kind: 'sync', from: 'навыки', to: machine, ms: report.elapsedMs, ok: true, detail: `частично (${report.deliveredNames.length}/${report.totalSkills}) — остаток к следующему ходу` }]);
              }
              logLine(io, `skills(acp) ${root} → ${report.rootPath} (${report.transferredSkills}/${report.totalSkills} sent, ${report.transferredBytes}B, ${report.elapsedMs}ms${report.partial ? ', partial' : ''})`);
            } catch (error) {
              logLine(io, `skills(acp) skipped ${root}: ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      } catch (error) {
        logLine(io, `skills(acp) skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // Личные навыки пользователя (~/.gemini/skills, ~/.agents/skills, ~/.claude/skills) → доставляются и добавляются в список Neon.
    const personal = io.env.HOME ? collectPersonalBundles(io.env.HOME) : { skillDirs: [], instructionFiles: [] };
    const deliveredPersonal: Array<{ sourceDir: string; stageRoot: string; layout: 'plugin' | 'flat'; skillNames: string[] }> = [];
    for (const dir of personal.skillDirs.filter(d => d.includes('.gemini') || d.includes('.agents') || d.includes('.claude'))) {
      try {
        const report = await deliverSkillRoot(call, dir, { deadlineMs: remainingMs(), onTransferStart });
        logSkippedSkills(io, 'acp-personal', report.skipped);
        if (report.deliveredNames.length > 0) {
          deliveredPersonal.push({ sourceDir: dir, stageRoot: report.rootPath, layout: report.layout, skillNames: report.deliveredNames });
        }
      } catch (error) {
        logLine(io, `personal-skills(acp) skipped ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    personalSkillsPrompt = formatPersonalSkillsBlock(deliveredPersonal);

    // Личные инструкции ~/.gemini/config/rules/*.md (дедуплицированы по sha256 со ступенью).
    if (io.env.HOME && personal.instructionFiles.some(f => f.includes('.gemini'))) {
      const stageHashes = await fetchStageInstructionHashes(io, threadId, hostId);
      acpPersonalInstructions = readPersonalInstructionsFor('acp', stageHashes, io.env.HOME)?.text ?? null;
    }
  }
  const acpCatalog = io.env[ACP_ENV.skillRoots] || io.env.HOME ? await fetchCatalogSources(io, threadId) : null;
  // 0.8.0: локальный процесс bb-bridge (ACP) на машине треда + проброс MB/MR к шиму на ступени.
  let bbBridgeProc: ReturnType<typeof spawn> | null = null;
  let bbBridgeReply: ((data: Buffer) => void) | null = null;
  const bbBridgePending: Buffer[] = [];
  const startLocalBbBridge = (spec: BbBridgeSpawnSpec) => {
    if (bbBridgeProc) { try { bbBridgeProc.kill('SIGTERM'); } catch { /* ignore */ } }
    logLine(io, `acp bb-bridge local spawn on thread machine (${spec.command})`);
    const proc = spawn(spec.command, spec.args, { cwd: io.cwd, env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    bbBridgeProc = proc;
    proc.stdout?.on('data', (chunk: Buffer) => { bbBridgeReply?.(chunk); });
    proc.stderr?.on('data', (chunk: Buffer) => { logLine(io, `bb-bridge stderr: ${chunk.toString('utf8').trim().slice(0, 300)}`); });
    proc.on('error', err => logLine(io, `bb-bridge spawn error: ${err.message}`));
    proc.on('exit', code => { if (bbBridgeProc === proc) bbBridgeProc = null; logLine(io, `bb-bridge exit ${code ?? '-'}`); });
    for (const buf of bbBridgePending.splice(0)) proc.stdin?.write(buf);
  };
  const bbBridgeShimPath = `/tmp/bb-cascade-shim-${randomBytes(8).toString('hex')}.mjs`;
  const bbBridgePort = {
    shimPath: bbBridgeShimPath,
    onStageData(data: Buffer) {
      if (bbBridgeProc?.stdin?.writable) bbBridgeProc.stdin.write(data);
      else bbBridgePending.push(data);
    },
    setReplyWriter(write: (data: Buffer) => void) { bbBridgeReply = write; },
  };
  const route: RunRoute = { action: 'run', stepId, hostId, providerId: 'acp', modelId: null, local: false, cwd: stageCwd, env: {}, stage: { machine }, notes: [] };
  const relay = startAcpRelay({
    toChild: line => child.write(line),
    toBridge: line => { io.stdout.write(`${line}\n`); },
    bridgeCwd: io.cwd,
    stageCwd,
    paths: [...skillPairs, prepared.attachmentPaths ?? null, prepared.storagePaths ?? null],
    homePaths: prepared.homePaths ?? null,
    whereNote: [prepared.whereNote, prepared.whereNoteMore, prepared.whereNoteFolder].filter(Boolean).join('\n') || null,
    personalInstructions: acpPersonalInstructions,
    personalSkillsPrompt,
    catalogSources: acpCatalog,
    bbBridgeShimPath,
    onBbBridgeSpec: startLocalBbBridge,
    images: remoteImages(imageDir(io.env.BB_THREAD_STORAGE, threadId),
      (path, local) => fetchStageImage(io, threadId, hostId, path, local), undefined, line => logLine(io, line)),
    now: io.now,
    log: line => logLine(io, line),
    finish: async outcome => {
      const limits: LimitObservation[] = outcome.error && isAcpQuotaError(outcome.error)
        ? [{ status: 'rejected', resetsAt: null, windowType: 'gemini', raw: { message: outcome.error.slice(0, 300) } }] : [];
      const out = await callServer<{ notes: RouteNote[] }>(io, 'finishTurn', {
        threadId, projectId: null, stepId, hostId, exitCode: outcome.error ? 1 : 0, durationMs: outcome.durationMs, limits,
        transportError: outcome.transportError, sessionOnStage: false, stageCwd,
      }, 120_000);
      await sendFeed(io, threadId, out.notes ?? []);
    },
  });
  const child = stopWith(io, startStageChild(io, 'acp', route, args, line => relay.onChildLine(line), undefined, undefined, { bbBridge: bbBridgePort }));
  let rest = '';
  io.stdin.on('data', (chunk: Buffer | string) => {
    rest += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) relay.onBridgeLine(line);
  });
  io.stdin.on('end', () => { if (rest) relay.onBridgeLine(rest); rest = ''; child.end(); });
  const done = await child.done;
  const liveBridge = bbBridgeProc as ReturnType<typeof spawn> | null;
  if (liveBridge) { try { liveBridge.kill('SIGTERM'); } catch { /* ignore */ } bbBridgeProc = null; }
  if (relay.pendingTurns() > 0) {
    const reason = `Ход прерван: Каскад подписок → Neon (${machine}): ${done.transportError ? `связь с машиной ступени: ${done.transportError}` : `агент на машине ступени завершился (код ${done.code})`}`;
    logLine(io, reason);
    relay.abort(reason.slice(0, 500));
  }
  await relay.drained();
  return done.code;
}

/** Вход процесса запускателя (host.ts вызывает его при CASCADE_LAUNCHER_MAIN=1). */
export async function launcherMain(): Promise<never> {
  // Штатный мост останавливает ход сигналом процессу CLI (у нас — запускателю):
  // сигнал гасит CLI ступени (локально или на чужой машине через терминал BB).
  const stop = new AbortController();
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.on(name, () => {
      if (stop.signal.aborted) return;
      stop.abort();
      setTimeout(() => process.exit(143), 15_000).unref();
    });
  }
  const code = await runLauncher({
    env: process.env, argv: process.argv.slice(2), cwd: process.cwd(), fetch, pid: process.pid, ppid: process.ppid,
    stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, now: Date.now, signal: stop.signal,
  }).catch(error => {
    process.stderr.write(`Каскад подписок: сбой запускателя — ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    return 1;
  });
  process.exit(code);
}
