// Сессия Claude в режиме stream-json: штатный мост держит ОДИН процесс CLI на
// всю сессию и шлёт ходы сообщениями `{"type":"user"}` в stdin (проверено
// живым прогоном). Поэтому ступень выбирается здесь, между ходами:
//   - сообщение пользователя при простое CLI → routeTurn;
//   - ступень та же → сообщение уходит текущему процессу;
//   - ступень другая → текущий процесс закрывается (файл сессии возвращается),
//     новый стартует на новой ступени с `--resume <id>`; служебные запросы
//     начала сессии (control_request initialize …) повторяются ему, а ответы
//     на них не доходят до моста — мост их уже получил;
//   - каждый `result` (конец хода) → finishTurn: события лимита, синхронизация.
// Во время хода (после user до result) ступень не меняется никогда.
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import type { LimitObservation, RouteNote, RoutedTurn } from '../bridge/route-contract.ts';
import { appendToUserLine } from '../bridge/route-service.ts';
import { claudeInputReceipt } from './input-receipt.ts';
import { claudeGoalLine } from './claude-goal.ts';
import type { StageImages } from './stage-images.ts';
import { pathMapper, relayPairs } from './path-map.ts';
import { replaceModel, resumeOrStart } from './cli-args.ts';

export interface StageChild {
  write(line: string, receipt?: string): void;
  end(): void;
  kill(): void;
  /** Завершение процесса CLI (вместе с возвратом файла сессии для удалённой ступени). */
  /** sessionOnStage (0.4.15): канал оборвался после старта CLI на чужой машине — файл сессии остался там. */
  done: Promise<{ code: number; transportError: string | null; sessionOnStage?: boolean }>;
}

export interface RelayPorts {
  /** Запустить CLI ступени: строки stdout — в onLine. */
  start(route: Extract<RoutedTurn, { action: 'run' }>, args: string[], onLine: (line: string) => void): StageChild;
  routeTurn(): Promise<RoutedTurn>;
  rememberRefusedInput?(): Promise<void>;
  /** Перед запуском CLI на ступени хода: посев сессии `adopt --native`. */
  prepareSession?(route: Extract<RoutedTurn, { action: 'run' }>): void | Promise<void>;
  /** Записал ли CLI файл сессии (для `--resume` на новой ступени). Нет порта — считается записанным. */
  sessionExists?(route: Extract<RoutedTurn, { action: 'run' }>): boolean;
  /** Лимит исчерпан в ходе: отметить ступень до того, как мост увидит конец хода. */
  markLimits?(route: Extract<RoutedTurn, { action: 'run' }>, limits: LimitObservation[]): Promise<void>;
  /** Модель недоступна на аккаунте ступени: снять попытку до того, как мост увидит конец хода. */
  markModelUnavailable?(route: Extract<RoutedTurn, { action: 'run' }>, reason: string): Promise<void>;
  finishTurn(route: Extract<RoutedTurn, { action: 'run' }>, info: { exitCode: number | null; limits: LimitObservation[]; transportError: string | null; durationMs: number; sessionOnStage?: boolean }): Promise<void>;
  feed(notes: readonly RouteNote[]): Promise<void>;
  /**
   * 0.6.0: мост сменил модель треда посреди сессии (`control_request set_model`). Модель
   * треда — профиль каскада, CLI его не знает («Model '…' not found»): запрос в CLI не идёт,
   * профиль запоминается для решения следующего хода (routeTurn), мосту — успех.
   */
  setModel?(model: string): void;
  limitFromLine(line: string): LimitObservation | null;
  /** 0.6.12: картинки чужой ступени для «Viewed image» моста (`stage-images.ts`). */
  images?: StageImages | null;
  stdin: NodeJS.ReadableStream;
  stdout: { write(data: string): unknown };
  stderr: { write(data: string): unknown };
  now(): number;
  log(line: string): void;
}

type RunRoute = Extract<RoutedTurn, { action: 'run' }>;

/** Аргументы для продолжения той же сессии новым процессом: --session-id → --resume. */
export function resumeArgs(args: readonly string[], sessionId: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--session-id' || arg === '--resume') { i += 1; continue; }
    if (arg.startsWith('--session-id=') || arg.startsWith('--resume=')) continue;
    out.push(arg);
  }
  return [...out, `--resume=${sessionId}`];
}

// Профиль треда — в окружении CLI (BB_CASCADE_PROFILE): сменили профиль на той же
// ступени (например, «Закреплено» → «Авто») — процесс перезапускается с --resume.
const sameStage = (a: RunRoute, b: RunRoute) => a.stepId === b.stepId && a.hostId === b.hostId && a.modelId === b.modelId
  && (a.env?.BB_CASCADE_PROFILE ?? null) === (b.env?.BB_CASCADE_PROFILE ?? null);

function parse(line: string): Record<string, unknown> | null {
  if (!line.startsWith('{')) return null;
  try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; }
}

/**
 * 0.6.0: `control_request set_model` от штатного моста → модель из запроса; иначе null.
 * Мост шлёт его, когда модель хода отличается от модели живой сессии (смена профиля в треде).
 */
export function setModelRequest(message: Record<string, unknown> | null): { requestId: string; model: string } | null {
  if (message?.type !== 'control_request' || typeof message.request_id !== 'string') return null;
  const request = message.request as Record<string, unknown> | undefined;
  if (request?.subtype !== 'set_model') return null;
  return { requestId: message.request_id, model: typeof request.model === 'string' ? request.model : '' };
}

/** Ответ мосту на set_model в форме Claude Code (как ответил бы CLI). */
export function setModelResponse(requestId: string, model: string): string {
  return JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response: { model } } });
}

function requestIdOf(message: Record<string, unknown>): string | null {
  if (typeof message.request_id === 'string') return message.request_id;
  const response = message.response as Record<string, unknown> | undefined;
  return typeof response?.request_id === 'string' ? response.request_id : null;
}

/**
 * Отказ каскада в форме штатного вывода Claude Code, чтобы сработал штатный
 * автоповтор BB (provider-retry): `limit` — событие лимита и result с 429
 * (provider-retry спросит доступность каскада и повторит ход на другой
 * ступени/провайдере); `overload` — result с 529 (повтор через секунды).
 */
export function syntheticRefusal(kind: 'limit' | 'overload' | 'answer', message: string, sessionId: string | null, now: number): string[] {
  const sid = sessionId ? { session_id: sessionId } : {};
  if (kind === 'answer') {
    // 0.4.4: ход закрывается обычным ответом (без модели): тред idle, а не error; без автоповтора.
    return [
      JSON.stringify({ type: 'assistant', message: { id: `msg_cascade_${now}`, type: 'message', role: 'assistant', model: 'cascade', content: [{ type: 'text', text: message }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } }, parent_tool_use_id: null, ...sid }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: message, duration_ms: 0, num_turns: 1, ...sid }),
    ];
  }
  const base = { type: 'result', subtype: 'error_during_execution', is_error: true, result: message, errors: [message], duration_ms: 0, num_turns: 0, ...(sessionId ? { session_id: sessionId } : {}) };
  if (kind === 'overload') return [JSON.stringify({ ...base, api_error_status: 529 })];
  return [
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.round(now / 1000) + 60, rateLimitType: 'five_hour' }, ...(sessionId ? { session_id: sessionId } : {}) }),
    JSON.stringify({ ...base, api_error_status: 429 }),
  ];
}

/**
 * Ошибка «модель недоступна на этом аккаунте или тарифе» в result Claude Code.
 * Кроме ответов Anthropic — отказ API-шлюза (vclaude): «API Error: 402 Claude Fable
 * доступен только в тарифе VClaude Ultra 200…» (S7, 0.2.15). 402 — оплата/тариф,
 * не лимит окна: ступень × модель снимается, а не ждёт сброса.
 */
export const MODEL_UNAVAILABLE = /requires (?:usage )?credits|API Error: 402\b|payment required|доступ(?:ен|на|но) только (?:в|на) тариф|недоступ(?:ен|на|но) (?:в|на) (?:вашем |этом |текущем )?тариф|не входит в (?:ваш |этот |текущий )?тариф|not available (?:on|for) (?:your|this) (?:plan|account|subscription)|(?:do(?:es)? not|don't) have access to (?:the )?(?:model|claude|fable|opus|sonnet)|model[^.]{0,40}(?:not found|not supported|is not available|unavailable)|model_not_found|invalid model/iu;

export async function runSessionRelay(first: RunRoute, baseArgs: string[], sessionId: string, ports: RelayPorts, options: {
  pendingRefusal?: { kind: 'limit' | 'overload' | 'answer'; message: string } | null;
  /**
   * Ступень первого хода выбирается на первом сообщении, а не при старте процесса
   * (старт — это thread.start: хода ещё нет, карточку подтверждения BB не покажет).
   * `first` тогда — процесс машины моста только для начала сессии.
   */
  routeFirst?: boolean;
  /** Сторож хода: нет событий от CLI столько — ход завершается ошибкой с автоповтором. По умолчанию 10 мин. */
  idleTimeoutMs?: number;
  /**
   * Простой между ходами на чужой машине: CLI ступени завершается чисто (файл сессии
   * возвращается), следующий ход поднимает его с `--resume`. Терминал BB на чужой
   * машине живёт, пока жива связь её демона с сервером; при переподключении демона
   * (WebSocket 1006, раз в минуты–часы) терминал считается остановленным, и файл
   * сессии последнего хода не возвращается. По умолчанию 2 мин; 0 — держать процесс.
   */
  releaseAfterMs?: number;
  /** Сколько фоновая задача без события конца держит CLI от отпускания. По умолчанию 3 ч. */
  backgroundHoldMs?: number;
} = {}): Promise<number> {
  let route = first;
  // 0.6.13: обратный перевод папок проекта (маршрут хода приносит homePaths, ступень своя — нет).
  let backFor: { route: unknown; mapper: ReturnType<typeof pathMapper> } | null = null;
  const backMap = (r: Extract<RoutedTurn, { action: 'run' }>) => {
    if (backFor?.route !== r) backFor = { route: r, mapper: pathMapper(relayPairs([], r.local ? [] : r.homePaths ?? []).back) };
    return backFor.mapper;
  };
  let routeFirst = options.routeFirst ?? false;
  let pendingRefusal = options.pendingRefusal ?? null;
  const preamble: string[] = [];
  const swallow = new Set<string>();
  let sawUser = false;
  let turnActive = false;
  let turnStartedAt = ports.now();
  let limits: LimitObservation[] = [];
  let finishing: Promise<void> = Promise.resolve();
  let switching: Promise<void> = Promise.resolve();
  const idleMs = options.idleTimeoutMs ?? 10 * 60_000;
  const releaseMs = options.releaseAfterMs ?? 2 * 60_000;
  let releaseTimer: ReturnType<typeof setTimeout> | null = null;
  let released: StageChild | null = null;
  const clearRelease = () => { if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; } };
  // Фоновые задачи CLI (субагенты, фоновый Bash): `system/task_started` → до
  // `task_notification` / `task_updated` с конечным статусом (0.3.2). Пока они идут,
  // CLI не отпускается: иначе их запросы разрешения (can_use_tool) и итог (handback)
  // упираются в закрытый stdin и CLI считает это отказом пользователя. Задача без
  // события конца дольше `backgroundHoldMs` перестаёт держать CLI.
  const tasks = new Map<string, number>();
  const holdMs = options.backgroundHoldMs ?? 3 * 3_600_000;
  // Ход, который CLI начал сам (уведомление о завершении фоновой задачи), — до его result.
  let selfTurn = false;
  let selfTurnDone: (() => void) | null = null;
  let selfTurnWait: Promise<void> | null = null;
  const holding = () => {
    const now = ports.now();
    for (const [id, at] of tasks) if (now - at > holdMs) { tasks.delete(id); ports.log(`background task ${id}: нет конца ${Math.round(holdMs / 60_000)} мин — CLI больше не держит`); }
    return selfTurn || tasks.size > 0;
  };
  /** Между ходами на чужой машине — отпустить CLI ступени после простоя (не раньше, чем закончатся фоновые задачи). */
  const armRelease = () => {
    clearRelease();
    if (releaseMs <= 0 || route.local || turnActive || childExit || holding()) return;
    releaseTimer = setTimeout(() => {
      releaseTimer = null;
      if (turnActive || childExit || holding()) return;
      ports.log(`release idle stage CLI on ${route.hostId} after ${Math.round(releaseMs / 1000)} s`);
      released = child;
      child.end();
    }, releaseMs);
    (releaseTimer as { unref?: () => void }).unref?.();
  };
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const clearIdle = () => { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } };
  const armIdle = () => {
    clearIdle();
    if (!turnActive) return;
    idleTimer = setTimeout(() => {
      ports.log(`watchdog: нет событий от CLI ${Math.round(idleMs / 1000)} с — ход прерван`);
      abortTurn(`нет событий от CLI ступени ${route.stage.machine} ${Math.round(idleMs / 60_000) || 1} мин`);
      child.kill();
    }, idleMs);
    (idleTimer as { unref?: () => void }).unref?.();
  };

  /**
   * Ход не может закончиться сам (CLI ступени умер, канал оборвался, сторож): мост
   * получает ошибку хода в штатной форме (перегрузка → автоповтор provider-retry),
   * сервер — итог с причиной. Следующий ход поднимет CLI заново (`--resume`).
   */
  function abortTurn(reason: string, sessionOnStage = false): void {
    if (!turnActive) return;
    turnActive = false;
    clearIdle();
    const message = `Ход прерван: Каскад подписок → ${route.stage.machine}: ${reason}. Ход повторится автоматически.`;
    const lines = syntheticRefusal('overload', message, sessionId, ports.now());
    out = out.then(() => { for (const l of lines) ports.stdout.write(`${l}\n`); });
    const done = { exitCode: null, limits, transportError: reason, durationMs: ports.now() - turnStartedAt, sessionOnStage };
    limits = [];
    const current = route;
    finishing = finishing.then(() => ports.finishTurn(current, done)).catch(error => ports.log(`finishTurn: ${String(error)}`));
  }

  // Вывод мосту идёт по цепочке: конец хода с исчерпанным лимитом задерживается,
  // пока сервер не отметит ступень (иначе provider-retry повторит ход на ней же).
  let out: Promise<void> = Promise.resolve();
  const onLine = (line: string) => {
    armIdle();
    const message = parse(line);
    trackTasks(message);
    if (message?.type === 'control_response') {
      const id = requestIdOf(message);
      if (id && swallow.has(id)) { swallow.delete(id); return; }
    }
    const limit = ports.limitFromLine(line);
    if (limit) limits.push(limit);
    const viewed = ports.images ? ports.images.line(line, message) : line;
    // 0.6.13: пути проекта ступени в выводе — в копию проекта на машине треда (ссылки, правки).
    const shown = backMap(route).map(viewed);
    // Модель недоступна на аккаунте ступени: попытка снимается, ход уходит мосту как лимит —
    // provider-retry повторит его на следующей попытке профиля.
    if (message?.type === 'result' && turnActive && message.is_error === true && ports.markModelUnavailable && MODEL_UNAVAILABLE.test(JSON.stringify(message.result ?? message.errors ?? ''))) {
      const reason = String(message.result ?? '').slice(0, 200) || 'модель недоступна на этом аккаунте';
      const mark = ports.markModelUnavailable(route, reason);
      const timeout = new Promise<void>(resolve => { const t = setTimeout(resolve, 10_000); (t as { unref?: () => void }).unref?.(); });
      const lines = syntheticRefusal('limit', `Модель недоступна на ${route.stage.machine}: ${reason} — ход повторится на следующей ступени.`, typeof message.session_id === 'string' ? message.session_id : null, ports.now());
      out = out.then(() => Promise.race([mark.catch(error => ports.log(`markModelUnavailable: ${String(error)}`)), timeout])).then(() => { for (const l of lines) ports.stdout.write(`${l}\n`); });
    } else if (message?.type === 'result' && turnActive && ports.markLimits && limits.some(l => l.status === 'rejected')) {
      const mark = ports.markLimits(route, [...limits]);
      const timeout = new Promise<void>(resolve => { const t = setTimeout(resolve, 10_000); (t as { unref?: () => void }).unref?.(); });
      out = out.then(() => Promise.race([mark.catch(error => ports.log(`markLimits: ${String(error)}`)), timeout])).then(() => { ports.stdout.write(`${shown}\n`); });
    } else {
      out = out.then(() => { ports.stdout.write(`${shown}\n`); });
    }
    if (message?.type === 'result' && !turnActive && selfTurn) {
      // Ход CLI по уведомлению о фоновой задаче закончился: его вывод уже у моста.
      selfTurn = false;
      selfTurnDone?.();
      selfTurnDone = null;
      selfTurnWait = null;
      queueMicrotask(armRelease);
    } else if (!turnActive && releaseTimer) {
      // Вывод между ходами — CLI занят: отсчёт простоя заново.
      queueMicrotask(armRelease);
    }
    if (message?.type === 'result' && turnActive) {
      turnActive = false;
      clearIdle();
      queueMicrotask(armRelease);
      const done = { exitCode: 0, limits, transportError: null, durationMs: ports.now() - turnStartedAt };
      limits = [];
      const current = route;
      finishing = finishing.then(() => ports.finishTurn(current, done)).catch(error => ports.log(`finishTurn: ${String(error)}`));
    }
  };

  const TASK_DONE = new Set(['completed', 'failed', 'stopped', 'killed', 'cancelled', 'canceled', 'error']);
  function trackTasks(message: Record<string, unknown> | null): void {
    if (!message) return;
    if (message.type === 'system') {
      const id = typeof message.task_id === 'string' ? message.task_id : null;
      if (!id) return;
      const patch = (message.patch && typeof message.patch === 'object' ? message.patch : {}) as Record<string, unknown>;
      const status = typeof message.status === 'string' ? message.status : typeof patch.status === 'string' ? patch.status : null;
      if (message.subtype === 'task_started') {
        tasks.set(id, ports.now());
        clearRelease();
        ports.log(`background task ${id} started (${tasks.size} идёт)`);
      } else if ((message.subtype === 'task_notification' || message.subtype === 'task_updated') && status && TASK_DONE.has(status) && tasks.delete(id)) {
        ports.log(`background task ${id} ${status} (${tasks.size} идёт)`);
        if (!turnActive) queueMicrotask(armRelease);
      }
      return;
    }
    // CLI сам начал ход (уведомление о задаче пришло после конца хода моста).
    if (!turnActive && sawUser && !selfTurn && (message.type === 'assistant' || message.type === 'stream_event')) {
      selfTurn = true;
      selfTurnWait = new Promise<void>(resolve => { selfTurnDone = resolve; });
      clearRelease();
      ports.log('CLI ведёт ход сам (фоновая задача) — CLI не отпускается до его конца');
    }
  }

  // Новый процесс на другой ступени продолжает сессию через --resume, только если
  // прежний процесс её записал; иначе — тот же ID как новая сессия.
  const argsFor = (r: RunRoute, resume: boolean) => {
    const withResume = resume ? resumeArgs(baseArgs, sessionId) : baseArgs;
    const fixed = resume && ports.sessionExists ? resumeOrStart(withResume, () => ports.sessionExists!(r)) : withResume;
    return replaceModel(fixed, r.modelId);
  };
  let child = ports.start(route, argsFor(route, false), onLine);
  let childExit: { code: number; transportError: string | null; sessionOnStage?: boolean } | null = null;
  const watchChild = (c: StageChild) => {
    void c.done.then(result => {
      if (c !== child) return;
      childExit = result;
      clearRelease();
      tasks.clear();
      if (selfTurn) { selfTurn = false; selfTurnDone?.(); selfTurnDone = null; selfTurnWait = null; }
      if (released === c) { ports.log('stage CLI released between turns'); return; }
      ports.log(`stage CLI exited code=${result.code}${result.transportError ? ` (${result.transportError})` : ''}`);
      // Посреди хода — ход завершается ошибкой сразу, а не висит.
      // 0.4.15: обрыв канала на чужой машине — файл сессии остался там (сервер запомнит).
      abortTurn(result.transportError ? `связь с машиной ступени: ${result.transportError}` : `CLI ступени завершился (код ${result.code})`, result.sessionOnStage === true);
    });
  };
  watchChild(child);

  async function switchTo(next: RunRoute): Promise<boolean> {
    ports.log(`switch ${route.hostId}/${route.stepId} → ${next.hostId}/${next.stepId}`);
    const old = child;
    old.end();
    const timer = setTimeout(() => old.kill(), 15_000);
    const result = await old.done;
    clearTimeout(timer);
    if (result.transportError) ports.log(`old stage closed with: ${result.transportError}`);
    await finishing;
    route = next;
    childExit = null;
    // 0.4.16: здесь же забирается хвост сессии с машины прерванного хода.
    await ports.prepareSession?.(route);
    child = ports.start(route, argsFor(route, true), onLine);
    watchChild(child);
    // Начало сессии для нового процесса: те же служебные запросы, ответы — не мосту.
    for (const line of preamble) {
      const id = requestIdOf(parse(line) ?? {});
      if (id) swallow.add(id);
      child.write(line);
    }
    return true;
  }

  // 0.4.22: строки моста читаются в очередь постоянно. Пока сообщение пользователя ждёт
  // конца хода CLI по фоновой задаче, служебные строки (ответ на can_use_tool, interrupt)
  // идут в CLI мимо очереди: ход CLI сам ждёт этого ответа. Раньше чтение stdin стояло —
  // взаимная блокировка до сторожа хода (10 мин).
  const reader = createInterface({ input: ports.stdin, crlfDelay: Infinity });
  const queue: string[] = [];
  let inputEnded = false;
  let wakeReader: (() => void) | null = null;
  let bypass = false;
  // 0.6.0: смена модели треда в живой сессии — профиль каскада в CLI не уходит никогда.
  // Ход после неё решает routeTurn с новым профилем (другая ступень или модель — новый
  // процесс с `--resume` и моделью ступени).
  const interceptSetModel = (line: string): boolean => {
    const request = setModelRequest(parse(line));
    if (!request) return false;
    ports.log(`set_model ${request.model || '-'}: профиль следующего хода, в CLI не передаётся`);
    if (request.model) ports.setModel?.(request.model);
    const answer = setModelResponse(request.requestId, request.model);
    out = out.then(() => { ports.stdout.write(`${answer}\n`); });
    return true;
  };
  const passThrough = (line: string) => {
    if (interceptSetModel(line)) return;
    if (childExit) { ports.log(`drop line for dead stage CLI: ${line.slice(0, 120)}`); return; }
    child.write(line);
  };
  reader.on('line', line => {
    if (bypass && parse(line)?.type !== 'user') { passThrough(line); return; }
    queue.push(line);
    wakeReader?.();
  });
  reader.on('close', () => { inputEnded = true; wakeReader?.(); });
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      if (queue.length > 0) { yield queue.shift()!; continue; }
      if (inputEnded) return;
      await new Promise<void>(resolve => { wakeReader = resolve; });
      wakeReader = null;
    }
  }
  for await (const line of lines()) {
    const message = parse(line);
    const isUser = message?.type === 'user';
    if (!isUser && interceptSetModel(line)) continue;
    if (!sawUser && !isUser) { preamble.push(line); child.write(line); continue; }
    if (isUser && !turnActive && pendingRefusal) {
      // Первое сообщение: каскад уже ответил отказом с автоповтором (процесс CLI здесь — только для начала сессии).
      if (pendingRefusal.kind !== 'answer') await ports.rememberRefusedInput?.();
      const lines = syntheticRefusal(pendingRefusal.kind, pendingRefusal.message, sessionId, ports.now());
      pendingRefusal = null;
      sawUser = true;
      out = out.then(() => { for (const l of lines) ports.stdout.write(`${l}\n`); });
      continue;
    }
    if (isUser && !turnActive && selfTurn && selfTurnWait) {
      // CLI ещё ведёт свой ход по фоновой задаче: сообщение — после него, на той же ступени
      // (смена ступени посреди хода CLI оборвала бы его). Не дольше сторожа хода.
      ports.log('сообщение ждёт конца хода CLI по фоновой задаче');
      bypass = true;
      // Служебные строки, пришедшие раньше, но стоящие в очереди за этим сообщением, — сразу в CLI.
      for (let i = 0; i < queue.length;) {
        if (parse(queue[i]!)?.type === 'user') { i += 1; continue; }
        passThrough(queue.splice(i, 1)[0]!);
      }
      try {
        await Promise.race([selfTurnWait, new Promise<void>(resolve => { const t = setTimeout(resolve, idleMs); (t as { unref?: () => void }).unref?.(); })]);
      } finally { bypass = false; }
    }
    if (isUser && !turnActive) {
      clearRelease();
      if (sawUser || routeFirst) {
        routeFirst = false;
        // Новый ход: решение каскада. Пока решаем — следующие строки ждут.
        await switching;
        let next: RoutedTurn;
        try { next = await ports.routeTurn(); } catch (error) {
          // Без решения сервера ход не идёт: прежняя ступень могла исчерпаться.
          ports.log(`routeTurn failed, refuse: ${String(error)}`);
          const message = `Ход не запущен: Каскад подписок → маршрут: сервер каскада не ответил перед ходом (${error instanceof Error ? error.message : String(error)}). Повторите ход.`;
          next = { action: 'refuse', retryable: true, message, notes: [{ kind: 'problem', message: message.slice(0, 300) }] };
        }
        await ports.feed(next.notes);
        if (next.action === 'refuse' && next.retryAs !== 'answer') {
          await ports.rememberRefusedInput?.();
        }
        if (next.action === 'refuse' && next.retryAs) {
          // Штатный автоповтор: ответ мосту на это сообщение без запуска хода, сессия живёт.
          const lines = syntheticRefusal(next.retryAs, next.message, sessionId, ports.now());
          out = out.then(() => { for (const l of lines) ports.stdout.write(`${l}\n`); });
          // 0.4.5: сообщение в CLI не ушло — следующее тоже идёт через решение каскада. Раньше после
          // отказа на первом сообщении (мягкий отказ задания, автоповтор) флаг «маршрут на первом
          // сообщении» сбрасывался, и следующий ход шёл в процесс машины моста без routeTurn.
          if (!sawUser) routeFirst = true;
          continue;
        }
        if (next.action === 'refuse') {
          ports.stderr.write(`${next.message}\n`);
          child.end();
          await child.done;
          return next.retryable ? 75 : 1;
        }
        if (!sameStage(route, next) || childExit) {
          // Другая ступень или процесс прежней умер — новый процесс продолжает сессию (--resume).
          if (childExit) ports.log(`stage CLI ${released ? 'was released' : 'is gone'} — restarting on ${next.hostId}/${next.stepId}`);
          switching = switchTo(next).then(() => undefined);
          await switching;
        } else route = next;
      } else if (childExit) {
        ports.log(released ? 'stage CLI was released — restarting with --resume' : 'stage CLI is gone — restarting');
        switching = switchTo(route).then(() => undefined);
        await switching;
      }
      sawUser = true;
      turnActive = true;
      turnStartedAt = ports.now();
      armIdle();
      // 0.4.1: ход на чужой машине — строка «где я выполняюсь» в конец сообщения хода.
      // 0.6.16: вторая строка — отдельным полем (whereNoteMore), чтобы старые запускатели её не проверяли.
      const where = [route.whereNote, route.whereNoteMore, route.whereNoteFolder].filter(Boolean).join('\n');
      if (where && !childExit) {
        const input = claudeInputReceipt(message, line);
        const goal = claudeGoalLine(input.line);
        if (goal.changed) ports.log('/goal с заданием длиннее одной строки или 4000 знаков — передан Claude текстом');
        // Слеш-команда (`/goal <цель>`) остаётся командой: строка о машине в неё не дописывается.
        child.write(goal.command ? goal.line : appendToUserLine(goal.line, where), input.receipt);
        continue;
      }
    }
    if (childExit) {
      // Процесса нет (служебная строка между ходами): строку некому отдать.
      ports.log(`drop line for dead stage CLI: ${line.slice(0, 120)}`);
      continue;
    }
    const input = isUser ? claudeInputReceipt(message, line) : { line };
    const goal = isUser ? claudeGoalLine(input.line) : { line: input.line, changed: false };
    if (goal.changed) ports.log('/goal с заданием длиннее одной строки или 4000 знаков — передан Claude текстом');
    child.write(goal.line, input.receipt);
  }
  clearIdle();
  clearRelease();
  child.end();
  const result = childExit ?? await child.done;
  await out;
  await finishing;
  if (turnActive || (result.transportError && released !== child)) {
    await ports.finishTurn(route, { exitCode: result.code, limits, transportError: result.transportError, durationMs: ports.now() - turnStartedAt }).catch(() => {});
  }
  return result.code;
}

/** Поток stdin для дочернего процесса из построчной записи. */
export function lineSink() {
  const stream = new PassThrough();
  const receipts = new WeakMap<Buffer, string>();
  return {
    stream,
    write(line: string, receipt?: string) {
      if (!stream.writable) return;
      const bytes = Buffer.from(line.endsWith('\n') ? line : `${line}\n`);
      if (receipt) receipts.set(bytes, receipt);
      stream.write(bytes);
    },
    receiptFor: (chunk: Buffer) => receipts.get(chunk),
    end: () => { if (!stream.writableEnded) stream.end(); },
  };
}
