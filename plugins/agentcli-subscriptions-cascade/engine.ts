// Движок каскада: выбор ступени на следующий ход. Чистые функции, вызываются
// только между ходами — смена ступени посреди нативного вызова запрещена;
// ход, оборванный лимитом, закрывается как прерванный и снова приходит сюда.
//
// Ход выбирается по профилю каскада (пункт в списке моделей провайдера).
// `buildPlan` разворачивает профиль в упорядоченный план попыток
// «ступень × модель»; `selectStep` берёт из плана первую готовую попытку.
// Схема профиля на экране (`explainProfile`) строится из тех же двух функций,
// поэтому картинка и поведение не расходятся.
import { bindingEpoch } from './config.ts';
import { hasConsent, type Consent } from './consent.ts';
import { AUTO_MODEL_ID, MODEL_ID_PREFIX, type CascadeConfig, type DiscoveredAccount, type ModelRow, type Profile, type Step } from './contract.ts';
import type { StepHealth } from './limits.ts';
import { effectiveModelId } from './models.ts';
import { isPinId, pinnedProfile, stepTitle } from './pins.ts';
import { isSubthreadCodexId, subthreadCodexProfile, chainSubprofile } from './subthreads.ts';
import { CODEX_SUBTHREAD_MODEL, TIER_NAME, codexSubthreadPriority, higher, isChainSubprofileId, legacyTarget, parseChainSubprofileId, profileProblem, tierOfProvider, tierOfRow, type Tier } from './chain.ts';

export type { StepHealth } from './limits.ts';
export type HealthLookup = (stepId: string, modelId: string | null) => StepHealth;

export interface ThreadCascadeState {
  threadId: string;
  projectId: string;
  /** Логический ход, для которого выбирается ступень. */
  turnId: string;
  /** Подтред: без разрешения не уходит с машины родителя. */
  isSubthread: boolean;
  /** Машина, на которой живёт тред (у подтреда — машина родителя). */
  homeHostId: string | null;
  /** Ступень прошлого хода. */
  currentStepId: string | null;
  /** Модель прошлого хода; не задана — текущая попытка ищется только по ступени. */
  currentModelId?: string | null;
  /** Когда тред последний раз сменил ступень (правило возврата N минут), мс. */
  switchedAt: number | null;
  /** С какого момента тред ждёт сброса, мс. */
  waitingSince: number | null;
  /** Согласия этого треда и постоянные правила проекта. */
  consents: readonly Consent[];
  /** «Пропустить ступень» в карточке: исключить на текущий выбор. */
  skippedStepIds: readonly string[];
  /**
   * 0.3.7: когда закончился последний ход треда на `currentStepId` (мс). Ступень, на
   * которой тред работал недавно, при «квота неизвестна» не покидается.
   */
  lastRunAt?: number | null;
}

/** 0.3.7: сколько минут после хода ступень треда остаётся «своей» при неизвестной квоте. */
export const STICKY_UNKNOWN_MS = 60 * 60_000;

export interface PlanInput {
  config: CascadeConfig;
  /** ID профиля (он же ID модели провайдера) или устаревший `m:<ключ строки>`. */
  requestedModel: string;
  accounts: readonly DiscoveredAccount[];
  thread: Pick<ThreadCascadeState, 'isSubthread' | 'homeHostId'>;
  /**
   * 0.3.5: не держать подтред на машине родителя (S11). Откат Codex-подтреда на
   * «Авто»: маршрут Codex S11 не держит — и откат тоже не должен.
   */
  ignoreHome?: boolean;
  /**
   * 0.5.0: потолок подтреда — звено ранга, выше которого подтред не стартует (начало
   * цепочки самого предка). Попытки выше — `skip: 'above-ceiling'`.
   */
  ceiling?: Tier | null;
  /**
   * 0.5.0: машина, где работает мост треда. До 0.6.2 ступень ACP исполнялась только там;
   * с 0.6.2 (реле ACP) движок её не использует, поле оставлено для вызывающих.
   */
  bridgeHostId?: string | null;
}

export interface SelectInput extends PlanInput {
  thread: ThreadCascadeState;
  health: HealthLookup;
  now: number;
  /** Сколько ходов других тредов сейчас идут на ступени (для `maxConcurrent`). Нет — лимит не проверяется. */
  running?: (stepId: string) => number;
  /**
   * Машина, где рабочую папку уже пишет другой тред: из готовых попыток берутся
   * её, если они есть (писатели одной машины не ждут друг друга). Нет — обычный порядок.
   */
  preferHostId?: string | null;
}

export interface Target { stepId: string; hostId: string; providerId: string; modelId: string | null }

/** Попытка плана: ступень × модель. */
export interface Attempt extends Target {
  /** Ключ строки таблицы; null — модель CLI по умолчанию. */
  rowKey: string | null;
  /** Фаза профиля: только X, сначала X, любые по приоритету. */
  phase: 'only' | 'preferred' | 'any' | 'chain';
  /** «Спрашивать при входе» с учётом профиля. */
  confirm: boolean;
  /** Почему попытка не участвует: исключена профилем, нет модели на машине, подтред. */
  skip: 'excluded' | 'no-model' | 'subthread' | 'above-ceiling' | 'acp-local-only' | null;
}

export type Decision =
  | ({ kind: 'run'; fromStepId: string | null; switched: boolean; returning: boolean;
       /** Более приоритетная ступень свободна, но правило N минут держит текущую. */
       pendingReturn: Target | null } & Target)
  | ({ kind: 'confirm'; fromStepId: string | null;
       /** Тот же исполнитель, разовое согласие кончилось: «Продолжить ещё один ход?». */
       continuing: boolean;
       /** Сброс окна, из-за которого ушли с прежней ступени: граница тредового согласия. */
       triggerResetAt: number | null;
       skipped: readonly string[] } & Target)
  | { kind: 'wait'; until: number; stepId: string | null; waitingSince: number; reason: 'exhausted' | 'unknown' | 'busy';
      /** reason busy: сколько ходов уже идёт на ступени. */
      running?: number;
      /** 0.4.23: reason unknown — машина ступени не на связи (не квота). */
      offline?: boolean;
      /** 0.6.23: reason unknown — каталог моделей машин ещё не получен (BB или плагин только что перезапустились). */
      catalog?: boolean }
  | { kind: 'ask-owner'; reason: 'wait-too-long' | 'no-reset-known'; earliestReset: number | null }
  | { kind: 'unavailable'; reason: 'no-steps' | 'profile-disabled' | 'unknown-profile' | 'unknown-model' | 'invalid-profile' | 'above-ceiling';
      /** 0.5.0: понятный текст (неверная цепочка, потолок подтреда). */
      detail?: string };

type Unavailable = Extract<Decision, { kind: 'unavailable' }>;

// ---- Профиль → план попыток ----

/** Профиль по ID модели провайдера. `m:<ключ>` — устаревший выбор модели = «только X». */
export function resolveProfile(config: CascadeConfig, requestedModel: string): Profile | Unavailable {
  const found = config.profiles.find(p => p.id === requestedModel);
  if (found) {
    if (!found.enabled) return { kind: 'unavailable', reason: 'profile-disabled' };
    const problem = profileProblem(found);
    return problem ? { kind: 'unavailable', reason: 'invalid-profile', detail: `Профиль «${found.name}»: ${problem}` } : found;
  }
  // 0.6.0: старый ID (до 0.5.0) — новый профиль по таблице владельца.
  const legacy = legacyTarget(requestedModel);
  if (legacy) return resolveProfile(config, legacy);
  // 0.5.0: синтетический профиль подтредов `chain:<звенья>`.
  if (isChainSubprofileId(requestedModel)) {
    const tiers = parseChainSubprofileId(requestedModel);
    return tiers ? chainSubprofile(config, tiers) : { kind: 'unavailable', reason: 'invalid-profile', detail: `Неверная цепочка подтредов «${requestedModel}»` };
  }
  // Закреплённая ступень `pin:<stepId>[:<модель>]` (0.3.0): только эта ступень.
  if (isPinId(requestedModel)) return pinnedProfile(config, requestedModel) ?? { kind: 'unavailable', reason: 'unknown-profile' };
  // «Подтред · Codex» (0.3.4): синтетический, строится из ступеней каскада.
  if (isSubthreadCodexId(requestedModel)) return subthreadCodexProfile(config);
  if (requestedModel.startsWith(MODEL_ID_PREFIX)) {
    return { id: requestedModel, name: requestedModel, enabled: true, policy: 'only', modelKey: requestedModel.slice(MODEL_ID_PREFIX.length), stepOrder: null, excludedSteps: [], excludedProviders: [], confirm: {} };
  }
  return { kind: 'unavailable', reason: requestedModel === AUTO_MODEL_ID ? 'profile-disabled' : 'unknown-profile' };
}

/**
 * Ступени профиля по порядку: включённые ступени на включённых машинах, в
 * своём порядке профиля (неупомянутые — в конце, в общем порядке) или в общем.
 * Исключённые остаются в списке с пометкой — схема показывает их серыми.
 */
export function profileSteps(config: CascadeConfig, profile: Profile): { step: Step; excluded: boolean }[] {
  const machinesOn = new Set(config.machines.filter(m => m.enabled).map(m => m.hostId));
  const base = config.steps.filter(s => s.enabled && machinesOn.has(s.hostId));
  let ordered = base;
  if (profile.stepOrder) {
    const index = new Map(profile.stepOrder.map((id, i) => [id, i]));
    ordered = [...base.filter(s => index.has(s.id)).sort((a, b) => index.get(a.id)! - index.get(b.id)!), ...base.filter(s => !index.has(s.id))];
  }
  return ordered.map(step => ({ step, excluded: profile.excludedSteps.includes(step.id) || profile.excludedProviders.includes(step.providerId) }));
}

/** Общий приоритет моделей: сначала из настроек, затем остальные включённые строки по таблице. */
export function modelPriority(config: CascadeConfig): ModelRow[] {
  const enabled = config.models.filter(r => r.enabled);
  const listed = config.policies.modelPriority.map(key => enabled.find(r => r.key === key)).filter((r): r is ModelRow => !!r);
  return [...new Set([...listed, ...enabled])];
}

/**
 * 0.6.0: цепочка только из Codex («[Только Codex] — (так же)», правило подтредов «(Codex)») —
 * поведение прежнего only-codex: без подтверждения, неизвестная квота — пробовать. Владелец
 * выбрал Codex сам; явные настройки профиля главнее.
 */
export function codexOnlyChain(profile: Pick<Profile, 'policy' | 'chain'>): boolean {
  return profile.policy === 'chain' && profile.chain?.length === 1 && profile.chain[0] === 'codex';
}

export function stepConfirm(profile: Profile, step: Step): boolean {
  return profile.confirm[step.id] ?? profile.confirmDefault ?? (codexOnlyChain(profile) ? false : step.confirm);
}

/**
 * План профиля: попытки «ступень × модель» в порядке, в котором движок их пробует.
 * - only: модель X по ступеням профиля;
 * - prefer-then-any: X по всем ступеням, затем фаза any без повторов;
 * - any: на каждой ступени модели по общему приоритету (с ассоциацией на машине);
 *   нет ни одной строки для провайдера ступени — модель CLI по умолчанию.
 */
export function buildPlan(input: PlanInput): Attempt[] | Unavailable {
  const { config, accounts, thread } = input;
  const profile = resolveProfile(config, input.requestedModel);
  if ('kind' in profile) return profile;
  const chain = profile.policy === 'chain' ? (profile.chain ?? []) as Tier[] : null;
  const row = profile.policy === 'any' || chain ? null : config.models.find(r => r.key === profile.modelKey && r.enabled);
  if (profile.policy !== 'any' && !chain && !row) return { kind: 'unavailable', reason: 'unknown-model' };
  const account = (hostId: string, providerId: string) => accounts.find(a => a.hostId === hostId && a.providerId === providerId);
  const steps = profileSteps(config, profile);
  // Закреплённую ступень выбрал владелец явно — запрет «подтред только на машине родителя» на неё не действует.
  // «Подтред · Codex» (0.3.4) идёт на Codex любой машины — S11 тоже не действует.
  const pinned = isPinId(profile.id) || isSubthreadCodexId(profile.id) || isChainSubprofileId(profile.id) || input.ignoreHome === true;
  // 0.5.0: правило подтредов (`subthread-codex`, `chain:…`) на Codex — сначала GPT-6.2 Sol;
  // ступень Codex без строк таблицы — Sol, если он есть у аккаунта машины (иначе модель CLI).
  const subthreadRule = isSubthreadCodexId(profile.id) || isChainSubprofileId(profile.id);
  const ordered = (rows: ModelRow[]) => subthreadRule ? codexSubthreadPriority(rows) : rows;
  const defaultModel = (step: Step): string | null => subthreadRule && step.providerId === 'codex'
    && account(step.hostId, step.providerId)?.models.some(m => m.id === CODEX_SUBTHREAD_MODEL) ? CODEX_SUBTHREAD_MODEL : null;
  // S11 действует, только пока машина родителя есть среди ступеней каскада (0.3.1):
  // машину убрали или выключили — подтред идёт по общему профилю.
  const homeInCascade = parentHomeInCascade(config, thread.homeHostId);
  const offHome = (step: Step) => !pinned && homeInCascade && thread.isSubthread && !config.policies.subthreadsUseOtherMachines && thread.homeHostId !== null && step.hostId !== thread.homeHostId;
  const out: Attempt[] = [];
  const seen = new Set<string>();
  const push = (step: Step, phase: Attempt['phase'], r: ModelRow | null, modelId: string | null, skip: Attempt['skip']) => {
    const key = skip === 'excluded' || skip === 'subthread' ? `${step.id}|${skip}` : `${step.id}|${skip ?? ''}|${modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ stepId: step.id, hostId: step.hostId, providerId: step.providerId, modelId, rowKey: r?.key ?? null, phase, confirm: stepConfirm(profile, step), skip });
  };

  if (chain) {
    // 0.5.0: звенья цепочки сверху вниз; внутри звена — его модели (Codex — по общему
    // приоритету), внутри модели — ступени в порядке профиля. Фазы any нет: конец
    // цепочки исчерпан — ожидание сброса или вопрос владельцу (как «Только X»).
    const priority = ordered(modelPriority(config));
    for (const tier of chain) {
      const rows = priority.filter(r => tierOfRow(r) === tier);
      const placed = new Set<string>();
      for (const r of rows) {
        for (const { step, excluded } of steps) {
          if (step.providerId !== r.providerId) continue;
          const modelId = effectiveModelId(r, step.hostId, account(step.hostId, step.providerId));
          if (modelId) placed.add(step.id);
          push(step, 'chain', r, modelId, excluded ? 'excluded' : offHome(step) ? 'subthread' : modelId ? null : 'no-model');
        }
      }
      // Ступень звена без строк своей модели (Codex без строк в таблице) — модель CLI по умолчанию.
      for (const { step, excluded } of steps) {
        if (placed.has(step.id) || tierOfProvider(step.providerId) !== tier) continue;
        if (rows.some(r => r.providerId === step.providerId)) continue;
        push(step, 'chain', null, defaultModel(step), excluded ? 'excluded' : offHome(step) ? 'subthread' : null);
      }
    }
  }
  if (row) {
    const phase = profile.policy === 'only' ? 'only' : 'preferred';
    for (const { step, excluded } of steps) {
      // Модель без ассоциации на машине не участвует в каскаде этой машины.
      const modelId = step.providerId === row.providerId ? effectiveModelId(row, step.hostId, account(step.hostId, step.providerId)) : null;
      push(step, phase, row, modelId, excluded ? 'excluded' : offHome(step) ? 'subthread' : modelId ? null : 'no-model');
    }
  }
  if (profile.policy !== 'only' && !chain) {
    // 0.4.0: модель важнее машины. Сначала модель по общему приоритету, внутри модели —
    // ступени по порядку профиля. Первая готовая попытка — лучшая доступная модель:
    // ход не уходит на ступень с моделью хуже, пока текущая модель есть на другой, а
    // возврат S4 на более высокую ступень — только к той же или лучшей модели.
    // Модель без ID на машине в план ступени не попадает (без попытки). Ступени без
    // строк таблицы своего провайдера (модель CLI по умолчанию) — после всех моделей.
    const priority = ordered(modelPriority(config));
    const live = steps.filter(({ step, excluded }) => !excluded && !offHome(step));
    const placedOn = new Set<string>();
    for (const r of priority) {
      for (const { step } of live) {
        if (step.providerId !== r.providerId) continue;
        const modelId = effectiveModelId(r, step.hostId, account(step.hostId, step.providerId));
        if (modelId === null) continue;
        placedOn.add(step.id);
        push(step, 'any', r, modelId, null);
      }
    }
    for (const { step } of live) if (!placedOn.has(step.id) && !priority.some(r => r.providerId === step.providerId && effectiveModelId(r, step.hostId, account(step.hostId, step.providerId)) !== null)) push(step, 'any', null, defaultModel(step), null);
    for (const { step, excluded } of steps) if (excluded || offHome(step)) push(step, 'any', null, null, excluded ? 'excluded' : 'subthread');
  }
  return limitPlan(out, config, input);
}

/** Звено попытки: по строке таблицы, иначе по провайдеру (модель CLI по умолчанию). */
export function attemptTier(config: CascadeConfig, a: Pick<Attempt, 'rowKey' | 'providerId'>): Tier | null {
  const row = a.rowKey ? config.models.find(r => r.key === a.rowKey) : null;
  return (row ? tierOfRow(row) : null) ?? tierOfProvider(a.providerId);
}

/** 0.5.0: потолок подтреда поверх плана любого профиля (0.6.2: «ACP только на машине моста» снято). */
function limitPlan(out: Attempt[], config: CascadeConfig, input: PlanInput): Attempt[] {
  const ceiling = input.ceiling ?? null;
  return out.map(a => {
    if (a.skip !== null && a.skip !== 'no-model') return a;
    const tier = attemptTier(config, a);
    if (ceiling && tier && higher(tier, ceiling)) return { ...a, skip: 'above-ceiling' as const };
    // 0.6.2: ступень Neon на другой машине идёт через реле ACP — `acp-local-only` больше не ставится
    // (значение осталось в типах для старых записей ленты).
    return a;
  });
}

/** Есть ли у машины включённая ступень на включённой машине (правилу S11 есть куда вести). */
export function parentHomeInCascade(config: CascadeConfig, homeHostId: string | null): boolean {
  if (homeHostId === null) return false;
  const on = config.machines.some(m => m.hostId === homeHostId && m.enabled);
  return on && config.steps.some(s => s.enabled && s.hostId === homeHostId);
}

/** Подтред, у которого машина родителя ушла из каскада: S11 не применяется, нужна строка в ленте. */
export function parentHomeMissing(config: CascadeConfig, thread: Pick<ThreadCascadeState, 'isSubthread' | 'homeHostId'>): boolean {
  return thread.isSubthread && !config.policies.subthreadsUseOtherMachines && thread.homeHostId !== null && !parentHomeInCascade(config, thread.homeHostId);
}

/**
 * Почему в профиле нет ни одной ступени (0.3.1): по каждой ступени каскада —
 * машина или ступень выключена, исключена профилем, S11, нет модели на машине.
 */
export function explainNoSteps(input: PlanInput): string {
  const { config, thread } = input;
  if (config.steps.length === 0) return 'в каскаде нет ни одной ступени — добавьте машины в настройках «Каскада»';
  const plan = buildPlan(input);
  const attempts = Array.isArray(plan) ? plan : [];
  const profile = resolveProfile(config, input.requestedModel);
  const modelKey = 'kind' in profile ? null : profile.modelKey;
  const modelName = (modelKey ? config.models.find(r => r.key === modelKey)?.displayName : null) ?? modelKey ?? '';
  const home = thread.homeHostId ? config.machines.find(m => m.hostId === thread.homeHostId)?.label ?? thread.homeHostId : '—';
  const reasons = config.steps.map(step => {
    const machine = config.machines.find(m => m.hostId === step.hostId);
    const title = stepTitle(config, step);
    if (!machine) return `${title} — машины нет в каскаде`;
    if (!machine.enabled) return `${title} — машина выключена`;
    if (!step.enabled) return `${title} — ступень выключена`;
    const skips = new Set(attempts.filter(a => a.stepId === step.id).map(a => a.skip));
    if (skips.has(null)) return null;
    if (skips.has('excluded')) return `${title} — исключена профилем`;
    if (skips.has('subthread')) return `${title} — S11: подтред только на машине родителя ${home}`;
    if (skips.has('above-ceiling')) return `${title} — выше потолка подтреда${input.ceiling ? ` (${TIER_NAME[input.ceiling]})` : ''}`;
    if (skips.has('acp-local-only')) return `${title} — Neon только для тредов на машине ступени`;
    if (skips.has('no-model')) {
      const rowKey = attempts.find(a => a.stepId === step.id && a.skip === 'no-model')?.rowKey ?? null;
      const name = (rowKey ? config.models.find(r => r.key === rowKey)?.displayName : null) ?? modelName;
      return `${title} — нет модели ${name} на этой машине`;
    }
    if (skips.size === 0 && profile && !('kind' in profile) && profile.policy === 'chain') return `${title} — не в цепочке профиля`;
    return `${title} — не участвует`;
  }).filter((r): r is string => r !== null);
  return `в профиле нет доступных ступеней: ${reasons.join('; ')}`;
}

// ---- План → решение ----

interface Candidate extends Attempt { step: Step; health: StepHealth }

/** Готова ли попытка к ходу: неизвестная квота — по профилю (0.3.5), иначе по настройке ступени. */
function isReady(c: Candidate, profileOnUnknown: Profile['onUnknown']): boolean {
  if (!c.health.available || c.health.exhausted) return false;
  return !c.health.unknown || (profileOnUnknown ?? c.step.onUnknown) === 'try';
}

export function selectStep(input: SelectInput): Decision {
  const plan = buildPlan(input);
  if (!Array.isArray(plan)) return plan;
  const { config, thread, now } = input;
  const all: Candidate[] = plan.filter(a => a.skip === null)
    .map(a => ({ ...a, step: config.steps.find(s => s.id === a.stepId)!, health: input.health(a.stepId, a.modelId) }));
  if (all.length === 0) {
    const above = plan.filter(a => a.skip === 'above-ceiling');
    if (above.length && input.ceiling) return { kind: 'unavailable', reason: 'above-ceiling', detail: `подтред не стартует выше родителя (${TIER_NAME[input.ceiling]})` };
    const catalogWait = waitForCatalog(plan, input);
    if (catalogWait) return catalogWait;
    return { kind: 'unavailable', reason: 'no-steps' };
  }
  const resolved = resolveProfile(config, input.requestedModel);
  const onUnknown = 'kind' in resolved ? undefined : resolved.onUnknown ?? (codexOnlyChain(resolved) ? 'try' : undefined);
  // 0.3.7: ступень, на которой тред работал недавно, с неизвестной квотой — готова
  // («липкая»): прерванный ход или устаревшее показание не уводят тред на другую машину.
  // Исчерпание и недоступность — как раньше.
  const sticky = (c: Candidate) => c.stepId === thread.currentStepId && c.health.available && !c.health.exhausted && c.health.unknown
    && thread.lastRunAt != null && now - thread.lastRunAt <= STICKY_UNKNOWN_MS;
  const notSkipped = (c: Candidate) => !thread.skippedStepIds.includes(c.stepId);
  const unknownTryable = (c: Candidate) => c.health.available && !c.health.exhausted && c.health.unknown;
  // 0.4.2: модель важнее известности квоты. Лучшая модель на ступени с неизвестной квотой
  // пробуется раньше худшей модели на ступени с известной квотой (`onUnknown: skip` значит
  // «сначала известные» только внутри одной модели). План идёт «модель → ступени», поэтому
  // более ранняя попытка другой модели (или фазы) — лучшая модель.
  const firstKnown = all.find(c => (isReady(c, onUnknown) || sticky(c)) && notSkipped(c));
  const betterModel = (c: Candidate) => firstKnown !== undefined && all.indexOf(c) < all.indexOf(firstKnown) && (c.rowKey !== firstKnown.rowKey || c.phase !== firstKnown.phase);
  let freeAll = all.filter(c => (isReady(c, onUnknown) || sticky(c) || (unknownTryable(c) && betterModel(c))) && notSkipped(c));
  // 0.3.7: готовых нет, но есть ступени с неизвестной квотой (не исчерпаны, машина на
  // связи) — пробуем их по порядку профиля (`onUnknown: skip` значит «сначала известные»).
  // Ожидание сброса и вопрос владельцу — только когда всё действительно исчерпано.
  if (freeAll.length === 0) freeAll = all.filter(c => c.health.available && !c.health.exhausted && c.health.unknown && !thread.skippedStepIds.includes(c.stepId));
  const onWriterHost = input.preferHostId ? freeAll.filter(c => c.hostId === input.preferHostId) : [];
  const free = onWriterHost.length > 0 ? onWriterHost : freeAll;

  // Ступень занята (maxConcurrent): onBusy next — дальше по профилю, wait — ход ждёт
  // её освобождения, если раньше по порядку нет свободной ступени.
  const ready: Candidate[] = [];
  for (const c of free) {
    const running = c.step.maxConcurrent !== null && input.running ? input.running(c.stepId) : 0;
    if (c.step.maxConcurrent === null || running < c.step.maxConcurrent) { ready.push(c); continue; }
    if (c.step.onBusy === 'wait' && ready.length === 0) return busyWait(c, running, input);
  }
  if (ready.length === 0) {
    const busy = free[0];
    return busy ? busyWait(busy, input.running?.(busy.stepId) ?? 0, input) : waitOrAsk(all, input);
  }

  const best = ready[0]!;
  const isCurrent = (c: Target) => c.stepId === thread.currentStepId && (thread.currentModelId === undefined || c.modelId === thread.currentModelId);
  const current = ready.find(isCurrent);
  let chosen = best;
  let pendingReturn: Target | null = null;
  if (current && current !== best) {
    // Возврат на более приоритетную попытку (S4) — между ходами (выбор идёт только
    // перед ходом), не раньше чем через N минут после перехода и только по
    // подтверждённой квоте: «неизвестно» с onUnknown: try возврата не даёт.
    const gateMs = config.policies.returnAfterMinutes * 60_000;
    const elapsed = thread.switchedAt === null ? Infinity : now - thread.switchedAt;
    if (elapsed < gateMs || best.health.unknown) { chosen = current; pendingReturn = target(best); }
  }
  const switched = thread.currentStepId !== null && chosen.stepId !== thread.currentStepId;
  const consented = hasConsent(thread.consents, {
    stepId: chosen.stepId, bindingEpoch: bindingEpoch(chosen.step), threadId: thread.threadId, turnId: thread.turnId, projectId: thread.projectId, now,
  });
  if (chosen.confirm && !consented) {
    const from = all.find(c => c.stepId === thread.currentStepId);
    return {
      kind: 'confirm', fromStepId: thread.currentStepId, continuing: chosen.stepId === thread.currentStepId,
      triggerResetAt: from?.health.exhausted ? from.health.resetsAt : null, skipped: thread.skippedStepIds, ...target(chosen),
    };
  }
  const order = all.findIndex(isCurrent);
  const returning = switched && order !== -1 && all.indexOf(chosen) < order;
  return { kind: 'run', fromStepId: thread.currentStepId, switched, returning, pendingReturn, ...target(chosen) };
}

/** 0.6.23: сколько ждать каталог моделей машин, прежде чем отказать «нет модели». */
export const CATALOG_WAIT_MS = 10 * 60_000;

/**
 * 0.6.23: ступеней нет только потому, что у машины ещё нет каталога моделей (BB или плагин
 * перезапустились, запрос каталога не прошёл: пустой список, а не «модели нет»). Не отказ,
 * а ожидание минуту и повтор хода (provider-retry); каталог к повтору перечитывается.
 * Каталог не появился за CATALOG_WAIT_MS — прежний отказ с причиной по ступеням.
 */
function waitForCatalog(plan: readonly Attempt[], input: SelectInput): Decision | null {
  const { accounts, thread, now } = input;
  const unknownCatalog = (a: Attempt) => {
    const acc = accounts.find(x => x.hostId === a.hostId && x.providerId === a.providerId);
    return acc === undefined || (acc.installed && acc.models.length === 0);
  };
  if (!plan.some(a => a.skip === 'no-model' && unknownCatalog(a))) return null;
  const since = thread.waitingSince ?? now;
  if (now - since >= CATALOG_WAIT_MS) return null;
  return { kind: 'wait', until: now + OFFLINE_RECHECK_MINUTES * 60_000, stepId: null, waitingSince: since, reason: 'unknown', catalog: true };
}

/** 0.4.23: перепроверка машины ступени, которая не на связи. */
export const OFFLINE_RECHECK_MINUTES = 1;

/** Пауза перепроверки занятой ступени. */
export const BUSY_RECHECK_MS = 5_000;

function busyWait(c: Candidate, running: number, input: SelectInput): Decision {
  return { kind: 'wait', until: input.now + BUSY_RECHECK_MS, stepId: c.stepId, waitingSince: input.thread.waitingSince ?? input.now, reason: 'busy', running };
}

/** Все попытки исчерпаны или неизвестны: ждать ближайшего сброса/проверки, но не дольше N часов. */
function waitOrAsk(all: readonly Candidate[], input: SelectInput): Decision {
  const { config, thread, now } = input;
  const since = thread.waitingSince ?? now;
  const limitMs = config.policies.exhaustedWaitHours * 3_600_000;
  const resets = all.filter(c => c.health.resetsAt !== null && c.health.resetsAt > now).sort((a, b) => a.health.resetsAt! - b.health.resetsAt!);
  const first = resets[0];
  if (first) {
    if (first.health.resetsAt! - since <= limitMs) return { kind: 'wait', until: first.health.resetsAt!, stepId: first.stepId, waitingSince: since, reason: 'exhausted' };
    return { kind: 'ask-owner', reason: 'wait-too-long', earliestReset: first.health.resetsAt };
  }
  // Сброс неизвестен, но есть ступени с неизвестной квотой — перепроверить через recheckMinutes.
  // 0.4.23: машина ступени не на связи, а квота не исчерпана (BB только что перезапустился,
  // демон машины ещё подключается) — тоже не вопрос владельцу: перепроверка через минуту.
  const offline = all.some(c => !c.health.available && c.health.unknown && !c.health.exhausted);
  if (offline || all.some(c => c.health.available && c.health.unknown)) {
    const minutes = offline ? Math.min(config.policies.recheckMinutes, OFFLINE_RECHECK_MINUTES) : config.policies.recheckMinutes;
    const until = now + minutes * 60_000;
    if (until - since <= limitMs) return { kind: 'wait', until, stepId: null, waitingSince: since, reason: 'unknown', ...(offline ? { offline: true } : {}) };
  }
  return { kind: 'ask-owner', reason: 'no-reset-known', earliestReset: null };
}

function target(c: Target): Target {
  return { stepId: c.stepId, hostId: c.hostId, providerId: c.providerId, modelId: c.modelId };
}

// ---- Схема профиля ----

export type AttemptState = 'available' | 'exhausted' | 'unknown' | 'unavailable';

export interface ExplainedAttempt extends Attempt {
  /** Лимит попытки цветом: есть, исчерпан, неизвестен, ступень недоступна. */
  state: AttemptState;
  /** Сюда пошёл бы ход прямо сейчас (run или confirm). */
  chosen: boolean;
  /** 0.3.5: причина состояния лимита (например, «ступень не готова: …»). */
  reason?: string | null;
}

/**
 * Схема профиля для экрана: тот же план и то же решение, что у движка.
 * `chosen` ставится по результату `selectStep`, а не вычисляется заново.
 */
export function explainProfile(input: SelectInput): { attempts: ExplainedAttempt[]; decision: Decision } {
  const decision = selectStep(input);
  const plan = buildPlan(input);
  if (!Array.isArray(plan)) return { attempts: [], decision };
  const picked = decision.kind === 'run' || decision.kind === 'confirm' ? decision : null;
  const attempts = plan.map(a => {
    const h = input.health(a.stepId, a.modelId);
    const state: AttemptState = !h.available ? 'unavailable' : h.exhausted ? 'exhausted' : h.unknown ? 'unknown' : 'available';
    const chosen = a.skip === null && picked !== null && picked.stepId === a.stepId && picked.modelId === a.modelId;
    return { ...a, state, chosen, reason: h.reason };
  });
  return { attempts, decision };
}

/** Новое состояние треда после решения (что запомнить к следующему ходу). */
export function nextThreadState(state: ThreadCascadeState, decision: Decision, now: number): ThreadCascadeState {
  switch (decision.kind) {
    case 'run':
      // Отсчёт «не раньше N минут» идёт с момента, когда тред встал на эту ступень,
      // включая первый ход (currentStepId ещё пуст): иначе тред, начавший не на
      // приоритетной ступени, возвращался сразу после её освобождения (живой S4).
      return { ...state, currentStepId: decision.stepId, currentModelId: decision.modelId, switchedAt: decision.stepId !== state.currentStepId ? now : state.switchedAt ?? now, waitingSince: null, skippedStepIds: [] };
    case 'wait':
      return { ...state, waitingSince: decision.waitingSince };
    default:
      return state;
  }
}

/**
 * 0.4.2: почему ход идёт не на лучшей модели плана: «Opus недоступен: Tru исчерпан, iTAB 402,
 * UA квота неизвестна → Sonnet». null — выбрана первая модель плана.
 */
export function downgradeReason(input: SelectInput, chosen: Target, label: (stepId: string) => string, modelName: (rowKey: string | null, providerId: string) => string): string | null {
  const plan = buildPlan(input);
  if (!Array.isArray(plan)) return null;
  const live = plan.filter(a => a.skip === null);
  const pickedIndex = live.findIndex(a => a.stepId === chosen.stepId && a.modelId === chosen.modelId);
  if (pickedIndex <= 0) return null;
  const picked = live[pickedIndex]!;
  const top = live[0]!;
  if (top.rowKey === picked.rowKey && top.phase === picked.phase) return null;
  const reasons = live.filter(a => a.rowKey === top.rowKey && a.phase === top.phase).map(a => {
    const h = input.health(a.stepId, a.modelId);
    const why = h.exhausted ? (/лимит модели|402/u.test(h.reason ?? '') ? '402 лимит' : 'исчерпан')
      : !h.available ? (/недоступна на этой ступени/u.test(h.reason ?? '') ? '402 тариф' : /не готова/u.test(h.reason ?? '') ? 'не готова' : 'недоступна')
      : h.unknown ? 'квота неизвестна' : input.thread.skippedStepIds.includes(a.stepId) ? 'пропущена' : 'занята';
    return `${label(a.stepId)} ${why}`;
  });
  return `${modelName(top.rowKey, top.providerId)} недоступен: ${[...new Set(reasons)].join(', ')} → ${modelName(picked.rowKey, picked.providerId)}`;
}

export type RouteAttemptStatus = 'selected' | 'exhausted' | 'unknown' | 'offline' | 'busy' | 'owner-skipped' |
  'reserve' | 'excluded' | 'no-model' | 'subthread' | 'unavailable' | 'deferred' | 'preparation-failed' | 'above-ceiling' | 'acp-local-only';

export interface RouteAttempt extends Attempt {
  status: RouteAttemptStatus;
  reason?: string;
  window?: string;
  resetsAt?: number;
}

/** Statuses of the attempts in the decision already made for this turn. */
export function routeAttempts(input: SelectInput, chosen: Target | null, ownerSkipped = input.thread.skippedStepIds): RouteAttempt[] {
  const plan = buildPlan(input);
  if (!Array.isArray(plan)) return [];
  const selected = chosen ? plan.findIndex(a => a.skip === null && a.stepId === chosen.stepId && a.modelId === chosen.modelId) : -1;
  return plan.map((a, index) => {
    if (index === selected) return { ...a, status: 'selected' };
    // 0.4.24: исключённая профилем (или не для подтреда, без модели) ступень так и показана —
    // и после выбранной попытки, а не «в резерве» (план возврата показывал её резервом).
    if (a.skip) return { ...a, status: a.skip };
    if (selected !== -1 && index > selected) return { ...a, status: 'reserve' };
    if (ownerSkipped.includes(a.stepId)) return { ...a, status: 'owner-skipped' };
    const h = input.health(a.stepId, a.modelId);
    const reason = h.reason?.slice(0, 120);
    if (!h.available) return { ...a, status: /нет связи|не на связи|разрыв связи|не отвечает/iu.test(reason ?? '') ? 'offline' : 'unavailable', reason };
    if (input.thread.skippedStepIds.includes(a.stepId)) return { ...a, status: 'preparation-failed' };
    if (h.exhausted) return { ...a, status: 'exhausted', reason, window: h.window, resetsAt: h.resetEstimated ? undefined : h.resetsAt ?? undefined };
    const max = input.config.steps.find(step => step.id === a.stepId)?.maxConcurrent;
    if (max != null && (input.running?.(a.stepId) ?? 0) >= max) return { ...a, status: 'busy' };
    if (h.unknown) return { ...a, status: 'unknown', reason };
    if (input.preferHostId && a.hostId !== input.preferHostId) return { ...a, status: 'deferred', reason: 'рабочая папка занята на другой машине' };
    return { ...a, status: selected === -1 ? 'reserve' : 'deferred' };
  });
}

export const routeAttemptLabels: Record<RouteAttemptStatus, string> = {
  selected: 'ход идёт здесь', exhausted: 'исчерпан', unknown: 'квота неизвестна', offline: 'нет связи',
  busy: 'занята', 'owner-skipped': 'пропущена владельцем', reserve: 'запасная', excluded: 'исключена профилем',
  'no-model': 'модель недоступна', subthread: 'вне машины родителя', unavailable: 'недоступна', deferred: 'возврат позже',
  'preparation-failed': 'сбой подготовки', 'above-ceiling': 'выше потолка подтреда', 'acp-local-only': 'только для тредов на машине ступени',
};

/** 0.4.14: короткая строка о ступенях, пропущенных до выбранной. */
export function skippedStepsLine(input: SelectInput, chosen: Target, label: (stepId: string) => string, plan = routeAttempts(input, chosen)): string | null {
  const seen = new Set<string>([chosen.stepId]);
  const parts: string[] = [];
  for (const a of plan) {
    if (a.status === 'selected') break;
    if (a.skip || seen.has(a.stepId)) continue;
    seen.add(a.stepId);
    const kind = a.status === 'offline' ? 'недоступна'
      : a.status === 'owner-skipped' || a.status === 'preparation-failed' ? 'пропущена в этом ходе'
      : a.status === 'busy' || a.status === 'deferred' ? 'занята или возврат позже'
      : routeAttemptLabels[a.status];
    const reason = a.reason?.replace(/^квота неизвестна: /u, '');
    const detail = reason && !reason.startsWith(kind) ? ` (${reason.slice(0, 90)})` : '';
    parts.push(`${label(a.stepId)} — ${kind}${detail}`);
  }
  return parts.length ? `Пропущены: ${parts.join('; ')} → ${label(chosen.stepId)}` : null;
}
