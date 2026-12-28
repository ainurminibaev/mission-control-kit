import type { TurnPlan } from '../timeline/contract.ts';
import { randomUUID } from 'node:crypto';
import { recoverInput, requestedInput, type InputCursor } from './input-history.ts';
import type { AttachmentCopyReport } from '../sync/attachments.ts';
import { SYNC_NOTE } from '../sync/note-name.ts';
import { threadFromWorkspace } from '../sync/workspace.ts';
import { timingSplit } from '../sync/lines.ts';
import { RETIRED } from '../sync/rpc-diagnostics.ts';
// Маршрутизатор хода на сервере плагина: решение движка до запуска CLI,
// синхронизация файлов до и после хода, состояние треда, паспорт треда.
// Все обращения к BB и sync/ — через зависимости: тестируется без SDK.
import { isPinId, profileName } from '../pins.ts';
import { bindingEpoch } from '../config.ts';
import { grant, pruneConsents, type Consent } from '../consent.ts';
import type { CascadeConfig, DiscoveredAccount, Profile, Step } from '../contract.ts';
import { BUSY_RECHECK_MS, buildPlan, profileSteps, downgradeReason, routeAttempts, skippedStepsLine, explainNoSteps, resolveProfile, explainProfile, parentHomeMissing, nextThreadState, selectStep, type Decision, type RouteAttempt, type SelectInput, type HealthLookup, type ThreadCascadeState } from '../engine.ts';
import { previewText, usesTestQuota } from '../profiles.ts';
import { buildHandoff, type ThreadEventRow } from './handoff.ts';
import { briefRefusalText, briefTextFromEvents, checkBrief, BRIEF_PART_TITLES } from '../brief.ts';
import { AUTO_MODEL_ID, MODEL_ID_PREFIX, SUBTHREAD_CODEX_ID } from '../contract.ts';
import { effectiveModelId } from '../models.ts';
import { LEGACY_PROFILE_MAP, NEON_PROVIDER_ID, TIERS, TIER_NAME, chainLabel, isChainSubprofileId, isTier, legacyTarget, lowerCeiling, parseChainSubprofileId, type Tier } from '../chain.ts';
import { MAX_ANCESTOR_DEPTH, SUBTHREAD_FALLBACK_PROFILE_ID, codexFallbackReason, codexUnavailableLine, descendantsRule, inheritsRule, isSubthreadCodexId, selfStart, type DescendantsRule } from '../subthreads.ts';
import { subthreadsPreview } from '../profiles.ts';
import type {
  AcpRoute, AnswerConfirmationInput, AnswerConfirmationOutput, ChoosePrompt, ConfirmPrompt, FinishTurnInput, LimitObservation, NativeProvider, NativeSessions,
  RetryAvailability, RouteNote, RouteTurnInput, RouteTurnOutput, StageLabel, ThreadStatus,
} from './route-contract.ts';
import { answerConfirmationInputSchema, finishTurnInputSchema, fitRouteOutput, handoffBriefInputSchema, nativeSessionsSchema, routeTurnInputSchema, type HandoffBriefInput, type ReplayTurnInput, type StageTurnInput } from './route-contract.ts';
import { PrepTracker, type PrepNote } from './prep-progress.ts';
import type { SyncProgressEvent } from '../sync/orchestrator.ts';

/** Ответ sync/ (SyncService.prepareTurn/finishTurn) в нужном здесь объёме. */
export type SyncOutcome =
  | { ok: true; cwd: string; env: Record<string, string>; timings: { step: string; hostId: string; from?: string; to?: string; seconds: number; hostMs?: number; deliveryMs?: number; ok: boolean; detail?: string }[]; notices: string[] }
  | { ok: false; reason: string; message: string; conflicts: string[]; timings: { step: string; hostId: string; from?: string; to?: string; seconds: number; hostMs?: number; deliveryMs?: number; ok: boolean; detail?: string }[]; notices: string[] };

/** Итог syncTurn (0.6.5: пути вложений и хранилища треда для реле ACP; 0.7.0: whereNote*). */
export interface SyncTurnResult {
  ok: boolean; message: string; cwd: string | null; notes: RouteNote[]; retryAs?: 'limit' | null;
  attachmentPaths?: { from: string; to: string } | null;
  storagePaths?: { from: string; to: string } | null;
  homePaths?: { from: string; to: string }[] | null;
  whereNote?: string | null;
  whereNoteMore?: string | null;
  whereNoteFolder?: string | null;
}

export interface SyncPort {
  copyThreadAttachments?(threadId: string, sourceHostId: string, targetHostId: string): Promise<AttachmentCopyReport | null>;
  /** 0.6.12: кусок картинки на машине ступени (base64); size null — файла нет или не картинка. */
  readStageImage?(hostId: string, path: string, offset: number): Promise<{ size: number | null; data: string | null }>;
  /** 0.7.0: поштучный кеш навыков и бандлов на машине ступени (без SSH). */
  skillHas?(hostId: string, hashes: readonly string[], names?: readonly string[], treeHashes?: Readonly<Record<string, string>>): Promise<{ present: string[]; cacheRoot: string; seededFromBb?: number }>;
  skillPut?(hostId: string, input: { hash: string; uploadId: string; offset: number; total: number; data: string }): Promise<{ done: boolean; bytes: number }>;
  skillAssemble?(hostId: string, input: { rootHash: string; layout: 'plugin' | 'flat'; entries: ReadonlyArray<{ name: string; hash: string }>; meta?: ReadonlyArray<{ path: string; data: string }> }): Promise<{ rootPath: string }>;
  bundleFile?(hostId: string, input: { hash: string; name: string; data: string }): Promise<{ path: string }>;
  instructionHashes?(hostId: string): Promise<{ claude: string | null; codex: string | null; gemini: Record<string, string> }>;
  /** 0.8.0: список источников каталога «Инструменты» (tool-catalog) для заметки об убранных MCP. */
  catalogSources?(threadId: string): Promise<{ ok: boolean; sources: Array<{ id: string; server: string; host?: string; status: string; disabled?: boolean }> }>;
  /** 0.4.16: вложения треда на исполнителе не по исходному пути — откуда и куда переводить пути. */
  attachmentPaths?(threadId: string, sourceHostId: string, targetHostId: string): Promise<{ from: string; to: string } | null>;
  /** 0.6.5: папка треда в хранилище BB машины моста → машины ступени; null — одинаковы или неизвестны. */
  threadStoragePaths?(threadId: string, sourceHostId: string, targetHostId: string): Promise<{ from: string; to: string } | null>;
  /** 0.6.15: вложения недоставленных сообщений — с сервера BB в папку вложений треда на его машине. */
  deliverServerAttachments?(threadId: string, projectId: string, hostId: string, names: readonly string[]): Promise<{ delivered: string[]; missing: string[] }>;
  /** 0.6.13: только обратно — папки проекта ступени → копия проекта на машине треда. */
  homePaths?(thread: { threadId: string; projectId: string; workspace?: string | null }, homeHostId: string, stageHostId: string): Promise<{ from: string; to: string }[] | null>;
  refreshProjectNote?(thread: { threadId: string; projectId: string; workspace?: string | null }): Promise<string | null>;
  worktreeOnAnchor?(workspace: string, anchorHostId: string): Promise<boolean>;
  /** 0.6.8: папка проекта на машине из источника BB; null — источника на этой машине нет. */
  projectFolderOn?(projectId: string, hostId: string): Promise<string | null>;
  /** workspace — рабочая папка треда на опоре (worktree): своя единица синхронизации и блокировка. */
  prepareTurn(thread: { threadId: string; projectId: string; workspace?: string | null }, step: { hostId: string }, progress?: (event: SyncProgressEvent) => void): Promise<SyncOutcome>;
  finishTurn(thread: { threadId: string; projectId: string; workspace?: string | null }, step: { hostId: string }): Promise<SyncOutcome>;
  /** 0.6.4: выровнять реплику машины моста (исполнитель) по опоре после хода не на ней. */
  refreshReplica?(thread: { threadId: string; projectId: string; workspace?: string | null }, hostId: string): Promise<SyncOutcome>;
  /** Режим синхронизации проекта для паспорта. */
  modeOf?(config: CascadeConfig, projectId: string): string;
  /** Кто пишет рабочую папку на исполнителе (0.3.0): второй тред идёт на ту же машину. */
  writerOf?(thread: { threadId: string; projectId: string; workspace?: string | null }): Promise<{ hostId: string; threadIds: string[] } | null>;
  /** Папка рабочей копии треда на машине (0.3.3) — для паспорта: открыть папку, файлы, код. */
  folderOn?(thread: { threadId: string; projectId: string; workspace?: string | null }, hostId: string): Promise<string | null>;
}

export interface ThreadInfo {
  projectId: string;
  /** Машина окружения треда — там работает мост. */
  hostId: string | null;
  parentThreadId: string | null;
  providerId: string;
  environmentId?: string | null;
  /** У треда своя рабочая папка (worktree): true; общий checkout проекта: false; неизвестно: null. */
  isolatedWorkspace?: boolean | null;
  /** 0.4.6 (Д8): рабочая папка — git worktree (файл `.git` с путём опоры); null — неизвестно. */
  gitWorktree?: boolean | null;
  workspacePath?: string | null;
}

/**
 * 0.4.6 (Д8): git worktree треда ссылается на `.git` основного репозитория по пути опоры
 * (`gitdir: /srv/projects/<проект>/.git/worktrees/<имя>`). На исполнителе этого пути нет —
 * `git status` → «not a git repository», а агент может «починить» его `git init`, и каталог
 * `.git` уедет на опору вместо файла. Пока общий `.git` не синхронизируется, ход такого треда
 * идёт только на ступенях опоры; ступени исполнителей для него недоступны с причиной.
 */
/** 0.4.24: пояс текстов владельцу из общих настроек — в заметку перехода; не задан — пояс процесса. */
const ownerZone = (config: CascadeConfig): { timeZone?: string } =>
  config.policies.ownerTimeZone ? { timeZone: config.policies.ownerTimeZone } : {};

/**
 * 0.4.24: кандидат перечитывания квоты перед ходом. `returnTo` — ступень, на которую тред должен
 * вернуться: её квота читается надёжно (свой срок, один повтор, `readForReturn`).
 */
export interface FreshenCandidate { stepId: string; unknown: boolean; returnTo?: boolean; modelId?: string | null }
/** 0.4.24: ступени возврата, квоту которых прочитать не удалось, с причиной. */
export interface FreshenResult { failed: { stepId: string; reason: string }[] }

function worktreeInfo(threadId: string, info: ThreadInfo | null, path?: string | null): Pick<ThreadInfo, 'gitWorktree'> {
  return { gitWorktree: info?.gitWorktree === true || [info?.workspacePath, path].some(value => value && threadFromWorkspace(value) === threadId) };
}

/** 0.6.19: машина и папка для `bb thread spawn` подтреда (`resolve` без просьбы). */
export interface SubthreadHome { hostId: string; machine: string; environment: string | null; stage: string; parentMachine: string }

export const GIT_WORKTREE_REASON ='git worktree треда работает только на опоре (на исполнителе нет общего .git)';
/** 0.6.8: отдельная папка треда (worktree, своё окружение) на машине моста не на опоре. */
export interface SeparateFolder { hostId: string; label: string }
export const separateFolderReason = (folder: SeparateFolder) => `отдельная папка треда (worktree) только на ${folder.label} — на других машинах её нет`;
export function worktreeGuard(base: HealthLookup, config: CascadeConfig, info: Pick<ThreadInfo, 'gitWorktree'> | null | undefined, folder: SeparateFolder | null = null): HealthLookup {
  if (folder) {
    const reason = separateFolderReason(folder);
    return (stepId, modelId) => {
      const step = config.steps.find(st => st.id === stepId);
      if (step && step.hostId !== folder.hostId) return { available: false, exhausted: false, unknown: false, resetsAt: null, reason };
      return base(stepId, modelId);
    };
  }
  const anchor = config.machines.find(m => m.anchor)?.hostId ?? null;
  if (!info?.gitWorktree || anchor === null) return base;
  return (stepId, modelId) => {
    const step = config.steps.find(st => st.id === stepId);
    if (step && step.hostId !== anchor) return { available: false, exhausted: false, unknown: false, resetsAt: null, reason: GIT_WORKTREE_REASON };
    return base(stepId, modelId);
  };
}

const RETRY_INPUT_TTL_MS = 60 * 60_000;
type RetryInput = { requestId: string; input: Record<string, unknown>[]; expiresAt: number };
type InputReceipt = { id: string; seq: number; steer: boolean; expiresAt: number };

/** Состояние треда в хранилище плагина: состояние движка + последний ход. */
export interface StoredThreadState {
  /**
   * Потолок подтреда для быстрой проверки автоповтора. На новом ходе вычисляется
   * по цепочкам самих предков.
   */
  ceiling?: Tier | null;
  /** Исходный ввод, которому каскад отказал до передачи в CLI. */
  refusedInput?: RetryInput | null;
  inputCursor?: InputCursor;
  /** Delivery metadata only, kept across a server reload while a write is in flight. */
  inputReceipts?: InputReceipt[];
  engine: ThreadCascadeState;
  profileId: string | null;
  lastRun: { stepId: string; hostId: string; providerId: string; modelId: string | null; at: number } | null;
  /** Ход на машине не-опоре ещё не вернул файлы (finishTurn не прошёл). */
  pendingFlushHostId: string | null;
  /**
   * 0.4.6 (Д12): строки конца хода (конфликт файла, файлы не вернулись на опору). Ход уже
   * закрыт, и лента их не показывала — они выходят первыми строками следующего хода.
   */
  carryNotes?: RouteNote[] | null;
  /**
   * 0.4.15: прошлый ход прервался обрывом связи посреди работы на чужой машине — его
   * незаконченная часть (и файл сессии) осталась там. Следующий ход на той же машине
   * продолжает её (копия ступени длиннее и не затирается, 0.4.12); на другой — строка в ленте.
   */
  interrupted?: { hostId: string; stepId: string; at: number; /** 0.4.16: папка хода там — для забора сессии. */ cwd?: string | null } | null;
  /** Рабочая папка треда на опоре (cwd моста, если мост на опоре); null — основная папка проекта. */
  workspace?: string | null;
  /**
   * Лимит, полученный в самом ходе (rate_limit_event rejected, «You've hit your
   * weekly limit»): stepId → до когда ступень исчерпана. Главнее тестовой квоты
   * и показаний монитора, пока не прошёл срок.
   */
  observed?: Record<string, { until: number; at: number; window?: string; estimated?: boolean }> | null;
  /** Модель недоступна на аккаунте ступени: `stepId|modelId` → до когда и почему. */
  modelBlocks?: Record<string, { until: number; reason: string; kind?: 'plan' | 'quota'; at?: number }> | null;
  /**
   * Согласие «на этот ход», которое должно пережить автоповтор того же хода
   * (смена провайдера внутри хода): ступень и срок; используется один раз.
   */
  carryConsent?: { stepId: string; until: number } | null;
  /** Ход, к которому относятся «Пропустить ступень» (skippedStepIds); у нового хода пропуски сброшены. */
  skipTurnKey?: string | null;
  /** Нативные сессии треда по провайдерам (переход Claude ↔ Codex). */
  native?: NativeSessions | null;
  /**
   * `adopt --native`: исходная сессия Claude, которую продолжает первый ход
   * треда. `done` — ход Claude с ней завершился успешно, копия больше не нужна.
   */
  seed?: { sessionId: string; sourceThreadId: string; done: boolean } | null;
  /** 0.3.4: задание Codex-подтреда проверено (или проверка пропущена) — больше не проверяется. */
  briefAccepted?: boolean;
  /** 0.3.4: Codex-подтред сейчас идёт на «Авто» (Codex недоступен) — строка в ленту только при переходе. */
  codexFallback?: boolean;
  /**
   * 0.3.5: правило потомков, унаследованное от предка (профиль = self + descendants).
   * Повтор после сбоя и схема берут его отсюда, без запроса предков.
   */
  inherited?: (DescendantsRule & { ownerThreadId: string }) | null;
  /** 0.3.5: подтреды, о запуске которых мимо каскада родитель уже предупреждён. */
  bypassNoted?: string[];
  /** 0.6.19: строка «<ступень> пропущен: папка только на …» уже показана в ленте треда. */
  folderNoted?: boolean;
  /**
   * 0.6.0: выбор владельца в карточке для неизвестного профиля треда: пока модель треда
   * равна `requested`, ход идёт по `profileId` без новой карточки. `fallback` — карточку
   * показать не удалось, профиль — запасной подбор (строка в ленте остаётся).
   */
  profileChoice?: { requested: string; profileId: string; fallback: boolean } | null;
  /** 0.6.0: о замене этого старого ID строка в ленте уже была (и модель треда переводилась). */
  legacyNoted?: string | null;
  /** 0.6.0: модель подтреда уже переведена на ID правила родителя (строка в ленте была). */
  ruleModel?: string | null;
}

export interface RouteDeps {
  loadConfig(): Promise<CascadeConfig>;
  accounts(): readonly DiscoveredAccount[];
  /** Лимиты, которые движок видит в этом треде (тестовый источник — внутри). */
  health(config: CascadeConfig, threadId: string): HealthLookup;
  /** Освежить лимиты ступеней перед ходом в пределах бюджета. Ошибки не бросает. */
  refreshLimits(config: CascadeConfig, steps: readonly Step[]): Promise<void>;
  /**
   * 0.4.17: один параллельный опрос в пределах общего бюджета перед повторным выбором.
   */
  freshenLimits?(config: CascadeConfig, steps: readonly FreshenCandidate[], force: boolean): Promise<void | FreshenResult>;
  /** Событие лимита из потока CLI → монитор лимитов. */
  observeLimit(config: CascadeConfig, step: Step, observation: LimitObservation): void;
  threadInfo(threadId: string): Promise<ThreadInfo | null>;
  load(threadId: string): Promise<StoredThreadState | undefined>;
  save(threadId: string, state: StoredThreadState): Promise<void>;
  /**
   * 0.6.0: перевести модель треда (штатно, `threads.update({ model })`, действует со
   * следующего хода): старый ID → новый, выбор в карточке. Ошибки не бросает.
   */
  setThreadModel?(threadId: string, model: string): Promise<void>;
  /** 0.6.0: модель треда в BB (`threads.defaultExecutionOptions`); null — неизвестна. */
  threadModel?(threadId: string): Promise<string | null>;
  sync: SyncPort | null;
  now(): number;
  warn?(message: string): void;
  /** Бюджет ответа provider-retry (его таймаут — 5 с). По умолчанию 1,5 с. */
  availabilityBudgetMs?: number;
  /** Пауза ожидания занятой рабочей папки (тесты подменяют). */
  sleep?(ms: number): Promise<void>;
  /** Сколько ждать, пока другой живой тред пишет рабочую папку. По умолчанию 10 мин. */
  busyWaitMs?: number;
  /** Сколько ждать места на занятой ступени (maxConcurrent, onBusy: wait). По умолчанию 30 мин. */
  stepBusyWaitMs?: number;
  /** 0.4.2: предел всей подготовки хода (повторы, мастер), мс. По умолчанию 5 мин; дольше — отказ с причиной. */
  prepDeadlineMs?: number;
  /** Повторы шага подготовки при сбое (обрыв SSH, ошибка Mutagen). По умолчанию 2, пауза 5 с. */
  prepRetries?: number;
  prepRetryPauseMs?: number;
  /**
   * 0.4.14: паузы повторов подготовки при обрыве связи с машиной ступени («Host is not
   * connected», ошибка вызова машины). По умолчанию UNREACHABLE_RETRY_PAUSES_MS.
   */
  unreachableRetryPausesMs?: readonly number[];
  /** 0.4.14: на связи ли машина сейчас (список машин BB). null — неизвестно (порта нет, сбой). */
  hostConnected?(hostId: string): Promise<boolean | null>;
  /** 0.4.15: отметки «машина без связи» переживают перезапуск плагина (kv). Нет порта — только память. */
  loadUnreachable?(): Promise<unknown>;
  saveUnreachable?(value: Record<string, { until: number; since: number; waitedMs: number }>): Promise<void>;
  /**
   * Ленивая настройка машины ступени при первом ходе (мастер без шагов, требующих
   * согласия). consent — текст разрешения, если без него не обойтись.
   */
  /** Пометить ячейку модели × машина недоступной (видно в таблице моделей). */
  blockModel?(hostId: string, modelId: string, reason: string, kind?: 'plan' | 'quota'): Promise<void>;
  ensureMachine?(hostId: string): Promise<{ ok: boolean; message: string; consent: string | null; /** 0.6.25: ключ на опоре есть, соединения нет */ unreachable?: boolean }>;
  /** Постоянные правила «навсегда» проекта (карточка подтверждения). Нет порта — правил нет. */
  projectConsents?(projectId: string): Promise<Consent[]>;
  saveProjectConsents?(projectId: string, consents: Consent[]): Promise<void>;
  /** События треда после seq (по возрастанию) — для сводки и дельты другой нативной сессии. */
  threadEvents?(threadId: string, afterSeq: number): Promise<ThreadEventRow[]>;
  inputEvents?(threadId: string, afterSeq: number | null, throughRequestId: string, legacyRequestId?: string): Promise<ThreadEventRow[]>;
  /** Имя машины BB (для машины, которой уже нет в настройках каскада). */
  hostName?(hostId: string): string | null;
  /** Название треда для строк ленты («Жду: папку держит тред <название> на Mac»). */
  threadTitle?(threadId: string): Promise<string | null>;
  /** Посев `adopt --native` для нового треда (одноразовый ключ в метаданных треда → хранилище плагина). */
  adoptSeed?(threadId: string): Promise<{ sourceSessionId: string; sourceThreadId: string } | null>;
  /**
   * 0.3.7: профиль треда из выбора модели BB (deriveProviderOptions → ctx.model). Нужен,
   * когда CLI запускается без `--model` (app-server Codex на открытии сессии): иначе
   * свежий тред на `pin:<Codex>` шёл по «Авто» и сессия не открывалась.
   */
  profileHint?(threadId: string): string | null;
  /** 0.3.7: настроек ещё нет (переустановка) — профиль ждёт их появления, а не отказывает. */
  configSeeded?(): Promise<boolean>;
  /** Сколько ждать появления настроек с профилем хода, мс. По умолчанию 30 с. */
  settingsWaitMs?: number;
  /** 0.3.6: строка журнала с замером шагов маршрута до подготовки («ход thr: config 0,01 с …»). */
  trace?(line: string): void;
  /**
   * 0.3.4: строки для ленты другого треда (родителя подтреда) — показываются
   * в его следующем ходе. Нет портов — очередь в памяти сервера.
   */
  pushThreadNote?(threadId: string, message: string): Promise<void>;
  takeThreadNotes?(threadId: string): Promise<string[]>;
}

/** Что сделать владельцу, если ход не начался (рядом со строкой отказа). */
export const REFUSAL_ACTIONS = 'Что сделать: повторите ход · пропустить ступень — выключите её в настройках «Каскада» · Настроить: Настройки → Плагины → «Каскад подписок» → «Настроить» или bb subscriptions-cascade setup';

/**
 * Окружение CLI ступени: профиль треда (`auto`, `pin:…`) и ступень. Подтред,
 * запущенный из такого треда, берёт профиль отсюда (`bb thread spawn … --provider
 * subscriptions-cascade --model "$BB_CASCADE_PROFILE"`).
 */
export function cascadeEnv(profileId: string, stepId: string): Record<string, string> {
  return { BB_CASCADE_PROFILE: profileId, BB_CASCADE_STEP: stepId };
}

/** Как каскад понял модель треда: см. recoverProfile. */
export type RecoveredKind = 'known' | 'legacy' | 'model' | 'unknown';

/**
 * 0.3.9: профиль хода не найден в настройках (BB подставил в модель треда ID модели CLI,
 * пока список моделей каскада был недоступен, или профиль удалён). Подбор вместо отказа:
 * 0) 0.6.0: старый ID (до 0.5.0) — новый профиль по таблице владельца (`legacy`);
 * 1) ID совпадает со строкой таблицы моделей (ключ, имя или ID модели на машине) —
 *    «только эта модель» (`m:<ключ>`) на любой ступени её провайдера (`model`);
 * 2) `unknown` (0.6.0: ход спрашивает владельца карточкой, см. nearestProfiles) — запасной
 *    подбор, если карточку показать нельзя: сохранённый профиль треда, если он
 *    разрешается, иначе профиль по умолчанию (первый видимый).
 * Строка в ленте объясняет подмену. null-подмены нет — профиль разрешается как есть.
 */
export function recoverProfile(config: CascadeConfig, accounts: readonly DiscoveredAccount[], requested: string, storedProfileId: string | null):
  { profileId: string; note: string | null; kind: RecoveredKind } {
  const legacy = legacyTarget(requested);
  if (legacy && !config.profiles.some(p => p.id === requested)) {
    const target = config.profiles.find(p => p.id === legacy && p.enabled);
    if (target) return { profileId: target.id, note: legacyReplacedLine(requested, target.name), kind: 'legacy' };
  }
  if (!unknownProfile(config, requested)) return { profileId: requested, note: null, kind: 'known' };
  const want = requested.trim().toLowerCase();
  const rows = config.models.filter(r => r.enabled && (
    r.key.toLowerCase() === want || r.displayName.toLowerCase() === want
    || Object.values(r.cells).some(c => c.modelId?.toLowerCase() === want)
    || config.machines.some(m => effectiveModelId(r, m.hostId, accounts.find(a => a.hostId === m.hostId && a.providerId === r.providerId))?.toLowerCase() === want)));
  if (rows.length === 1) {
    const row = rows[0]!;
    return { profileId: `${MODEL_ID_PREFIX}${row.key}`, note: `Модель треда «${requested}» — не профиль каскада: ход «только ${row.displayName}» на ступенях ${row.providerId === 'codex' ? 'Codex' : row.providerId === 'claude-code' ? 'Claude' : row.providerId}. Выберите профиль каскада в списке моделей.`, kind: 'model' };
  }
  if (storedProfileId && storedProfileId !== requested && !unknownProfile(config, storedProfileId)) {
    // 0.6.0: сохранённый старый ID — его замена из таблицы владельца.
    const kept = !config.profiles.some(p => p.id === storedProfileId) ? legacyTarget(storedProfileId) ?? storedProfileId : storedProfileId;
    return { profileId: kept, note: `Профиль «${requested}» не найден — ход по прежнему профилю треда «${profileName(config, kept)}».`, kind: 'unknown' };
  }
  // 0.5.0: неизвестная модель — профиль по умолчанию (первый видимый, №1), а не прежнее «Авто».
  const fallback = config.profiles.find(p => p.enabled && !p.hidden)?.id ?? config.profiles.find(p => p.enabled)?.id ?? null;
  if (!fallback) return { profileId: requested, note: null, kind: 'unknown' };
  return { profileId: fallback, note: `Профиль «${requested}» не найден — ход по «${config.profiles.find(p => p.id === fallback)?.name ?? fallback}». Выберите профиль каскада в списке моделей.`, kind: 'unknown' };
}

/** 0.6.0: карточка выбора профиля для неизвестного ID; null — выбирать не из чего. */
export function choosePrompt(config: CascadeConfig, requested: string): ChoosePrompt | null {
  const candidates = nearestProfiles(config, requested, 3).map(p => ({ id: p.id, name: p.name.slice(0, 160) }));
  if (!candidates.length) return null;
  const cut = /^pin:[^:]*:[^:]*:$|:$|\.sub-?$|-$/u.test(requested) ? ' (ID обрезан)' : '';
  return {
    requested: requested.slice(0, 200),
    title: 'Профиль треда не найден',
    message: `Модель треда «${requested.slice(0, 120)}»${cut} — не профиль каскада. Выберите профиль: ход пойдёт по нему, модель треда переведётся.`.slice(0, 400),
    candidates,
  };
}

/** 0.6.0: строка ленты подтреда, который идёт по правилу родителя. */
export function ruleFollowLine(config: CascadeConfig, ruleProfileId: string): string {
  const chain = parseChainSubprofileId(ruleProfileId);
  const label = chain ? chainLabel(chain, 'sub') : isSubthreadCodexId(ruleProfileId) ? 'Codex' : profileName(config, ruleProfileId);
  return `Подтред идёт по правилу родителя: (${label})`;
}

/** 0.6.0: строка ленты о замене старого ID профиля. */
export function legacyReplacedLine(from: string, toName: string): string {
  return `Профиль «${from}» заменён на «${toName}»`;
}

/**
 * 0.6.0: 2–3 профиля, ближайших к неизвестному или обрезанному ID — для карточки выбора.
 * Близость: общие звенья ранга (из `ch-…`, `chain:…`, провайдера в `pin:…`, слов fable/opus/
 * neon/codex/claude/gpt), затем порядок профилей в выборе модели (№1 — по умолчанию).
 */
export function nearestProfiles(config: CascadeConfig, requested: string, limit = 3): Profile[] {
  const visible = config.profiles.filter(p => p.enabled && !p.hidden);
  const text = requested.toLowerCase();
  const wanted = new Set<Tier>();
  for (const tier of TIERS) if (text.includes(tier)) wanted.add(tier);
  if (/claude/u.test(text) && !wanted.has('fable')) wanted.add('opus');
  if (/gpt|openai/u.test(text)) wanted.add('codex');
  if (/gemini|antigravity|acp/u.test(text)) wanted.add('neon');
  const [own, sub] = text.split('.sub-');
  const ownTiers = new Set((own ?? '').replace(/^ch-|^chain:/u, '').split('-').filter(isTier));
  const subTiers = new Set((sub ?? '').split('-').filter(isTier));
  const score = (p: Profile): number => {
    const chain = (p.chain ?? []) as Tier[];
    const descendants = (p.descendantsChain ?? p.chain ?? []) as Tier[];
    let n = 0;
    for (const t of chain) { if (ownTiers.has(t)) n += 3; else if (wanted.has(t)) n += 1; }
    if (ownTiers.size && chain.length === ownTiers.size && chain.every(t => ownTiers.has(t))) n += 4;
    for (const t of descendants) if (subTiers.has(t)) n += 2;
    if (subTiers.size && descendants.length === subTiers.size && descendants.every(t => subTiers.has(t))) n += 3;
    return n;
  };
  return visible.map((p, i) => ({ p, i, s: score(p) })).sort((a, b) => b.s - a.s || a.i - b.i).slice(0, Math.max(1, limit)).map(x => x.p);
}

/**
 * 0.4.0: отказ модели (402 и родственные). `quota` — «лимит тарифа/пакета исчерпан», «limit
 * reached/exceeded»: исчерпание с перепроверкой. `plan` — «только в тарифе …», «requires
 * usage credits», нет доступа к модели: модель недоступна на этой ступени.
 */
export function modelRefusalKind(text: string): 'plan' | 'quota' {
  return /лимит[^.]{0,40}исчерпан|исчерпан[^.]{0,20}лимит|(?:usage|rate|plan|quota)\s*limit[^.]{0,20}(?:reached|exhausted|exceeded)|quota (?:exceeded|exhausted)|limit (?:reached|exceeded)/iu.test(text) ? 'quota' : 'plan';
}

/** Профиль хода не разрешается в настройках (нет такого профиля и это не `pin:`/`m:`/синтетика). */
function unknownProfile(config: CascadeConfig, id: string): boolean {
  const p = resolveProfile(config, id);
  return 'kind' in p && p.kind === 'unavailable' && p.reason === 'unknown-profile';
}

/** 0.3.5: строка ленты родителя о подтреде, запущенном штатным провайдером. */
export function bypassLine(title: string): string {
  return `Подтред «${title.slice(0, 80)}» запущен мимо каскада: лимиты не переключаются`;
}

/**
 * 0.4.1: строка «где я выполняюсь» для хода на чужой машине. Только факты и правило выбора
 * цели: «эта машина» — машина треда, другую владелец называет сам. Текст зависит лишь от
 * пары машин — стабилен от хода к ходу.
 */
export function whereLine(execLabel: string, homeLabel: string): string {
  return [
    `[Каскад: этот ход выполняется на ${execLabel} — машине ступени каскада, а не машине треда (${homeLabel}). Опора, режим и исключения — в ${SYNC_NOTE}.`,
    `Задачи про саму машину — деплой, установка и настройка (nginx, https/certbot, docker compose, systemd, cron, пакеты), очистка диска, перезапуск сервисов, порты, firewall, логи — выполняй на машине, о которой речь: «эта машина» значит ${homeLabel}, другую владелец называет сам; например nginx и https для сайта ставь на машине, где сайт работает.`,
    `Команды там: \`bb terminal run --machine <id или имя> -- …\` (имена — в BB_CASCADE_MACHINES).]`,
  ].join('\n');
}

/**
 * 0.6.16: вторая строка «где я выполняюсь» — отдельным полем `whereNoteMore`. В 0.6.15 она была в
 * `whereNote`, строка выросла до 871 символа, а запускатели, начатые до обновления, держат схему с
 * пределом 600 — каждый их ход получал отказ (код 75). Старые запускатели новое поле не видят.
 */
export function whereMoreLine(execLabel: string, homeLabel: string): string {
  // 0.6.15: живой случай 07.12.2026 — пароль для nginx на Tru через --write-env /etc/… ушёл на iTAB BI (EACCES).
  return `\`bb secret request --write-env\` и \`bb connect expose\` всегда действуют на ${homeLabel} (машине треда), не здесь: файл секрета пишется там, открывается порт там. Секрет или порт нужен на ${execLabel} — запусти подтред на ней (\`bb thread spawn --machine <id> --environment <папка проекта там>\`) и делай это в нём.`;
}

/** 0.6.17: имена файлов-вложений во вводе BB (картинки `localImage`, «[Attached file: …]») из папки Attachments или без папки. */
export function steerAttachmentNames(input: readonly Record<string, unknown>[]): string[] {
  const names = new Set<string>();
  const take = (path: string) => {
    const parts = path.split(/[\\/]/u);
    const name = parts[parts.length - 1] ?? '';
    if (parts.length === 1 || parts[parts.length - 2] === 'Attachments') {
      const ok = attachmentFileName(name);
      if (ok) names.add(ok);
    }
  };
  for (const item of input) {
    if (item.type === 'localImage' && typeof item.path === 'string') take(item.path);
    if (item.type === 'text' && typeof item.text === 'string') {
      for (const m of item.text.matchAll(/^\[Attached file(?: |: )([^\]\n]+)\]/gmu)) take(m[1]!.trim());
    }
  }
  return [...names];
}

const attachmentFileName = (value: string): string | null =>
  /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,200}$/u.test(value) && !value.includes('..') ? value : null;

/**
 * 0.6.17: третья строка «где я выполняюсь» — папка проекта на машине ступени. Живой случай
 * (проверка перед выпуском 0.6.17): Claude на UA записал новый файл по пути Tru
 * `/srv/projects/<проект>/…` — каталог создался на диске UA мимо копии проекта, файл до треда не
 * дошёл. Пути машины треда на ступени не существуют; файлы проекта — в её папку.
 */
export function whereFolderLine(execLabel: string, stageFolder: string, homeFolders: readonly string[]): string {
  const other = [...new Set(homeFolders)].filter(folder => folder !== stageFolder).slice(0, 3);
  const not = other.length ? ` Пути ${other.map(f => `\`${f}\``).join(', ')} — с машины треда, здесь их нет: не создавай их, а переводи в эту папку.` : '';
  return `Папка проекта на ${execLabel}: \`${stageFolder}\` — новые и изменённые файлы проекта пиши в неё (относительные пути — от неё).${not}`;
}

/**
 * 0.4.1: окружение CLI о машинах: дом треда, машина ступени и список машин каскада
 * (`BB_CASCADE_MACHINES` — «Имя=hostId;…», для `bb terminal run --machine`).
 */
export function machinesEnv(config: CascadeConfig, homeHostId: string, execHostId: string, label: (hostId: string) => string): Record<string, string> {
  const list = config.machines.map(m => `${m.label.replace(/[=;]/gu, ' ')}=${m.hostId}`);
  return { BB_CASCADE_HOME_HOST: homeHostId, BB_CASCADE_HOME_LABEL: label(homeHostId), BB_CASCADE_EXEC_HOST: execHostId, BB_CASCADE_MACHINES: list.join(';') };
}

/** Дописать строку в конец сообщения пользователя stream-json (`{"type":"user"}`); не JSON — как есть. */
export function appendToUserLine(line: string, note: string): string {
  let message: Record<string, unknown>;
  try { message = JSON.parse(line) as Record<string, unknown>; } catch { return line; }
  const inner = message.message as { content?: unknown } | undefined;
  if (message.type !== 'user' || !inner) return line;
  const content = inner.content;
  const next = typeof content === 'string' ? `${content}\n\n${note}` : Array.isArray(content) ? [...content, { type: 'text', text: note }] : content;
  return JSON.stringify({ ...message, message: { ...inner, content: next } });
}

/** 0.4.4: окружение о правиле подтредов: профиль потомков и требование задания из 4 частей. */
export function descendantsEnv(profileId: string): Record<string, string> {
  return { BB_CASCADE_DESCENDANTS: profileId, ...(isSubthreadCodexId(profileId) ? { BB_CASCADE_BRIEF: '/goal + Контекст + Как делать + Критерии приёмки' } : {}) };
}

/**
 * 0.6.28: тред открыт на машине, которой нет в списке каскада. Её папку проекта каскад не
 * синхронизирует: ход молча шёл бы в папке опоры, а ссылки вели бы на пути машины треда.
 * null — машина в списке (в том числе выключенная), неизвестна или опора не выбрана.
 */
export function foreignMachineRefusal(config: CascadeConfig, bridgeHostId: string | null | undefined): string | null {
  const anchor = anchorHostId(config);
  if (!anchor || !bridgeHostId || config.machines.some(m => m.hostId === bridgeHostId)) return null;
  const where = machineLabel(config, anchor);
  return refusalText('машина треда', `этой машины нет в каскаде — её файлы ход не увидит. Что сделать: создайте тред на ${where} или выберите здесь обычный Claude или Codex.`);
}

/** «Ход не запущен: Каскад подписок → <источник>: <причина>». */
export function refusalText(source: string, reason: string): string {
  return `Ход не запущен: Каскад подписок → ${source}: ${reason}`;
}

/**
 * 0.6.8: тред в отдельной папке (worktree) на машине моста, а в профиле нет ступени на этой машине.
 * `projectPath` — папка проекта на этой машине из источника BB; нет — подсказка добавить источник.
 */
/**
 * 0.6.19: ход ушёл ниже, потому что отдельная папка треда есть только на одной машине.
 * Строка ленты (один раз на тред) с готовой подсказкой запуска на машине пропущенной ступени.
 */
export function separateFolderSkipLine(folder: SeparateFolder, skipped: { provider?: string | null; machine: string }, subthread: boolean, projectPath: string | null): string {
  const name = skipped.provider ?? 'ступень';
  const q = (s: string) => (/\s/u.test(s) ? `"${s}"` : s);
  return `${name} · ${skipped.machine} пропущен: папка ${subthread ? 'подтреда' : 'треда'} только на ${folder.label}; ` +
    `чтобы шёл ${name} — запускай с \`--machine ${q(skipped.machine)} --environment ${projectPath ? q(projectPath) : '<папка проекта там>'}\``;
}

export function separateFolderRefusal(folder: SeparateFolder, stage: string, projectPath: string | null): string {
  const where = projectPath
    ? `Создайте тред в общей папке проекта: bb thread spawn … --environment ${projectPath}`
    : `У проекта нет папки на ${folder.label}: добавьте её источником проекта (bb project source add) и создайте тред с --environment <эта папка>`;
  return `Каскад подписок: тред работает в отдельной папке (worktree) на ${folder.label} — ступень ${stage} её не видит. ${where}, или выберите ступень на ${folder.label}.`;
}

/** Ошибка прежнего экземпляра плагина после переустановки. */
export { RETIRED };

/** 0.4.14: паузы повторов при обрыве связи с машиной ступени — ≈1,5 мин на возврат машины. */
export const UNREACHABLE_RETRY_PAUSES_MS: readonly number[] = [10_000, 30_000, 60_000];
/** 0.4.14: сколько машина, не вернувшаяся за повторы, не участвует в выборе ступени. */
export const UNREACHABLE_HOLD_MS = 5 * 60_000;
/** Сбой подготовки — это обрыв связи с машиной (а не ошибка настройки или файлов). */
const CONNECTIVITY = /host is not connected|not connected|is offline|ошибка вызова машины|не на связи|session is not running|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up/iu;
export function isConnectivityFailure(outcome: SyncOutcome): boolean {
  return !outcome.ok && outcome.reason === 'error' && CONNECTIVITY.test(outcome.message);
}
/** «1 мин 40 с», «45 с». */
export function waitedText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)} мин${s % 60 ? ` ${s % 60} с` : ''}` : `${s} с`;
}

/** Машины без связи (0.4.14): hostId → до когда не участвуют в выборе и с какого момента. */
export type UnreachableHosts = Map<string, { until: number; since: number; waitedMs: number }>;

/**
 * 0.4.15: ход идёт не на ту машину, где прервался прошлый, — его незаконченная часть
 * осталась там. На той же машине строки нет: копия сессии там длиннее и продолжается.
 */
export function interruptedNote(config: CascadeConfig, interrupted: StoredThreadState['interrupted'], hostId: string, now: number): string | null {
  if (!interrupted || interrupted.hostId === hostId || now - interrupted.at > INTERRUPTED_KEEP_MS) return null;
  const where = machineLabel(config, interrupted.hostId);
  return `Прошлый ход прервался на ${where} (обрыв связи) — его незаконченная часть осталась на ${where} и сюда не перенесена. Ход продолжается с последнего сохранённого места; если просьба потерялась, повторите её.`;
}

/**
 * 0.4.15: отметки из хранилища — терпимо: не объект, битые записи и истёкшие отметки
 * пропускаются; срок не дольше UNREACHABLE_HOLD_MS от «сейчас» (часы сервера могли уйти).
 */
export function parseUnreachable(raw: unknown, now: number): UnreachableHosts {
  const hosts: UnreachableHosts = new Map();
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return hosts;
  for (const [hostId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!hostId || value === null || typeof value !== 'object') continue;
    const v = value as Record<string, unknown>;
    const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
    const until = num(v.until);
    if (until === null || until <= now) continue;
    hosts.set(hostId, { until: Math.min(until, now + UNREACHABLE_HOLD_MS), since: num(v.since) ?? now, waitedMs: Math.max(0, num(v.waitedMs) ?? 0) });
  }
  return hosts;
}

/** Действующие отметки для записи в хранилище. */
export function unreachableSnapshot(hosts: UnreachableHosts, now: number): Record<string, { until: number; since: number; waitedMs: number }> {
  return Object.fromEntries([...hosts].filter(([, m]) => m.until > now));
}

/** 0.4.15: сколько помнить прерванный ход, чтобы сказать о нём при переходе на другую машину. */
export const INTERRUPTED_KEEP_MS = 60 * 60_000;

/** Ступени машины без связи — недоступны (не исчерпаны) до конца отметки. */
export function withUnreachable(base: HealthLookup, config: CascadeConfig, hosts: UnreachableHosts, now: number): HealthLookup {
  if (hosts.size === 0) return base;
  return (stepId, modelId) => {
    const hostId = config.steps.find(st => st.id === stepId)?.hostId;
    const mark = hostId ? hosts.get(hostId) : undefined;
    if (mark && now < mark.until) {
      const until = new Date(mark.until).toISOString().slice(11, 16);
      return { available: false, exhausted: false, unknown: false, resetsAt: null, reason: `нет связи с машиной (ждал ${waitedText(mark.waitedMs)}; снова пробую после ${until} UTC)` };
    }
    return base(stepId, modelId);
  };
}

/** Сбои подготовки, после которых ступень пропускается и берётся следующая (конфликт файлов — нет). */
const FALLBACK_REASONS = new Set(['error', 'not-configured', 'unsupported', 'sync-off']);

export const PROVIDER_ID_LOCAL = 'subscriptions-cascade';

/**
 * Имена машин, которых уже нет в настройках (убраны из каскада): каскад помнит их
 * по ходам (`sync:machine:*`). Без этого в ленте вместо «Mac» стоял ID хоста (0.3.3).
 */
const retiredLabels = new Map<string, string>();
export function rememberMachineLabels(machines: readonly { hostId: string; label: string }[]): void {
  for (const m of machines) if (m.hostId && m.label) retiredLabels.set(m.hostId, m.label);
}

function machineLabel(config: CascadeConfig, hostId: string): string {
  return config.machines.find(m => m.hostId === hostId)?.label ?? retiredLabels.get(hostId) ?? 'машина вне каскада';
}

function providerLabel(providerId: string): string {
  return providerId === 'claude-code' ? 'Claude' : providerId === 'codex' ? 'Codex' : providerId === NEON_PROVIDER_ID ? 'Antigravity' : providerId;
}

/** Штатный мост, который ведёт ход ступени: Claude Code, Codex или ACP (ступень Neon, 0.5.0). */
export function bridgeProviderOf(providerId: string): NativeProvider | null {
  return providerId === 'codex' || providerId === 'claude-code' ? providerId : providerId.startsWith('acp-') ? 'acp' : null;
}

export function stageLabel(config: CascadeConfig, target: { stepId: string; hostId: string; providerId: string; modelId: string | null }): StageLabel {
  const step = config.steps.find(s => s.id === target.stepId);
  const model = target.modelId ? config.models.find(r => r.providerId === target.providerId && Object.values(r.cells).some(c => c.modelId === target.modelId))?.displayName ?? target.modelId : undefined;
  return {
    machine: machineLabel(config, target.hostId).slice(0, 80),
    provider: providerLabel(target.providerId),
    ...(step?.label ? { account: step.label.slice(0, 80) } : {}),
    ...(model ? { model: model.slice(0, 80) } : {}),
  };
}

function timelinePlan(input: SelectInput, attempts: RouteAttempt[]): TurnPlan {
  const profile = resolveProfile(input.config, input.requestedModel);
  const steps = 'kind' in profile ? [] : profileSteps(input.config, profile);
  const positions = new Map(steps.map(({ step }, position) => [step.id, position]));
  const modelKey = 'kind' in profile ? null : profile.modelKey;
  const models = new Map(input.config.models.map(row => [row.key, row.displayName.slice(0, 80)]));
  const name = 'kind' in profile ? 'Каскад' : (profile.name === profile.id && modelKey ? models.get(modelKey) ?? 'Каскад' : profile.name);
  return {
    profile: name.slice(0, 120),
    attempts: attempts.map(attempt => {
      const stage = stageLabel(input.config, attempt);
      return {
        position: positions.get(attempt.stepId) ?? positions.size,
        stage: stage.model && attempt.rowKey ? { ...stage, model: models.get(attempt.rowKey) ?? stage.model } : stage,
        status: attempt.status,
        differentModel: Boolean(modelKey && attempt.rowKey && attempt.rowKey !== modelKey),
        ...(attempt.reason ? { reason: attempt.reason } : {}),
        ...(attempt.window ? { window: attempt.window.slice(0, 60) } : {}),
        ...(attempt.resetsAt !== undefined ? { resetsAt: attempt.resetsAt } : {}),
      };
    }),
  };
}

/** 0.4.14: «iTAB BI · Claude (vclaude)» — ступень для строки пропусков. */
function stepTitle(config: CascadeConfig, stepId: string): string {
  const st = config.steps.find(x => x.id === stepId);
  if (!st) return stepId;
  return `${machineLabel(config, st.hostId)} · ${providerLabel(st.providerId)}${st.label ? ` (${st.label})` : ''}`.slice(0, 80);
}

function anchorHostId(config: CascadeConfig): string | null {
  return config.machines.find(m => m.anchor)?.hostId ?? null;
}

function freshState(threadId: string, info: ThreadInfo | null): StoredThreadState {
  return {
    engine: {
      threadId, projectId: info?.projectId ?? '', turnId: '', isSubthread: Boolean(info?.parentThreadId),
      homeHostId: info?.hostId ?? null, currentStepId: null, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [],
    },
    profileId: null, lastRun: null, pendingFlushHostId: null,
  };
}

function addAttachmentNotes(notes: RouteNote[], report: AttachmentCopyReport | null | undefined, stage: StageLabel, stepId: string, plan?: TurnPlan) {
  if (!report) return;
  if (report.warning) notes.push({ kind: 'notice', message: report.warning.slice(0, 300) });
  // 0.4.16: исходный путь хранилища на исполнителе недосягаем — вложения в его хранилище треда.
  if (report.relocated && report.relocatedFirst) notes.push({ kind: 'notice', message: `Вложения переложены в ${report.relocated.to} на ${stage.machine}: исходный путь там недоступен, ссылки во вводе агента переписаны`.slice(0, 300) });
  if (report.files === 0 || (report.ms < 1_000 && report.bytes < 1024 * 1024)) return;
  const unit = report.bytes >= 1024 ** 3 ? 'ГиБ' : report.bytes >= 1024 ** 2 ? 'МиБ' : 'КиБ';
  const divisor = unit === 'ГиБ' ? 1024 ** 3 : unit === 'МиБ' ? 1024 ** 2 : 1024;
  const volume = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 1 }).format(report.bytes / divisor);
  notes.push({ kind: 'attachments', stage, stepId, plan, label: `Вложения · ${volume} ${unit}`, ms: Math.round(report.ms) });
}

function syncNotes(config: CascadeConfig, outcome: SyncOutcome): RouteNote[] {
  const notes: RouteNote[] = [];
  for (const t of outcome.timings) {
    if (t.step !== 'flush' && t.step !== 'align') continue;
    const detail = [timingSplit(t), t.detail].filter(Boolean).join(' · ');
    notes.push({ kind: 'sync', from: machineLabel(config, t.from ?? t.hostId), to: machineLabel(config, t.to ?? t.hostId), ms: Math.round(t.seconds * 1000), ok: t.ok, ...(detail ? { detail: detail.slice(0, 300) } : {}) });
  }
  // Уведомления синхронизации (карантин, пропущенное при сканировании, режим
  // symlink) — каждое отдельной строкой: ход не блокируют, но в подробностях
  // успешного flush лента их не показывает (S8: «Отложено файлов» терялось).
  for (const notice of outcome.notices.filter(Boolean)) {
    notes.push({ kind: 'notice', message: `Синхронизация: ${notice}`.slice(0, 300) });
  }
  return notes;
}

const REFUSE_TEXT: Record<string, string> = {
  'no-steps': 'В профиле нет доступных ступеней (машины выключены или модель не сопоставлена).',
  'profile-disabled': 'Профиль каскада выключен в настройках.',
  'unknown-profile': 'Профиль каскада не найден — выберите модель «Каскада» заново.',
  'unknown-model': 'Модель не найдена в таблице ассоциаций каскада.',
};

const utcTime = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`;

/** Причина в карточке подтверждения: коротко, без точки. */
function confirmReason(decision: Extract<Decision, { kind: 'confirm' }>, from: StageLabel | null): string {
  if (decision.continuing) return 'разовое согласие на прошлый ход закончилось';
  if (from && decision.triggerResetAt !== null) return `лимит ${from.machine} исчерпан до ${utcTime(decision.triggerResetAt)}`;
  if (from) return `${from.machine} сейчас недоступна`;
  return 'ступень спрашивает подтверждение при входе';
}

/** Ступень без известного сброса после исчерпания в ходе считается исчерпанной столько. */
export const OBSERVED_UNKNOWN_RESET_MS = 60 * 60_000;

/** Лимиты треда с учётом исчерпаний, полученных в его ходах. */
export function withObserved(base: HealthLookup, observed: StoredThreadState['observed'], now: number, modelBlocks: StoredThreadState['modelBlocks'] = null): HealthLookup {
  if (!observed && !modelBlocks) return base;
  return (stepId, modelId) => {
    const blocked = modelBlocks?.[`${stepId}|${modelId}`];
    if (blocked && now < blocked.until) {
      // 0.4.0: «лимит тарифа исчерпан» — исчерпание модели на ступени со сроком перепроверки;
      // «только в тарифе …» — модель недоступна на этой ступени.
      if (blocked.kind === 'quota') {
        // 0.4.2: пакет шлюза пополнили — показание кабинета после блока с остатком > 0 снимает его.
        const fresh = base(stepId, modelId);
        if (fresh.packageOkAt != null && blocked.at != null && fresh.packageOkAt > blocked.at) return fresh;
        return { available: true, exhausted: true, unknown: false, resetsAt: blocked.until, reason: `лимит модели на ступени исчерпан: ${blocked.reason}` };
      }
      return { available: false, exhausted: false, unknown: false, resetsAt: null, reason: `недоступна на этой ступени: ${blocked.reason}` };
    }
    const mark = observed?.[stepId];
    if (mark && now < mark.until) return { available: true, exhausted: true, unknown: false, resetsAt: mark.until, reason: 'исчерпан в ходе', window: mark.window, resetEstimated: mark.estimated };
    return base(stepId, modelId);
  };
}

/** Новые отметки исчерпания из событий лимита хода; устаревшие убираются. */
export function mergeObserved(prev: StoredThreadState['observed'], stepId: string, limits: readonly LimitObservation[], now: number): StoredThreadState['observed'] {
  const out: NonNullable<StoredThreadState['observed']> = {};
  for (const [id, mark] of Object.entries(prev ?? {})) if (now < mark.until) out[id] = mark;
  const rejected = limits.filter(l => l.status === 'rejected');
  if (rejected.length > 0) {
    const resets = rejected.map(l => l.resetsAt).filter((t): t is number => t !== null && t > now);
    const windowNames: Record<string, string> = { five_hour: '5 ч', seven_day: '7 дней', fiveHour: '5 ч', weekly: '7 дней' };
    const windows = [...new Set(rejected.flatMap(l => l.windowType && windowNames[l.windowType] ? [windowNames[l.windowType]!] : []))];
    out[stepId] = { until: resets.length ? Math.max(...resets) : now + OBSERVED_UNKNOWN_RESET_MS, at: now,
      ...(windows.length ? { window: windows.join(', ') } : {}), ...(!resets.length ? { estimated: true } : {}) };
  } else if (limits.some(l => l.status === 'allowed' || l.status === 'allowed_warning')) {
    delete out[stepId]; // ступень снова отвечает — отметка снята
  }
  return Object.keys(out).length ? out : null;
}

export interface RouteService {
  routeTurn(input: RouteTurnInput): Promise<RouteTurnOutput>;
  finishTurn(input: FinishTurnInput): Promise<{ notes: RouteNote[] }>;
  /** Ответ карточки подтверждения: согласие со сроком, пропуск ступени, ожидание, отмена. */
  answerConfirmation(input: AnswerConfirmationInput): Promise<AnswerConfirmationOutput>;
  /** 0.6.0: ответ карточки выбора профиля (неизвестный ID модели треда). */
  chooseProfile(input: { threadId: string; requested: string; profileId: string | null }): Promise<{ ok: boolean; notes: RouteNote[] }>;
  /** Провайдер следующего хода без побочных эффектов (мост выбирает штатный мост). */
  peekProvider(input: { threadId: string; projectId?: string | null; requestedModel?: string | null }): Promise<{ providerId: NativeProvider | null; modelId: string | null; stage: StageLabel | null; acp?: AcpRoute | null }>;
  /** Сводка или дельта для другой нативной сессии треда. */
  handoffBrief(input: HandoffBriefInput): Promise<{ text: string; throughSeq: number }>;
  stageTurnInput(input: StageTurnInput): Promise<ReplayTurnInput | null>;
  confirmTurnInput(threadId: string, receipt: string): Promise<{ ok: boolean }>;
  /** 0.6.12: кусок картинки с машины ступени треда для «Viewed image» на машине треда. */
  stageImageChunk(input: { threadId: string; hostId: string; path: string; offset: number }): Promise<{ size: number | null; data: string | null }>;
  /** 0.7.0: поштучная доставка навыков и бандлов на машину ступени. */
  stageSkillHas(input: { threadId: string; hostId: string; hashes: readonly string[]; names?: readonly string[]; treeHashes?: Readonly<Record<string, string>> }): Promise<{ present: string[]; cacheRoot: string; seededFromBb?: number }>;
  stageSkillPut(input: { threadId: string; hostId: string; hash: string; uploadId: string; offset: number; total: number; data: string }): Promise<{ done: boolean; bytes: number }>;
  stageSkillAssemble(input: { threadId: string; hostId: string; rootHash: string; layout: 'plugin' | 'flat'; entries: ReadonlyArray<{ name: string; hash: string }>; meta?: ReadonlyArray<{ path: string; data: string }> }): Promise<{ rootPath: string }>;
  stageBundleFile(input: { threadId: string; hostId: string; hash: string; name: string; data: string }): Promise<{ path: string }>;
  stageInstructionHashes(input: { threadId: string; hostId: string }): Promise<{ claude: string | null; codex: string | null; gemini: Record<string, string> }>;
  catalogSources(input: { threadId: string }): Promise<{ ok: boolean; sources: Array<{ id: string; server: string; host?: string; status: string; disabled?: boolean }> }>;
  rememberRefusedInput(threadId: string): Promise<{ ok: boolean }>;
  /** Нативные сессии треда: чтение (sessions = null) и запись. */
  nativeSessions(threadId: string, sessions: NativeSessions | null): Promise<{ sessions: NativeSessions | null }>;
  threadStatus(threadId: string): Promise<ThreadStatus>;
  /** Идущая подготовка хода треда для строки ленты; null — не готовится. */
  turnProgress(threadId: string): PrepNote | null;
  /** Синхронизация хода на закреплённой машине (app-server Codex). */
  syncTurn(input: { threadId: string; stepId: string; hostId: string; phase: 'prepare' | 'finish' }): Promise<SyncTurnResult>;
  /** Модель недоступна на аккаунте ступени («requires usage credits»). */
  turnModelUnavailable(input: { threadId: string; stepId: string; modelId: string | null; reason: string }): Promise<{ ok: boolean }>;
  /** Лимит, полученный в ходе: ступень помечается исчерпанной сразу. */
  turnLimits(input: { threadId: string; stepId: string; limits: LimitObservation[] }): Promise<{ exhausted: boolean }>;
  /** Ответ provider-retry после ошибки лимита: можно ли повторить ход сейчас (S2, S14). */
  retryAvailability(threadId: string): Promise<RetryAvailability>;
  /**
   * 0.3.5: подтред создан штатным провайдером (`--provider codex|claude-code`) при
   * установленном каскаде. Родитель на каскаде получает строку в следующем ходе, один
   * раз на подтред. parentOnCascade: false — родитель не на каскаде (строка не доставлена).
   */
  subthreadBypass(input: { threadId: string; parentThreadId: string; title: string | null; providerId: string }): Promise<{ noted: boolean; parentOnCascade: boolean }>;
  /** 0.4.4: правило для подтредов треда (свой профиль с descendants или унаследованное); null — нет. */
  childRule(threadId: string): Promise<DescendantsRule | null>;
  /** 0.6.19: профиль треда (BB_CASCADE_PROFILE) и машина первой ступени его подтреда, если не машина треда. */
  subthreadHome(parentThreadId: string): Promise<{ profileId: string | null; home: SubthreadHome | null }>;
  /** Схема профиля треда для метки ступени (timeline.provideScheme): тот же движок и то же состояние. */
  threadScheme(threadId: string): Promise<{ name: string; text: string; test: boolean; attempts: unknown[]; config: unknown; subthreads?: { attempts: unknown[]; text: string; note: string } } | null>;
}

/**
 * Идущие ходы по ступеням (для `maxConcurrent`): ступень → тред → начало хода.
 * У треда один ход: новый ход снимает прежний. Ход без finishTurn (упал
 * запускатель) перестаёт считаться через 3 часа. Хранится в памяти сервера:
 * после перезагрузки плагина счёт начинается заново.
 */
export class ActiveTurns {
  private readonly steps = new Map<string, Map<string, number>>();
  static readonly STALE_MS = 3 * 3_600_000;
  start(stepId: string, threadId: string, now: number): void {
    for (const turns of this.steps.values()) turns.delete(threadId);
    const turns = this.steps.get(stepId) ?? new Map<string, number>();
    turns.set(threadId, now);
    this.steps.set(stepId, turns);
  }
  finish(stepId: string, threadId: string): void { this.steps.get(stepId)?.delete(threadId); }
  /** Ходы других тредов на ступени. */
  count(stepId: string, exceptThreadId: string, now: number): number {
    const turns = this.steps.get(stepId);
    if (!turns) return 0;
    let n = 0;
    for (const [threadId, since] of turns) {
      if (now - since > ActiveTurns.STALE_MS) { turns.delete(threadId); continue; }
      if (threadId !== exceptThreadId) n += 1;
    }
    return n;
  }
}

export function createRouteService(rawDeps: RouteDeps): RouteService {
  // 0.4.14: машины, не вернувшиеся за повторы подготовки, — общие для всех тредов сервера.
  const unreachable: UnreachableHosts = new Map();
  // 0.4.15: отметки переживают перезапуск плагина; ход ждёт чтения (ошибка — пустой список).
  const unreachableReady: Promise<void> = (rawDeps.loadUnreachable?.() ?? Promise.resolve(undefined))
    .then(raw => { for (const [hostId, mark] of parseUnreachable(raw, rawDeps.now())) if (!unreachable.has(hostId)) unreachable.set(hostId, mark); })
    .catch(error => rawDeps.warn?.(`отметки «нет связи»: ${String(error)}`));
  const persistUnreachable = () => {
    if (!rawDeps.saveUnreachable) return;
    void rawDeps.saveUnreachable(unreachableSnapshot(unreachable, rawDeps.now())).catch(error => rawDeps.warn?.(`отметки «нет связи»: ${String(error)}`));
  };
  const deps: RouteDeps = { ...rawDeps, health: (config, threadId) => withUnreachable(rawDeps.health(config, threadId), config, unreachable, rawDeps.now()) };
  const warn = deps.warn ?? (() => {});
  // Один ход треда за раз: параллельные запуски CLI одного треда (пробы
  // контекста) не должны одновременно двигать синхронизацию.
  const locks = new Map<string, Promise<unknown>>();
  function serial<T>(threadId: string, job: () => Promise<T>): Promise<T> {
    const prev = locks.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(job);
    locks.set(threadId, next);
    void next.finally(() => { if (locks.get(threadId) === next) locks.delete(threadId); }).catch(() => {});
    return next;
  }

  const stagedInput = new Map<string, RetryInput & { timer: ReturnType<typeof setTimeout> }>();
  function takeStagedInput(threadId: string): RetryInput | undefined {
    const staged = stagedInput.get(threadId);
    if (!staged) return undefined;
    stagedInput.delete(threadId);
    clearTimeout(staged.timer);
    return { requestId: staged.requestId, input: staged.input, expiresAt: staged.expiresAt };
  }

  // 0.6.12: только тред каскада и только машина каскада; что читать — решает хост (картинки).
  async function stageImageChunk(input: { threadId: string; hostId: string; path: string; offset: number }): Promise<{ size: number | null; data: string | null }> {
    const none = { size: null, data: null };
    if (!deps.sync?.readStageImage) return none;
    const [stored, config] = await Promise.all([deps.load(input.threadId).catch(() => undefined), deps.loadConfig()]);
    if (!stored || !config.machines.some(m => m.hostId === input.hostId)) return none;
    return deps.sync.readStageImage(input.hostId, input.path, input.offset);
  }

  async function verifyStageTarget(threadId: string, hostId: string): Promise<boolean> {
    const [stored, config] = await Promise.all([deps.load(threadId).catch(() => undefined), deps.loadConfig()]);
    return Boolean(stored && config.machines.some(m => m.hostId === hostId));
  }

  async function stageSkillHas(input: { threadId: string; hostId: string; hashes: readonly string[]; names?: readonly string[]; treeHashes?: Readonly<Record<string, string>> }): Promise<{ present: string[]; cacheRoot: string; seededFromBb?: number }> {
    if (!deps.sync?.skillHas || !(await verifyStageTarget(input.threadId, input.hostId))) return { present: [], cacheRoot: '', seededFromBb: 0 };
    return deps.sync.skillHas(input.hostId, input.hashes, input.names, input.treeHashes);
  }

  async function stageSkillPut(input: { threadId: string; hostId: string; hash: string; uploadId: string; offset: number; total: number; data: string }): Promise<{ done: boolean; bytes: number }> {
    if (!deps.sync?.skillPut || !(await verifyStageTarget(input.threadId, input.hostId))) throw new Error('stage skill delivery unavailable');
    return deps.sync.skillPut(input.hostId, { hash: input.hash, uploadId: input.uploadId, offset: input.offset, total: input.total, data: input.data });
  }

  async function stageSkillAssemble(input: { threadId: string; hostId: string; rootHash: string; layout: 'plugin' | 'flat'; entries: ReadonlyArray<{ name: string; hash: string }>; meta?: ReadonlyArray<{ path: string; data: string }> }): Promise<{ rootPath: string }> {
    if (!deps.sync?.skillAssemble || !(await verifyStageTarget(input.threadId, input.hostId))) throw new Error('stage skill assemble unavailable');
    return deps.sync.skillAssemble(input.hostId, { rootHash: input.rootHash, layout: input.layout, entries: input.entries, meta: input.meta });
  }

  async function stageBundleFile(input: { threadId: string; hostId: string; hash: string; name: string; data: string }): Promise<{ path: string }> {
    if (!deps.sync?.bundleFile || !(await verifyStageTarget(input.threadId, input.hostId))) throw new Error('stage bundle file unavailable');
    return deps.sync.bundleFile(input.hostId, { hash: input.hash, name: input.name, data: input.data });
  }

  async function stageInstructionHashes(input: { threadId: string; hostId: string }): Promise<{ claude: string | null; codex: string | null; gemini: Record<string, string> }> {
    if (!deps.sync?.instructionHashes || !(await verifyStageTarget(input.threadId, input.hostId))) return { claude: null, codex: null, gemini: {} };
    return deps.sync.instructionHashes(input.hostId);
  }

  async function catalogSources(input: { threadId: string }): Promise<{ ok: boolean; sources: Array<{ id: string; server: string; host?: string; status: string; disabled?: boolean }> }> {
    if (!deps.sync?.catalogSources) return { ok: false, sources: [] };
    const stored = await deps.load(input.threadId).catch(() => undefined);
    if (!stored) return { ok: false, sources: [] };
    return deps.sync.catalogSources(input.threadId).catch(() => ({ ok: false, sources: [] }));
  }

  async function confirmTurnInput(threadId: string, receipt: string): Promise<{ ok: boolean }> {
    return serial(threadId, async () => {
      const stored = await deps.load(threadId);
      const cursor = stored?.inputCursor;
      const confirmed = stored?.inputReceipts?.find(entry => entry.id === receipt);
      if (!stored || !cursor || !confirmed) return { ok: false };
      const { seq, steer } = confirmed;
      const inputCursor = seq <= cursor.throughSeq ? cursor
        : steer ? { ...cursor, steeredSeqs: [...new Set([...cursor.steeredSeqs, seq])] }
        : { ...cursor, throughSeq: seq, steeredSeqs: cursor.steeredSeqs.filter(previous => previous > seq) };
      const inputReceipts = stored.inputReceipts!.filter(entry =>
        entry.id !== receipt && entry.seq > inputCursor.throughSeq && entry.expiresAt > deps.now());
      await deps.save(threadId, { ...stored, inputCursor, inputReceipts, ...(steer ? {} : { refusedInput: null }) });
      return { ok: true };
    });
  }

  /**
   * 0.6.17: картинка из сообщения, присланного во время хода (steer), — на машину ступени до того,
   * как сообщение уйдёт агенту. Вложения переносились только в начале хода (routeTurn, syncTurn),
   * и Codex на чужой машине получал путь к файлу, которого там нет (проверка перед выпуском 0.6.17).
   */
  async function carrySteerAttachments(turn: StageTurnInput, stored: StoredThreadState | undefined): Promise<void> {
    const names = steerAttachmentNames(turn.input);
    const stageHost = stored?.lastRun?.hostId;
    if (!names.length || !stageHost || !deps.sync?.copyThreadAttachments) return;
    const info = await deps.threadInfo(turn.threadId).catch(() => null);
    const homeHost = info?.hostId ?? stored?.engine.homeHostId;
    if (!homeHost || homeHost === stageHost) return;
    const projectId = info?.projectId ?? stored?.engine.projectId;
    try {
      // Файла может не быть в папке треда (BB кладёт его туда не всегда) — сначала с сервера; есть — пропуск.
      if (projectId && deps.sync.deliverServerAttachments) {
        const out = await deps.sync.deliverServerAttachments(turn.threadId, projectId, homeHost, names);
        if (out.missing.length) warn(`вложения сообщения во время хода ${turn.threadId}: не найдены на сервере — ${out.missing.join(', ')}`);
      }
      await deps.sync.copyThreadAttachments(turn.threadId, homeHost, stageHost);
    } catch (error) {
      warn(`вложения сообщения во время хода ${turn.threadId} → ${stageHost}: ${String(error)}`);
    }
  }

  async function stageTurnInput(turn: StageTurnInput): Promise<ReplayTurnInput | null> {
    return serial(turn.threadId, async () => {
      if (!turn.steer) takeStagedInput(turn.threadId);
      const stored = await deps.load(turn.threadId);
      if (turn.steer) await carrySteerAttachments(turn, stored);
      const pending = stored?.refusedInput;
      const now = deps.now();
      const retryText = turn.input.length === 1 && turn.input[0]?.type === 'text' &&
        /^Please continue\.$/iu.test(String(turn.input[0].text).trim());
      const continuation = retryText && turn.input[0]?.visibility === 'agent-only';
      const legacy = pending && pending.expiresAt > now ? pending.requestId : undefined;
      const afterSeq = stored?.inputCursor?.throughSeq ?? null;
      const readInputs = (after: number | null, legacyId?: string) => deps.inputEvents
        ? deps.inputEvents(turn.threadId, after, turn.requestId, legacyId)
        : deps.threadEvents?.(turn.threadId, after ?? 0);
      const events = await readInputs(afterSeq, legacy)?.catch(error => {
        warn(`история ввода ${turn.threadId}: ${String(error)}`);
        return null;
      });
      const requests = events?.map(requestedInput);
      const current = requests?.find(request => request?.requestId === turn.requestId);
      const previous = legacy ? requests?.find(request => request?.requestId === legacy && request.user) : null;
      if (stored?.inputCursor && events) {
        // BB may still dispatch an older queued request after it was included in a batch.
        const dispatched = current ?? (await readInputs(null))?.map(requestedInput)
          .find(request => request?.requestId === turn.requestId);
        if (dispatched) {
          const cursor = stored.inputCursor;
          if (dispatched.seq <= cursor.baselineSeq) return null;
          if (dispatched.seq <= cursor.throughSeq || cursor.steeredSeqs.includes(dispatched.seq)) {
            return { requestId: turn.requestId, input: [], duplicate: true };
          }
        }
      }
      if (current && (stored?.inputCursor || !legacy || previous)) {
        const state = stored ?? freshState(turn.threadId, await deps.threadInfo(turn.threadId).catch(() => null));
        const baselineSeq = Math.max(0, Math.min(current.seq, previous?.seq ?? current.seq) - 1);
        const cursor = state.inputCursor ?? { baselineSeq, throughSeq: baselineSeq, steeredSeqs: [] };
        const recovered = turn.steer ? { input: [], requestIds: [] } : recoverInput(events!, cursor, current.seq);
        // 0.6.15: картинки недоставленных сообщений BB в папку треда не кладёт (ход по ним не
        // запускался) — копируем их с сервера сами, дальше они идут как обычные вложения.
        const names = recovered.input.flatMap(item => item.type === 'localImage' && typeof item.path === 'string' && !/[\\/]/u.test(item.path) ? [item.path] : []);
        if (names.length && deps.sync?.deliverServerAttachments) {
          const info = await deps.threadInfo(turn.threadId).catch(() => null);
          const projectId = info?.projectId ?? state.engine.projectId;
          if (info?.hostId && projectId) {
            const out = await deps.sync.deliverServerAttachments(turn.threadId, projectId, info.hostId, names).catch(error => {
              warn(`вложения недоставленных сообщений ${turn.threadId}: ${String(error)}`);
              return null;
            });
            if (out?.missing.length) warn(`вложения недоставленных сообщений ${turn.threadId}: не найдены на сервере — ${out.missing.join(', ')}`);
          }
        }
        const synthetic = !current.user && retryText && (continuation || current.retry || !!turn.retryOfRequestId);
        const input = recovered.input.length ? [...recovered.input, ...(synthetic ? [] : turn.input)] : turn.input;
        const receipt = randomUUID();
        const inputReceipts = (state.inputReceipts ?? []).filter(entry => entry.expiresAt > now);
        inputReceipts.push({ id: receipt, seq: current.seq, steer: turn.steer === true, expiresAt: now + RETRY_INPUT_TTL_MS });
        await deps.save(turn.threadId, { ...state, inputCursor: cursor, inputReceipts });
        return { requestId: turn.requestId, input, receipt, replayedRequestIds: recovered.requestIds };
      }
      if (stored?.inputCursor) throw new Error('Ввод не передан: текущий запрос не найден в журнале треда BB.');
      if (turn.steer) return null;
      let replay = false;
      if (pending && pending.expiresAt > now) {
        const history = events ?? await deps.threadEvents?.(turn.threadId, 0).catch(() => []) ?? [];
        const previous = new Map<string, string>();
        for (const event of history) {
          const data = event.data as { requestId?: unknown; retryOfRequestId?: unknown } | null;
          if (event.type === 'client/turn/requested' && typeof data?.requestId === 'string' && typeof data.retryOfRequestId === 'string') {
            previous.set(data.requestId, data.retryOfRequestId);
          }
        }
        let origin = turn.retryOfRequestId ?? previous.get(turn.requestId);
        replay = origin ? false : continuation;
        const seen = new Set([turn.requestId]);
        while (origin && !seen.has(origin)) {
          if (origin === pending.requestId) { replay = true; break; }
          seen.add(origin);
          origin = previous.get(origin);
        }
      }
      if (stored && pending && (replay || pending.expiresAt <= now)) {
        // Серийная запись зарезервировала ввод для этого повтора. При новом отказе
        // до CLI rememberRefusedInput вернёт исходный ввод с прежним сроком.
        await deps.save(turn.threadId, { ...stored, refusedInput: null });
      }
      const next = replay && pending ? pending : continuation ? null : {
        requestId: turn.requestId, input: turn.input, expiresAt: now + RETRY_INPUT_TTL_MS,
      };
      if (next) {
        const timer = setTimeout(() => { stagedInput.delete(turn.threadId); }, Math.max(0, next.expiresAt - now));
        timer.unref();
        stagedInput.set(turn.threadId, { ...next, timer });
      }
      return replay && pending ? { requestId: pending.requestId, input: pending.input } : null;
    });
  }

  async function rememberRefusedInput(threadId: string): Promise<{ ok: boolean }> {
    return serial(threadId, async () => {
      const original = takeStagedInput(threadId);
      if (!original || original.expiresAt <= deps.now()) return { ok: false };
      const stored = await deps.load(threadId) ?? freshState(threadId, await deps.threadInfo(threadId).catch(() => null));
      await deps.save(threadId, { ...stored, refusedInput: original });
      return { ok: true };
    });
  }

  let lastConfig: CascadeConfig | null = null;
  const activeTurns = new ActiveTurns();
  const prep = new PrepTracker(deps.now, hostId => (lastConfig ? machineLabel(lastConfig, hostId) : hostId));
  async function projectConsentsOf(projectId: string): Promise<Consent[]> {
    if (!projectId || !deps.projectConsents) return [];
    return deps.projectConsents(projectId).catch(error => { warn(`правила «навсегда»: ${String(error)}`); return []; });
  }

  // Строки для ленты другого треда (0.3.4): порт хранилища или очередь в памяти.
  const memoryNotes = new Map<string, string[]>();
  async function pushThreadNote(threadId: string, message: string): Promise<void> {
    if (deps.pushThreadNote) { await deps.pushThreadNote(threadId, message).catch(error => warn(`строка для треда ${threadId}: ${String(error)}`)); return; }
    memoryNotes.set(threadId, [...(memoryNotes.get(threadId) ?? []), message].slice(-20));
  }
  async function takeThreadNotes(threadId: string): Promise<string[]> {
    if (deps.takeThreadNotes) return deps.takeThreadNotes(threadId).catch(error => { warn(`строки треда ${threadId}: ${String(error)}`); return []; });
    const out = memoryNotes.get(threadId) ?? [];
    memoryNotes.delete(threadId);
    return out;
  }

  /**
   * Потолок — самый низкий старт цепочки самого треда среди предков. Пересчитываем
   * его по профилям: сохранённый потолок мог быть получен по старому правилу.
   */
  async function subthreadCeiling(config: CascadeConfig, threadId: string, parentThreadId: string): Promise<Tier | null> {
    let ceiling: Tier | null = null;
    const seen = new Set<string>([threadId]);
    let current: string | null = parentThreadId;
    while (current && !seen.has(current)) {
      seen.add(current);
      const state = await deps.load(current).catch(() => undefined);
      ceiling = lowerCeiling(ceiling, selfStart(config, state?.profileId));
      const up: ThreadInfo | null = await deps.threadInfo(current).catch(() => null);
      current = up?.parentThreadId ?? null;
    }
    return ceiling;
  }

  /**
   * 0.5.0: потолок подтреда и явный профиль выше него. Профиль целиком выше потолка — ход по
   * правилу родителя (строка в ленте).
   * 0.6.20: закреплённая ступень (pin) — прямой запрос этой модели, а не выбор каскада: потолок
   * на неё не действует, подтред идёт на выбранной модели (до 0.6.20 движок отказывал).
   */
  async function capToCeiling(config: CascadeConfig, threadId: string, info: ThreadInfo | null, profileId: string): Promise<{ ceiling: Tier | null; profileId: string; note: string | null }> {
    if (isPinId(profileId)) return { ceiling: null, profileId, note: null };
    const ceiling = info?.parentThreadId ? await subthreadCeiling(config, threadId, info.parentThreadId) : null;
    if (!ceiling || !info?.parentThreadId) return { ceiling, profileId, note: null };
    const plan = buildPlan({ config, requestedModel: profileId, accounts: deps.accounts(), thread: { isSubthread: true, homeHostId: null }, ceiling, ignoreHome: true });
    if (!Array.isArray(plan) || plan.length === 0 || plan.some(a => a.skip === null) || !plan.some(a => a.skip === 'above-ceiling')) return { ceiling, profileId, note: null };
    const parent = await deps.load(info.parentThreadId).catch(() => undefined);
    const own = parent?.profileId ?? null;
    const ruleId = descendantsRule(config, own)?.profileId ?? (own && (isSubthreadCodexId(own) || isChainSubprofileId(own)) ? own : null);
    if (!ruleId || ruleId === profileId) return { ceiling, profileId, note: null };
    return { ceiling, profileId: ruleId, note: `Подтред не стартует выше родителя (${TIER_NAME[ceiling]}): «${profileName(config, profileId)}» выше — ход по правилу родителя «${profileName(config, ruleId)}».` };
  }

  /**
   * 0.6.8: отдельная папка треда (git worktree, своё окружение) на машине моста, а мост не на опоре:
   * реле не синхронизирует такую папку, ступени других машин её не видят. null — папка общая,
   * мост на опоре или та же папка есть на опоре.
   */
  async function separateFolder(config: CascadeConfig, threadId: string, info: ThreadInfo | null, cwd: string | null | undefined): Promise<SeparateFolder | null> {
    const anchor = anchorHostId(config);
    const bridge = info?.hostId ?? null;
    if (!anchor || !bridge || bridge === anchor) return null;
    if (!worktreeInfo(threadId, info, cwd).gitWorktree && info?.isolatedWorkspace !== true) return null;
    const path = info?.workspacePath ?? cwd ?? null;
    if (path && deps.sync?.worktreeOnAnchor && await deps.sync.worktreeOnAnchor(path, anchor).catch(() => false)) return null;
    return { hostId: bridge, label: machineLabel(config, bridge) };
  }

  /** По умолчанию подтред идёт по правилу ближайшего предка с descendants. */
  async function inheritedRule(config: CascadeConfig, threadId: string, info: ThreadInfo | null, requested: string | null): Promise<(DescendantsRule & { ownerThreadId: string }) | null> {
    if (!info?.parentThreadId) return null;
    const parentState = await deps.load(info.parentThreadId).catch(() => undefined);
    const seen = new Set<string>([threadId]);
    let current: string | null = info.parentThreadId;
    let state = parentState;
    for (let depth = 0; current && depth < MAX_ANCESTOR_DEPTH && !seen.has(current); depth += 1) {
      seen.add(current);
      if (depth > 0) state = await deps.load(current).catch(() => undefined);
      const rule = descendantsRule(config, state?.profileId);
      if (rule && state?.profileId) {
        const inherit = inheritsRule(requested, {
          defaultProfileId: config.profiles.find(p => p.enabled && !p.hidden)?.id ?? null, parentProfileId: parentState?.profileId ?? null,
          ownerProfileId: state.profileId, ruleProfileId: rule.profileId,
        });
        return inherit ? { ...rule, ownerThreadId: current } : null;
      }
      const up: ThreadInfo | null = await deps.threadInfo(current).catch(() => null);
      current = up?.parentThreadId ?? null;
    }
    return null;
  }

  /**
   * Выбор ступени по профилю потомков с режимом исчерпания (0.3.5): `fallback` —
   * правило исчерпано/выключено → ход по «Авто» без S11; `wait` — решение как есть.
   */
  function selectWithFallback(input: Omit<Parameters<typeof selectStep>[0], 'requestedModel'>, profileId: string, rule: DescendantsRule | null = null): { decision: Decision; profileId: string; fallback: string | null } {
    const codex = isSubthreadCodexId(profileId);
    const decision = selectStep({ ...input, requestedModel: profileId, ignoreHome: codex });
    // 0.5.0: при потолке подтреда откат на «Авто» не действует — подтред не поднимается выше родителя.
    const reason = rule?.onExhausted === 'fallback' && rule.profileId === profileId && !input.ceiling ? codexFallbackReason(decision, utcTime) : null;
    if (!reason) return { decision, profileId, fallback: null };
    // Откат на «Авто» — без S11 (0.3.5), как и сам маршрут Codex-подтреда.
    return { decision: selectStep({ ...input, requestedModel: SUBTHREAD_FALLBACK_PROFILE_ID, ignoreHome: true }), profileId: SUBTHREAD_FALLBACK_PROFILE_ID, fallback: codexUnavailableLine(reason) };
  }

  /** Машина дома треда: у подтреда — машина родителя; у обычного — машина моста. */
  async function homeOf(info: ThreadInfo | null, stored: StoredThreadState, bridgeHost: string | null): Promise<{ hostId: string | null; refuse: boolean }> {
    if (!info?.parentThreadId) return { hostId: stored.engine.homeHostId ?? bridgeHost, refuse: false };
    const parent = await deps.threadInfo(info.parentThreadId).catch(() => null);
    const hostId = parent?.hostId ?? info.hostId ?? null;
    return { hostId, refuse: hostId === null };
  }

  async function routeTurn(raw: RouteTurnInput): Promise<RouteTurnOutput> {
    const input = routeTurnInputSchema.parse(raw);
    return serial(input.threadId, async () => {
      // 0.4.6 (Д15): длинная подпись или заметка не роняет ответ схемой — обрезается.
      try {
        await unreachableReady;
        const out = await routeOnce(input, []);
        const carried = input.probe ? [] : await takeCarryNotes(input.threadId);
        return fitRouteOutput(carried.length ? { ...out, notes: [...carried, ...out.notes] } : out);
      } finally { prep.end(input.threadId); }
    });
  }

  /** 0.4.6 (Д12): строки прошлого хода, которые лента не показала, — один раз, первыми. */
  async function takeCarryNotes(threadId: string): Promise<RouteNote[]> {
    const stored = await deps.load(threadId).catch(() => undefined);
    if (!stored?.carryNotes?.length) return [];
    await deps.save(threadId, { ...stored, carryNotes: null }).catch(() => {});
    return stored.carryNotes;
  }

  /** Решение и подготовка хода; skipped — ступени, пропущенные в этом ходе после сбоя подготовки. */
  /** «Жду: папку держит тред <название> на <машина>». */
  async function holderLine(threadId: string, projectId: string, workspace: string | null, config: CascadeConfig): Promise<string> {
    const holder = await deps.sync?.writerOf?.({ threadId, projectId, workspace }).catch(() => null);
    const other = holder?.threadIds.find(t => t !== threadId);
    if (!holder || !other) return 'Жду освобождения рабочей папки';
    const title = await deps.threadTitle?.(other).catch(() => null);
    return `Жду: папку держит тред ${title ? `«${title.slice(0, 60)}»` : other} на ${machineLabel(config, holder.hostId)}`;
  }

  /**
   * Посев `adopt --native`: уже записанный в состоянии треда или (только до первого
   * хода треда) по одноразовому ключу из метаданных. Ошибка чтения — без посева.
   */
  async function adoptSeedOf(threadId: string, stored: StoredThreadState): Promise<NonNullable<StoredThreadState['seed']> | null> {
    if (stored.seed) return stored.seed.done ? null : stored.seed;
    if (stored.lastRun !== null || !deps.adoptSeed) return null;
    const found = await deps.adoptSeed(threadId).catch(error => { warn(`посев adopt --native: ${String(error)}`); return null; });
    return found ? { sessionId: found.sourceSessionId, sourceThreadId: found.sourceThreadId, done: false } : null;
  }

  async function routeOnce(input: ReturnType<typeof routeTurnInputSchema.parse>, skipped: string[]): Promise<RouteTurnOutput> {
    {
      let config = await deps.loadConfig();
      const info = await deps.threadInfo(input.threadId).catch(() => null);
      // 0.3.7: профиль хода не найден, а настроек нет (каскад по умолчанию после
      // переустановки) — ждём появления настроек до settingsWaitMs, затем «Авто» со строкой.
      let settingsNote: string | null = null;
      if (input.requestedModel && !input.probe && unknownProfile(config, input.requestedModel) && deps.configSeeded && await deps.configSeeded().catch(() => false)) {
        const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
        const started = deps.now();
        prep.attempt(input.threadId, 'Жду настройки каскада (плагин переустановлен?)');
        while (deps.now() - started < (deps.settingsWaitMs ?? 30_000)) {
          await sleep(1_000);
          config = await deps.loadConfig();
          if (!unknownProfile(config, input.requestedModel) || !(await deps.configSeeded().catch(() => false))) break;
        }
        prep.attempt(input.threadId, null);
        if (unknownProfile(config, input.requestedModel) && await deps.configSeeded().catch(() => false)) {
          settingsNote = `Настроек каскада нет — профиль «${input.requestedModel}» не найден, ход по «Авто» каскада по умолчанию.`;
          input = { ...input, requestedModel: null };
        }
      }
      lastConfig = config;
      let stored = (await deps.load(input.threadId).catch(() => undefined)) ?? freshState(input.threadId, info);
      const now = deps.now();
      // 0.3.6: замер шагов до подготовки — в журнал сервера, если всё вместе дольше 1 с.
      const marks: string[] = [];
      let lastMark = performance.now();
      const startMark = lastMark;
      const mark = (label: string) => { const t = performance.now(); marks.push(`${label} ${((t - lastMark) / 1000).toFixed(2)} с`); lastMark = t; };
      const flushMarks = (to: string) => { if (performance.now() - startMark > 1_000) deps.trace?.(`ход ${input.threadId} до подготовки (${to}): ${marks.join(', ')}`); };
      mark('состояние');
      // 0.3.9: в модели треда оказался ID модели CLI или неизвестный профиль — подбор вместо отказа.
      // 0.6.8: ход Codex приходит без модели треда (app-server её не знает) — модель треда в BB:
      // подсказка deriveProviderOptions, иначе запрос к BB (подсказка живёт в памяти сервера).
      const bbModel = input.requestedModel ? null : deps.profileHint?.(input.threadId)
        ?? (deps.threadModel ? await deps.threadModel(input.threadId).catch(() => null) : null);
      const requestedRaw = input.requestedModel ?? stored.profileId ?? bbModel ?? config.profiles.find(p => p.enabled)?.id ?? LEGACY_PROFILE_MAP[AUTO_MODEL_ID]!;
      const recovered = recoverProfile(config, deps.accounts(), requestedRaw, stored.profileId);
      // 0.6.0: неизвестный профиль, по которому владелец уже выбрал в карточке, — его выбор.
      const choice = recovered.kind === 'unknown' && stored.profileChoice?.requested === requestedRaw && !unknownProfile(config, stored.profileChoice.profileId)
        ? stored.profileChoice : null;
      const requestedProfileId = choice ? choice.profileId : recovered.profileId;
      const legacyOnce = recovered.kind === 'legacy' && stored.legacyNoted === requestedRaw;
      const recoveredNote = (choice && !choice.fallback) || legacyOnce ? null : recovered.note;
      const projectId = input.projectId ?? info?.projectId ?? stored.engine.projectId;
      const bridgeHost = info?.hostId ?? stored.engine.homeHostId;

      // Проба моста (model/list, контекст; без сохранения сессии) — всегда на машине моста:
      // на чужой машине у неё нет папки (ENOENT), и она не должна трогать процесс сессии
      // ступени. Модель прошлого хода — только если он был здесь же (у чужой машины свои ID).
      if (input.probe) {
        const last = stored.lastRun;
        const here = last !== null && bridgeHost !== null && last.hostId === bridgeHost;
        return {
          action: 'run', stepId: last?.stepId ?? '', hostId: bridgeHost ?? last?.hostId ?? '', providerId: last?.providerId ?? input.provider,
          modelId: here ? last!.modelId : null, local: true, cwd: null, env: {}, stage: { machine: bridgeHost ? machineLabel(config, bridgeHost) : 'машина треда' }, notes: [],
        };
      }

      if (config.policies.executionMode !== 'provider') {
        const message = refusalText('настройки', 'каскад выключен (режим исполнения «Выключено»). Включите «Свой провайдер» в «Дополнительно» или выберите штатный провайдер.');
        return { action: 'refuse', retryable: false, message, notes: [{ kind: 'problem', message: message.slice(0, 300), note: REFUSAL_ACTIONS }] };
      }

      const foreign = foreignMachineRefusal(config, info?.hostId);
      if (foreign) return { action: 'refuse', retryable: false, message: foreign, notes: [{ kind: 'problem', message: foreign.slice(0, 300) }] };

      // 0.3.5: профиль — правило на дерево. Потомок без явного профиля идёт по
      // descendants ближайшего предка; явный выбор — только на этот тред. Деревья
      // без правила — как раньше, по своему профилю.
      // 0.6.8: правило предка — по модели треда в BB, как в peekProvider. Иначе закреплённая
      // ступень подтреда (pin:…) в ходе Codex считалась «без явного профиля»: мост открывал Codex,
      // маршрут уводил ход на правило родителя — сессия Codex на паузе, первое задание терялось.
      const rule = await inheritedRule(config, input.threadId, info, input.requestedModel ?? bbModel);
      // 0.6.0: модель треда — неизвестный или обрезанный ID профиля: ход ждёт выбора
      // владельца в карточке (2–3 ближайших профиля), а не уходит молча на другой профиль.
      if (!rule && recovered.kind === 'unknown' && !choice) {
        const prompt = choosePrompt(config, requestedRaw);
        if (prompt) return { action: 'choose', prompt, notes: [] };
      }
      // 0.6.0: старый ID — новый профиль; модель треда переводится (строка — один раз).
      // Под правилом предка профиль треда не действует — модель не трогаем.
      if (!rule && recovered.kind === 'legacy' && !legacyOnce) {
        if (input.requestedModel === requestedRaw) void deps.setThreadModel?.(input.threadId, recovered.profileId).catch(error => warn(`модель треда ${input.threadId}: ${String(error)}`));
        stored = { ...stored, legacyNoted: requestedRaw };
      }
      if (recoveredNote && !(rule && recovered.kind === 'legacy')) settingsNote = settingsNote ? `${settingsNote} ${recoveredNote}` : recoveredNote;
      // 0.6.0: подтред идёт по правилу родителя, а модель треда в BB — профиль родителя
      // («[Только Opus] — (Neon → Codex)»): владелец видел «Только Opus». Модель треда
      // переводится на ID правила (`chain:…` есть в каталоге как скрытый), строка — один раз.
      // Ходы Codex приходят без модели треда — её спрашиваем у BB (один раз на правило).
      if (rule && stored.ruleModel !== rule.profileId) {
        const current = input.requestedModel ?? (deps.threadModel ? await deps.threadModel(input.threadId).catch(() => null) : null);
        if (current && current !== rule.profileId) {
          const ruleLine = ruleFollowLine(config, rule.profileId);
          settingsNote = settingsNote ? `${settingsNote} ${ruleLine}` : ruleLine;
          void deps.setThreadModel?.(input.threadId, rule.profileId).catch(error => warn(`модель подтреда ${input.threadId}: ${String(error)}`));
        }
        stored = { ...stored, ruleModel: rule.profileId };
      }
      let profileId = rule ? rule.profileId : requestedProfileId;
      const codexChild = rule !== null && isSubthreadCodexId(rule.profileId);
      // Первый ход потомка на правиле Codex — только с заданием из 4 частей.
      if (codexChild && stored.lastRun === null && !stored.briefAccepted && !(input.turnKey ?? '').startsWith('session-')) {
        const events = deps.threadEvents ? await deps.threadEvents(input.threadId, 0).catch(error => { warn(`задание подтреда ${input.threadId}: ${String(error)}`); return null; }) : null;
        const text = events ? briefTextFromEvents(events) : null;
        if (text !== null) {
          const check = checkBrief(text);
          if (!check.ok) {
            const message = briefRefusalText(check);
            const short = `Задание Codex-подтреда не принято — не хватает: ${check.missing.map(part => BRIEF_PART_TITLES[part].split(' — ')[0]).join(', ')}. Жду полное задание сообщением этому подтреду`;
            // 0.4.4: мягкий отказ — ответ хода текстом (тред не в error, ждёт `bb thread tell` с полным заданием).
            return { action: 'refuse', retryable: false, retryAs: 'answer', message, notes: [{ kind: 'wait', cause: 'recheck', until: null, note: short.slice(0, 300) }] };
          }
        } else {
          // Задание не прочитать (нет порта, сбой чтения событий) — ход не блокируется.
          warn(`задание подтреда ${input.threadId} не прочитано — проверка пропущена`);
        }
        stored = { ...stored, briefAccepted: true };
        await deps.save(input.threadId, stored).catch(error => warn(`состояние треда: ${String(error)}`));
      }

      mark('профиль и задание');
      const plannedSteps = input.refreshQuota ? [] : config.steps.filter(s => s.enabled);
      // Бюджет держится и при медленном источнике лимитов (0.3.6): ход идёт по последнему показанию.
      const budget = config.policies.preTurnBudgetMs;
      if (plannedSteps.length) await Promise.race([
        deps.refreshLimits(config, plannedSteps).catch(error => warn(`лимиты перед ходом: ${String(error)}`)),
        new Promise<void>(resolve => { const t = setTimeout(resolve, budget); (t as { unref?: () => void }).unref?.(); }),
      ]);
      mark('лимиты');
      // S11: дом подтреда — машина родителя (каждый ход заново: прежнее состояние могло
      // сохранить пустую машину). Неизвестна — подтред не тратит чужие лимиты: отказ.
      const home = await homeOf(info, stored, bridgeHost);
      if (home.refuse && !config.policies.subthreadsUseOtherMachines) {
        const message = refusalText('подтреды', `машина родителя не определена, а «Подтреды могут тратить лимит других машин» выключено — ход не уходит на чужую машину.`);
        return { action: 'refuse', retryable: true, message, notes: [{ kind: 'problem', message: message.slice(0, 300), note: REFUSAL_ACTIONS }] };
      }
      // «Пропустить ступень» действует только на свой ход (тот же turnKey); ступени, на которых
      // подготовка этого хода не удалась, тоже не идут в выбор.
      const cardSkipped = input.turnKey !== null && stored.skipTurnKey === input.turnKey ? stored.engine.skippedStepIds : [];
      const engine: ThreadCascadeState = {
        ...stored.engine, projectId, isSubthread: Boolean(info?.parentThreadId) || stored.engine.isSubthread, homeHostId: home.hostId,
        turnId: input.turnKey ?? `turn-${now}`, skippedStepIds: cardSkipped,
        lastRunAt: stored.lastRun && stored.lastRun.stepId === stored.engine.currentStepId ? stored.lastRun.at : null,
      };
      const forever = await projectConsentsOf(projectId);
      // Согласие «на ход», данное до автоповтора (смена провайдера внутри хода), — и на повтор.
      const carry = stored.carryConsent && stored.carryConsent.until > now ? config.steps.find(st => st.id === stored.carryConsent!.stepId) : undefined;
      if (carry) forever.push(grant('turn', { stepId: carry.id, bindingEpoch: bindingEpoch(carry), threadId: input.threadId, turnId: engine.turnId, projectId, now }, null));
      // Папку уже пишет тред на исполнителе: второй тред предпочитает ту же машину
      // (писатели одной машины не ждут друг друга), если она есть в его профиле и доступна.
      const anchorNow = anchorHostId(config);
      const worktree = worktreeInfo(input.threadId, info, input.cwd);
      const { gitWorktree } = worktree;
      const folder = await separateFolder(config, input.threadId, info, input.cwd);
      // 0.6.11: git worktree треда на опоре — ступени других машин его тоже не видят (GIT_WORKTREE_REASON).
      // Для отказа он — та же «отдельная папка» на опоре.
      const anchorFolder: SeparateFolder | null = !folder && gitWorktree && anchorNow ? { hostId: anchorNow, label: machineLabel(config, anchorNow) } : null;
      const workspacePath = info?.workspacePath && worktreeInfo(input.threadId, info).gitWorktree ? info.workspacePath : input.cwd;
      const unitWorkspace = bridgeHost !== null && bridgeHost === anchorNow ? workspacePath : null;
      const holder = deps.sync?.writerOf && projectId
        ? await deps.sync.writerOf({ threadId: input.threadId, projectId, workspace: unitWorkspace }).catch(() => null)
        : null;
      const preferHostId = holder && holder.hostId !== anchorNow && holder.threadIds.some(t => t !== input.threadId) ? holder.hostId : null;
      // Опора с писателем не блокируется — предпочтение нужно, только когда ход ушёл бы
      // на третью машину и ждал там освобождения папки.
      let prefer: string | null = null;
      // Codex-подтред (0.3.5): и маршрут Codex, и откат на «Авто» не держат его на машине
      // родителя (S11) — иначе при исчерпанной машине родителя подтред никуда не идёт.
      // Потолок рассчитывается по предкам; сохраняем его для быстрой проверки автоповтора.
      const capped = await capToCeiling(config, input.threadId, info, profileId);
      const ceiling = capped.ceiling;
      if ((stored.ceiling ?? null) !== ceiling) stored = { ...stored, ceiling };
      if (capped.note) { settingsNote = settingsNote ? `${settingsNote} ${capped.note}` : capped.note; profileId = capped.profileId; }
      const codexRouted = isSubthreadCodexId(profileId) || isChainSubprofileId(profileId);
      const selection = (at: number, guardFolder = true) => ({
        preferHostId: prefer, ignoreHome: codexRouted, ceiling, bridgeHostId: bridgeHost,
        config, requestedModel: profileId, accounts: deps.accounts(), thread: { ...engine, skippedStepIds: [...cardSkipped, ...skipped], consents: [...engine.consents, ...forever] },
        health: guardFolder ? worktreeGuard(withObserved(deps.health(config, input.threadId), stored.observed, at, stored.modelBlocks), config, worktree, folder) : withObserved(deps.health(config, input.threadId), stored.observed, at, stored.modelBlocks), now: at,
        running: (stepId: string) => activeTurns.count(stepId, input.threadId, at),
      });
      let decidedWith = selection(deps.now());
      const decide = (at: number) => {
        decidedWith = selection(at);
        return selectStep(decidedWith);
      };
      const pick = (at = deps.now()): Decision => {
        prefer = null;
        let d = decide(at);
        if (preferHostId && (d.kind === 'run' || d.kind === 'confirm') && d.hostId !== anchorNow && d.hostId !== preferHostId) {
          prefer = preferHostId;
          d = decide(at);
        }
        return d;
      };
      mark('машина, согласия, писатель');
      let decision: Decision = pick();
      /** 0.4.24: строка ленты — возврат не сделан, потому что квоту ступени возврата прочитать не удалось. */
      let returnNote: RouteNote | null = null;
      if (deps.freshenLimits) {
        const context = selection(deps.now());
        const profile = resolveProfile(config, profileId);
        const plan = buildPlan(context);
        const candidates = new Map<string, boolean>();
        if (input.refreshQuota && !('kind' in profile)) {
          for (const { step, excluded } of profileSteps(config, profile)) {
            if (step.enabled && !excluded) candidates.set(step.id, true);
          }
        } else if (Array.isArray(plan)) {
          for (const attempt of plan) {
            if (attempt.skip || context.thread.skippedStepIds.includes(attempt.stepId)) continue;
            const health = context.health(attempt.stepId, attempt.modelId);
            if (health.available) candidates.set(attempt.stepId, Boolean(candidates.get(attempt.stepId) || health.unknown));
            if ((decision.kind === 'run' || decision.kind === 'confirm') &&
                attempt.stepId === decision.stepId && attempt.modelId === decision.modelId) break;
          }
        }
        // 0.4.24: ступень, на которую тред должен вернуться, но квота её неизвестна (S4 не даёт
        // вернуться по «неизвестно»), — читается надёжно: свой срок и один повтор.
        const back = decision.kind === 'run' ? decision.pendingReturn : null;
        // Правило «не раньше N минут после перехода» ещё держит — читать надёжно незачем.
        const gateOpen = context.thread.switchedAt === null || deps.now() - context.thread.switchedAt >= config.policies.returnAfterMinutes * 60_000;
        const backUnknown = back && gateOpen ? context.health(back.stepId, back.modelId).unknown : false;
        const list: FreshenCandidate[] = [...candidates].map(([stepId, unknown]) => ({ stepId, unknown }));
        if (back && backUnknown) {
          const at = list.findIndex(c => c.stepId === back.stepId);
          const item: FreshenCandidate = { stepId: back.stepId, unknown: true, returnTo: true, modelId: back.modelId };
          if (at === -1) list.push(item); else list[at] = item;
        }
        const freshened = await deps.freshenLimits(config, list, input.refreshQuota === true)
          .catch(error => { warn(`свежие лимиты перед ходом: ${String(error)}`); return undefined; });
        decision = pick();
        mark('свежие лимиты профиля');
        const failed = back && freshened ? freshened.failed.find(f => f.stepId === back.stepId) : undefined;
        if (failed && decision.kind === 'run' && decision.pendingReturn?.stepId === back!.stepId) {
          const name = (t: { stepId: string; hostId: string; providerId: string; modelId: string | null }) => {
            const l = stageLabel(config, t);
            return [l.machine, l.provider].filter(Boolean).join(' · ');
          };
          returnNote = { kind: 'notice', stepId: back!.stepId,
            message: `Остался на ${name(decision)}: квоту ${name(back!)} прочитать не удалось (${failed.reason}) — вернусь, когда она прочитается.`.slice(0, 300) };
          warn(`ход ${input.threadId}: возврат на ${back!.stepId} не сделан — квота не прочитана: ${failed.reason}`);
        }
      }
      // Правило потомков исчерпано, выключено или не приняло ход: режим `fallback` — ход по
      // «Авто» без S11; `wait` (по умолчанию) — ждать сброса или спросить владельца (0.3.5).
      // Неизвестная квота Codex — не повод (профиль пробует ступень, onUnknown: try).
      // Занятая ступень (maxConcurrent) — тоже не повод: подтред ждёт места, как все.
      let codexFallback: string | null = null;
      // 0.5.0: при потолке подтреда откат не действует — подтред не поднимается выше родителя.
      if (rule?.onExhausted === 'fallback' && profileId === rule.profileId && !ceiling) {
        const codexSteps = config.steps.filter(st => st.enabled && st.providerId === 'codex').map(st => st.id);
        const allSkipped = codexSteps.length > 0 && codexSteps.every(id => skipped.includes(id) || cardSkipped.includes(id));
        const reason = codexFallbackReason(decision, utcTime) === null ? null : allSkipped ? 'вход на ступени Codex не удался' : codexFallbackReason(decision, utcTime);
        if (reason) {
          codexFallback = codexUnavailableLine(reason);
          profileId = SUBTHREAD_FALLBACK_PROFILE_ID;
          decision = pick();
        }
      }
      const busyNotes: RouteNote[] = [];
      if (returnNote) busyNotes.push(returnNote);
      if (codexFallback && !stored.codexFallback) busyNotes.push({ kind: 'notice', message: codexFallback.slice(0, 300) });
      // Машина родителя ушла из каскада — правило S11 не держит подтред (0.3.1).
      if (!codexRouted && parentHomeMissing(config, engine)) {
        const home = engine.homeHostId!;
        const name = config.machines.find(m => m.hostId === home)?.label ?? deps.hostName?.(home) ?? home;
        busyNotes.push({ kind: 'notice', message: `Машина родителя ${name} не в каскаде — иду по профилю.` });
      }
      // Ступень занята (maxConcurrent, onBusy: wait): ход ждёт освобождения со строкой в ленте.
      if (decision.kind === 'wait' && decision.reason === 'busy') {
        const step = config.steps.find(st => st.id === (decision as { stepId: string | null }).stepId);
        const machine = step ? machineLabel(config, step.hostId) : 'ступени';
        const started = deps.now();
        const limitMs = deps.stepBusyWaitMs ?? 30 * 60_000;
        const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
        if (step) {
          const context = selection(started);
          prep.begin(input.threadId, { reason: 'start', from: null, to: stageLabel(config, { stepId: step.id, hostId: step.hostId, providerId: step.providerId, modelId: null }),
            stepId: step.id, plan: timelinePlan(context, routeAttempts(context, null, cardSkipped)) });
        }
        while (decision.kind === 'wait' && decision.reason === 'busy' && deps.now() - started < limitMs) {
          prep.attempt(input.threadId, `Жду: на ${machine} уже ${decision.running ?? step?.maxConcurrent ?? ''} ход(ов) · ${Math.round((deps.now() - started) / 1000)} с`);
          await sleep(BUSY_RECHECK_MS);
          decision = decide(deps.now());
        }
        prep.attempt(input.threadId, null);
        if (decision.kind === 'wait' && decision.reason === 'busy') {
          const note = `Жду: на ${machine} уже ${decision.running ?? ''} ход(ов) (предел ${step?.maxConcurrent ?? '—'}) — не освободилась за ${Math.round(limitMs / 60_000)} мин.`;
          return { action: 'refuse', retryable: true, message: refusalText('ступень занята', note), notes: [{ kind: 'wait', cause: 'recheck', until: null, note, ...(step ? { stepId: step.id } : {}) }] };
        }
        busyNotes.push({ kind: 'wait', cause: 'recheck', until: null, note: `Ждал свободного места на ${machine} ${Math.round((deps.now() - started) / 1000)} с (предел ходов ${step?.maxConcurrent ?? '—'}).` });
      }

      const save = (next: StoredThreadState) => deps.save(input.threadId, next).catch(error => warn(`состояние треда: ${String(error)}`));

      // 0.6.8: тред в отдельной папке на машине моста — ступени других машин недоступны (worktreeGuard).
      // Ход не нашёл ступени только из-за этого — понятный отказ с папкой проекта на этой машине.
      // 0.6.11: то же для git worktree на опоре, когда ход иначе получил бы отказ «Все ступени
      // недоступны» (закреплена ступень другой машины). Ожидание сброса на опоре не подменяем.
      const guarded = folder ?? (anchorFolder && (decision.kind === 'ask-owner' || decision.kind === 'unavailable') ? anchorFolder : null);
      if (guarded && decision.kind !== 'run' && decision.kind !== 'confirm') {
        const open = selectStep(selection(deps.now(), false));
        if ((open.kind === 'run' || open.kind === 'confirm') && open.hostId !== guarded.hostId) {
          const label = stageLabel(config, open);
          const projectPath = projectId && deps.sync?.projectFolderOn ? await deps.sync.projectFolderOn(projectId, guarded.hostId).catch(() => null) : null;
          const message = separateFolderRefusal(guarded, `${label.provider ?? 'ступень'} · ${label.machine}`, projectPath);
          return { action: 'refuse', retryable: false, message, notes: [{ kind: 'problem', message: message.slice(0, 300), stepId: open.stepId }] };
        }
      }

      if (decision.kind === 'unavailable') {
        const reason = decision.reason === 'no-steps' || decision.reason === 'above-ceiling'
          ? `${explainNoSteps({ config, requestedModel: profileId, accounts: deps.accounts(), thread: engine, ignoreHome: codexRouted, ceiling, bridgeHostId: bridgeHost })}.`
          : decision.detail ? `${decision.detail}.` : REFUSE_TEXT[decision.reason] ?? 'не найдена ступень для хода.';
        const message = refusalText('настройки', reason);
        return { action: 'refuse', retryable: false, message, notes: [{ kind: 'problem', message: message.slice(0, 300), note: REFUSAL_ACTIONS }] };
      }
      if (decision.kind === 'wait') {
        await save({ ...stored, profileId, engine: nextThreadState(engine, decision, now) });
        const note = decision.reason === 'exhausted' ? 'Лимиты исчерпаны на всех ступенях — жду сброса.'
          : decision.catalog ? 'Список моделей машин ещё не получен (BB или каскад только что перезапустились) — перепроверю через минуту и повторю ход сам.'
          : decision.offline ? 'Машина ступени не на связи — перепроверю через минуту и повторю ход сам.'
          : 'Квота ступеней неизвестна — перепроверю позже.';
        // 0.4.6 (Д10): отказ ожидания — как лимит: provider-retry спросит доступность (blocked до
        // сброса) и повторит ход сам. До 0.4.6 — код 75 без повтора, тред в error.
        return { action: 'refuse', retryable: true, retryAs: 'limit', message: refusalText('лимиты', `${note} До ${new Date(decision.until).toISOString()}.`), notes: [{ kind: 'wait', cause: decision.reason === 'exhausted' ? 'reset' : 'recheck', until: decision.until, note, ...(decision.stepId ? { stepId: decision.stepId } : {}) }] };
      }
      if (decision.kind === 'ask-owner') {
        const message = decision.reason === 'wait-too-long'
          ? 'Все ступени исчерпаны, а ближайший сброс позже порога ожидания — нужен ваш выбор.'
          : 'Все ступени недоступны, срок сброса неизвестен — нужен ваш выбор.';
        const text = refusalText('лимиты', message);
        return { action: 'refuse', retryable: false, message: text, notes: [{ kind: 'problem', message: text.slice(0, 300), note: REFUSAL_ACTIONS }] };
      }
      if (decision.kind === 'confirm') {
        // Карточка подтверждения: её показывает исполнитель (мост, timeline/
        // requestConfirmation) в этом же ходе; ответ — answerConfirmation, затем routeTurn снова.
        const to = stageLabel(config, decision);
        const prev = stored.lastRun;
        const from = prev ? stageLabel(config, prev) : null;
        const order = (stepId: string) => config.steps.findIndex(s => s.id === stepId);
        const crossProvider = prev !== null && prev.providerId !== decision.providerId;
        const nativeSession = stored.native?.sessions[decision.providerId];
        const prompt: ConfirmPrompt = {
          stepId: decision.stepId,
          continuing: decision.continuing,
          returning: prev !== null && !decision.continuing && order(decision.stepId) < order(prev.stepId),
          from: decision.continuing ? null : from,
          to,
          reason: confirmReason(decision, from).slice(0, 300),
          handoff: crossProvider
            ? (nativeSession ? `${providerLabel(decision.providerId)}: прежняя сессия + события треда после неё` : `${providerLabel(decision.providerId)}: новая сессия со сводкой треда`)
            : null,
          threadUntil: decision.triggerResetAt,
          allowForever: true,
        };
        // 0.4.14: почему карточка ведёт не на первую ступень — строкой в ленте.
        const skippedLine = skippedStepsLine(decidedWith, decision, stepId => stepTitle(config, stepId), routeAttempts(decidedWith, decision, cardSkipped));
        return { action: 'confirm', prompt, providerId: decision.providerId, notes: [{ kind: 'state', phase: 'waiting', stage: to, stepId: decision.stepId, profileId }, ...(skippedLine ? [{ kind: 'notice' as const, message: skippedLine.slice(0, 300) }] : [])] };
      }

      // decision.kind === 'run'
      mark('решение');
      flushMarks(decision.stepId);
      const notes: RouteNote[] = [];
      const context = decidedWith;
      const attempts = routeAttempts(context, decision, cardSkipped);
      const plan = timelinePlan(context, attempts);
      // 0.6.19: ступень выше выбранной пропущена только из-за отдельной папки треда (worktreeGuard) —
      // одна строка на тред с подсказкой запуска на её машине вместо обезличенного «недоступна».
      let folderLine: string | null = null;
      const folderGuard = folder ?? anchorFolder;
      if (folderGuard && !stored.folderNoted) {
        const open = selectStep(selection(deps.now(), false));
        if ((open.kind === 'run' || open.kind === 'confirm') && open.hostId !== folderGuard.hostId && open.stepId !== decision.stepId) {
          const projectPath = projectId && deps.sync?.projectFolderOn ? await deps.sync.projectFolderOn(projectId, open.hostId).catch(() => null) : null;
          folderLine = separateFolderSkipLine(folderGuard, stageLabel(config, open), Boolean(info?.parentThreadId), projectPath).slice(0, 300);
        }
      }
      if (folderLine) notes.push({ kind: 'notice', message: folderLine });
      // 0.4.2: ход не на лучшей модели плана — причина одной строкой.
      const downgrade = folderLine ? null : downgradeReason(context, decision, stepId => { const st = config.steps.find(x => x.id === stepId); return st ? machineLabel(config, st.hostId) : stepId; },
      (rowKey, providerId) => (rowKey ? config.models.find(r => r.key === rowKey)?.displayName.split(/\s+/u)[0] : null) ?? providerLabel(providerId));
      if (downgrade) notes.push({ kind: 'notice', message: downgrade.slice(0, 300) });
      else if (!folderLine) {
        // 0.4.14: та же модель, но не первая ступень — какие пропущены и почему.
        const skippedLine = skippedStepsLine(context, decision, stepId => stepTitle(config, stepId), attempts);
        // Только при смене ступени: тред, который стоит на своей ступени, строку каждый ход не получает.
        const isSwitch = stored.lastRun === null || stored.lastRun.stepId !== decision.stepId;
        if (skippedLine && isSwitch) notes.push({ kind: 'notice', message: skippedLine.slice(0, 300) });
      }
      const to = stageLabel(config, decision);
      if (!input.probe && bridgeProviderOf(decision.providerId) !== input.provider) {
        // Другой провайдер (Claude ↔ Codex): его ход ведёт штатный мост другого
        // провайдера со своей нативной сессией — мост каскада переключает его на
        // turn/start (peekProvider). Сюда попадает только гонка (например,
        // «Пропустить ступень» в карточке привёл к ступени другого провайдера):
        // ход не идёт, следующее сообщение мост отдаст нужному провайдеру.
        // Ход уже в мосту другого провайдера: отказ уходит штатному мосту как лимит,
        // provider-retry спрашивает доступность (ready) и повторяет ход — мост каскада
        // отдаёт повтор мосту ${decision.providerId}; согласие на ступень переживает повтор.
        const message = `Переход на ${to.provider ?? decision.providerId} · ${to.machine}: ход повторится автоматически уже на ${to.provider ?? decision.providerId}.`;
        // 0.5.0: профиль запоминается и здесь — повтор (provider-retry) считается по нему, а не по профилю по умолчанию.
        await save({ ...stored, profileId, carryConsent: stored.carryConsent && stored.carryConsent.stepId === decision.stepId ? stored.carryConsent : null });
        return { action: 'refuse', retryable: true, retryAs: 'limit', message, notes: [{ kind: 'switch', reason: decision.returning ? 'return' : 'limit', from: stored.lastRun ? stageLabel(config, stored.lastRun) : null, to, stepId: decision.stepId, plan, ...ownerZone(config) }] };
      }
      // 0.6.19: строка о папке показана — больше не повторять (сохранится с ходом ниже).
      if (folderLine && !input.probe) stored = { ...stored, folderNoted: true };
      const prev = stored.lastRun;
      const local = bridgeHost !== null && decision.hostId === bridgeHost;
      const fromStage = prev ? stageLabel(config, prev) : null;
      const fromHealth = prev ? withObserved(deps.health(config, input.threadId), stored.observed, now)(prev.stepId, prev.modelId) : null;
      // Смена ступени считается и по прошлому ходу (lastRun): состояние движка могло не
      // увидеть ход другого провайдера, а строка перехода нужна при любой смене —
      // машины, провайдера (Codex → Claude) или аккаунта.
      const order = (stepId: string) => config.steps.findIndex(s => s.id === stepId);
      // Та же ступень, что в прошлом ходе (например, подъём CLI после простоя), —
      // не переход: иначе в ленте «Сбой на Mac → Mac» (S9, 0.2.13).
      const changed = prev !== null ? prev.stepId !== decision.stepId : decision.switched;
      const returning = decision.returning || (prev !== null && changed && order(decision.stepId) !== -1 && order(prev.stepId) !== -1 && order(decision.stepId) < order(prev.stepId));
      // Прошлой ступени или её машины больше нет в настройках — это не сбой и не «не на связи» (0.3.3).
      const prevRemoved = prev !== null && (order(prev.stepId) === -1 || !config.machines.some(m => m.hostId === prev.hostId && m.enabled));
      const switchReason = prevRemoved && changed ? 'removed' : skipped.length > 0 ? 'unavailable' : prev === null ? 'start' : returning ? 'return' : fromHealth?.exhausted ? 'limit' : fromHealth && (!fromHealth.available || fromHealth.unknown) ? 'unavailable' : 'error';
      const window = fromHealth?.window?.slice(0, 60);
      const resetAt = fromHealth?.resetEstimated ? null : fromHealth?.resetsAt ?? null;
      if (changed || prev === null && !local || skipped.length > 0) {
        notes.push({ kind: 'switch', reason: switchReason, from: fromStage, to, resetAt, ...(window ? { window } : {}), ...(plan ? { plan } : {}), stepId: decision.stepId, ...ownerZone(config) });
      }

      let cwd: string | null = null;
      let env: Record<string, string> = {};
      const anchor = anchorHostId(config);
      // Опора на чужой машине (мост не на опоре) тоже готовится через sync: так ход
      // получает папку проекта на опоре, а не путь машины моста.
      // 0.6.8: ступень на машине моста в отдельной папке треда — ход прямо в этой папке, без реле:
      // реплика проекта на этой машине — другая папка, а папки треда нет больше нигде.
      const ownFolder = folder !== null && decision.hostId === folder.hostId;
      const needsSync = deps.sync !== null && projectId !== '' && !ownFolder && (decision.hostId !== anchor || stored.pendingFlushHostId !== null || !local);
      // Единица синхронизации — рабочая папка треда (cwd моста), а не папка проекта:
      // ход треда никогда не пишет в чужой checkout. Мост на опоре — его cwd и есть
      // папка на опоре. Определить её нельзя — отказ, а не основная папка проекта.
      let workspace = unitWorkspace;
      if (gitWorktree && needsSync && workspace === null && anchor && decision.hostId === anchor) {
        if (await deps.sync?.worktreeOnAnchor?.(workspacePath, anchor).catch(() => false)) workspace = workspacePath;
      }
      if (needsSync) {
        const unknownWorkspace = workspace !== null ? null : bridgeHost === null
          ? 'машина треда не определена (нет окружения треда)'
          : bridgeHost !== anchor && (gitWorktree || info?.isolatedWorkspace !== false)
            ? `отдельная папка треда находится на ${machineLabel(config, bridgeHost)}, её рабочая копия на опоре ${anchor ? machineLabel(config, anchor) : '—'} недоступна`
            : null;
        if (unknownWorkspace) {
          const message = refusalText('синхронизация', `рабочая папка треда не определена — ${unknownWorkspace}. Чужую папку ход не трогает.`);
          return { action: 'refuse', retryable: false, message, notes: [...notes, { kind: 'problem', message: message.slice(0, 300), stage: to, stepId: decision.stepId, note: REFUSAL_ACTIONS }] };
        }
        let consentNeeded: { machine: string; hostId: string; text: string } | null = null;
        let sshUnreachable: string | null = null;
        // Строка подготовки в ленте: запускатель опрашивает turnProgress, пока ждёт решения.
        // Та же ступень, что в прошлом ходе (подъём CLI после простоя), — строка
        // обычного хода «Ход на Mac · …», а не перехода «Сбой на Mac → Mac» (S9, 0.2.13).
        const prepAsSwitch = changed || prev === null || skipped.length > 0;
        prep.begin(input.threadId, { reason: prepAsSwitch ? switchReason : 'start', from: prepAsSwitch ? fromStage : null, to, stepId: decision.stepId, plan, resetAt, window });
        // 0.4.2: вся подготовка (повторы, мастер) — не дольше prepDeadlineMs; дольше — отказ с причиной.
        const prepStarted = deps.now();
        const deadline = deps.prepDeadlineMs ?? 5 * 60_000;
        let lastStep = 'подготовка';
        const timedOut = (): SyncOutcome => ({ ok: false, reason: 'timeout', message: `подготовка ${to.machine} дольше ${Math.round(deadline / 60_000)} мин (шаг: ${lastStep}) — ход не начат`, conflicts: [], timings: [], notices: [] });
        const prepareOnce = (): Promise<SyncOutcome> => {
          const left = deadline - (deps.now() - prepStarted);
          if (left <= 0) return Promise.resolve(timedOut());
          const run = deps.sync!.prepareTurn({ threadId: input.threadId, projectId, workspace }, { hostId: decision.hostId }, event => { if (event.kind === 'step') lastStep = event.step; prep.event(input.threadId, event); }).catch(error => ({
            ok: false as const, reason: 'error', message: error instanceof Error ? error.message : String(error), conflicts: [], timings: [], notices: [],
          }));
          return Promise.race([run, new Promise<SyncOutcome>(resolve => { const t = setTimeout(() => resolve(timedOut()), left); (t as { unref?: () => void }).unref?.(); })]);
        };
        const sleep = deps.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
        // Сбой шага (обрыв SSH, ошибка Mutagen, машина уснула) — повтор с паузой, без молчаливого ожидания.
        const retries = deps.prepRetries ?? 2;
        // 0.4.14: обрыв связи с машиной — отдельные повторы с нарастающей паузой и проверкой связи.
        let lostMs = 0;
        let lostTries = 0;
        const reconnect = async (failed: SyncOutcome): Promise<SyncOutcome> => {
          const pauses = deps.unreachableRetryPausesMs ?? UNREACHABLE_RETRY_PAUSES_MS;
          const lostAt = deps.now();
          let result = failed;
          for (let i = 0; i < pauses.length && isConnectivityFailure(result) && deps.now() - prepStarted < deadline; i += 1) {
            const pause = pauses[i]!;
            prep.attempt(input.threadId, `${to.machine}: нет связи с машиной — повтор ${i + 1}/${pauses.length} через ${waitedText(pause)}`);
            prep.reconnect(input.threadId, { machine: to.machine, attempt: i + 1, of: pauses.length, startedAt: lostAt, nextAt: deps.now() + pause });
            await sleep(pause);
            lostTries = i + 1;
            const online = deps.hostConnected ? await deps.hostConnected(decision.hostId).catch(() => null) : null;
            // Машина всё ещё не на связи по списку BB — подготовку не дёргаем, ждём дальше.
            if (online === false && !result.ok) { result = { ...result, message: `${to.machine} не на связи (Host is not connected)` }; continue; }
            result = await prepareOnce();
          }
          lostMs += deps.now() - lostAt;
          prep.reconnect(input.threadId, null);
          return result;
        };
        const prepare = async (): Promise<SyncOutcome> => {
          let result: SyncOutcome = await prepareOnce();
          for (let attempt = 1; attempt <= retries && !result.ok && result.reason === 'error' && !isConnectivityFailure(result) && deps.now() - prepStarted < deadline; attempt += 1) {
            prep.attempt(input.threadId, `повтор ${attempt + 1}/${retries + 1}: ${result.message.slice(0, 100)}`);
            await sleep(deps.prepRetryPauseMs ?? 5_000);
            result = await prepareOnce();
          }
          if (isConnectivityFailure(result)) result = await reconnect(result);
          prep.attempt(input.threadId, null);
          return result;
        };
        let outcome: SyncOutcome = await prepare();
        // Плагин переустановлен посреди подготовки: прежний экземпляр больше не может звать
        // машины. Повтор хода штатным автоповтором уже на новой версии.
        if (!outcome.ok && RETIRED.test(outcome.message)) {
          const message = 'Плагин «Каскад подписок» обновился во время подготовки хода — ход повторится автоматически на новой версии.';
          return { action: 'refuse', retryable: true, retryAs: 'overload', message, notes: [{ kind: 'problem', message, stage: to, stepId: decision.stepId }] };
        }
        // Машина не настроена (нет SSH, Mutagen, папки) — недостающие шаги мастера сейчас, затем ещё раз.
        if (!outcome.ok && (outcome.reason === 'not-configured' || outcome.reason === 'error') && !isConnectivityFailure(outcome) && deps.ensureMachine) {
          prep.attempt(input.threadId, `настройка ${to.machine}: мастер`);
          const ensured = await deps.ensureMachine(decision.hostId).catch((error: unknown) => ({ ok: false, message: String(error), consent: null as string | null, unreachable: false }));
          if (ensured.ok) outcome = await prepare();
          else if (ensured.consent) {
            outcome = { ok: false, reason: 'not-configured', message: `Нужно разрешение: ${ensured.consent}`, conflicts: [], timings: [], notices: [] };
            consentNeeded = { machine: to.machine, hostId: decision.hostId, text: ensured.consent };
          } else if (ensured.unreachable) {
            // 0.6.25: машина на связи с BB, но до опоры по SSH не достучаться (ключ стоит) — как «нет связи».
            sshUnreachable = `${to.machine}: ${ensured.message.replace(/^ssh: /u, '')}`.slice(0, 600);
            outcome = { ...outcome, reason: 'error', message: sshUnreachable };
          } else outcome = { ...outcome, message: `${outcome.message} · мастер: ${ensured.message}`.slice(0, 600) };
        }
        // Папку пишет другой живой тред: ждём его конца с таймаутом, а не роняем ход.
        const waitStarted = deps.now();
        const busyWaitMs = deps.busyWaitMs ?? 10 * 60_000;
        while (!outcome.ok && outcome.reason === 'busy' && deps.now() - waitStarted < busyWaitMs) {
          prep.attempt(input.threadId, `${await holderLine(input.threadId, projectId, workspace, config)} · ${Math.round((deps.now() - waitStarted) / 1000)} с`);
          await sleep(10_000);
          outcome = await prepare();
        }
        const waited = deps.now() - waitStarted;
        if (!outcome.ok && outcome.reason === 'busy') {
          const message = `${refusalText(`синхронизация ${to.machine}`, outcome.message)} — не освободилась за ${Math.round(waited / 60_000)} мин. Повторите ход, когда тот тред закончит.`;
          notes.push(...syncNotes(config, outcome), { kind: 'problem', message: message.slice(0, 300), stage: to, stepId: decision.stepId, note: REFUSAL_ACTIONS });
          return { action: 'refuse', retryable: true, message, notes };
        }
        if (waited >= 10_000) notes.push({ kind: 'wait', cause: 'recheck', until: null, note: `Ждал освобождения рабочей папки ${Math.round(waited / 1000)} с`, stepId: decision.stepId });
        notes.push(...syncNotes(config, outcome));
        // 0.4.2: папку проекта нельзя синхронизировать (домашний каталог, корень, ключи, размер) —
        // ход только на ступенях опоры, со строкой в ленте.
        if (!outcome.ok && outcome.reason === 'unsafe') {
          const anchorSteps = new Set(config.steps.filter(st => st.hostId === anchor).map(st => st.id));
          const away = config.steps.filter(st => !anchorSteps.has(st.id)).map(st => st.id);
          const line: RouteNote = { kind: 'notice', message: `${outcome.message.slice(0, 220)} — ход только на ${anchor ? machineLabel(config, anchor) : 'опоре'}`.slice(0, 300) };
          if (anchorSteps.size > 0 && !skipped.includes(away[0] ?? '')) {
            const next = await routeOnce(input, [...new Set([...skipped, ...away])]);
            return { ...next, notes: [line, ...next.notes] };
          }
          const message = refusalText(`синхронизация ${to.machine}`, `${outcome.message}; на опоре ступеней нет`);
          return { action: 'refuse', retryable: false, message, notes: [...notes, line, { kind: 'problem', message: message.slice(0, 300), stage: to, stepId: decision.stepId, note: REFUSAL_ACTIONS }] };
        }
        if ((isConnectivityFailure(outcome) || sshUnreachable) && skipped.length < config.steps.length) {
          // 0.4.14: машина не вернулась за повторы — её ступени вне выбора UNREACHABLE_HOLD_MS
          // (для всех тредов), ход идёт заново по обычным правилам: run, карточка или ожидание.
          const at = deps.now();
          unreachable.set(decision.hostId, { until: at + UNREACHABLE_HOLD_MS, since: at - lostMs, waitedMs: lostMs });
          persistUnreachable();
          const hold = `ступени ${to.machine} пропускаю ${Math.round(UNREACHABLE_HOLD_MS / 60_000)} мин`;
          const why = sshUnreachable
            ? `${sshUnreachable.slice(0, 200)}; ${hold}`
            : `${to.machine}: нет связи с машиной — ждал ${waitedText(lostMs)} (${lostTries} повт.); ${hold}`;
          const line: RouteNote = { kind: 'problem', message: why.slice(0, 300), stage: to, stepId: decision.stepId };
          prep.attempt(input.threadId, `${to.machine} без связи → следующая ступень`);
          const next = await routeOnce(input, [...skipped, decision.stepId]);
          if (next.action !== 'refuse') return { ...next, notes: [...notes, line, ...next.notes] };
          const others = next.message.replace(/^Ход не запущен: Каскад подписок → /u, '');
          const message = sshUnreachable
            ? refusalText(`связь с ${to.machine}`, `${sshUnreachable.replace(`${to.machine}: `, '').slice(0, 240)}; другие ступени: ${others}`)
            : refusalText(`связь с ${to.machine}`, `нет связи с машиной (ждал ${waitedText(lostMs)}); другие ступени: ${others}`);
          return { ...next, message, notes: [...notes, line, ...next.notes] };
        }
        if (!outcome.ok) {
          // Подготовка на этой ступени не удалась и не из-за конфликта файлов:
          // ступень пропускается в этом ходе, берётся следующая разрешённая (сколько ни есть).
          if (FALLBACK_REASONS.has(outcome.reason) && skipped.length < config.steps.length) {
            const skipNote: RouteNote = consentNeeded
              ? { kind: 'problem', message: `Нужно разрешение для ${consentNeeded.machine} — ступень пропущена в этом ходе`, stage: to, stepId: decision.stepId, note: `${consentNeeded.text} Разрешить: Настройки → «Каскад подписок» → Машины → «Настроить» или bb subscriptions-cascade setup --machine ${consentNeeded.machine} --allow-ssh`.slice(0, 300) }
              : { kind: 'problem', message: `${to.machine}: подготовка не удалась (${outcome.message.slice(0, 200)}) — ступень пропущена, беру следующую`.slice(0, 300), stage: to, stepId: decision.stepId };
            prep.attempt(input.threadId, `${to.machine} пропущена → следующая ступень`);
            const next = await routeOnce(input, [...skipped, decision.stepId]);
            if (next.action === 'run') return { ...next, notes: [...notes, skipNote, ...next.notes] };
          }
          const message = refusalText(`синхронизация ${to.machine}`, outcome.message);
          notes.push({ kind: 'problem', message: message.slice(0, 300), stage: to, stepId: decision.stepId, note: consentNeeded ? `Разрешить: bb subscriptions-cascade setup --machine ${consentNeeded.machine} --allow-ssh · или Настройки → «Каскад подписок» → «Настроить»` : REFUSAL_ACTIONS });
          // Ход не передан (S9): ступень и состояние треда не меняются.
          return { action: 'refuse', retryable: false, message, notes };
        }
        if (!local) cwd = outcome.cwd;
        env = outcome.env;
      }

      if (!local && cwd === null) {
        // Чужая машина без общего пути: папки моста там нет (ENOENT при запуске).
        const why = projectId === '' ? 'проект треда не определён' : deps.sync === null ? 'синхронизация файлов недоступна' : 'общий путь проекта не подготовлен';
        const message = refusalText('маршрут', `ход на ${to.machine}: ${why}. Проверьте «Файлы» и «Машины» в настройках каскада.`);
        notes.push({ kind: 'problem', message: message.slice(0, 300), stage: to, stepId: decision.stepId, note: REFUSAL_ACTIONS });
        return { action: 'refuse', retryable: false, message, notes };
      }
      if (!needsSync && local && bridgeHost === anchor && projectId) {
        const warning = await deps.sync?.refreshProjectNote?.({ threadId: input.threadId, projectId, workspace });
        if (warning) notes.push({ kind: 'notice', message: warning.slice(0, 300) });
      }
      let attachmentPaths: { from: string; to: string } | null = null;
      if (bridgeHost && !local && !input.deferAttachments) {
        const transfer = await deps.sync?.copyThreadAttachments?.(input.threadId, bridgeHost, decision.hostId);
        addAttachmentNotes(notes, transfer, to, decision.stepId, plan);
        attachmentPaths = transfer?.relocated ?? null;
      } else if (bridgeHost && !local) {
        // Codex: вложения переносятся на каждом ходе (syncTurn), а пути переводит реле — узнаём место сейчас.
        attachmentPaths = await deps.sync?.attachmentPaths?.(input.threadId, bridgeHost, decision.hostId).catch(() => null) ?? null;
      }
      // 0.6.5: хранилище треда моста → ступени; реле переводит его раньше папки проекта.
      const storagePaths = bridgeHost && !local ? await deps.sync?.threadStoragePaths?.(input.threadId, bridgeHost, decision.hostId).catch(() => null) ?? null : null;
      // 0.6.13: пути проекта в выводе агента — в копию проекта на машине треда.
      const homePaths = bridgeHost && !local && projectId ? await deps.sync?.homePaths?.({ threadId: input.threadId, projectId, workspace }, bridgeHost, decision.hostId).catch(() => null) ?? null : null;
      notes.unshift(...busyNotes);
      if (settingsNote) notes.unshift({ kind: 'notice', message: settingsNote.slice(0, 300) });
      // Строки, оставленные этому треду другими (0.3.4: «подтред на Claude» от подтреда).
      const inbox = await takeThreadNotes(input.threadId);
      notes.unshift(...inbox.map((message): RouteNote => ({ kind: 'notice', message: message.slice(0, 300) })));
      if (codexFallback && !stored.codexFallback && info?.parentThreadId) {
        const title = await deps.threadTitle?.(input.threadId).catch(() => null);
        await pushThreadNote(info.parentThreadId, `Подтред ${title ? `«${title.slice(0, 60)}»` : input.threadId}: ${codexFallback}`);
      }
      activeTurns.start(decision.stepId, input.threadId, deps.now());
      const cut = interruptedNote(config, stored.interrupted ?? null, decision.hostId, now);
      // 0.4.16: машина прерванного хода снова на связи — запускатель заберёт оттуда хвост
      // сессии до хода; строка о потере — только если забрать не выйдет.
      const pullSession = cut ? await sessionPullFor(config, stored.interrupted ?? null, decision.providerId, now) : null;
      if (cut && !pullSession) notes.push({ kind: 'problem', message: cut.slice(0, 300), stage: to, stepId: decision.stepId });
      notes.push({ kind: 'run', stage: to, stepId: decision.stepId, plan });
      notes.push({ kind: 'state', phase: 'running', stage: to, stepId: decision.stepId, profileId });
      const seed = decision.providerId === 'claude-code' ? await adoptSeedOf(input.threadId, stored) : null;
      await save({
        ...stored, profileId,
        engine: nextThreadState(engine, decision, now),
        lastRun: { stepId: decision.stepId, hostId: decision.hostId, providerId: decision.providerId, modelId: decision.modelId, at: now },
        pendingFlushHostId: decision.hostId !== anchor && needsSync ? decision.hostId : stored.pendingFlushHostId,
        workspace,
        carryConsent: stored.carryConsent && stored.carryConsent.stepId === decision.stepId ? null : stored.carryConsent ?? null,
        ...(seed ? { seed } : {}),
        ...(rule ? { codexFallback: codexFallback !== null } : {}),
        inherited: rule,
        interrupted: null,
      });
      // Тред знает, что он на каскаде, через окружение CLI ступени (0.3.0), а не через
      // промпт: начало запроса не меняется, кэш промптов не теряется.
      const label = (hostId: string) => config.machines.find(m => m.hostId === hostId)?.label ?? deps.hostName?.(hostId) ?? hostId;
      const where = bridgeHost ? machinesEnv(config, bridgeHost, decision.hostId, label) : {};
      const whereNote = bridgeHost && bridgeHost !== decision.hostId ? whereLine(label(decision.hostId), label(bridgeHost)).slice(0, 600) : null;
      const whereNoteMore = whereNote && bridgeHost ? `[${whereMoreLine(label(decision.hostId), label(bridgeHost))}]`.slice(0, 600) : null;
      const whereNoteFolder = whereNote && cwd && projectId ? `[${whereFolderLine(label(decision.hostId), cwd, [...(workspace ? [workspace.replace(/\/+$/u, '')] : []), ...(homePaths ?? []).map(pair => pair.to)])}]`.slice(0, 600) : null;
      // 0.4.4: правило для подтредов этого треда — в окружение CLI (агент знает о 4 частях до запуска).
      const childRule = descendantsRule(config, requestedProfileId) ?? rule;
      const stageEnv = { ...env, ...cascadeEnv(profileId, decision.stepId), ...where, ...(childRule ? descendantsEnv(childRule.profileId) : {}) };
      return {
        action: 'run', stepId: decision.stepId, hostId: decision.hostId, providerId: decision.providerId, modelId: decision.modelId, local, cwd, env: stageEnv, stage: to, notes,
        ...(whereNote ? { whereNote } : {}),
        ...(whereNoteMore ? { whereNoteMore } : {}),
        ...(whereNoteFolder ? { whereNoteFolder } : {}),
        ...(seed && !seed.done ? { seedSession: { sessionId: seed.sessionId } } : {}),
        ...(pullSession && cut ? { pullSession: { ...pullSession, fallbackNote: cut.slice(0, 600) } } : {}),
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(storagePaths ? { storagePaths } : {}),
        ...(homePaths?.length ? { homePaths } : {}),
      };
    }
  }

  /** Синхронизация хода на закреплённой машине (app-server Codex): без выбора ступени. */
  async function syncTurn(input: { threadId: string; stepId: string; hostId: string; phase: 'prepare' | 'finish' }): Promise<SyncTurnResult> {
    if (input.phase === 'finish') {
      const out = await finishTurn({ threadId: input.threadId, projectId: null, stepId: input.stepId, hostId: input.hostId, exitCode: 0, limits: [] });
      return { ok: true, message: '', cwd: null, notes: out.notes };
    }
    return serial(input.threadId, async () => {
      const config = await deps.loadConfig();
      const stored = await deps.load(input.threadId).catch(() => undefined);
      const info = await deps.threadInfo(input.threadId).catch(() => null);
      const anchor = anchorHostId(config);
      const homeHost = info?.hostId ?? stored?.engine.homeHostId;
      const foreign = input.phase === 'prepare' ? foreignMachineRefusal(config, info?.hostId) : null;
      if (foreign) return { ok: false, message: foreign, cwd: null, notes: [{ kind: 'problem', message: foreign.slice(0, 300) }] };
      // 0.6.8: отдельная папка треда на машине моста, ступень на ней же — ход в этой папке, без реле.
      if (homeHost && input.hostId === homeHost && await separateFolder(config, input.threadId, info, stored?.workspace ?? info?.workspacePath)) {
        return { ok: true, message: '', cwd: null, notes: [] };
      }
      if (anchor && input.hostId !== anchor && worktreeInfo(input.threadId, info, stored?.workspace).gitWorktree) {
        return { ok: false, retryAs: 'limit', message: GIT_WORKTREE_REASON, cwd: null, notes: [{ kind: 'problem', message: GIT_WORKTREE_REASON }] };
      }
      const copyAttachments = async (notes: RouteNote[]) => {
        if (!homeHost || homeHost === input.hostId) return null;
        const transfer = await deps.sync?.copyThreadAttachments?.(input.threadId, homeHost, input.hostId);
        addAttachmentNotes(notes, transfer, { machine: machineLabel(config, input.hostId).slice(0, 80) }, input.stepId.slice(0, 120));
        return transfer?.relocated ?? null;
      };
      // 0.4.6 (Д6): ступень app-server выбрана при его старте. Исчерпана (лимит из хода,
      // тестовая квота), выключена или недоступна — ход отказывает как лимит Codex: штатный
      // мост перезапустит app-server, запускатель выберет ступень заново. Неизвестная квота — не повод.
      if (stored && config.policies.executionMode === 'provider') {
        const now = deps.now();
        const step = config.steps.find(st => st.id === input.stepId);
        const modelId = stored.lastRun?.stepId === input.stepId ? stored.lastRun.modelId : null;
        const health = step ? withObserved(deps.health(config, input.threadId), stored.observed, now, stored.modelBlocks)(input.stepId, modelId) : null;
        const why = !step || !step.enabled ? 'ступень выключена или убрана из каскада'
          : health?.exhausted ? `лимит исчерпан${health.resetsAt ? ` до ${utcTime(health.resetsAt)}` : ''}`
          : health && !health.available ? `недоступна (${(health.reason ?? "причина неизвестна").slice(0, 120)})` : null;
        if (why) {
          const label = step ? stageLabel(config, { stepId: step.id, hostId: step.hostId, providerId: step.providerId, modelId }) : null;
          const message = `${label ? `${label.machine} · ${label.provider ?? 'Codex'}` : 'Ступень Codex'}: ${why} — ход повторится автоматически на следующей ступени.`;
          return { ok: false, retryAs: 'limit', message, cwd: null, notes: [{ kind: 'problem', message: message.slice(0, 300), stepId: input.stepId.slice(0, 120) }] };
        }
      }
      // 0.6.3: первый ход (состояния треда ещё нет) — проект из BB. Ступень на опоре без
      // подготовки — только если мост сам на опоре: мост на другой машине (реле ACP Neon,
      // app-server Codex) получает папку проекта на опоре и синхронизацию, как в routeTurn
      // (`!local`). Раньше реле ACP с моста iTAB на Neon Tru получало cwd: null — «нет папки».
      // Мост на опоре без состояния — как раньше (папка треда там — cwd моста, его здесь нет).
      const bridgeOffAnchor = homeHost !== null && homeHost !== undefined && anchor !== null && homeHost !== anchor;
      const projectId = stored?.engine.projectId || (bridgeOffAnchor ? info?.projectId ?? '' : '');
      const bridgeOnStep = homeHost !== null && homeHost !== undefined && homeHost === input.hostId;
      const pendingFlush = stored?.pendingFlushHostId ?? null;
      const workspace = stored?.workspace ?? null;
      if (deps.sync && projectId && anchor && input.hostId === anchor && !bridgeOnStep && workspace === null
        && (worktreeInfo(input.threadId, info, stored?.workspace).gitWorktree || info?.isolatedWorkspace === true)) {
        const message = refusalText(`синхронизация ${machineLabel(config, input.hostId)}`, `отдельная папка треда находится на ${homeHost ? machineLabel(config, homeHost) : 'машине треда'}, её рабочая копия на опоре недоступна`);
        return { ok: false, message, cwd: null, notes: [{ kind: 'problem', message: message.slice(0, 300), stepId: input.stepId.slice(0, 120), note: REFUSAL_ACTIONS }] };
      }
      if (!deps.sync || !projectId || (input.hostId === anchor && bridgeOnStep && pendingFlush === null)) {
        const notes: RouteNote[] = [];
        if (projectId && homeHost === input.hostId && input.hostId === anchor) {
          const warning = await deps.sync?.refreshProjectNote?.({ threadId: input.threadId, projectId, workspace: stored?.workspace ?? info?.workspacePath });
          if (warning) notes.push({ kind: 'notice', message: warning.slice(0, 300) });
        }
        await copyAttachments(notes);
        return { ok: true, message: '', cwd: null, notes };
      }
      const outcome = await deps.sync.prepareTurn({ threadId: input.threadId, projectId, workspace }, { hostId: input.hostId }).catch(error => ({
        ok: false as const, reason: 'error', message: error instanceof Error ? error.message : String(error), conflicts: [], timings: [], notices: [],
      }));
      const notes = syncNotes(config, outcome);
      if (!outcome.ok) {
        const message = refusalText(`синхронизация ${machineLabel(config, input.hostId)}`, outcome.message);
        return { ok: false, message, cwd: null, notes: [...notes, { kind: 'problem', message: message.slice(0, 300), stepId: input.stepId, note: REFUSAL_ACTIONS }] };
      }
      const attachmentPaths = await copyAttachments(notes);
      if (stored && input.hostId !== anchor) await deps.save(input.threadId, { ...stored, pendingFlushHostId: input.hostId }).catch(() => {});
      activeTurns.start(input.stepId, input.threadId, deps.now());
      const carried = await takeCarryNotes(input.threadId);
      // 0.6.5: пути вложений и хранилища треда — реле ACP (переводит их раньше папки проекта).
      const storagePaths = homeHost && homeHost !== input.hostId ? await deps.sync.threadStoragePaths?.(input.threadId, homeHost, input.hostId).catch(() => null) ?? null : null;
      const homePaths = homeHost && homeHost !== input.hostId ? await deps.sync.homePaths?.({ threadId: input.threadId, projectId, workspace }, homeHost, input.hostId).catch(() => null) ?? null : null;
      // 0.7.0: подсказки «где я выполняюсь» для реле ACP (необязательные поля).
      const label = (id: string) => machineLabel(config, id);
      const whereNote = homeHost && homeHost !== input.hostId ? whereLine(label(input.hostId), label(homeHost)).slice(0, 600) : null;
      const whereNoteMore = whereNote && homeHost ? `[${whereMoreLine(label(input.hostId), label(homeHost))}]`.slice(0, 600) : null;
      const whereNoteFolder = whereNote && outcome.cwd && projectId ? `[${whereFolderLine(label(input.hostId), outcome.cwd, [...(workspace ? [workspace.replace(/\/+$/u, '')] : []), ...(homePaths ?? []).map(pair => pair.to)])}]`.slice(0, 600) : null;
      return {
        ok: true, message: '', cwd: outcome.cwd, notes: [...carried, ...notes],
        ...(attachmentPaths ? { attachmentPaths } : {}),
        ...(storagePaths ? { storagePaths } : {}),
        ...(homePaths?.length ? { homePaths } : {}),
        ...(whereNote ? { whereNote } : {}),
        ...(whereNoteMore ? { whereNoteMore } : {}),
        ...(whereNoteFolder ? { whereNoteFolder } : {}),
      };
    });
  }

  /** Модель недоступна на аккаунте ступени: попытка ступень × модель снимается на сутки. */
  async function turnModelUnavailable(input: { threadId: string; stepId: string; modelId: string | null; reason: string }): Promise<{ ok: boolean }> {
    return serial(input.threadId, async () => {
      const stored = await deps.load(input.threadId).catch(() => undefined);
      if (!stored) return { ok: false };
      const now = deps.now();
      const blocks = Object.fromEntries(Object.entries(stored.modelBlocks ?? {}).filter(([, b]) => b.until > now));
      const kind = modelRefusalKind(input.reason);
      // Тариф: на сутки (суточная перепроверка) и в таблице моделей. Лимит: перепроверка через час, таблица не трогается.
      blocks[`${input.stepId}|${input.modelId}`] = { until: now + (kind === 'quota' ? OBSERVED_UNKNOWN_RESET_MS : 24 * 3_600_000), reason: input.reason.slice(0, 200), kind, at: now };
      await deps.save(input.threadId, { ...stored, modelBlocks: blocks });
      const config = await deps.loadConfig();
      const step = config.steps.find(st => st.id === input.stepId);
      // 0.4.2: блок общий для ступени (лимит и тариф — свойство аккаунта, а не треда): новый тред его видит.
      if (step && input.modelId) await deps.blockModel?.(step.hostId, input.modelId, input.reason, kind).catch(() => undefined);
      return { ok: true };
    });
  }

  /** Быстрая отметка лимита сразу по концу хода (до ответа мосту): provider-retry увидит исчерпание. */
  async function turnLimits(input: { threadId: string; stepId: string; limits: LimitObservation[] }): Promise<{ exhausted: boolean }> {
    return serial(input.threadId, async () => {
      const config = await deps.loadConfig();
      const step = config.steps.find(s => s.id === input.stepId);
      for (const observation of input.limits) if (step) deps.observeLimit(config, step, observation);
      const stored = await deps.load(input.threadId).catch(() => undefined);
      if (!stored) return { exhausted: false };
      const observed = mergeObserved(stored.observed, input.stepId, input.limits, deps.now());
      await deps.save(input.threadId, { ...stored, observed });
      return { exhausted: Boolean(observed?.[input.stepId]) };
    });
  }

  async function finishTurn(raw: FinishTurnInput): Promise<{ notes: RouteNote[] }> {
    const input = finishTurnInputSchema.parse(raw);
    return serial(input.threadId, async () => {
      const config = await deps.loadConfig();
      const step = config.steps.find(s => s.id === input.stepId);
      for (const observation of input.limits) if (step) deps.observeLimit(config, step, observation);
      const notes: RouteNote[] = [];
      if (input.probe) return { notes };
      activeTurns.finish(input.stepId, input.threadId);
      let stored = await deps.load(input.threadId).catch(() => undefined);
      if (stored && input.limits.length) {
        stored = { ...stored, observed: mergeObserved(stored.observed, input.stepId, input.limits, deps.now()) };
        await deps.save(input.threadId, stored).catch(error => warn(`лимит хода: ${String(error)}`));
      }
      // Первый удачный ход Claude переведённого треда: сессия продолжена, копия больше не нужна.
      if (stored?.seed && !stored.seed.done && input.exitCode === 0 && step?.providerId === 'claude-code') {
        stored = { ...stored, seed: { ...stored.seed, done: true } };
        await deps.save(input.threadId, stored).catch(error => warn(`посев: ${String(error)}`));
      }
      const projectId = input.projectId ?? stored?.engine.projectId ?? '';
      const anchor = anchorHostId(config);
      const turnMachine = machineLabel(config, input.hostId);
      const turnStage = step
        ? stageLabel(config, { stepId: step.id, hostId: step.hostId, providerId: step.providerId, modelId: stored?.lastRun?.modelId ?? null })
        : { machine: turnMachine };
      if (deps.sync && projectId && input.hostId !== anchor && stored?.pendingFlushHostId === input.hostId) {
        const outcome = await deps.sync.finishTurn({ threadId: input.threadId, projectId, workspace: stored.workspace ?? null }, { hostId: input.hostId }).catch(error => ({
          ok: false as const, reason: 'error', message: error instanceof Error ? error.message : String(error), conflicts: [], timings: [], notices: [],
        }));
        const synced = syncNotes(config, outcome);
        notes.push(...synced);
        const failText = outcome.ok ? '' : `Файлы после хода на ${turnMachine} не вернулись на опору: ${outcome.message}`;
        const failed: RouteNote[] = outcome.ok ? [] : [{ kind: 'problem', message: failText.slice(0, 300), stage: turnStage, stepId: input.stepId }];
        notes.push(...failed);
        const conflicts = synced.flatMap(n => (n.kind === 'notice' && /Конфликт/u.test(n.message) ? [n.message.replace(/^Синхронизация: /u, '')] : []));
        const carry: RouteNote[] = [...conflicts, ...(outcome.ok ? [] : [failText])]
          .map(message => ({ kind: 'problem', message: `После прошлого хода: ${message}`.slice(0, 300), stage: turnStage, stepId: input.stepId }));
        const saveCarry = carry.length ? { carryNotes: [...(stored.carryNotes ?? []), ...carry].slice(-5) } : {};
        if (outcome.ok) await deps.save(input.threadId, { ...stored, pendingFlushHostId: null, ...saveCarry }).catch(() => {});
        else if (carry.length) await deps.save(input.threadId, { ...stored, ...saveCarry }).catch(() => {});
      }
      // 0.6.4: мост треда на исполнителе (iTAB), ход шёл на другой машине (Neon на опоре Tru) —
      // правки лежат на опоре, а реплика машины треда выравнивается только в начале хода на ней.
      // Выравниваем её сейчас; сбой — строка в ленте, ход не ломается.
      if (deps.sync?.refreshReplica && projectId && anchor) {
        const info = await deps.threadInfo(input.threadId).catch(() => null);
        const bridgeHost = info?.hostId ?? stored?.engine.homeHostId ?? null;
        if (bridgeHost && bridgeHost !== anchor && bridgeHost !== input.hostId && config.machines.some(m => m.hostId === bridgeHost && m.enabled)) {
          const outcome = await deps.sync.refreshReplica({ threadId: input.threadId, projectId, workspace: stored?.workspace ?? null }, bridgeHost).catch(error => ({
            ok: false as const, reason: 'error', message: error instanceof Error ? error.message : String(error), conflicts: [], timings: [], notices: [],
          }));
          notes.push(...syncNotes(config, outcome));
          if (!outcome.ok) notes.push({ kind: 'problem', message: `Файлы на ${machineLabel(config, bridgeHost)} не обновлены после хода: ${outcome.message}`.slice(0, 300), stage: { machine: machineLabel(config, bridgeHost) }, stepId: input.stepId });
        }
      }
      const rejected = input.limits.find(l => l.status === 'rejected');
      if (rejected) notes.push({ kind: 'problem', message: `Лимит ступени исчерпан${rejected.resetsAt ? ` до ${new Date(rejected.resetsAt).toISOString()}` : ''} — следующий ход пойдёт на следующую ступень.`, stage: turnStage, stepId: input.stepId });
      if (input.transportError) {
        const detail = input.transportError.replace(/^связь с машиной ступени:\s*/iu, '');
        notes.push({ kind: 'problem', message: `Связь с ${turnMachine}: ${detail}`.slice(0, 300), stage: turnStage, stepId: input.stepId });
      }
      if (input.transportError && input.sessionOnStage && stored) {
        stored = { ...stored, interrupted: { hostId: input.hostId, stepId: input.stepId, at: deps.now(), cwd: input.stageCwd ?? null } };
        await deps.save(input.threadId, stored).catch(error => warn(`прерванный ход: ${String(error)}`));
      }
      notes.push({ kind: 'state', phase: 'idle', stage: step ? turnStage : null, stepId: input.stepId });
      return { notes };
    });
  }

  /**
   * 0.4.16: забирать ли хвост сессии с машины прерванного хода перед этим ходом. Только
   * Claude (у Codex сессия app-server, переход — сводкой), известна папка хода и машина
   * на связи: нет отметки «нет связи» и BB не говорит «не на связи».
   */
  async function sessionPullFor(config: CascadeConfig, interrupted: StoredThreadState['interrupted'], providerId: string, now: number): Promise<{ hostId: string; cwd: string; machine: string } | null> {
    if (!interrupted?.cwd || providerId !== 'claude-code') return null;
    const mark = unreachable.get(interrupted.hostId);
    if (mark && now < mark.until) return null;
    const online = deps.hostConnected ? await deps.hostConnected(interrupted.hostId).catch(() => null) : null;
    if (online === false) return null;
    return { hostId: interrupted.hostId, cwd: interrupted.cwd, machine: machineLabel(config, interrupted.hostId) };
  }

  async function threadStatus(threadId: string): Promise<ThreadStatus> {
    const [config, info, stored] = await Promise.all([
      deps.loadConfig(), deps.threadInfo(threadId).catch(() => null), deps.load(threadId).catch(() => undefined),
    ]);
    if (info && info.providerId !== PROVIDER_ID_LOCAL && !stored) return { cascade: false };
    if (!info && !stored) return { cascade: false };
    const last = stored?.lastRun ?? null;
    const step = last ? config.steps.find(s => s.id === last.stepId) : undefined;
    const anchor = anchorHostId(config);
    const projectId = info?.projectId ?? stored?.engine.projectId ?? '';
    // Папка свежей копии (0.3.3). Раньше здесь был общий путь опоры (`/opt/bbfs`) —
    // корень реплик, а не папка проекта: «Открыть папку» и файлы вели не туда.
    const freshCopyHostId = stored?.pendingFlushHostId ?? anchor;
    const workspace = stored?.workspace ?? null;
    let path: string | null = null;
    if (freshCopyHostId && projectId && deps.sync?.folderOn) {
      path = await deps.sync.folderOn({ threadId, projectId, workspace }, freshCopyHostId).catch(() => null);
    }
    // Без сервиса синхронизации на опоре известна хотя бы рабочая папка последнего хода.
    if (path === null && freshCopyHostId === anchor && workspace) path = workspace;
    return {
      cascade: true,
      profileId: stored?.profileId ?? null,
      step: last ? {
        hostId: last.hostId, providerId: last.providerId, model: last.modelId,
        // accountKey: ключ аккаунта ступени; у шлюза vclaude без ключа — «vclaude» (по нему
        // thread-account-usage показывает пакет VClaude, а не квоту машины).
        accountKey: step?.account ?? (step?.quotaSource === 'vclaude' ? 'vclaude' : null), kind: step?.authority ?? 'subscription',
      } : null,
      anchorHostId: anchor,
      syncMode: deps.sync?.modeOf?.(config, projectId) ?? config.files.projectSyncModes[projectId] ?? config.files.defaultSyncMode,
      path,
      freshCopyHostId,
    };
  }

  async function childRule(threadId: string): Promise<DescendantsRule | null> {
    const [config, stored] = await Promise.all([deps.loadConfig(), deps.load(threadId).catch(() => undefined)]);
    if (!stored) return null;
    return descendantsRule(config, stored.profileId) ?? (stored.inherited ? { profileId: stored.inherited.profileId, onExhausted: stored.inherited.onExhausted } : null);
  }

  /**
   * 0.6.19: где создавать подтред этого треда. Подтред без --machine получает папку (worktree)
   * на машине родителя, а с ней — только ступени этой машины (worktreeGuard). Если первая
   * доступная ступень профиля подтреда на другой машине — подтред сразу создаётся там,
   * в папке проекта этой машины (на опоре — путь проекта на опоре). null — машина родителя.
   */
  async function subthreadHome(parentThreadId: string): Promise<{ profileId: string | null; home: SubthreadHome | null }> {
    const [config, stored, info] = await Promise.all([deps.loadConfig(), deps.load(parentThreadId).catch(() => undefined), deps.threadInfo(parentThreadId).catch(() => null)]);
    const parentHost = info?.hostId ?? stored?.engine.homeHostId ?? null;
    const own = stored?.profileId ?? null;
    if (!stored || !parentHost || !own) return { profileId: own, home: null };
    const profileId = descendantsRule(config, own)?.profileId ?? stored.inherited?.profileId ?? own;
    const now = deps.now();
    const decision = selectStep({
      config, requestedModel: profileId, accounts: deps.accounts(), now, bridgeHostId: parentHost,
      ignoreHome: isSubthreadCodexId(profileId) || isChainSubprofileId(profileId),
      health: withObserved(deps.health(config, parentThreadId), stored.observed, now, stored.modelBlocks),
      thread: { threadId: `${parentThreadId}:child`, projectId: info?.projectId ?? stored.engine.projectId, turnId: `home-${now}`, isSubthread: true, homeHostId: parentHost, currentStepId: null, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [] },
    });
    if ((decision.kind !== 'run' && decision.kind !== 'confirm') || decision.hostId === parentHost) return { profileId: own, home: null };
    const projectId = info?.projectId ?? stored.engine.projectId;
    const environment = projectId && deps.sync?.projectFolderOn ? await deps.sync.projectFolderOn(projectId, decision.hostId).catch(() => null) : null;
    const label = stageLabel(config, decision);
    return { profileId: own, home: { hostId: decision.hostId, machine: machineLabel(config, decision.hostId), environment, stage: [label.provider, label.machine].filter(Boolean).join(' · '), parentMachine: machineLabel(config, parentHost) } };
  }

  async function subthreadBypass(input:{ threadId: string; parentThreadId: string; title: string | null; providerId: string }) {
    return serial(input.parentThreadId, async () => {
      const parent = await deps.load(input.parentThreadId).catch(() => undefined);
      if (!parent) return { noted: false, parentOnCascade: false };
      if (parent.bypassNoted?.includes(input.threadId)) return { noted: false, parentOnCascade: true };
      await deps.save(input.parentThreadId, { ...parent, bypassNoted: [...(parent.bypassNoted ?? []), input.threadId].slice(-50) });
      await pushThreadNote(input.parentThreadId, bypassLine(input.title ?? input.threadId));
      return { noted: true, parentOnCascade: true };
    });
  }

  async function threadScheme(threadId: string) {
    const [config, stored] = await Promise.all([deps.loadConfig(), deps.load(threadId).catch(() => undefined)]);
    if (!stored) return null;
    // Codex-подтред (0.3.5): схема по «Подтред · Codex» без S11, как у его маршрута.
    const profileId = stored.inherited ? stored.inherited.profileId : recoverProfile(config, deps.accounts(), stored.profileId ?? config.profiles.find(p => p.enabled)?.id ?? LEGACY_PROFILE_MAP[AUTO_MODEL_ID]!, null).profileId;
    const now = deps.now();
    const explained = explainProfile({ config, requestedModel: profileId, accounts: deps.accounts(), thread: stored.engine, health: withObserved(deps.health(config, threadId), stored.observed, now), now, ignoreHome: isSubthreadCodexId(profileId) });
    const subthreads = subthreadsPreview(config, profileId, deps.accounts(), withObserved(deps.health(config, threadId), null, now), now);
    return {
      name: profileName(config, profileId),
      text: previewText(config, explained.decision, explained.attempts, now),
      test: usesTestQuota(config, threadId),
      attempts: explained.attempts,
      config,
      ...(subthreads ? { subthreads } : {}),
    };
  }

  /**
   * Ответ provider-retry (BB зовёт его с таймаутом 5 с; не успели — «pool-unavailable»,
   * автоповтора нет). Только уже имеющееся состояние: сохранённое состояние треда,
   * отметки исчерпания, лимиты из кэша монитора. Ни обнаружения, ни опроса лимитов,
   * ни запросов треда — перепроверит следующий ход. Свой тред узнаётся по
   * сохранённому состоянию каскада; чужой — сразу `not-routed`. Бюджет — 1,5 с.
   */
  async function retryAvailability(threadId: string): Promise<RetryAvailability> {
    let ours: boolean | null = null; // null — ещё не знаем, свой ли тред
    const budget = new Promise<RetryAvailability>(resolve => {
      const t = setTimeout(() => resolve(ours === true ? { kind: 'ready' } : { kind: 'not-routed' }), deps.availabilityBudgetMs ?? 1_500);
      (t as { unref?: () => void }).unref?.();
    });
    const fast = (async (): Promise<RetryAvailability> => {
      const stored = await deps.load(threadId).catch(() => undefined);
      ours = Boolean(stored);
      if (!stored) return { kind: 'not-routed' };
      const config = await deps.loadConfig();
      if (config.policies.executionMode !== 'provider') return { kind: 'not-routed' };
      const now = deps.now();
      // «Подтред · Codex» без Codex идёт на «Авто» (0.3.4) — повтор готов, если готово «Авто».
      const { decision } = selectWithFallback({
        config, accounts: deps.accounts(), ceiling: stored.ceiling ?? null,
        thread: { ...stored.engine, turnId: `retry-${now}`, lastRunAt: stored.lastRun?.at ?? null }, health: withObserved(deps.health(config, threadId), stored.observed, now, stored.modelBlocks), now,
      }, stored.inherited ? stored.inherited.profileId : recoverProfile(config, deps.accounts(), stored.profileId ?? config.profiles.find(p => p.enabled)?.id ?? LEGACY_PROFILE_MAP[AUTO_MODEL_ID]!, null).profileId, stored.inherited ?? null);
      switch (decision.kind) {
        case 'run':
        case 'confirm': return { kind: 'ready' };
        // 0.4.23: машина не на связи — повтор после перепроверки, а не вопрос владельцу.
        // 0.6.23: каталог моделей ещё не получен — так же, повтор через минуту.
        case 'wait': return decision.reason === 'exhausted' || decision.offline || decision.catalog ? { kind: 'blocked', retryAt: Math.max(now, Math.round(decision.until)) } : { kind: 'unavailable', reason: 'reset-unknown' };
        // Ждать дольше порога или сброс неизвестен — решает владелец, автоповтора нет.
        case 'ask-owner': return { kind: 'unavailable', reason: 'reset-unknown' };
        default: return { kind: 'unavailable', reason: 'no-enabled-account' };
      }
    })().catch(error => { warn(`доступность для provider-retry ${threadId}: ${String(error)}`); return (ours ? { kind: 'ready' } : { kind: 'not-routed' }) as RetryAvailability; });
    // Свой тред и не успели — `ready`: следующий ход сам выберет ступень (или откажет с причиной).
    return Promise.race([fast, budget]);
  }

  /**
   * 0.6.0: ответ карточки выбора профиля. Выбор запоминается в треде (пока модель треда —
   * тот же неизвестный ID) и переводит модель треда; null — карточку показать нельзя:
   * запасной подбор (сохранённый профиль треда или №1) со строкой в ленте.
   */
  async function chooseProfile(raw: { threadId: string; requested: string; profileId: string | null }): Promise<{ ok: boolean; notes: RouteNote[] }> {
    return serial(raw.threadId, async () => {
      const config = await deps.loadConfig();
      const info = await deps.threadInfo(raw.threadId).catch(() => null);
      const stored = (await deps.load(raw.threadId).catch(() => undefined)) ?? freshState(raw.threadId, info);
      let profileId = raw.profileId;
      const fallback = profileId === null;
      if (profileId === null) profileId = recoverProfile(config, deps.accounts(), raw.requested, stored.profileId).profileId;
      if (unknownProfile(config, profileId)) return { ok: false, notes: [] };
      const ok = await deps.save(raw.threadId, { ...stored, profileChoice: { requested: raw.requested, profileId, fallback } }).then(() => true, error => { warn(`состояние треда: ${String(error)}`); return false; });
      if (!ok) return { ok: false, notes: [] };
      if (!fallback) await deps.setThreadModel?.(raw.threadId, profileId).catch(error => warn(`модель треда ${raw.threadId}: ${String(error)}`));
      const name = profileName(config, profileId);
      return { ok: true, notes: fallback ? [] : [{ kind: 'notice', message: `Профиль треда: «${name}» (выбран вместо «${raw.requested.slice(0, 80)}»)` }] };
    });
  }

  async function answerConfirmation(raw: AnswerConfirmationInput): Promise<AnswerConfirmationOutput> {
    const input = answerConfirmationInputSchema.parse(raw);
    return serial(input.threadId, async () => {
      const config = await deps.loadConfig();
      const info = await deps.threadInfo(input.threadId).catch(() => null);
      const stored = (await deps.load(input.threadId).catch(() => undefined)) ?? freshState(input.threadId, info);
      const step = config.steps.find(s => s.id === input.stepId);
      const now = deps.now();
      const projectId = input.projectId ?? info?.projectId ?? stored.engine.projectId;
      const save = (next: StoredThreadState) => deps.save(input.threadId, next).catch(error => warn(`состояние треда: ${String(error)}`));
      const label = step ? stageLabel(config, { stepId: step.id, hostId: step.hostId, providerId: step.providerId, modelId: null }) : null;

      switch (input.action) {
        case 'go': {
          if (!step) return { next: 'refuse', message: 'Ступень из карточки больше не настроена — отправьте сообщение снова.', retryable: false, notes: [] };
          const scope = input.scope ?? 'turn';
          const consent = grant(scope, {
            stepId: step.id, bindingEpoch: bindingEpoch(step), threadId: input.threadId, turnId: input.turnKey ?? '', projectId, now,
          }, scope === 'thread' ? input.threadUntil : null);
          const epochs = new Map(config.steps.map(s => [s.id, bindingEpoch(s)] as const));
          if (scope === 'forever' && deps.saveProjectConsents && projectId) {
            const current = pruneConsents(await projectConsentsOf(projectId), epochs, now).filter(c => c.stepId !== step.id);
            await deps.saveProjectConsents(projectId, [...current, consent]);
          } else {
            // Разовые согласия прошлых ходов больше не нужны; тредовые живут до сброса.
            const kept = pruneConsents(stored.engine.consents, epochs, now)
              .filter(c => !(c.stepId === step.id && c.scope === consent.scope))
              .filter(c => c.scope !== 'turn' || c.turnId === input.turnKey);
            // «На этот ход» переживает автоповтор того же хода (смена провайдера): 15 минут, один раз.
            await save({ ...stored, carryConsent: scope === 'turn' ? { stepId: step.id, until: now + 15 * 60_000 } : stored.carryConsent ?? null, engine: { ...stored.engine, projectId, consents: [...kept, consent] } });
          }
          return { next: 'continue', message: '', retryable: false, notes: [] };
        }
        case 'skip': {
          const same = input.turnKey !== null && stored.skipTurnKey === input.turnKey;
          const skippedStepIds = [...new Set([...(same ? stored.engine.skippedStepIds : []), input.stepId])];
          await save({ ...stored, skipTurnKey: input.turnKey, engine: { ...stored.engine, projectId, skippedStepIds } });
          return { next: 'continue', message: '', retryable: false, notes: [] };
        }
        case 'refresh':
          return { next: 'refresh', message: '', retryable: false, notes: [] };
        case 'wait': {
          const until = input.threadUntil;
          const note = `Жду сброса лимита прежней ступени${until ? ` (до ${utcTime(until)})` : ''} — ход повторится после него.`;
          return {
            // 0.4.8: как автоматическое ожидание сброса — отказ-лимит, BB повторит ход сам.
            next: 'refuse', message: note, retryable: true, retryAs: 'limit',
            notes: [{ kind: 'wait', cause: 'reset', until, note, stepId: input.stepId }, { kind: 'state', phase: 'waiting', stage: label, stepId: input.stepId }],
          };
        }
        case 'cancel': {
          const message = 'Ход отменён в карточке подтверждения.';
          return { next: 'refuse', message, retryable: false, notes: [{ kind: 'state', phase: 'idle', stage: null }] };
        }
        default: {
          const message = 'Карточка подтверждения закрыта без ответа — ход не начат. Отправьте сообщение снова, когда будете готовы.';
          return { next: 'refuse', message, retryable: false, notes: [{ kind: 'state', phase: 'idle', stage: null }] };
        }
      }
    });
  }

  async function peekProvider(input: { threadId: string; projectId?: string | null; requestedModel?: string | null }): Promise<{ providerId: NativeProvider | null; modelId: string | null; stage: StageLabel | null; acp?: AcpRoute | null }> {
    const none = { providerId: null, modelId: null, stage: null };
    const config = await deps.loadConfig();
    if (config.policies.executionMode !== 'provider') return none;
    const [info, stored] = await Promise.all([deps.threadInfo(input.threadId).catch(() => null), deps.load(input.threadId).catch(() => undefined)]);
    const state = stored ?? freshState(input.threadId, info);
    const projectId = input.projectId ?? info?.projectId ?? state.engine.projectId;
    const requested = recoverProfile(config, deps.accounts(), input.requestedModel ?? state.profileId ?? deps.profileHint?.(input.threadId) ?? config.profiles.find(p => p.enabled)?.id ?? LEGACY_PROFILE_MAP[AUTO_MODEL_ID]!, state.profileId).profileId;
    // Правило потомков предка (0.3.5) — тот же выбор, что у routeTurn.
    const rule = await inheritedRule(config, input.threadId, info, input.requestedModel ?? null);
    const capped = await capToCeiling(config, input.threadId, info, rule ? rule.profileId : requested);
    const profileId = capped.profileId;
    // 0.4.4: первое задание Codex-потомка неполное — ход ответит текстом (мягкий отказ) через мост
    // Claude: сессию Codex ради ответа без модели не открываем.
    if (rule && isSubthreadCodexId(rule.profileId) && state.lastRun === null && !state.briefAccepted && deps.threadEvents) {
      const text = briefTextFromEvents(await deps.threadEvents(input.threadId, 0).catch(() => []));
      if (text !== null && !checkBrief(text).ok) return { providerId: 'claude-code', modelId: null, stage: null };
    }
    const now = deps.now();
    const forever = await projectConsentsOf(projectId);
    const turnId = `peek-${now}`;
    const folder = await separateFolder(config, input.threadId, info, state.workspace ?? info?.workspacePath);
    // Согласие «на ход», перенесённое на автоповтор, действует и здесь: мост выберет Codex сразу.
    const carry = state.carryConsent && state.carryConsent.until > now ? config.steps.find(st => st.id === state.carryConsent!.stepId) : undefined;
    if (carry) forever.push(grant('turn', { stepId: carry.id, bindingEpoch: bindingEpoch(carry), threadId: input.threadId, turnId, projectId, now }, null));
    const { decision } = selectWithFallback({
      config, accounts: deps.accounts(), health: worktreeGuard(withObserved(deps.health(config, input.threadId), state.observed, now, state.modelBlocks), config, worktreeInfo(input.threadId, info, state.workspace), folder), now,
      ceiling: capped.ceiling, bridgeHostId: info?.hostId ?? null,
      thread: { ...state.engine, projectId, homeHostId: state.engine.homeHostId ?? info?.hostId ?? null, turnId, skippedStepIds: [], consents: [...state.engine.consents, ...forever], lastRunAt: state.lastRun && state.lastRun.stepId === state.engine.currentStepId ? state.lastRun.at : null },
    }, profileId, rule);
    // Только решённый ход: при «нужно подтверждение» мост остаётся на текущем провайдере,
    // карточку покажет его ход, а сессия другого провайдера откроется уже после «Да».
    if (decision.kind !== 'run') return none;
    const providerId = bridgeProviderOf(decision.providerId);
    // 0.5.0: ступень Neon — штатный ACP-мост; запуск агента берётся из ступени (без env).
    if (providerId === 'acp') {
      const launch = config.steps.find(st => st.id === decision.stepId)?.launch;
      if (!launch) return none;
      // 0.6.2: ступень на другой машине — реле ACP (ограничение acp-local-only снято).
      const local = !info?.hostId || decision.hostId === info.hostId;
      return { providerId, modelId: decision.modelId, stage: stageLabel(config, decision), acp: { launch: { ...launch, args: launch.args ?? [] }, stepId: decision.stepId, hostId: decision.hostId, local, machine: machineLabel(config, decision.hostId) } };
    }
    return { providerId, modelId: decision.modelId, stage: stageLabel(config, decision) };
  }

  async function handoffBrief(raw: HandoffBriefInput) {
    const input = handoffBriefInputSchema.parse(raw);
    const events = deps.threadEvents ? await deps.threadEvents(input.threadId, input.afterSeq) : [];
    return buildHandoff(events, input);
  }

  async function nativeSessions(threadId: string, sessions: NativeSessions | null) {
    if (sessions === null) {
      const stored = await deps.load(threadId).catch(() => undefined);
      return { sessions: stored?.native ?? null };
    }
    const value = nativeSessionsSchema.parse(sessions);
    return serial(threadId, async () => {
      const info = await deps.threadInfo(threadId).catch(() => null);
      const stored = (await deps.load(threadId).catch(() => undefined)) ?? freshState(threadId, info);
      await deps.save(threadId, { ...stored, native: value });
      return { sessions: value };
    });
  }

  return { childRule, subthreadHome, subthreadBypass, stageTurnInput, confirmTurnInput, stageImageChunk, stageSkillHas, stageSkillPut, stageSkillAssemble, stageBundleFile, stageInstructionHashes, catalogSources, rememberRefusedInput, routeTurn, finishTurn, answerConfirmation, chooseProfile, peekProvider, handoffBrief, nativeSessions, threadStatus, threadScheme, retryAvailability, turnLimits, turnModelUnavailable, syncTurn, turnProgress: threadId => prep.note(threadId) };
}
