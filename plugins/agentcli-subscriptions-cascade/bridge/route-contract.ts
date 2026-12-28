import { turnPlanSchema } from '../timeline/contract.ts';
import { MAX_META_FILE_BYTES, MAX_SKILL_BYTES, SKILL_CHUNK_BYTES } from '../sync/skills.ts';
// Контракт «исполнитель хода ↔ сервер плагина».
// Запускатель (дочерний процесс штатного моста) спрашивает сервер перед
// каждым запуском CLI и сообщает итог после. Вызов идёт по REST сервера BB:
// POST {BB_SERVER_URL}/api/v1/plugins/agentcli-subscriptions-cascade/rpc/<метод>.
// Паспорт треда (threadStatus) — для других плагинов, по мягкой зависимости.
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const text = (max: number) => z.string().max(max);

/** Ступень для подписи в ленте (не идентификаторы). */
export const stageLabelSchema = z.object({
  machine: text(80).min(1),
  provider: text(80).optional(),
  account: text(80).optional(),
  model: text(80).optional(),
});
export type StageLabel = z.infer<typeof stageLabelSchema>;

/**
 * Нейтральные события для ленты треда. Мост переводит их в строки
 * timeline/ (emitSwitch, emitSync …) — так исполнитель не зависит от формы
 * строк, которую доводит параллельный тред.
 */
export const routeNoteSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('switch'), plan: turnPlanSchema.optional(), reason: z.enum(['limit', 'return', 'unavailable', 'auth', 'error', 'manual', 'start', 'removed']), from: stageLabelSchema.nullable(), to: stageLabelSchema, resetAt: z.number().nullable().optional(), stepId: text(120), window: text(60).optional(), timeZone: text(64).optional() }),
  z.object({ kind: z.literal('sync'), from: text(80), to: text(80), ms: z.number().nonnegative(), ok: z.boolean(), detail: text(300).optional() }),
  z.object({ kind: z.literal('attachments'), plan: turnPlanSchema.optional(), stage: stageLabelSchema, stepId: text(120), label: text(80), ms: z.number().nonnegative() }),
  z.object({ kind: z.literal('run'), plan: turnPlanSchema.optional(), stage: stageLabelSchema, stepId: text(120) }),
  z.object({ kind: z.literal('wait'), cause: z.enum(['reset', 'offline', 'recheck']), until: z.number().nullable().optional(), note: text(300).optional(), stepId: text(120).optional() }),
  /** note — что сделать владельцу: «Повторите ход · пропустить ступень … · настройки …». */
  z.object({ kind: z.literal('problem'), message: text(300), stage: stageLabelSchema.optional(), stepId: text(120).optional(), note: text(300).optional() }),
  /**
   * Уведомление синхронизации (карантин опоздавших записей, снятая блокировка,
   * перенос прежнего содержимого): ход идёт, но владелец должен это увидеть —
   * отдельной строкой, а не в подробностях успешного flush, которые лента прячет.
   */
  z.object({ kind: z.literal('notice'), message: text(300), stepId: text(120).optional() }),
  /**
   * Подготовка хода идёт (синхронизация): строка перехода обновляется на месте.
   * Шлёт запускатель, пока ждёт решения сервера (RPC turnProgress).
   */
  z.object({
    kind: z.literal('prep'),
    plan: turnPlanSchema.optional(),
    resetAt: z.number().nullable().optional(),
    window: text(60).optional(),
    reason: z.enum(['limit', 'return', 'unavailable', 'auth', 'error', 'manual', 'start', 'removed']),
    from: stageLabelSchema.nullable(), to: stageLabelSchema, stepId: text(120),
    phase: text(120), elapsedMs: z.number().nonnegative(),
    steps: z.array(z.object({ label: text(80), ms: z.number().nonnegative(), state: z.enum(['running', 'done', 'failed']) })).max(20),
    sync: z.object({ files: z.number().nonnegative().optional(), done: z.number().nonnegative().optional(), bytes: z.number().nonnegative().optional() }).optional(),
    attempt: text(160).optional(),
    /** 0.4.14: повторы связи с машиной ступени — для живого таймера. */
    reconnect: z.object({ machine: text(80).min(1), attempt: z.number().int().min(1).max(20), of: z.number().int().min(1).max(20), startedAt: z.number().int().nonnegative(), nextAt: z.number().int().nonnegative().nullable() }).optional(),
  }),
  z.object({ kind: z.literal('state'), phase: z.enum(['idle', 'preparing', 'running', 'waiting']), stage: stageLabelSchema.nullable(), stepId: text(120).optional(), profileId: text(120).optional() }),
]);
export type RouteNote = z.infer<typeof routeNoteSchema>;

/** 0.5.0: `acp` — штатный ACP-мост (ступень Neon). */
export const nativeProviderSchema = z.enum(['claude-code', 'codex', 'acp']);
/** 0.5.0: запуск ACP-агента ступени (из ступени, без env и секретов). */
export const acpRouteSchema = z.object({
  launch: z.object({ displayName: z.string().optional(), command: z.string().min(1), args: z.array(z.string()).default([]) }),
  /**
   * 0.6.2: ступень и её машина. `local: false` — ступень на другой машине, чем мост треда:
   * агент идёт через реле каскада (запускатель в режиме acp, терминал BB). Нет полей — как в
   * 0.5: агент запускается рядом с мостом.
   */
  stepId: z.string().optional(),
  hostId: z.string().optional(),
  local: z.boolean().optional(),
  /** Подпись машины ступени — для строк ленты реле. */
  machine: z.string().optional(),
});
export type AcpRoute = z.infer<typeof acpRouteSchema>;
export type NativeProvider = z.infer<typeof nativeProviderSchema>;

export const routeTurnInputSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  /** Какой штатный мост запустил CLI. */
  provider: nativeProviderSchema,
  /** ID профиля из аргументов CLI (`--model auto`); null — профиль треда. */
  requestedModel: z.string().nullable().default(null),
  /** Короткая проба моста (без сохранения сессии): ступень не меняется, синхронизации нет. */
  probe: z.boolean().default(false),
  /** Старт app-server Codex. Вложения копирует syncTurn перед настоящим ходом. */
  deferAttachments: z.boolean().optional(),
  /** Ответ «Обновить лимиты и повторить» для этого же хода. */
  refreshQuota: z.boolean().optional(),
  /** Папка, в которой мост запустил CLI. */
  cwd: z.string().min(1),
  /**
   * Логический ход (одно сообщение пользователя): разовое согласие карточки
   * действует на все повторные routeTurn этого хода. null — новый ход на каждый вызов.
   */
  turnKey: z.string().min(1).max(160).nullable().default(null),
  /**
   * 0.3.0: запускатель умеет ждать решения по билету. Подготовка (ожидание
   * рабочей папки, синхронизация, вложения) может идти долго, а HTTP-запрос дольше
   * 300 с рвёт undici («fetch failed»). С `async` сервер отвечает не позже чем
   * через ~20 с: решением или `{ action: 'pending', ticket }`, дальше — опрос
   * `routeTurnResult`. Без флага (старый запускатель) — ответ, как раньше.
   */
  async: z.boolean().optional(),
});
export type RouteTurnInput = z.input<typeof routeTurnInputSchema>;

/** Что показать в карточке подтверждения (поля ConfirmRequest из timeline/ без proposalId и ревизии). */
export const confirmPromptSchema = z.object({
  stepId: text(120).min(1),
  continuing: z.boolean(),
  returning: z.boolean().default(false),
  from: stageLabelSchema.nullable(),
  to: stageLabelSchema,
  reason: text(300),
  handoff: text(200).nullable().default(null),
  threadUntil: z.number().nullable(),
  allowForever: z.boolean().default(true),
});
export type ConfirmPrompt = z.infer<typeof confirmPromptSchema>;

/**
 * 0.6.0: модель треда — неизвестный или обрезанный ID профиля. Ход не отказывает, а ждёт
 * выбора владельца: карточка с 2–3 ближайшими профилями (кнопки — их имена).
 */
export const choosePromptSchema = z.object({
  requested: text(200),
  title: text(160).min(1),
  message: text(400),
  candidates: z.array(z.object({ id: text(160).min(1), name: text(160).min(1) })).min(1).max(3),
});
export type ChoosePrompt = z.infer<typeof choosePromptSchema>;

export const routeTurnOutputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('run'),
    stepId: z.string(),
    hostId: z.string(),
    providerId: z.string(),
    /** ID модели у CLI машины ступени; null — модель CLI по умолчанию. */
    modelId: z.string().nullable(),
    /** Ступень на машине моста — запуск без канала. */
    local: z.boolean(),
    /** Папка на машине ступени; null — та же, что у моста. */
    cwd: z.string().nullable(),
    /** Переменные синхронизации и ступени для CLI (без секретов). */
    env: z.record(z.string(), z.string()).default({}),
    /**
     * 0.4.1: строка «где я выполняюсь» — дописывается в КОНЕЦ сообщения пользователя хода,
     * когда машина ступени ≠ машине треда (начало запроса и кэш промптов не меняются).
     */
    whereNote: z.string().max(600).nullable().optional(),
    /** 0.6.16: вторая строка «где я выполняюсь» (поле новое — старые запускатели его не проверяют и не видят). */
    whereNoteMore: z.string().max(600).nullable().optional(),
    /** 0.6.17: третья строка — папка проекта на машине ступени (поле новое, старые запускатели его не видят). */
    whereNoteFolder: z.string().max(600).nullable().optional(),
    stage: stageLabelSchema,
    notes: z.array(routeNoteSchema).default([]),
    /**
     * `adopt --native` (0.3.0): первый ход переведённого треда продолжает
     * исходную сессию Claude — запускатель копирует её jsonl под ID сессии
     * этого треда (если там ещё нет разговора) и стартует с `--resume`.
     */
    seedSession: z.object({ sessionId: z.string().regex(/^[0-9a-zA-Z-]{8,80}$/u) }).nullable().optional(),
    /**
     * 0.4.16: прошлый ход оборвался на другой машине, и она снова на связи — до хода
     * запускатель забирает оттуда продолжение файла сессии Claude (`runRemote` pullOnly).
     * Не вышло (копии разошлись, машина пропала) — строка `fallbackNote` в ленту.
     */
    pullSession: z.object({ hostId: z.string(), cwd: z.string(), machine: z.string(), fallbackNote: z.string().max(600) }).nullable().optional(),
    /**
     * 0.4.16: вложения треда лежат на исполнителе не по исходному пути (там другой
     * пользователь BB, исходное хранилище недосягаемо) — запускатель переписывает префикс
     * `from` → `to` во вводе CLI ступени.
     */
    attachmentPaths: z.object({ from: z.string().min(1), to: z.string().min(1) }).nullable().optional(),
    /** 0.6.5: папка треда в хранилище BB машины моста → машины ступени (раньше папки проекта). */
    storagePaths: z.object({ from: z.string().min(1), to: z.string().min(1) }).nullable().optional(),
    /**
     * 0.6.13: только обратно (ступень → машина треда): папки проекта на ступени (точка
     * подключения и настоящая папка опоры) → копия проекта на машине треда, где лежат файлы.
     */
    homePaths: z.array(z.object({ from: z.string().min(1), to: z.string().min(1) })).max(8).nullable().optional(),
  }),
  z.object({
    action: z.literal('refuse'),
    message: z.string(),
    /** Повторить ход позже имеет смысл (ожидание сброса, машина офлайн). */
    retryable: z.boolean().default(false),
    /**
     * Как отдать отказ штатному мосту, чтобы сработал штатный автоповтор BB
     * (provider-retry): `limit` — как лимит (повтор после ответа доступности
     * каскада, ход пойдёт на другую ступень/провайдера); `overload` — как
     * перегрузка (повтор через секунды, без смены ступени: плагин обновился).
     */
    /** 0.4.4: `answer` — не ошибка, а ответ хода текстом: тред не падает в error и ждёт нового сообщения. */
    retryAs: z.enum(['limit', 'overload', 'answer']).optional(),
    notes: z.array(routeNoteSchema).default([]),
  }),
  z.object({
    /** Ступень требует подтверждения: исполнитель показывает карточку, ответ — answerConfirmation, затем routeTurn снова. */
    action: z.literal('confirm'),
    prompt: confirmPromptSchema,
    /** Провайдер ступени карточки. */
    providerId: z.string(),
    notes: z.array(routeNoteSchema).default([]),
  }),
  z.object({
    /** 0.6.0: профиль треда неизвестен — исполнитель показывает карточку выбора, ответ — chooseProfile, затем routeTurn снова. */
    action: z.literal('choose'),
    prompt: choosePromptSchema,
    notes: z.array(routeNoteSchema).default([]),
  }),
]);
export type RouteTurnOutput = z.infer<typeof routeTurnOutputSchema>;
/** Итог хода после карточек подтверждения и выбора профиля: запуск или отказ. */
export type RoutedTurn = Exclude<RouteTurnOutput, { action: 'confirm' | 'choose' }>;

/**
 * 0.4.6 (Д15): значение под схему — строки и массивы длиннее предела обрезаются по
 * сообщениям схемы (too_big), до 6 проходов. Не вышло — ok: false.
 */
export function fitToSchema<T>(schema: z.ZodType<T>, value: unknown): { ok: true; value: T } | { ok: false } {
  let current: unknown = structuredClone(value);
  for (let pass = 0; pass < 6; pass += 1) {
    const parsed = schema.safeParse(current);
    if (parsed.success) return { ok: true, value: parsed.data };
    let changed = false;
    for (const issue of parsed.error.issues) {
      const max = (issue as { maximum?: unknown }).maximum;
      if (issue.code !== 'too_big' || (typeof max !== 'number' && typeof max !== 'bigint')) continue;
      const limit = Number(max);
      const path = issue.path;
      if (path.length === 0) {
        if (typeof current === 'string' && current.length > limit) { current = limit > 1 ? `${current.slice(0, limit - 1)}…` : current.slice(0, limit); changed = true; }
        continue;
      }
      let parent: unknown = current;
      for (const key of path.slice(0, -1)) parent = parent !== null && typeof parent === 'object' ? (parent as Record<PropertyKey, unknown>)[key as PropertyKey] : undefined;
      if (parent === null || typeof parent !== 'object') continue;
      const key = path[path.length - 1] as PropertyKey;
      const item = (parent as Record<PropertyKey, unknown>)[key];
      if (typeof item === 'string' && item.length > limit) { (parent as Record<PropertyKey, unknown>)[key] = limit > 1 ? `${item.slice(0, limit - 1)}…` : item.slice(0, limit); changed = true; }
      else if (Array.isArray(item) && item.length > limit) { (parent as Record<PropertyKey, unknown>)[key] = item.slice(-limit); changed = true; }
    }
    if (!changed) break;
  }
  return { ok: false };
}

/** Ответ routeTurn под схему ответа: обрезка длинного, непригодные заметки — долой. */
export function fitRouteOutput(out: RouteTurnOutput): RouteTurnOutput {
  const whole = fitToSchema(routeTurnOutputSchema, out);
  if (whole.ok) return whole.value;
  const notes = (Array.isArray(out.notes) ? out.notes : []).flatMap(note => { const r = fitToSchema(routeNoteSchema, note); return r.ok ? [r.value] : []; });
  const again = fitToSchema(routeTurnOutputSchema, { ...out, notes });
  return again.ok ? again.value : out;
}

export const answerConfirmationInputSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  stepId: z.string().min(1),
  turnKey: z.string().min(1).max(160).nullable().default(null),
  /** Ответ карточки; dismissed — закрыта без выбора (ход ждёт, ничего не запоминаем). */
  action: z.enum(['go', 'skip', 'wait', 'cancel', 'refresh', 'dismissed']),
  scope: z.enum(['turn', 'thread', 'forever']).nullable().default(null),
  /** Граница тредового согласия (из карточки). */
  threadUntil: z.number().nullable().default(null),
});
export type AnswerConfirmationInput = z.input<typeof answerConfirmationInputSchema>;

export const answerConfirmationOutputSchema = z.object({
  /** continue — снова routeTurn; refuse — ход не идёт (message, retryable). */
  next: z.enum(['continue', 'refresh', 'refuse']),
  message: z.string().default(''),
  retryable: z.boolean().default(false),
  /** 0.4.8: отказ в форме лимита/перегрузки — штатный автоповтор BB, а не ошибка (код 75). */
  retryAs: z.enum(['limit', 'overload']).optional(),
  notes: z.array(routeNoteSchema).default([]),
});
export type AnswerConfirmationOutput = z.infer<typeof answerConfirmationOutputSchema>;

/** Нативные сессии треда: у каждого провайдера своя, курсор — номер события треда (seq). */
export const nativeSessionSchema = z.object({
  nativeId: z.string().min(1),
  coveredSeq: z.number().int().nonnegative(),
});
export const nativeSessionsSchema = z.object({
  /** providerThreadId, который знает BB (первая нативная сессия треда). */
  outerId: z.string().min(1),
  active: nativeProviderSchema,
  sessions: z.record(z.string(), nativeSessionSchema),
});
export type NativeSessions = z.infer<typeof nativeSessionsSchema>;

export const handoffBriefInputSchema = z.object({
  threadId: z.string().min(1),
  /** Курсор сессии получателя; 0 — первый переход (сводка). */
  afterSeq: z.number().int().nonnegative(),
  mode: z.enum(['snapshot', 'delta']),
  from: text(80),
  to: text(80),
  /** Текущий запрос пользователя (clientRequestId): он передаётся ходом отдельно и в сводку не входит. */
  currentRequestId: z.string().nullable().default(null),
  /** Текст текущего ввода: «Please continue.» автоповтора — тогда в сводку идёт исходная просьба. */
  currentText: z.string().max(20_000).nullable().default(null),
  replayedRequestId: z.string().nullable().optional(),
  replayedRequestIds: z.array(z.string()).optional(),
  inputCursorKnown: z.boolean().optional(),
});
export type HandoffBriefInput = z.input<typeof handoffBriefInputSchema>;
export const handoffBriefOutputSchema = z.object({
  /** Блок для начала хода; пусто — добавлять нечего. */
  text: z.string(),
  /** До какого события треда покрыт контекст. */
  throughSeq: z.number().int().nonnegative(),
});

/** Событие лимита из потока CLI (rate_limit_event Claude, account/rateLimits Codex). */
export const limitObservationSchema = z.object({
  status: z.enum(['allowed', 'allowed_warning', 'rejected', 'unknown']),
  resetsAt: z.number().nullable().default(null),
  windowType: z.string().nullable().default(null),
  raw: z.unknown().optional(),
});
export type LimitObservation = z.infer<typeof limitObservationSchema>;

export const finishTurnInputSchema = z.object({
  threadId: z.string().min(1),
  projectId: z.string().nullable().default(null),
  stepId: z.string(),
  hostId: z.string(),
  probe: z.boolean().default(false),
  exitCode: z.number().int().nullable(),
  durationMs: z.number().nonnegative().default(0),
  limits: z.array(limitObservationSchema).max(50).default([]),
  /** Сбой канала до машины ступени: следующий ход выберет ступень заново. */
  transportError: z.string().nullable().default(null),
  /**
   * 0.4.15: ход оборвался посреди работы на чужой машине — файл сессии не вернулся и
   * остался на машине ступени (продолжение там; на другой машине — строка в ленте).
   */
  sessionOnStage: z.boolean().default(false),
  /** 0.4.16: папка хода на машине ступени — по ней агент находит файл сессии при заборе. */
  stageCwd: z.string().nullable().default(null),
});
export type FinishTurnInput = z.input<typeof finishTurnInputSchema>;

/**
 * Паспорт треда для других плагинов. Тред каскада узнаётся по providerId треда
 * `subscriptions-cascade` (ID провайдера; ID плагина — `agentcli-subscriptions-cascade`).
 * `step.accountKey` у шлюза vclaude — «vclaude».
 */
export const threadStatusSchema = z.union([
  z.object({ cascade: z.literal(false) }),
  z.object({
    cascade: z.literal(true),
    profileId: z.string().nullable(),
    step: z.object({
      hostId: z.string(), providerId: z.string(), model: z.string().nullable(),
      accountKey: z.string().nullable(), kind: z.enum(['subscription', 'gateway']),
    }).nullable(),
    anchorHostId: z.string().nullable(),
    syncMode: z.string(),
    /**
     * Папка актуальной копии файлов треда на машине freshCopyHostId (0.3.3): на опоре —
     * checkout или worktree треда, на исполнителе — реплика `<общий путь>/<slug>`.
     * Неизвестна — null (не общий корень реплик).
     */
    path: z.string().nullable(),
    /** Где актуальная копия файлов прямо сейчас: машина хода или опора после flush. */
    freshCopyHostId: z.string().nullable(),
  }),
]);
export type ThreadStatus = z.infer<typeof threadStatusSchema>;

/** Решение ещё готовится: спросить `routeTurnResult` с этим билетом. */
export const routeTurnPendingSchema = z.object({ action: z.literal('pending'), ticket: z.string().min(1) });
export const routeTurnAsyncOutputSchema = z.union([routeTurnPendingSchema, routeTurnOutputSchema]);

const pathPairSchema = z.object({ from: z.string().min(1), to: z.string().min(1) });
export const syncTurnOutputSchema = z.object({
  ok: z.boolean(), message: z.string(), cwd: z.string().nullable(), notes: z.array(routeNoteSchema), retryAs: z.enum(['limit']).nullable().optional(),
  // 0.6.5: реле ACP переводит вложения и хранилище треда раньше папки проекта.
  attachmentPaths: pathPairSchema.nullable().optional(),
  storagePaths: pathPairSchema.nullable().optional(),
  // 0.6.13: обратный перевод папок проекта ступени в копию на машине треда.
  homePaths: z.array(pathPairSchema).max(8).nullable().optional(),
  // 0.7.0: подсказки «где я выполняюсь» для реле ACP (необязательные — старые запускатели игнорируют).
  whereNote: z.string().max(600).nullable().optional(),
  whereNoteMore: z.string().max(600).nullable().optional(),
  whereNoteFolder: z.string().max(600).nullable().optional(),
});
export const syncTurnAsyncOutputSchema = z.union([routeTurnPendingSchema, syncTurnOutputSchema]);

const turnInputItems = z.array(z.record(z.string(), z.unknown()));
export const stageTurnInputSchema = z.object({
  threadId: z.string().min(1),
  requestId: z.string().min(1),
  retryOfRequestId: z.string().nullable().default(null),
  input: turnInputItems,
  steer: z.boolean().optional(),
});
export type StageTurnInput = z.input<typeof stageTurnInputSchema>;
export const replayTurnInputSchema = z.object({
  requestId: z.string(), input: turnInputItems, receipt: z.uuid().optional(), replayedRequestIds: z.array(z.string()).optional(), duplicate: z.boolean().optional(),
});
export type ReplayTurnInput = z.output<typeof replayTurnInputSchema>;

export const executorRpcContract = defineRpcContract({
  stageTurnInput: { input: stageTurnInputSchema, output: replayTurnInputSchema.nullable() },
  confirmTurnInput: { input: z.object({ threadId: z.string().min(1), receipt: z.uuid() }), output: z.object({ ok: z.boolean() }) },
  stageImageChunk: {
    input: z.object({ threadId: z.string().min(1), hostId: z.string().min(1).max(128), path: z.string().min(1).max(2048), offset: z.number().int().min(0) }),
    output: z.object({ size: z.number().int().min(0).nullable(), data: z.base64().nullable() }),
  },
  // 0.7.0: поштучная доставка навыков и инструкций на машину ступени (новые RPC, совместимы со старыми запускателями).
  stageSkillHas: {
    input: z.object({
      threadId: z.string().min(1), hostId: z.string().min(1).max(128),
      hashes: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).max(512),
      names: z.array(z.string().min(1).max(128)).max(512).optional(),
      treeHashes: z.record(z.string().regex(/^[0-9a-f]{64}$/u), z.string().regex(/^[0-9a-f]{64}$/u)).optional(),
    }),
    output: z.object({ present: z.array(z.string()), cacheRoot: z.string(), seededFromBb: z.number().int().min(0).optional() }),
  },
  stageSkillPut: {
    input: z.object({
      threadId: z.string().min(1), hostId: z.string().min(1).max(128),
      hash: z.string().regex(/^[0-9a-f]{64}$/u), uploadId: z.string().min(1).max(64),
      offset: z.number().int().min(0), total: z.number().int().min(1).max(MAX_SKILL_BYTES),
      data: z.base64().max(4 * Math.ceil(SKILL_CHUNK_BYTES / 3)),
    }),
    output: z.object({ done: z.boolean(), bytes: z.number().int().min(0) }),
  },
  stageSkillAssemble: {
    input: z.object({
      threadId: z.string().min(1), hostId: z.string().min(1).max(128),
      rootHash: z.string().regex(/^[0-9a-f]{64}$/u), layout: z.enum(['plugin', 'flat']),
      entries: z.array(z.object({ name: z.string().min(1).max(128), hash: z.string().regex(/^[0-9a-f]{64}$/u) })).max(512),
      meta: z.array(z.object({ path: z.string().min(1).max(256), data: z.base64().max(4 * Math.ceil(MAX_META_FILE_BYTES / 3)) })).max(16).optional(),
    }),
    output: z.object({ rootPath: z.string() }),
  },
  stageBundleFile: {
    input: z.object({
      threadId: z.string().min(1), hostId: z.string().min(1).max(128),
      hash: z.string().regex(/^[0-9a-f]{64}$/u), name: z.string().min(1).max(128),
      data: z.base64().max(4 * Math.ceil(MAX_META_FILE_BYTES / 3)),
    }),
    output: z.object({ path: z.string() }),
  },
  stageInstructionHashes: {
    input: z.object({ threadId: z.string().min(1), hostId: z.string().min(1).max(128) }),
    output: z.object({ claude: z.string().nullable(), codex: z.string().nullable(), gemini: z.record(z.string(), z.string()) }),
  },
  // 0.8.0: список источников каталога «Инструменты» для заметки об убранных MCP на чужой ступени.
  catalogSources: {
    input: z.object({ threadId: z.string().min(1) }),
    output: z.object({
      ok: z.boolean().optional(),
      sources: z.array(z.object({
        id: z.string(),
        server: z.string(),
        host: z.string().optional(),
        status: z.string(),
        disabled: z.boolean().optional(),
      })),
    }),
  },
  rememberRefusedInput: { input: z.object({ threadId: z.string().min(1) }), output: z.object({ ok: z.boolean() }) },
  routeTurn: { input: routeTurnInputSchema, output: routeTurnAsyncOutputSchema },
  /** Решение по билету `routeTurn` (ждёт до ~20 с): готово — решение, иначе снова pending. */
  routeTurnResult: { input: z.object({ ticket: z.string().min(1) }), output: routeTurnAsyncOutputSchema },
  finishTurn: { input: finishTurnInputSchema, output: z.object({ notes: z.array(routeNoteSchema) }) },
  threadStatus: { input: z.object({ threadId: z.string().min(1) }), output: threadStatusSchema },
  /**
   * Синхронизация хода на закреплённой машине (app-server Codex живёт долго):
   * prepare — файлы к ходу на машине, finish — вернуть на опору.
   */
  syncTurn: {
    input: z.object({ threadId: z.string().min(1), stepId: z.string(), hostId: z.string(), phase: z.enum(['prepare', 'finish']), async: z.boolean().optional() }),
    output: syncTurnAsyncOutputSchema,
  },
  syncTurnResult: { input: z.object({ ticket: z.string().min(1) }), output: syncTurnAsyncOutputSchema },
  /** Модель недоступна на аккаунте ступени («requires usage credits»): попытка ступень × модель снимается. */
  turnModelUnavailable: {
    input: z.object({ threadId: z.string().min(1), stepId: z.string(), modelId: z.string().nullable(), reason: z.string().max(300) }),
    output: z.object({ ok: z.boolean() }),
  },
  /** Лимит, полученный в ходе (rate_limit_event rejected): ступень сразу помечается исчерпанной. */
  turnLimits: {
    input: z.object({ threadId: z.string().min(1), stepId: z.string(), limits: z.array(limitObservationSchema).max(50) }),
    output: z.object({ exhausted: z.boolean() }),
  },
  /** Идущая подготовка хода треда (для строки ленты); null — не готовится. */
  turnProgress: { input: z.object({ threadId: z.string().min(1) }), output: z.object({ note: z.unknown().nullable() }) },
  /** Ответ карточки подтверждения: согласие со сроком, пропуск ступени, ожидание, отмена. */
  answerConfirmation: { input: answerConfirmationInputSchema, output: answerConfirmationOutputSchema },
  /**
   * 0.6.0: ответ карточки выбора профиля. profileId — выбранный профиль (модель треда
   * переводится на него); null — карточку показать нельзя: ход по запасному подбору.
   */
  chooseProfile: {
    input: z.object({ threadId: z.string().min(1), requested: z.string().max(200), profileId: z.string().max(160).nullable() }),
    output: z.object({ ok: z.boolean(), notes: z.array(routeNoteSchema).default([]) }),
  },
  /** Какой провайдер возьмёт следующий ход (без побочных эффектов) — мост выбирает штатный мост ступени. */
  peekProvider: {
    input: z.object({ threadId: z.string().min(1), projectId: z.string().nullable().default(null), requestedModel: z.string().nullable().default(null) }),
    output: z.object({ providerId: nativeProviderSchema.nullable(), modelId: z.string().nullable(), stage: stageLabelSchema.nullable(), acp: acpRouteSchema.nullable().optional() }),
  },
  /** Сводка (первый переход) или дельта событий после курсора (возврат) для другой нативной сессии. */
  handoffBrief: { input: handoffBriefInputSchema, output: handoffBriefOutputSchema },
  /** Нативные сессии треда: чтение (sessions не задан) и запись. */
  nativeSessions: {
    input: z.object({ threadId: z.string().min(1), sessions: nativeSessionsSchema.nullable().default(null) }),
    output: z.object({ sessions: nativeSessionsSchema.nullable() }),
  },
  /** Тестовая квота одного треда (S1–S13): `set` — «<ступень>=exhausted|ok|unknown|unavailable[,<сброс>];…». */
  testQuota: {
    input: z.object({ threadId: z.string().min(1), set: z.string().max(2000).optional(), clear: z.boolean().default(false) }),
    output: z.object({ threadId: z.string(), steps: z.record(z.string(), z.object({ state: z.string(), resetsAt: z.string().nullable() })).nullable() }),
  },
});

/**
 * Ответ штатному provider-retry (BB 0.50, встроенный плагин): при ошибке
 * лимита (`errorInfo.category === "rate-limit"` или HTTP 429) он спрашивает все
 * плагины с этим discoverable-методом, можно ли повторить ход. Каскад отвечает
 * за свои треды: есть готовая ступень — `ready` (повтор сразу, ход пойдёт на
 * следующую ступень), всё исчерпано — `blocked` до ближайшего сброса,
 * ждать дольше порога — `unavailable`; чужой тред — `not-routed`.
 * Форма — дословно контракт provider-retry (`provider-retry.v1.availability`).
 */
export const PROVIDER_RETRY_AVAILABILITY = 'provider-retry.v1.availability';
export const retryAvailabilitySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not-routed') }),
  z.object({ kind: z.literal('ready') }),
  z.object({ kind: z.literal('blocked'), retryAt: z.number().int().nonnegative() }),
  z.object({ kind: z.literal('unavailable'), reason: z.enum(['no-enabled-account', 'authentication', 'reset-unknown', 'source-unavailable']) }),
]);
export type RetryAvailability = z.infer<typeof retryAvailabilitySchema>;
export const retryAvailabilityContract = defineRpcContract({
  [PROVIDER_RETRY_AVAILABILITY]: {
    input: z.object({ threadId: z.string().min(1), requestId: z.string().min(1) }),
    output: retryAvailabilitySchema,
  },
});
