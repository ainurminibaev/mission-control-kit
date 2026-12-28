// Мост провайдера «Каскад подписок» поверх импортированных штатных мостов.
//
// - initialize: грузим штатный мост Claude Code (свежую версию из кэша демона)
//   и отдаём его ответ; моста нет — отвечаем сами, ход потом откажет с подсказкой.
// - model/list: каталог профилей каскада (providerOptions.catalog), штатный не спрашиваем.
// - thread/* и turn/*: мост активного провайдера треда (Claude Code или Codex)
//   ровно той версии, что посчитал сервер (`providerOptions.cascade.digests`).
// - Переход Claude ↔ Codex внутри треда (turn/start): сервер говорит, какой
//   провайдер возьмёт ход (peekProvider). У каждого провайдера своя нативная
//   сессия; BB знает один providerThreadId треда (outerId) — мост переводит его
//   в ID нативной сессии активного провайдера и обратно. Курсор сессии — номер
//   события треда: первый переход — сводка, возврат — thread/resume прежней
//   сессии + дельта событий после курсора; сессия недоступна — новая со сводкой.
// - CLI подменяется запускателем: BB_CLAUDE_CODE_EXECUTABLE и
//   BB_CODEX_BRIDGE_APP_SERVER_COMMAND указывают на скрипты в dataDir.
// - Мост → runtime: перехват process.stdout.write. providerId в событиях лимита
//   переписывается на наш, provider-turn запоминается для строк ленты.
// - Запускатель шлёт в локальный сокет моста события ленты и запросы карточки
//   подтверждения; карточка уходит в runtime как `interaction/request`, ответ —
//   строкой обратно в сокет.
import { machineHealth } from './machine-visibility.ts';
import { appendFileSync, chmodSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRoute, type BridgeAnswer, type ChoiceAnswer } from '../launcher/confirm.ts';
import { neonModelId, neonVariant } from '../chain.ts';
import { inputReceiptItem } from '../launcher/input-receipt.ts';
import { ACP_ENV, LAUNCHER_ENV } from '../launcher/main.ts';
import { historyHint } from './context-brief.ts';
import { CodexOwners, installChildRecorder } from './codex-owner.ts';
import { isAcpQuotaError } from '../launcher/acp-relay.ts';
import { PARKED_APP_SERVER } from '../launcher/codex-relay.ts';
import type { AcpRoute, AnswerConfirmationOutput, ChoosePrompt, ConfirmPrompt, NativeSessions, ReplayTurnInput, RouteNote, RouteTurnOutput } from './route-contract.ts';
import { catalogFrom, selectedOnlyFrom } from './static-catalog.ts';
import { isContinuation, NO_CONTEXT_BLOCK } from './handoff.ts';
import {
  loadNativeBridge, NativeLoadError, nativeLoadHint, NATIVE_BRIDGES,
  type BridgeContext, type BridgeEntry, type LoadDeps, type LoadedNativeBridge, type NativeProviderId,
} from './native.ts';

const MODEL_CATALOG_KIND = 'bb/provider-model-catalog';

/** Предупреждение Claude Code о песочнице без socat/bubblewrap — шум, к причине хода не относится. */
const SANDBOX_NOISE = /^\s*(?:⚠\s*)?Sandbox disabled:.*$|^\s*Commands will run WITHOUT sandboxing\..*$/u;
const EXIT_HEADER = /^(Claude Code process exited with code -?\d+)\s*\n+\s*Claude Code stderr:\s*\n/u;

/**
 * 0.4.14: текст ошибки хода штатного моста Claude — «Claude Code process exited with code 1
 * / Claude Code stderr: ⚠ Sandbox disabled… / <причина каскада>». Причина каскада (stderr
 * запускателя) — первой строкой, предупреждение песочницы убирается, код выхода — в конце.
 * Другой текст не меняется.
 */
export function cascadeErrorText(text: string): string {
  const header = EXIT_HEADER.exec(text);
  if (!header) return text;
  const rest = text.slice(header[0].length).split('\n').filter(line => !SANDBOX_NOISE.test(line)).join('\n').trim();
  if (!rest) return header[1]!;
  return `${rest}\n\n(${header[1]})`;
}

export const BRIDGE_PROTOCOL_VERSION = 2;

type Json = Record<string, unknown>;
const rec = (v: unknown): Json => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};

/** Транспорт карточки: payload `interaction/request` → резолюция runtime. */
export type InteractionSend = (payload: unknown, signal: AbortSignal) => Promise<unknown>;

/** Перевод событий ленты в thread/delta и карточка подтверждения (реализация — timeline/, здесь только порт). */
export interface FeedRenderer {
  render(threadId: string, notes: readonly RouteNote[], providerTurnId: string | undefined): unknown[];
  /**
   * 0.4.15: ход треда кончается — закрыть открытые строки (ожидание, переход с повторами
   * связи) в этом же ходе. Иначе их завершение попадёт в следующий ход (автоповтор), и BB
   * 0.50.1 не соберёт ленту: «Cannot merge extension messages with different scopes».
   */
  endTurn?(threadId: string, providerTurnId: string | undefined): unknown[];
  /** 0.6.9: строки вне хода отложены — предупреждения из них сразу в метку ступени (только состояние). */
  warn?(threadId: string, notes: readonly RouteNote[]): unknown[];
  confirm?(threadId: string, prompt: ConfirmPrompt, send: InteractionSend, providerTurnId: string | undefined, signal: AbortSignal): Promise<BridgeAnswer>;
  /** 0.6.0: карточка выбора профиля (неизвестный ID модели треда). */
  choose?(threadId: string, prompt: ChoosePrompt, send: InteractionSend, providerTurnId: string | undefined, signal: AbortSignal): Promise<ChoiceAnswer>;
}

/** Вызов RPC сервера каскада (REST BB_SERVER_URL). */
export interface ServerPort { call<T>(method: string, input: unknown): Promise<T> }

export interface CascadeBridgeOptions {
  providerId: string;
  ownArtifactUrl: string;
  loadDeps: LoadDeps;
  feed?: FeedRenderer;
  /** RPC сервера; нет — по BB_SERVER_URL из окружения моста. */
  server?: ServerPort;
  /** node, которым запускать запускатель (тот же, что у моста). */
  nodePath?: string;
  /** Запись в stdout в обход перехвата (для тестов — своя). */
  write?(line: string): void;
  log?(line: string): void;
  socketDir?: string;
  /** Срок ответа штатного моста на служебный thread/start|resume, мс. */
  innerTimeoutMs?: number;
  /** 0.4.6: таблица «процесс app-server → тред» (тест — своя); по умолчанию — регистратор BB в globalThis. */
  codexOwners?: CodexOwners;
  /** Не ставить обёртку регистратора процессов (тесты, где он не нужен). */
  noChildRecorder?: boolean;
  /** 0.6.10: журнал моста в файл <данные>/launcher/bridge.log (по умолчанию да). */
  fileLog?: boolean;
}

interface Inner { loaded: LoadedNativeBridge; started: boolean; initialized: boolean }

const shellQuote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`;
const PROVIDER_LABEL: Record<NativeProviderId, string> = { 'claude-code': 'Claude', codex: 'Codex', acp: 'Neon' };

/** 0.5.0: отказ каскада в ходе ACP (ступень Neon) — ход не идёт; retryAs как у запускателя. */
/** 0.6.9: сколько строк вне хода держать до следующего хода (старые отбрасываются). */
const AFTER_TURN_LIMIT = 50;
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** 0.6.8: сессия ступени не открылась, потому что её app-server на паузе (маршрут выбрал другую ступень). */
const isParked = (error: unknown): boolean => !(error instanceof NativeLoadError) && errorText(error).includes(PARKED_APP_SERVER);

class AcpRefusal extends Error {
  readonly retryable: boolean;
  readonly retryAs: 'limit' | 'overload' | 'answer' | null;
  constructor(message: string, retryable: boolean, retryAs: 'limit' | 'overload' | 'answer' | null) {
    super(message);
    this.retryable = retryable;
    this.retryAs = retryAs;
  }
}

/** 0.5.0: текст ошибки ACP-хода — исчерпание квоты Google; с 0.6.2 живёт в реле ACP (им пользуется и запускатель). */
export { isAcpQuotaError };

export function launcherScript(args: { nodePath: string; artifact: string; provider: NativeProviderId; self: string; feed: string | null; log: string; pluginId: string }): string {
  const env = [
    `${LAUNCHER_ENV.main}=1`,
    `${LAUNCHER_ENV.provider}=${args.provider}`,
    `${LAUNCHER_ENV.self}=${shellQuote(args.self)}`,
    `${LAUNCHER_ENV.log}=${shellQuote(args.log)}`,
    `${LAUNCHER_ENV.pluginId}=${shellQuote(args.pluginId)}`,
    // 0.4.8: скрипт один на машину, а мостов (и сокетов) — по одному на тред. Свой
    // сокет мост передаёт app-server'у через окружение; зашитый — только запасной
    // (мост старой версии, окружение не дошло). Иначе запускатель спрашивал
    // «чей я?» у моста, писавшего скрипт последним, или у уже умершего.
    ...(args.feed ? [`${LAUNCHER_ENV.feed}=\${${LAUNCHER_ENV.feed}:-${shellQuote(args.feed)}}`] : []),
  ];
  return `#!/bin/sh\n# Каскад подписок: запускатель ${args.provider} (создаётся мостом, не править)\n${env.join(' ')} exec ${shellQuote(args.nodePath)} ${shellQuote(args.artifact)} "$@"\n`;
}

/** Ответ initialize, когда штатного моста нет: ход откажет с подсказкой. */
function fallbackInitialize() {
  return {
    ok: true, protocolVersion: BRIDGE_PROTOCOL_VERSION,
    capabilities: { sessionRestore: false, threadArchive: false, threadRename: false, threadGoalClear: false, fork: 'none', approvalEnforcedBy: 'runtime', grammarVersions: [3, 3], steerMode: 'queue', skills: { configure: false }, commands: { list: false } },
  };
}

/** RPC сервера каскада по REST BB (тот же путь, что у запускателя). */
export function httpServerPort(env: NodeJS.ProcessEnv, pluginId: () => string, fetchImpl: typeof fetch = fetch): ServerPort {
  return {
    async call<T>(method: string, input: unknown): Promise<T> {
      const base = env.BB_SERVER_URL;
      if (!base) throw new Error('нет BB_SERVER_URL в окружении моста');
      const response = await fetchImpl(`${base.replace(/\/+$/u, '')}/api/v1/plugins/${pluginId()}/rpc/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(30_000),
      });
      const json = await response.json().catch(() => null) as { ok?: boolean; result?: T; error?: { message?: string } } | null;
      if (!response.ok || !json?.ok) throw new Error(json?.error?.message ?? `HTTP ${response.status}`);
      return json.result as T;
    },
  };
}

/** Параметры сессии (thread/start|resume) без ID сессии и ввода — для открытия сессии другого провайдера. */
function sessionTemplate(params: Json): Json {
  const { providerThreadId: _id, input: _input, ...rest } = params;
  return rest;
}

/**
 * options для штатного моста провайдера: свой мост в cascade.provider, модель ступени для Codex.
 * 0.5.0, ACP (ступень Neon): запуск агента (`acpLaunchSpec`, без env) и модель Neon с вариантом
 * по effort треда (`reasoningLevel`: low/medium/high/xhigh, max → xhigh, по умолчанию high).
 */
/** 0.6.2: запуск реле ACP вместо агента (Neon на другой машине): скрипт запускателя и его окружение. */
export interface AcpRelaySpec { command: string; env: Record<string, string> }

export function optionsFor(options: unknown, provider: NativeProviderId, modelId: string | null, acp: AcpRoute | null = null, relay: AcpRelaySpec | null = null): Json {
  const base = structuredClone(rec(options));
  const providerOptions = rec(base.providerOptions);
  base.providerOptions = { ...providerOptions, cascade: { ...rec(providerOptions.cascade), provider } };
  // Профиль каскада («auto») для Claude подменяет запускатель; Codex берёт модель из turn/start.
  if (provider === 'codex') {
    if (modelId) base.model = modelId; else delete base.model;
  }
  if (provider === 'acp') {
    if (acp) {
      // 0.6.2: ступень на другой машине — вместо агента запускатель каскада в режиме acp (реле
      // через терминал BB). Скрипт назван как команда агента: provider-acp выбирает диалект
      // (agy → antigravity) по имени команды. Сам агент и ступень — в env запускателя.
      const remote = acp.local === false && relay !== null && !!acp.stepId && !!acp.hostId;
      base.providerOptions = { ...rec(base.providerOptions), acpLaunchSpec: {
        displayName: acp.launch.displayName || 'Antigravity', command: remote ? relay!.command : acp.launch.command, args: [...acp.launch.args],
        env: remote ? { ...relay!.env, [ACP_ENV.command]: acp.launch.command, [ACP_ENV.step]: acp.stepId!, [ACP_ENV.host]: acp.hostId!, ...(acp.machine ? { [ACP_ENV.machine]: acp.machine } : {}) } : {},
      } };
    }
    // Модель и effort — штатно: мост ставит их опциями сессии ACP (model, thought_level).
    base.model = neonModelId(modelId);
    base.reasoningLevel = neonVariant(typeof base.reasoningLevel === 'string' ? base.reasoningLevel : null);
    acpPermission(base);
  }
  return base;
}

/**
 * Штатный ACP-мост не поддерживает режим «auto». Решение владельца (05.12.2026): тред в
 * auto или full — мост Neon в full (BB одобряет сам; agy запускается из customAgents как
 * есть, с --dangerously-skip-permissions); тред в accept-edits — accept-edits.
 * Возвращает true, если режим пришлось перевести.
 */
export function acpPermission(options: Json): boolean {
  if (options.permissionMode !== 'auto' && options.permissionMode !== 'full') return false;
  const was = options.permissionMode;
  Object.assign(options, { permissionMode: 'full', permissionScope: 'full', approvalReviewer: null, permissionEscalation: null });
  return was === 'auto';
}

/**
 * 0.6.10: последний рубеж перед штатным ACP-мостом — ни одна команда (turn/steer, thread/*,
 * служебные запросы) не уходит в него с режимом «auto»: мост отвечает provider/error
 * «ACP does not support permission mode "auto"» и ход падает. Возвращает строку для моста
 * (переписанную, если в options был auto) и признак перевода.
 */
export function acpSafeLine(line: string): { line: string; fixed: boolean } {
  let message: Json;
  try { message = JSON.parse(line) as Json; } catch { return { line, fixed: false }; }
  const options = rec(rec(message.params).options);
  if (options.permissionMode !== 'auto') return { line, fixed: false };
  acpPermission(options);
  return { line: JSON.stringify(message), fixed: true };
}

export function createCascadeBridge(options: CascadeBridgeOptions): BridgeEntry & { close(): Promise<void>; ingestInnerOutput(text: string): void } {
  // 0.6.10: журнал моста ещё и в файл <данные>/launcher/bridge.log (stderr процесса моста BB не
  // сохраняет — без файла не разобрать, куда делись строки ленты хода). До 5 МБ, затем .1.
  const stderrLog = options.log ?? (() => {});
  let fileLog: string | null = null;
  let fileLogWrites = 0;
  const log = (line: string) => {
    stderrLog(line);
    if (!fileLog) return;
    try {
      if ((fileLogWrites += 1) % 200 === 1 && statSync(fileLog, { throwIfNoEntry: false })?.size! > 5 * 1024 * 1024) renameSync(fileLog, `${fileLog}.1`);
      appendFileSync(fileLog, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
    } catch { /* журнал не обязателен */ }
  };
  let rawWrite: (line: string) => void = options.write ?? (line => { process.stdout.write(line); });
  const inners = new Map<NativeProviderId, Inner>();
  const threadInner = new Map<string, Inner>();
  const threadTurn = new Map<string, string>();
  const pendingInnerRequests = new Map<string, Inner>();
  const swallowIds = new Set<string>();
  // Переход между провайдерами и карточки.
  const threadOuter = new Map<string, string>();
  const threadNative = new Map<string, NativeSessions>();
  /** Сервер ответил, что сессий другого провайдера у треда нет: не спрашивать на каждую команду. */
  const nativeMissing = new Set<string>();
  const nativeToOuter = new Map<string, string>();
  /**
   * 0.6.8: сессия штатного моста, которую обёртка сейчас открывает для перехода (threadId → внешний ID).
   * Штатный мост объявляет `thread/identity` новой сессии до ответа на thread/start: без этой
   * отметки уведомление уходило с нативным ID, BB привязывал тред к нему, а вызовы bb-инструментов
   * (item/tool/call, ID уже переписан на внешний) демон не находил — «dynamic tool request failed».
   */
  const openingSessions = new Map<string, string>();
  const threadTemplate = new Map<string, Json>();
  const startRequests = new Map<string, string>();
  const internalWaiters = new Map<string, (message: Json) => void>();
  const pendingAsks = new Map<string, { resolve(value: unknown): void; reject(error: Error): void }>();
  /**
   * 0.4.6 (Д1): тред на Codex, чей resume мост ответил сам — следующий ход возьмёт
   * Claude, app-server Codex ради resume не поднимался. Если ход всё же останется на
   * Codex, сессия Codex восстанавливается перед этим ходом.
   */
  const deferredResume = new Set<string>();
  /** 0.5.0: запуск ACP-агента ступени Neon по треду (из peekProvider). */
  const acpRoutes = new Map<string, AcpRoute>();
  /** 0.6.2: машина, где запущен агент открытой сессии ACP (сессия agy живёт на своей машине). */
  const acpSessionHost = new Map<string, string>();
  /** Запомнить машину сессии ACP, открытой с этим маршрутом (нет машины — маршрут до 0.6.2). */
  const noteAcpSession = (threadId: string, route: AcpRoute | null) => {
    if (route?.hostId) acpSessionHost.set(threadId, route.hostId); else acpSessionHost.delete(threadId);
  };
  /** 0.5.0: идущий ход ACP — для finishTurn на границе хода (ступень, начало, ошибки квоты). */
  const acpTurns = new Map<string, { stepId: string; hostId: string; at: number; quota: string | null; remote?: boolean }>();
  let initParams: unknown = null;
  /** 0.6.30: последний список навыков BB (`skills/configure`) — его ждёт каждый штатный мост, а не только Claude. */
  let skillsParams: unknown = null;
  let context: BridgeContext | null = null;
  let loadError: NativeLoadError | null = null;
  let feedServer: Server | null = null;
  let feedPath: string | null = null;
  let internalId = 0;
  /**
   * 0.4.6 (Д2): тред app-server Codex — по процессу. Штатный мост Codex сообщает
   * процесс и тред регистратору BB сразу после запуска (codex-owner.ts); «последний
   * отданный тред» — только запасной путь, когда регистратор не работает.
   */
  const owners = options.codexOwners ?? new CodexOwners();
  if (!options.noChildRecorder && !installChildRecorder((child, threadId) => owners.child(child.pid, threadId))) log('регистратор процессов BB недоступен — тред app-server по запасному пути');
  const noteCodexStart = (threadId: string) => {
    owners.noteThread(threadId);
    // Адрес сервера один на всех: его можно и через окружение (тред — нельзя, Д2).
    if (serverEnv.BB_SERVER_URL) process.env.CASCADE_SERVER_URL = serverEnv.BB_SERVER_URL;
  };
  // Адрес сервера BB: у процесса моста BB_SERVER_URL может не быть — берём его из
  // envVars запросов runtime (model/list, thread/*, turn/*). Без него peekProvider
  // падал молча, и ход Codex уходил в мост Claude (петля S3 на 0.2.0).
  const serverEnv: NodeJS.ProcessEnv = { ...process.env };
  const server: ServerPort = options.server ?? httpServerPort(serverEnv, () => context?.pluginId ?? 'agentcli-subscriptions-cascade');
  const learnServerUrl = (params: Json) => {
    for (const vars of [rec(params.envVars), rec(rec(params.options).envVars)]) {
      if (typeof vars.BB_SERVER_URL === 'string' && vars.BB_SERVER_URL) { serverEnv.BB_SERVER_URL = vars.BB_SERVER_URL; process.env.CASCADE_SERVER_URL = vars.BB_SERVER_URL; return; }
    }
  };

  const send = (message: unknown) => rawWrite(`${JSON.stringify(message)}\n`);
  const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result });
  const fail = (id: unknown, message: string, data?: unknown) => send({ jsonrpc: '2.0', id, error: { code: -32000, message, ...(data === undefined ? {} : { data }) } });

  // Каталог профилей из последнего model/list (BB кладёт его в providerOptions).
  let lastProviderOptions: unknown = null;

  // ---- Перехват вывода штатных мостов ----
  let outBuffer = '';
  const nativeInputReceipts = new Map<string, { threadId: string; receipt: string }>();
  function onInnerOutput(text: string): void {
    outBuffer += text;
    let newline = outBuffer.indexOf('\n');
    while (newline !== -1) {
      const line = outBuffer.slice(0, newline);
      outBuffer = outBuffer.slice(newline + 1);
      const rewritten = rewriteOutgoing(line);
      if (rewritten !== null) rawWrite(`${rewritten}\n`);
      newline = outBuffer.indexOf('\n');
    }
  }

  function rewriteOutgoing(line: string): string | null {
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { return line; }
    const id = message.id;
    if (message.method === undefined && (typeof id === 'string' || typeof id === 'number')) {
      const key = String(id);
      const waiter = internalWaiters.get(key);
      if (waiter) { internalWaiters.delete(key); waiter(message); return null; }
      if (swallowIds.has(key)) { swallowIds.delete(key); return null; }
      const receiptKey = JSON.stringify(id);
      const input = nativeInputReceipts.get(receiptKey);
      if (input) {
        nativeInputReceipts.delete(receiptKey);
        if (message.error !== undefined) return line;
        void server.call('confirmTurnInput', input)
          .catch(error => log(`confirmTurnInput ${input.threadId}: ${String(error)}`))
          .finally(() => rawWrite(`${line}\n`));
        return null;
      }
      // Ответ на thread/start runtime: так мост узнаёт providerThreadId треда для карточек.
      const startThread = startRequests.get(JSON.stringify(id));
      if (startThread) {
        startRequests.delete(JSON.stringify(id));
        const providerThreadId = rec(message.result).providerThreadId;
        if (typeof providerThreadId === 'string' && !threadOuter.has(startThread)) threadOuter.set(startThread, providerThreadId);
      }
    }
    let changed = false;
    if (typeof message.method === 'string' && id !== undefined) {
      // Запрос штатного моста к runtime (вопрос пользователю, разрешение): ответ вернём ему же.
      const threadId = rec(message.params).threadId;
      const inner = typeof threadId === 'string' ? threadInner.get(threadId) : undefined;
      if (inner) pendingInnerRequests.set(JSON.stringify(id), inner);
    }
    if (message.method === 'thread/delta') {
      const params = rec(message.params);
      const threadId = typeof params.threadId === 'string' ? params.threadId : null;
      // 0.4.15: перед концом хода (turn.boundary) — закрытие открытых строк каскада в том же ходе.
      if (threadId && options.feed?.endTurn && Array.isArray(params.deltas) && (params.deltas as unknown[]).some(x => rec(x).kind === 'turn.boundary')) {
        const merged: unknown[] = [];
        for (const delta of params.deltas as unknown[]) {
          if (rec(delta).kind === 'turn.boundary') {
            try {
              const closing = options.feed.endTurn(threadId, threadTurn.get(threadId));
              const closed = closing.filter(x => rec(x).kind === 'item.close').length;
              if (closed > 0) log(`endTurn ${threadId}: закрыто строк ${closed}`);
              merged.push(...closing);
            } catch (error) { log(`feed endTurn: ${String(error)}`); }
          }
          merged.push(delta);
        }
        if (merged.length !== (params.deltas as unknown[]).length) { params.deltas = merged; changed = true; }
      }
      const acpTurn = threadId ? acpTurns.get(threadId) : undefined;
      for (const delta of Array.isArray(params.deltas) ? params.deltas as unknown[] : []) {
        const d = rec(delta);
        if (acpTurn && threadId) {
          // 0.5.0: ошибка квоты в ходе ACP — исчерпание ступени Neon (finishTurn, лимит).
          // Штатный ACP-мост: `provider.error` (detail — текст агента, settlesTurn — ход окончен).
          const text = [d.message, d.detail, d.error, rec(d.error).message].filter((v): v is string => typeof v === 'string').join(' ');
          if (/error/iu.test(String(d.kind ?? '')) && text && isAcpQuotaError(text)) acpTurn.quota = text;
          if (d.kind === 'turn.boundary') finishAcpTurn(threadId, typeof d.status === 'string' ? d.status : 'completed');
          else if (d.kind === 'provider.error' && d.settlesTurn === true) finishAcpTurn(threadId, 'failed');
        }
        // Штатный мост Claude открывает ход без providerTurnId (`{kind:'turn.open'}`,
        // `input.accepted` только с clientRequestId), Codex — с ним. Отложенные строки
        // перехода отпускаются в обоих случаях; ID хода Codex после возврата на Claude
        // не переносится на ход Claude.
        if ((d.kind === 'turn.open' || d.kind === 'input.accepted') && threadId) {
          if (typeof d.providerTurnId === 'string') threadTurn.set(threadId, d.providerTurnId);
          else if (d.kind === 'turn.open') threadTurn.delete(threadId);
          // 0.6.9: ход идёт с turn.open (демон BB заводит текущий ход) — строки вне хода отпускаются.
          if (d.kind === 'turn.open') liveTurns.add(threadId);
          const held = awaitingTurn.get(threadId);
          if (held) awaitingTurn.delete(threadId);
          const later = d.kind === 'turn.open' ? afterTurn.get(threadId) : undefined;
          if (later) afterTurn.delete(threadId);
          // После строки открытия хода — отложенные строки (сначала те, что ждали вне хода).
          const release = [...(later ?? []), ...(held ?? [])];
          if (release.length) setImmediate(() => emitNotes(threadId, release));
        }
        if (threadId && (d.kind === 'turn.boundary' || d.kind === 'session.ended' || (d.kind === 'provider.error' && d.settlesTurn === true))) liveTurns.delete(threadId);
        changed = rewriteModelCatalog(d) || changed;
        changed = rewriteErrorText(d) || changed;
        changed = rewriteProviderId(d) || changed;
      }
    }
    if (message.method === 'thread/identity') learnIdentity(rec(message.params));
    if (nativeToOuter.size > 0) changed = rewriteNativeIds(message) || changed;
    return changed ? JSON.stringify(message) : line;
  }

  /**
   * 0.6.8: `thread/identity` штатного моста. BB знает тред под внешним ID; нативный ID сессии,
   * которую мост объявил, связывается с ним до отправки уведомления (rewriteNativeIds перепишет).
   * - открывается сессия перехода — её ID → внешний;
   * - тред уже переходил, активная сессия сменила ID (мост пересоздал сессию) — новый ID активной → внешний;
   * - тред не переходил (внешний ID = ID активной сессии) — новый ID становится внешним, BB узнает его сам.
   */
  function learnIdentity(params: Json): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    const id = typeof params.providerThreadId === 'string' ? params.providerThreadId : null;
    if (!threadId || !id || nativeToOuter.has(id)) return;
    const opening = openingSessions.get(threadId);
    if (opening !== undefined) {
      if (id !== opening) nativeToOuter.set(id, opening);
      return;
    }
    const outer = threadOuter.get(threadId);
    if (outer === undefined || outer === id) return;
    const state = threadNative.get(threadId);
    const active = state?.sessions[state.active];
    if (state && active && active.nativeId !== state.outerId) {
      log(`identity ${threadId}: сессия ${state.active} ${active.nativeId} → ${id}, BB остаётся на ${state.outerId}`);
      const next: NativeSessions = { ...state, sessions: { ...state.sessions, [state.active]: { ...active, nativeId: id } } };
      remember(threadId, next);
      void server.call('nativeSessions', { threadId, sessions: next }).catch(error => log(`nativeSessions save ${threadId}: ${String(error)}`));
      return;
    }
    threadOuter.set(threadId, id);
    if (state && active) {
      const next: NativeSessions = { ...state, outerId: id, sessions: { ...state.sessions, [state.active]: { ...active, nativeId: id } } };
      threadNative.set(threadId, next);
      void server.call('nativeSessions', { threadId, sessions: next }).catch(error => log(`nativeSessions save ${threadId}: ${String(error)}`));
    }
  }

  /**
   * 0.4.13: штатный мост (Codex) шлёт в тред свой каталог моделей
   * (`extension.state` вида `bb/provider-model-catalog`), и BB подменяет им
   * список профилей каскада в пикере треда (GPT-6.2-Sol вместо «Авто …»).
   * Отдаём вместо него каталог каскада — тот же, что в ответе model/list.
   */
  function rewriteModelCatalog(d: Json): boolean {
    if (d.kind !== 'extension.state' || d.extensionKind !== MODEL_CATALOG_KIND) return false;
    d.payload = { models: catalogFrom(lastProviderOptions), selectedOnlyModels: selectedOnlyFrom(lastProviderOptions) };
    return true;
  }

  /** 0.4.14: ошибка и предупреждение хода — причина каскада первой строкой (cascadeErrorText). */
  function rewriteErrorText(d: Json): boolean {
    let changed = false;
    for (const key of d.kind === 'provider.error' ? ['detail', 'message'] : d.kind === 'provider.warning' ? ['summary', 'details'] : []) {
      const value = d[key];
      if (typeof value !== 'string') continue;
      const next = cascadeErrorText(value);
      if (next !== value) { d[key] = next; changed = true; }
    }
    return changed;
  }

  /** `provider.rateLimits.providerId` зашит в штатном мосте — переписываем на наш. */
  function rewriteProviderId(value: Json, depth = 0): boolean {
    if (depth > 6) return false;
    let changed = false;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'providerId' && (child === 'claude-code' || child === 'codex' || (typeof child === 'string' && child.startsWith('acp-')))) { value[key] = options.providerId; changed = true; continue; }
      if (child !== null && typeof child === 'object') {
        if (Array.isArray(child)) { for (const item of child) if (item && typeof item === 'object') changed = rewriteProviderId(item as Json, depth + 1) || changed; }
        else changed = rewriteProviderId(child as Json, depth + 1) || changed;
      }
    }
    return changed;
  }

  /** ID нативной сессии второго провайдера → providerThreadId, который знает BB. */
  function rewriteNativeIds(value: Json, depth = 0): boolean {
    if (depth > 6) return false;
    let changed = false;
    for (const [key, child] of Object.entries(value)) {
      if (key === 'providerThreadId' && typeof child === 'string') {
        const outer = nativeToOuter.get(child);
        if (outer && outer !== child) { value[key] = outer; changed = true; }
        continue;
      }
      if (child !== null && typeof child === 'object') {
        if (Array.isArray(child)) { for (const item of child) if (item && typeof item === 'object') changed = rewriteNativeIds(item as Json, depth + 1) || changed; }
        else changed = rewriteNativeIds(child as Json, depth + 1) || changed;
      }
    }
    return changed;
  }

  function installTap(): void {
    if (options.write) return; // тест: перехват не нужен, мосты пишут через свой write
    const original = process.stdout.write.bind(process.stdout) as (...args: unknown[]) => boolean;
    rawWrite = line => { original(line); };
    process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      onInnerOutput(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      const callback = rest.find(arg => typeof arg === 'function') as (() => void) | undefined;
      callback?.();
      return true;
    }) as typeof process.stdout.write;
  }

  // ---- Сокет ленты и карточек для запускателя ----
  function startFeed(): void {
    if (!options.feed || process.platform === 'win32') return;
    const dir = options.socketDir ?? tmpdir();
    feedPath = join(dir, `cxf-${process.pid}.sock`);
    try { rmSync(feedPath, { force: true }); } catch { /* нет файла */ }
    feedServer = createServer(socket => {
      let buffer = '';
      const controller = new AbortController();
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 1 << 20) { socket.destroy(); return; }
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          feedLine(buffer.slice(0, newline), socket, controller.signal);
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      });
      socket.on('end', () => { if (buffer.trim()) feedLine(buffer, socket, controller.signal); buffer = ''; });
      // Запускатель ушёл, не дождавшись ответа (ход прерван) — карточку снимаем.
      socket.on('close', () => controller.abort());
      socket.on('error', () => {});
    });
    feedServer.on('error', error => log(`feed server: ${error.message}`));
    feedServer.listen(feedPath);
  }

  function feedLine(line: string, socket: Socket, signal: AbortSignal): void {
    if (!line.trim()) return;
    let message: { threadId?: unknown; notes?: unknown; confirm?: unknown; choose?: unknown; whoami?: unknown; pid?: unknown; ppid?: unknown };
    try { message = JSON.parse(line) as typeof message; } catch (error) { log(`feed: ${String(error)}`); return; }
    // Запускатель app-server Codex не знает свой тред (штатный мост Codex не передаёт
    // ему BB_THREAD_ID): мост отвечает по pid процесса (0.4.6, Д2). Служебный app-server
    // без треда — только если штатный мост сам так его записал (Д7); неизвестный — отказ.
    if (message.whoami === 'codex') {
      const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
      const answer = owners.resolve({ pid: num(message.pid), ppid: num(message.ppid) });
      log(`whoami pid=${String(message.pid ?? '-')} → ${JSON.stringify(answer)}`);
      // Адрес сервера BB тоже: штатный мост Codex не передаёт app-server и BB_SERVER_URL.
      socket.end(`${JSON.stringify({ ...answer, serverUrl: serverEnv.BB_SERVER_URL ?? null })}\n`);
      return;
    }
    if (typeof message.threadId !== 'string') return;
    const threadId = message.threadId;
    if (message.confirm && typeof message.confirm === 'object') {
      void askConfirmation(threadId, message.confirm as ConfirmPrompt, signal)
        .catch(error => ({ action: 'unavailable', reason: error instanceof Error ? error.message : String(error) }) as BridgeAnswer)
        .then(answer => { if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`); });
      return;
    }
    if (message.choose && typeof message.choose === 'object') {
      void askChoice(threadId, message.choose as ChoosePrompt, signal)
        .catch(error => ({ action: 'unavailable', reason: error instanceof Error ? error.message : String(error) }) as ChoiceAnswer)
        .then(answer => { if (!socket.destroyed) socket.end(`${JSON.stringify(answer)}\n`); });
      return;
    }
    if (Array.isArray(message.notes)) {
      const notes = message.notes as RouteNote[];
      // Прогресс подготовки (раз в 1,5 с) не пишем — только строки с решением, итогом, сбоем.
      if (notes.some(n => n.kind !== 'prep')) log(`feed ${threadId} ${notes.map(n => n.kind).join(',')} live=${liveTurns.has(threadId) ? 1 : 0} turn=${threadTurn.get(threadId) ?? '-'}${awaitingTurn.has(threadId) ? ' awaiting' : ''}`);
      emitNotes(threadId, notes);
    }
  }

  /**
   * Переход на другого провайдера: его сессия (и app-server Codex) открывается до
   * его хода, строки ленты в это время BB не покажет — они ждут открытия хода.
   * Состояние маршрута (state) идёт сразу.
   */
  const awaitingTurn = new Map<string, RouteNote[]>();
  /**
   * 0.6.9: строки ленты вне хода. Демон BB закрывает строку только в идущем ходе (у item.close нет
   * привязки к прошлому ходу) — строка, открытая после конца хода, навсегда оставалась с таймером
   * («Отложено файлов…» после хода ACP). Без идущего хода и без ID хода (ACP, Claude) строки ждут
   * следующего turn.open и уходят в нём уже закрытыми; предупреждение — сразу в метку ступени.
   * У Codex ID хода есть: строка привязывается к его ходу и закрывается — отправляется сразу.
   */
  const liveTurns = new Set<string>();
  /** 0.6.10: options последнего хода ACP треда — для turn/steer в этот ход. */
  const acpTurnOptions = new Map<string, Json>();
  const afterTurn = new Map<string, RouteNote[]>();
  function holdAfterTurn(threadId: string, rows: readonly RouteNote[]): void {
    let queue = afterTurn.get(threadId) ?? [];
    for (const row of rows) {
      // Прогресс подготовки — только последний по ступени.
      if (row.kind === 'prep') queue = queue.filter(n => !(n.kind === 'prep' && n.stepId === row.stepId));
      queue.push(row);
    }
    afterTurn.set(threadId, queue.slice(-AFTER_TURN_LIMIT));
  }
  function emitNotes(threadId: string, notes: readonly RouteNote[]): void {
    if (!options.feed) return;
    const held = awaitingTurn.get(threadId);
    if (held) {
      const rows = notes.filter(n => n.kind !== 'state');
      held.push(...rows);
      notes = notes.filter(n => n.kind === 'state');
      if (notes.length === 0) return;
    }
    if (!liveTurns.has(threadId) && threadTurn.get(threadId) === undefined) {
      const rows = notes.filter(n => n.kind !== 'state');
      if (rows.length) {
        holdAfterTurn(threadId, rows);
        let flagged: unknown[] = [];
        try { flagged = options.feed.warn?.(threadId, rows) ?? []; } catch (error) { log(`feed warn: ${String(error)}`); }
        if (flagged.length > 0) send({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId, deltas: flagged } });
      }
      notes = notes.filter(n => n.kind === 'state');
      if (notes.length === 0) return;
    }
    let deltas: unknown[];
    try { deltas = options.feed.render(threadId, notes, threadTurn.get(threadId)); } catch (error) { log(`feed render: ${String(error)}`); return; }
    if (deltas.length > 0) send({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId, deltas } });
  }

  // ---- Карточка подтверждения: interaction/request в runtime ----
  function requestInteraction(threadId: string, payload: unknown, signal: AbortSignal): Promise<unknown> {
    const providerThreadId = threadOuter.get(threadId);
    if (!providerThreadId) return Promise.reject(new Error('мост не знает сессию треда'));
    const id = `cascade-ask-${internalId += 1}`;
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(new Error('карточка снята')); return; }
      pendingAsks.set(id, { resolve, reject });
      signal.addEventListener('abort', () => { if (pendingAsks.delete(id)) reject(new Error('карточка снята')); }, { once: true });
      send({ jsonrpc: '2.0', id, method: 'interaction/request', params: { providerThreadId, threadId, turnId: threadTurn.get(threadId) ?? null, payload } });
    });
  }

  async function askConfirmation(threadId: string, prompt: ConfirmPrompt, signal: AbortSignal): Promise<BridgeAnswer> {
    if (!options.feed?.confirm) return { action: 'unavailable', reason: 'лента каскада не подключена' };
    if (!threadOuter.has(threadId)) return { action: 'unavailable', reason: 'мост не знает сессию треда' };
    log(`confirm ${threadId} ${prompt.stepId}`);
    return options.feed.confirm(threadId, prompt, (payload, s) => requestInteraction(threadId, payload, s), threadTurn.get(threadId), signal);
  }

  /** 0.6.0: карточка выбора профиля в треде (неизвестный ID модели треда). */
  async function askChoice(threadId: string, prompt: ChoosePrompt, signal: AbortSignal): Promise<ChoiceAnswer> {
    if (!options.feed?.choose) return { action: 'unavailable', reason: 'лента каскада не подключена' };
    if (!threadOuter.has(threadId)) return { action: 'unavailable', reason: 'мост не знает сессию треда' };
    log(`choose ${threadId} ${prompt.requested}`);
    return options.feed.choose(threadId, prompt, (payload, s) => requestInteraction(threadId, payload, s), threadTurn.get(threadId), signal);
  }

  // ---- Штатные мосты ----
  function writeLaunchers(ctx: BridgeContext): void {
    const dir = join(ctx.dataDir, 'launcher');
    mkdirSync(dir, { recursive: true });
    const artifact = fileURLToPath(options.ownArtifactUrl);
    // Свой сокет — дочерним процессам этого моста (app-server наследует process.env).
    if (feedPath) process.env[LAUNCHER_ENV.feed] = feedPath;
    else delete process.env[LAUNCHER_ENV.feed];
    for (const provider of Object.keys(NATIVE_BRIDGES) as NativeProviderId[]) {
      const executableEnv = NATIVE_BRIDGES[provider].executableEnv;
      // ACP: запуск агента приходит в options (acpLaunchSpec), запускатель не подменяется.
      if (!executableEnv) continue;
      const self = join(dir, `${provider}.sh`);
      writeFileSync(self, launcherScript({
        nodePath: options.nodePath ?? process.execPath, artifact, provider, self, feed: feedPath,
        log: join(dir, 'launcher.log'), pluginId: ctx.pluginId,
      }));
      chmodSync(self, 0o755);
      process.env[executableEnv.command] = self;
      // Штатный мост Codex при заданной COMMAND без ARGS запускает её без аргументов —
      // codex стартует TUI («stdin is not a terminal»). Аргументы app-server — явно.
      const argsEnv = executableEnv.args;
      if (argsEnv && !process.env[argsEnv]) process.env[argsEnv] = JSON.stringify(['app-server']);
    }
  }

  /**
   * 0.6.2: реле Neon — скрипт запускателя в режиме acp `<данные>/launcher/acp/<имя команды агента>`
   * и его окружение: тред и адрес сервера BB (штатный ACP-мост их запускателю не передаёт, а
   * опрос моста по pid — путь app-server Codex). Ступень своей машины — null (агент как раньше).
   */
  function acpRelayCommand(route: AcpRoute | null, threadId: string): AcpRelaySpec | null {
    if (!route || route.local !== false) return null;
    if (!context) throw new Error('Neon на другой машине: мост каскада ещё не запущен — реле ACP не создать. Повторите ход.');
    const name = (route.launch.command.split(/[\\/]/u).pop() || 'agy').replace(/[^A-Za-z0-9._-]/gu, '_');
    const dir = join(context.dataDir, 'launcher', 'acp');
    const self = join(dir, name);
    const script = launcherScript({
      nodePath: options.nodePath ?? process.execPath, artifact: fileURLToPath(options.ownArtifactUrl), provider: 'acp', self, feed: feedPath,
      log: join(context.dataDir, 'launcher', 'launcher.log'), pluginId: context.pluginId,
    });
    mkdirSync(dir, { recursive: true });
    writeFileSync(self, script);
    chmodSync(self, 0o755);
    const serverUrl = serverEnv.BB_SERVER_URL;
    const tplEnv = rec(rec(threadTemplate.get(threadId)?.options).envVars);
    const projectId = (typeof tplEnv.BB_PROJECT_ID === 'string' && tplEnv.BB_PROJECT_ID) || serverEnv.BB_PROJECT_ID || null;
    const environmentId = (typeof tplEnv.BB_ENVIRONMENT_ID === 'string' && tplEnv.BB_ENVIRONMENT_ID) || serverEnv.BB_ENVIRONMENT_ID || null;
    const rawRoots = Array.isArray(rec(skillsParams).roots)
      ? (rec(skillsParams).roots as unknown[]).map(r => rec(r).path).filter((p): p is string => typeof p === 'string' && p.length > 0)
      : [];
    return {
      command: self,
      env: {
        [ACP_ENV.thread]: threadId,
        ...(serverUrl ? { BB_SERVER_URL: serverUrl } : {}),
        ...(projectId ? { BB_PROJECT_ID: projectId } : {}),
        ...(environmentId ? { BB_ENVIRONMENT_ID: environmentId } : {}),
        ...(rawRoots.length > 0 ? { [ACP_ENV.skillRoots]: JSON.stringify(rawRoots) } : {}),
      },
    };
  }

  async function ensureInner(provider: NativeProviderId, digest: string | null): Promise<Inner> {
    const current = inners.get(provider);
    if (current && (digest === null || current.loaded.digest === digest)) return current;
    const loaded = await loadNativeBridge(provider, digest, options.loadDeps);
    const inner: Inner = { loaded, started: false, initialized: false };
    if (context) { loaded.entry.start?.(context); inner.started = true; }
    if (initParams !== null) {
      const id = `cascade-init-${internalId += 1}`;
      swallowIds.add(id);
      loaded.entry.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: initParams }));
      inner.initialized = true;
    }
    if (skillsParams !== null) sendSkills(inner);
    inners.set(provider, inner);
    log(`loaded ${provider} ${loaded.digest.slice(0, 12)} from ${loaded.path}`);
    return inner;
  }

  /** 0.6.30: навыки BB мосту, который поднял каскад; ответ не уходит в runtime. */
  function sendSkills(inner: Inner): void {
    const id = `cascade-skills-${internalId += 1}`;
    swallowIds.add(id);
    inner.loaded.entry.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method: 'skills/configure', params: skillsParams }));
  }

  /** Служебный запрос штатному мосту; ответ не уходит в runtime. */
  function innerRequest(inner: Inner, method: string, params: Json): Promise<Json> {
    const id = `cascade-int-${internalId += 1}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => { if (internalWaiters.delete(id)) resolve({ error: { message: `${method}: штатный мост не ответил` } }); }, options.innerTimeoutMs ?? 120_000);
      timer.unref?.();
      internalWaiters.set(id, message => { clearTimeout(timer); resolve(message); });
      toInner(inner, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    });
  }

  function cascadeOptions(params: Json): { provider: NativeProviderId | null; digests: Record<string, string>; forceIncompatible: boolean } {
    const cascade = rec(rec(rec(params.options).providerOptions).cascade);
    const provider = cascade.provider === 'codex' || cascade.provider === 'claude-code' || cascade.provider === 'acp' ? cascade.provider : null;
    const digests = Object.fromEntries(Object.entries(rec(cascade.digests)).filter((e): e is [string, string] => typeof e[1] === 'string'));
    return { provider, digests, forceIncompatible: cascade.testBridgeIncompatible === true };
  }

  /** Нативные сессии треда: память моста, иначе сервер (после перезапуска моста). */
  async function nativeOf(threadId: string): Promise<NativeSessions | null> {
    const known = threadNative.get(threadId);
    if (known) return known;
    if (nativeMissing.has(threadId)) return null;
    const loaded = await server.call<{ sessions: NativeSessions | null }>('nativeSessions', { threadId, sessions: null }).catch(error => {
      log(`nativeSessions ${threadId}: ${String(error)}`);
      return { sessions: null };
    });
    if (loaded.sessions) remember(threadId, loaded.sessions); else nativeMissing.add(threadId);
    return loaded.sessions;
  }

  function remember(threadId: string, state: NativeSessions): void {
    threadNative.set(threadId, state);
    threadOuter.set(threadId, state.outerId);
    for (const session of Object.values(state.sessions)) if (session.nativeId !== state.outerId) nativeToOuter.set(session.nativeId, state.outerId);
  }

  /** ID нативной сессии активного провайдера вместо ID, который знает BB. */
  function toNative(params: Json, state: NativeSessions | null): void {
    if (!state || params.providerThreadId !== state.outerId) return;
    const active = state.sessions[state.active];
    if (active) params.providerThreadId = active.nativeId;
  }

  interface Switched { provider: NativeProviderId; params: Json }

  /**
   * Сводка — в текст первого текстового элемента ввода (его поля — mentions,
   * visibility — сохраняются): отдельный элемент без них штатный мост Codex может отбросить.
   */
  function withHandoff(input: unknown[], text: string): unknown[] {
    if (!text) return input;
    const at = input.findIndex(i => rec(i).type === 'text');
    if (at === -1) return [{ type: 'text', text }, ...input];
    const first = rec(input[at]);
    return input.map((item, k) => (k === at ? { ...first, text: `${text}\n\n${String(first.text ?? '')}` } : item));
  }

  /** Commands intercepted by the native Codex bridge before any user input RPC. */
  function isCodexControl(input: unknown[]): boolean {
    const texts = input.map(rec);
    if (texts.some(item => item.type !== 'text')) return false;
    const text = texts.map(item => String(item.text ?? '')).join('').trim();
    if (/^\/goal\s+(clear|pause|resume)$/iu.test(text)) return true;
    if (text !== '/compact') return false;
    return texts.some(item => Array.isArray(item.mentions) && item.mentions.some(mention => {
      const range = rec(mention);
      const resource = rec(range.resource);
      return resource.kind === 'command' && resource.source === 'command' && resource.origin === 'builtin' &&
        resource.trigger === '/' && resource.name === 'compact' && typeof range.start === 'number' && typeof range.end === 'number' &&
        String(item.text).slice(range.start, range.end) === '/compact';
    }));
  }

  async function rememberRefusedInput(threadId: string): Promise<void> {
    await server.call('rememberRefusedInput', { threadId }).catch(error => log(`rememberRefusedInput ${threadId}: ${String(error)}`));
  }

  /**
   * turn/start: провайдер хода по решению сервера. Тот же — без изменений;
   * другой — сессия этого провайдера (resume с дельтой или новая со сводкой),
   * ввод хода получает блок контекста первым элементом.
   */
  async function prepareTurnStart(threadId: string, params: Json, fallback: NativeProviderId, digests: Record<string, string>, replay?: ReplayTurnInput | null): Promise<Switched> {
    const outer = typeof params.providerThreadId === 'string' ? params.providerThreadId : threadOuter.get(threadId) ?? null;
    let state = await nativeOf(threadId);
    if (!state && outer) state = { outerId: outer, active: fallback, sessions: { [fallback]: { nativeId: outer, coveredSeq: 0 } } };
    const active: NativeProviderId = state?.active ?? fallback;
    const peek = await server.call<{ providerId: NativeProviderId | null; modelId: string | null; acp?: AcpRoute | null }>('peekProvider', {
      threadId, requestedModel: typeof rec(params.options).model === 'string' ? rec(params.options).model : null,
    }).catch(error => { log(`peekProvider ${threadId}: ${String(error)}`); return null; });
    if (peek?.acp) acpRoutes.set(threadId, peek.acp);
    const target = peek?.providerId ?? active;
    const stepModel = (provider: NativeProviderId) => peek?.providerId === provider && (provider === 'codex' || provider === 'acp') ? peek.modelId : null;
    const acpRoute = acpRoutes.get(threadId) ?? null;
    const template = threadTemplate.get(threadId);
    const sessionHost = acpSessionHost.get(threadId);
    const acpMoved = target === 'acp' && active === 'acp' && peek?.providerId === 'acp' && !!acpRoute?.hostId && !!sessionHost && acpRoute.hostId !== sessionHost;
    if (acpMoved) log(`acp ${threadId}: Neon ${sessionHost} → ${acpRoute!.hostId}, новая сессия со сводкой`);
    if ((target === active && !acpMoved) || !state || !template) {
      if (target !== active) log(`switch ${threadId} ${active}→${target} skipped: ${!state ? 'нет сессии треда' : 'нет параметров сессии'}`);
      const next = { ...params };
      toNative(next, state);
      const modelId = stepModel(active);
      if (active === 'codex' || active === 'acp') next.options = optionsFor(params.options, active, modelId, active === 'acp' ? acpRoute : null, active === 'acp' ? acpRelayCommand(acpRoute, threadId) : null);
      if ((active === 'codex' || active === 'acp') && deferredResume.has(threadId) && state && template) {
        // Resume был отложен (ждали перехода на Claude), а ход остаётся на Codex/ACP: сначала сессия.
        const inner = await ensureInner(active, digests[active] ?? null);
        const session = state.sessions[active];
        if (session) {
          if (active === 'codex') noteCodexStart(threadId);
          openingSessions.set(threadId, state.outerId);
          let resumed: Json;
          try {
            resumed = await innerRequest(inner, 'thread/resume', { ...template, threadId, providerThreadId: session.nativeId, options: optionsFor(template.options ?? params.options, active, modelId, active === 'acp' ? acpRoute : null, active === 'acp' ? acpRelayCommand(acpRoute, threadId) : null) });
          } finally {
            openingSessions.delete(threadId);
          }
          if (resumed.error) throw new Error(`${PROVIDER_LABEL[active]}: прежняя сессия не восстановилась — ${String(rec(resumed.error).message ?? 'ошибка')}`);
          // 0.6.8: мост восстановил сессию под новым ID — ход пойдёт в неё.
          const restored = rec(resumed.result).providerThreadId;
          if (typeof restored === 'string' && restored !== session.nativeId) {
            const updated: NativeSessions = { ...state, sessions: { ...state.sessions, [active]: { ...session, nativeId: restored } } };
            remember(threadId, updated);
            void server.call('nativeSessions', { threadId, sessions: updated }).catch(error => log(`nativeSessions save ${threadId}: ${String(error)}`));
            if (next.providerThreadId === session.nativeId) next.providerThreadId = restored;
          }
          if (active === 'acp') noteAcpSession(threadId, acpRoute);
        }
        deferredResume.delete(threadId);
        threadInner.set(threadId, inner);
        log(`resume ${threadId} ${active} (отложенный) перед ходом`);
      }
      return { provider: active, params: next };
    }
    deferredResume.delete(threadId);

    const inner = await ensureInner(target, digests[target] ?? null);
    awaitingTurn.set(threadId, []);
    const from = PROVIDER_LABEL[active];
    const to = PROVIDER_LABEL[target];
    const requestId = typeof params.clientRequestId === 'string' ? params.clientRequestId : null;
    const currentText = (Array.isArray(params.input) ? params.input as unknown[] : []).map(i => rec(i)).filter(i => i.type === 'text').map(i => String(i.text ?? '')).join('\n') || null;
    const replayedRequestId = replay?.receipt ? null : replay?.requestId;
    const brief = async (afterSeq: number, mode: 'snapshot' | 'delta') => server.call<{ text: string; throughSeq: number }>('handoffBrief', {
      threadId, afterSeq, mode, from, to, currentRequestId: requestId, currentText: currentText?.slice(0, 20_000) ?? null, ...(replayedRequestId ? { replayedRequestId } : {}),
      ...(replay?.receipt ? { inputCursorKnown: true, replayedRequestIds: replay.replayedRequestIds } : {}),
    }).catch(error => {
      log(`handoffBrief ${threadId}: ${String(error)}`);
      // Сводку собрать не удалось. Автоповтор без контекста — спросить пользователя, не искать
      // самому; обычный ход — его собственный ввод и есть задача. Курсор не двигаем.
      return { text: !replay && isContinuation(currentText) ? NO_CONTEXT_BLOCK : `<cascade-handoff from="${from}" to="${to}">\nСводка предыдущей работы недоступна. Выполни просьбу пользователя ниже; окружение, ключи, другие треды не исследуй.\n</cascade-handoff>`, throughSeq: afterSeq };
    });
    if (target === 'acp' && !acpRoute) throw new Error('Neon: нет запуска ACP-агента (customAgents provider-acp) — ступень пропущена');
    const sessionOptions = optionsFor(template.options ?? params.options, target, stepModel(target), target === 'acp' ? acpRoute : null, target === 'acp' ? acpRelayCommand(acpRoute, threadId) : null);
    // 0.6.2: Neon сменил машину — сессия agy прежней машины здесь не продолжится: новая со сводкой.
    const existing = acpMoved ? undefined : state.sessions[target];
    let handoff = await brief(existing?.coveredSeq ?? 0, existing ? 'delta' : 'snapshot');
    let nativeId: string | null = null;
    const notes: RouteNote[] = [];
    // 0.6.8: уведомления открывающейся сессии (thread/identity до ответа) — под внешним ID треда.
    openingSessions.set(threadId, state.outerId);
    try {
      if (existing) {
        // Возврат: прежняя сессия этого провайдера (--resume) + дельта после её курсора.
        if (target === 'codex') noteCodexStart(threadId);
        const resumed = await innerRequest(inner, 'thread/resume', { ...template, threadId, providerThreadId: existing.nativeId, options: sessionOptions });
        const result = rec(resumed.result);
        if (!resumed.error && result.sessionRestorable !== false) nativeId = typeof result.providerThreadId === 'string' ? result.providerThreadId : existing.nativeId;
        else {
          const reason = String(rec(resumed.error).message ?? 'сессия не восстанавливается');
          log(`resume ${target} ${existing.nativeId} failed: ${reason}`);
          notes.push({ kind: 'problem', message: `Прежняя сессия ${to} недоступна (${reason.slice(0, 120)}) — новая сессия со сводкой треда.` });
          handoff = await brief(0, 'snapshot');
        }
      }
      if (!nativeId) {
        if (target === 'codex') noteCodexStart(threadId);
        const started = await innerRequest(inner, 'thread/start', { ...template, threadId, options: sessionOptions });
        const id = rec(started.result).providerThreadId;
        if (started.error || typeof id !== 'string') throw new Error(`${to}: новая сессия не открылась — ${String(rec(started.error).message ?? 'нет providerThreadId')}`);
        nativeId = id;
      }
    } finally {
      openingSessions.delete(threadId);
    }

    const leaving = state.sessions[active];
    const next: NativeSessions = {
      outerId: state.outerId,
      active: target,
      sessions: {
        ...state.sessions,
        // Уходящая сессия видела тред до текущего запроса.
        ...(leaving ? { [active]: { nativeId: leaving.nativeId, coveredSeq: Math.max(leaving.coveredSeq, handoff.throughSeq) } } : {}),
        [target]: { nativeId, coveredSeq: handoff.throughSeq },
      },
    };
    remember(threadId, next);
    threadInner.set(threadId, inner);
    if (target === 'acp') noteAcpSession(threadId, acpRoute);
    void server.call('nativeSessions', { threadId, sessions: next }).catch(error => log(`nativeSessions save ${threadId}: ${String(error)}`));
    if (notes.length) emitNotes(threadId, notes);
    log(`switch ${threadId} ${active}→${target} session=${nativeId} through=${handoff.throughSeq}${existing ? ' (resume)' : ''}`);

    const input = Array.isArray(params.input) ? params.input as unknown[] : [];
    return {
      provider: target,
      params: {
        ...params,
        providerThreadId: nativeId,
        options: optionsFor(params.options, target, stepModel(target), target === 'acp' ? acpRoute : null, target === 'acp' ? acpRelayCommand(acpRoute, threadId) : null),
        input: withHandoff(input, handoff.text),
      },
    };
  }

  /**
   * 0.5.0: маршрут хода ACP (ступень Neon) — то, что для Claude и Codex делает запускатель:
   * routeTurn (с карточками подтверждения), строки ленты; отказ — AcpRefusal. С 0.6.2 ступень
   * может быть на другой машине: тогда агент работает через реле (launcher/acp-relay.ts), а итог
   * хода и возврат файлов пишет запускатель-реле.
   */
  async function routeAcpTurn(threadId: string, params: Json, requestId: string | null, requestedModel: string | null): Promise<void> {
    const template = rec(threadTemplate.get(threadId));
    const cwd = typeof template.cwd === 'string' && template.cwd ? template.cwd : typeof params.cwd === 'string' && params.cwd ? params.cwd : process.cwd();
    const turnKey = requestId ?? `acp-${threadId}-${Date.now()}`;
    const signal = AbortSignal.timeout(options.innerTimeoutMs ?? 600_000);
    const route = await resolveRoute({
      routeTurn: (key, refreshQuota) => server.call<RouteTurnOutput>('routeTurn', { threadId, provider: 'acp', requestedModel, cwd, turnKey: key, ...(refreshQuota ? { refreshQuota } : {}) }),
      ask: prompt => askConfirmation(threadId, prompt, signal),
      answer: a => server.call<AnswerConfirmationOutput>('answerConfirmation', { threadId, ...a }),
      choose: prompt => askChoice(threadId, prompt, signal),
      chooseProfile: c => server.call<{ ok: boolean; notes: RouteNote[] }>('chooseProfile', { threadId, ...c }),
      feed: async notes => { if (notes.length) emitNotes(threadId, notes); },
      log,
    }, turnKey);
    if (route.action === 'refuse') {
      if (route.notes.length) emitNotes(threadId, route.notes);
      throw new AcpRefusal(route.message, route.retryable, route.retryAs ?? null);
    }
    if (route.notes.length) {
      const held = awaitingTurn.get(threadId);
      if (held) held.push(...route.notes); else emitNotes(threadId, route.notes);
    }
    // 0.6.2: сессия agy живёт на своей машине. Ход выбрал Neon другой машины (лимит, отказ машины
    // между peekProvider и routeTurn) — эта сессия его не выполнит: повтор, переход откроет новую
    // сессию на нужной машине со сводкой треда.
    const sessionHost = acpSessionHost.get(threadId);
    if (sessionHost && route.hostId !== sessionHost) {
      log(`acp route ${threadId}: ступень ${route.stepId}, сессия на ${sessionHost} — повтор с новой сессией`);
      throw new AcpRefusal(`Neon: ход перешёл на ${route.stage?.machine ?? route.hostId}, сессия агента — на прежней машине. Ход повторится в новой сессии.`, true, 'overload');
    }
    // Удалённая ступень: итог хода и возврат файлов записывает запускатель-реле на машине моста.
    acpTurns.set(threadId, { stepId: route.stepId, hostId: route.hostId, at: Date.now(), quota: null, remote: route.local === false });
    log(`acp route ${threadId} ${route.stepId} model=${route.modelId ?? '-'}${route.local === false ? ' (реле)' : ''}`);
  }

  /** 0.5.0: граница хода ACP — итог хода серверу (лимит, если агент ответил ошибкой квоты). */
  function finishAcpTurn(threadId: string, status: string): void {
    const turn = acpTurns.get(threadId);
    if (!turn) return;
    acpTurns.delete(threadId);
    // 0.6.2: ход через реле уже закрыт запускателем (finishTurn до ответа на session/prompt).
    if (turn.remote) return;
    const limits = turn.quota ? [{ status: 'rejected' as const, resetsAt: null, windowType: 'gemini', raw: { message: turn.quota.slice(0, 300) } }] : [];
    void server.call('finishTurn', {
      threadId, stepId: turn.stepId, hostId: turn.hostId, exitCode: status === 'completed' ? 0 : 1, durationMs: Math.max(0, Date.now() - turn.at), limits,
    }).catch(error => log(`finishTurn acp ${threadId}: ${String(error)}`));
  }

  async function routeThreadCommand(message: Json, line: string): Promise<void> {
    const params = rec(message.params);
    const method = String(message.method);
    const threadId = typeof params.threadId === 'string' ? params.threadId : null;
    const { provider: requested, digests, forceIncompatible } = cascadeOptions(params);
    if (threadId && (method === 'thread/start' || method === 'thread/resume')) {
      threadTemplate.set(threadId, sessionTemplate(params));
      if (method === 'thread/resume' && typeof params.providerThreadId === 'string' && !threadOuter.has(threadId)) threadOuter.set(threadId, params.providerThreadId);
      if (method === 'thread/start' && message.id !== undefined) startRequests.set(JSON.stringify(message.id), threadId);
    }
    if (threadId && typeof params.providerThreadId === 'string' && !threadOuter.has(threadId) && method !== 'thread/start') threadOuter.set(threadId, params.providerThreadId);

    const known = threadId ? threadInner.get(threadId) : undefined;
    // Активный провайдер треда (переход Claude ↔ Codex) главнее подсказки сервера.
    const state = threadId && method !== 'thread/start' ? await nativeOf(threadId) : null;
    let provider: NativeProviderId = state?.active ?? requested ?? known?.loaded.spec.providerId ?? 'claude-code';
    let outgoing = line;
    let nativeReceipt: string | undefined;
    try {
      const starts = method === 'turn/start';
      const steers = method === 'turn/steer';
      const requestId = typeof params.clientRequestId === 'string' ? params.clientRequestId : null;
      const replay = threadId && (starts || steers) && requestId && Array.isArray(params.input)
        ? await server.call<ReplayTurnInput | null>('stageTurnInput', {
          threadId, requestId, input: params.input,
          retryOfRequestId: typeof params.retryOfRequestId === 'string' ? params.retryOfRequestId : null,
          ...(steers ? { steer: true } : {}),
        })
        : null;
      if (forceIncompatible) throw new NativeLoadError('shape', provider, 'тестовый переключатель S13: мост помечен несовместимым');
      if (threadId && replay?.duplicate) {
        // This request was already sent in an earlier batch. Close the BB dispatch
        // locally so the original item can leave its queue without a second CLI turn.
        const providerTurnId = steers && typeof params.expectedTurnId === 'string' ? params.expectedTurnId
          : provider === 'codex' ? `cascade-replayed-${replay.requestId}` : undefined;
        const turn = providerTurnId ? { providerTurnId } : {};
        const accepted = { kind: 'input.accepted', clientRequestId: replay.requestId, ...turn };
        const deltas = steers ? [accepted] : [
          { kind: 'turn.open', ...turn }, accepted, { kind: 'turn.boundary', status: 'completed', ...turn },
        ];
        send({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId, deltas } });
        if (message.id !== undefined) reply(message.id, { threadId });
        return;
      }
      const withReceipt = (next: Json): Json => {
        if (!replay?.receipt || !Array.isArray(next.input)) return next;
        if (starts && provider === 'codex' && message.id !== undefined && isCodexControl(next.input)) {
          nativeReceipt = replay.receipt;
          return next;
        }
        return { ...next, input: [...next.input, inputReceiptItem(replay.receipt)] };
      };
      if (threadId && starts) {
        const next = replay ? { ...params, input: replay.input } : params;
        let switched: Switched;
        try {
          switched = await prepareTurnStart(threadId, next, provider, digests, replay);
        } catch (error) {
          // 0.6.8: сессия ступени не открылась — её app-server на паузе (маршрут хода выбрал
          // другую ступень). Выбор ступени заново в этом же ходе, с тем же заданием; не вышло
          // и во второй раз — ход уходит в автоповтор BB (ввод сохранён rememberRefusedInput).
          if (!isParked(error)) throw error;
          log(`switch ${threadId}: ${errorText(error)} — выбор ступени заново в том же ходе`);
          try {
            switched = await prepareTurnStart(threadId, next, provider, digests, replay);
          } catch (again) {
            if (!isParked(again)) throw again;
            throw new AcpRefusal(errorText(again), true, 'overload');
          }
        }
        provider = switched.provider;
        // 0.5.0: ход ACP (ступень Neon) не проходит через запускатель CLI — маршрут хода
        // (учёт ступени, карточки, отказ по лимиту) спрашивает сам мост каскада.
        if (provider === 'acp') await routeAcpTurn(threadId, switched.params, requestId, typeof rec(next.options).model === 'string' ? String(rec(next.options).model) : null);
        if (provider === 'acp') acpTurnOptions.set(threadId, rec(rec(switched.params).options));
        outgoing = JSON.stringify({ ...message, params: withReceipt(switched.params) });
      } else {
        const next = withReceipt({ ...params });
        if (state && typeof params.providerThreadId === 'string') toNative(next, state);
        const opening = method === 'thread/start' || method === 'thread/resume' || method === 'thread/fork';
        if (threadId && provider === 'codex' && opening) {
          let modelId: string | null = null;
          if (method === 'thread/resume' && state?.active === 'codex' && message.id !== undefined) {
            // 0.4.6 (Д1): следующий ход возьмёт Claude — app-server Codex не поднимаем (его запускатель
            // при старте отказал бы кодом 75: неповторяемая ошибка, тред в error). Переход — на turn/start.
            const peek = await server.call<{ providerId: NativeProviderId | null; modelId: string | null }>('peekProvider', {
              threadId, requestedModel: typeof rec(params.options).model === 'string' ? rec(params.options).model : null,
            }).catch(error => { log(`peekProvider ${threadId}: ${String(error)}`); return null; });
            if (peek?.providerId === 'claude-code' && state.sessions.codex) {
              deferredResume.add(threadId);
              const outer = typeof params.providerThreadId === 'string' ? params.providerThreadId : state.outerId;
              log(`resume ${threadId} codex отложен: ход возьмёт Claude`);
              reply(message.id, { providerThreadId: outer, sessionRestorable: true });
              return;
            }
            modelId = peek?.providerId === 'codex' ? peek.modelId : null;
          }
          // 0.4.6 (Д4): сессия Codex открывается без профиля каскада в model («auto» Codex не знает).
          next.options = optionsFor(params.options, 'codex', modelId);
          deferredResume.delete(threadId);
        }
        if (threadId && provider === 'acp' && method === 'turn/steer') {
          // 0.6.10: сообщение в идущий ход ACP (tell, ответ во время ожидания инструмента) — штатный
          // мост ставит его в очередь с options steer и на следующем prompt сверяет их с сессией.
          // Сырые options треда несли режим «auto» (provider/error, ход падал) и не несли запуск
          // ступени (реле Neon на другой машине пересоздало бы сессию без своего окружения).
          // Берём options хода, с которыми ACP-сессия уже работает.
          const route = acpRoutes.get(threadId) ?? null;
          next.options = acpTurnOptions.get(threadId) ?? optionsFor(params.options, 'acp', null, route, route ? acpRelayCommand(route, threadId) : null);
        }
        if (threadId && provider === 'acp' && opening) {
          // 0.5.0: сессия ACP открывается с запуском агента ступени Neon (acpLaunchSpec) и моделью Neon.
          const peek = await server.call<{ providerId: NativeProviderId | null; modelId: string | null; acp?: AcpRoute | null }>('peekProvider', {
            threadId, requestedModel: typeof rec(params.options).model === 'string' ? rec(params.options).model : null,
          }).catch(error => { log(`peekProvider ${threadId}: ${String(error)}`); return null; });
          if (peek?.acp) acpRoutes.set(threadId, peek.acp);
          if (method === 'thread/resume' && peek?.providerId && peek.providerId !== 'acp' && state?.sessions.acp && message.id !== undefined) {
            // Следующий ход возьмёт другой провайдер — агента ACP ради resume не поднимаем.
            deferredResume.add(threadId);
            reply(message.id, { providerThreadId: typeof params.providerThreadId === 'string' ? params.providerThreadId : state.outerId, sessionRestorable: true });
            return;
          }
          const route = acpRoutes.get(threadId) ?? null;
          if (!route) throw new Error('Neon: нет запуска ACP-агента (customAgents provider-acp)');
          next.options = optionsFor(params.options, 'acp', peek?.providerId === 'acp' ? peek.modelId : null, route, acpRelayCommand(route, threadId));
          noteAcpSession(threadId, route);
          deferredResume.delete(threadId);
        }
        const changed = JSON.stringify(next) !== JSON.stringify(params);
        if (changed) outgoing = JSON.stringify({ ...message, params: next });
      }
    } catch (error) {
      const text = error instanceof NativeLoadError ? nativeLoadHint(error) : error instanceof Error ? error.message : String(error);
      log(`refuse ${method}: ${text}`);
      if (threadId && method === 'turn/start') await rememberRefusedInput(threadId);
      // Переход не состоялся: отложенные строки — сразу (с ходом, который его просил).
      const held = threadId ? awaitingTurn.get(threadId) : undefined;
      if (threadId && held) { awaitingTurn.delete(threadId); if (held.length) emitNotes(threadId, held); }
      // 0.5.0: отказ маршрута ACP-хода — как у запускателя: «лимит» идёт штатным автоповтором BB.
      const recovery = error instanceof NativeLoadError ? { recovery: { kind: 'restartRecommended', message: text, retryable: true } }
        : error instanceof AcpRefusal && error.retryable ? { recovery: { kind: error.retryAs === 'overload' ? 'restartRecommended' : 'rateLimited', message: text, retryable: true } }
          : undefined;
      if (message.id !== undefined) fail(message.id, `Каскад подписок: ${text}`, recovery);
      return;
    }
    const digest = digests[provider] ?? null;
    let inner: Inner;
    try {
      const current = threadId ? threadInner.get(threadId) : undefined;
      if (current && current.loaded.spec.providerId === provider && (digest === null || current.loaded.digest === digest)) inner = current;
      else inner = await ensureInner(provider, digest);
    } catch (error) {
      const err = error instanceof NativeLoadError ? error : new NativeLoadError('import-failed', provider, String(error));
      const hint = nativeLoadHint(err);
      log(`refuse ${method}: ${err.code} ${err.message}`);
      if (threadId && method === 'turn/start') await rememberRefusedInput(threadId);
      if (message.id !== undefined) fail(message.id, hint, { recovery: { kind: 'restartRecommended', message: hint, retryable: err.code === 'artifact-missing' || err.code === 'digest-mismatch' } });
      return;
    }
    if (threadId) threadInner.set(threadId, inner);
    // Команда треда мосту Codex может поднять app-server (старт, возврат, ход после
    // выхода процесса): запускатель спросит мост, чей это процесс.
    if (threadId && provider === 'codex') noteCodexStart(threadId);
    if (threadId && nativeReceipt) nativeInputReceipts.set(JSON.stringify(message.id), { threadId, receipt: nativeReceipt });
    toInner(inner, outgoing);
  }

  /** 0.6.10: строка штатному мосту; мосту ACP — без режима «auto» (acpSafeLine). */
  function toInner(inner: Inner, line: string): void {
    if (inner.loaded.spec.providerId === 'acp') {
      const safe = acpSafeLine(line);
      if (safe.fixed) log(`acp: permissionMode auto → full (${String(rec(JSON.parse(line) as unknown).method ?? '?')})`);
      line = safe.line;
    }
    inner.loaded.entry.handleLine(line);
  }

  // Очередь входящих: импорт асинхронный, порядок строк сохраняем. Ответы
  // runtime на карточки каскада идут мимо очереди: ход ждёт их внутри неё.
  let chain: Promise<void> = Promise.resolve();
  function handleLine(line: string): void {
    if (answerAsk(line)) return;
    chain = chain.then(() => handleOne(line)).catch(error => log(`handleLine: ${String(error)}`));
  }

  function answerAsk(line: string): boolean {
    if (pendingAsks.size === 0 || !line.includes('cascade-ask-')) return false;
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { return false; }
    if (message.method !== undefined || typeof message.id !== 'string') return false;
    const pending = pendingAsks.get(message.id);
    if (!pending) return false;
    pendingAsks.delete(message.id);
    if (message.error !== undefined) pending.reject(new Error(String(rec(message.error).message ?? 'runtime отклонил карточку')));
    else pending.resolve(message.result);
    return true;
  }

  async function handleOne(line: string): Promise<void> {
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { inners.get('claude-code')?.loaded.entry.handleLine(line); return; }
    learnServerUrl(rec(message.params));
    // Каталог профилей приходит в providerOptions model/list (и, если BB его кладёт, в запросах треда).
    for (const candidate of [rec(message.params).providerOptions, rec(rec(message.params).options).providerOptions]) {
      if (Array.isArray(rec(candidate).catalog)) { lastProviderOptions = candidate; break; }
    }
    const method = typeof message.method === 'string' ? message.method : null;
    const id = message.id;
    if (method === null) {
      // Ответ runtime на запрос штатного моста.
      const key = JSON.stringify(id);
      const inner = pendingInnerRequests.get(key) ?? inners.get('claude-code') ?? [...inners.values()][0];
      pendingInnerRequests.delete(key);
      inner?.loaded.entry.handleLine(line);
      return;
    }
    if (method === 'initialize') {
      initParams = message.params ?? {};
      try {
        const inner = await ensureInner('claude-code', null);
        inner.initialized = true;
        inner.loaded.entry.handleLine(line);
      } catch (error) {
        loadError = error instanceof NativeLoadError ? error : new NativeLoadError('import-failed', 'claude-code', String(error));
        log(`initialize without native bridge: ${loadError.code} ${loadError.message}`);
        reply(id, fallbackInitialize());
      }
      return;
    }
    if (method === 'model/list') {
      const options = rec(message.params).providerOptions;
      reply(id, { models: catalogFrom(options), selectedOnlyModels: selectedOnlyFrom(options) });
      return;
    }
    if (method === 'provider/health') {
      reply(id, machineHealth(message.params));
      return;
    }
    if (method === 'initialized' && id === undefined) {
      for (const inner of inners.values()) inner.loaded.entry.handleLine(line);
      return;
    }
    const params = rec(message.params);
    if (typeof params.threadId === 'string' || method.startsWith('thread/') || method.startsWith('turn/')) {
      await routeThreadCommand(message, line);
      return;
    }
    if (method === 'skills/configure') {
      // Отвечает runtime мост Claude (ниже); остальным поднятым мостам — тот же список.
      skillsParams = message.params ?? {};
      for (const [provider, other] of inners) if (provider !== 'claude-code') sendSkills(other);
    }
    // Прочие запросы (commands/list …) — мосту Claude.
    const inner = inners.get('claude-code');
    if (inner) { inner.loaded.entry.handleLine(line); return; }
    if (id !== undefined) fail(id, loadError ? nativeLoadHint(loadError) : `Каскад подписок: штатный мост не загружен (${method})`);
  }

  return {
    experimental_apiVersion: 1,
    start(ctx) {
      context = ctx;
      installTap();
      startFeed();
      writeLaunchers(ctx);
      if (options.fileLog !== false) fileLog = join(ctx.dataDir, 'launcher', 'bridge.log');
      for (const inner of inners.values()) if (!inner.started) { inner.loaded.entry.start?.(ctx); inner.started = true; }
      log(`start plugin=${ctx.pluginId} feed=${feedPath ?? '-'}`);
    },
    handleLine,
    onClose() { for (const inner of inners.values()) inner.loaded.entry.onClose?.(); void closeFeed(); },
    onSigterm() { for (const inner of inners.values()) inner.loaded.entry.onSigterm?.(); void closeFeed(); },
    onSigint() { for (const inner of inners.values()) inner.loaded.entry.onSigint?.(); void closeFeed(); },
    async close() { await chain; await closeFeed(); },
    /** Вывод штатного моста (в процессе приходит через перехват stdout). */
    ingestInnerOutput: onInnerOutput,
  };

  function closeFeed(): Promise<void> {
    for (const [id, pending] of pendingAsks) { pendingAsks.delete(id); pending.reject(new Error('мост закрывается')); }
    const server = feedServer;
    feedServer = null;
    if (!server) return Promise.resolve();
    return new Promise(resolve => server.close(() => { if (feedPath) rmSync(feedPath, { force: true }); resolve(); }));
  }
}
