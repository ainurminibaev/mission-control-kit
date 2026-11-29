// Профили каскада: умолчания, заготовки «+ Профиль», подписи, список моделей
// провайдера, превью «куда пошёл бы ход» и тестовый источник квоты.
// Чистые функции; план и решение берутся только из движка (engine.ts).
import { AUTO_MODEL_ID, SUBTHREAD_CODEX_ID, type CascadeConfig, type DiscoveredAccount, type Profile, type QuotaState, type Step, type TestQuotaEntry } from './contract.ts';
import { buildPlan, explainProfile, profileSteps, stepConfirm, type Attempt, type Decision, type HealthLookup, type ThreadCascadeState } from './engine.ts';
import type { StepHealth } from './limits.ts';
import { parsePin, pinnedEntries, type BlockedModel } from './pins.ts';
import { descendantsOf, isSubthreadCodexId } from './subthreads.ts';
import { profileName } from './pins.ts';

const PROVIDER_SHORT: Record<string, string> = { 'claude-code': 'Claude', codex: 'Codex', 'gemini-cli': 'Gemini' };
export const providerShort = (id: string) => PROVIDER_SHORT[id] ?? id;

const OPUS = 'opus-5.5';
const FABLE = 'fable-5.2';

function profile(patch: Partial<Profile> & Pick<Profile, 'id' | 'name'>): Profile {
  return { enabled: true, policy: 'any', modelKey: null, stepOrder: null, excludedSteps: [], excludedProviders: [], confirm: {}, ...patch };
}

/** 0.4.0: названия говорят о модели (ID профилей прежние). */
export const thenBestName = (model: string) => `${model}, потом лучшая`;

/** 0.4.1: «Авто <модель> · с Codex / без Codex / подтреды только Codex». */
export const autoName = (model: string, variant: 'codex' | 'no-codex' | 'children') =>
  `Авто ${model} · ${variant === 'codex' ? 'с Codex' : variant === 'no-codex' ? 'без Codex' : 'подтреды только Codex'}`;
export const AUTO_NAME = autoName('Opus', 'codex');
export const ONLY_CODEX_ID = 'only-codex';
export const LEGACY_SUFFIX = ' (прежний)';

/**
 * Профиль «Авто <модель>»: сначала модель на всех ступенях, потом лучшая (prefer-then-any).
 * Строки модели нет в таблице — лучшая модель по приоритету (any).
 */
function autoProfile(id: string, model: { key: string; name: string } | null, variant: 'codex' | 'no-codex' | 'children'): Profile {
  return profile({
    id, name: autoName(model?.name ?? 'Opus', variant),
    ...(model ? { policy: 'prefer-then-any' as const, modelKey: model.key } : {}),
    ...(variant === 'no-codex' ? { excludedProviders: ['codex'] } : {}),
    ...(variant === 'children' ? { descendants: SUBTHREAD_CODEX_ID, onDescendantsExhausted: 'wait' as const } : {}),
  });
}

/** «Только Codex»: ступени Codex любой машины, без подтверждения, неизвестная квота — пробовать. */
export function onlyCodexProfile(): Profile {
  return profile({ id: ONLY_CODEX_ID, name: 'Только Codex', excludedProviders: ['claude-code'], confirmDefault: false, onUnknown: 'try' });
}

/**
 * Встроенные профили 0.4.1 по ID (для умолчаний и добавления в существующие настройки).
 * null — модели нет в таблице, профиль не создаётся.
 */
export function builtinProfile(id: string, config: Pick<CascadeConfig, 'models'>): Profile | null {
  const row = (key: string) => config.models.find(r => r.key === key);
  const opus = row(OPUS) ? { key: OPUS, name: shortModel(row(OPUS)!.displayName) } : null;
  const fable = row(FABLE) ? { key: FABLE, name: shortModel(row(FABLE)!.displayName) } : null;
  switch (id) {
    case AUTO_MODEL_ID: return autoProfile(id, opus, 'codex');
    case 'auto-no-codex': return autoProfile(id, opus, 'no-codex');
    case 'auto-codex-children': return autoProfile(id, opus, 'children');
    case 'fable-then-auto': return fable ? autoProfile(id, fable, 'codex') : null;
    case 'fable-no-codex': return fable ? autoProfile(id, fable, 'no-codex') : null;
    case 'fable-codex-children': return fable ? autoProfile(id, fable, 'children') : null;
    case `only-${OPUS}`: return row(OPUS) ? profile({ id, name: `Только ${row(OPUS)!.displayName}`, policy: 'only', modelKey: OPUS }) : null;
    case `only-${FABLE}`: return row(FABLE) ? profile({ id, name: `Только ${row(FABLE)!.displayName}`, policy: 'only', modelKey: FABLE }) : null;
    case ONLY_CODEX_ID: return onlyCodexProfile();
    default: return null;
  }
}

/** Порядок встроенных профилей 0.4.1. */
export const BUILTIN_ORDER = [AUTO_MODEL_ID, 'auto-no-codex', 'auto-codex-children', 'fable-then-auto', 'fable-no-codex', 'fable-codex-children', `only-${OPUS}`, `only-${FABLE}`, ONLY_CODEX_ID] as const;

/**
 * Прежние имена встроенных профилей (0.3.x «Авто…», 0.4.0 «Лучшая модель…»). Профиль с таким
 * именем владелец не менял — его можно привести к умолчанию 0.4.1.
 */
const LEGACY_NAMES: Record<string, readonly string[]> = {
  [AUTO_MODEL_ID]: ['Авто', 'Лучшая модель · любая машина'],
  'auto-no-codex': ['Авто · без Codex', 'Лучшая модель · без Codex'],
  'auto-codex-children': ['Авто · подтреды на Codex', 'Лучшая модель · подтреды на Codex'],
  'fable-then-auto': ['Fable → Авто', 'Fable, потом лучшая'],
  'opus-then-auto': ['Opus → Авто', 'Opus, потом лучшая'],
};

/**
 * Встроенный профиль с прежним, не изменённым владельцем именем → определение 0.4.1 (имя,
 * политика, модель, правило потомков). Своё у владельца (ступени, исключения, подтверждения,
 * выключатель) сохраняется. «Opus → Авто» — дубль «Авто Opus · с Codex»: остаётся для старых
 * тредов, скрыт из списка моделей и помечен «(прежний)».
 */
export function migrateBuiltinProfile(p: Profile, config: Pick<CascadeConfig, 'models'>): Profile {
  if (!LEGACY_NAMES[p.id]?.includes(p.name)) return p;
  if (p.id === 'opus-then-auto') return { ...p, name: `${thenBestName('Opus')}${LEGACY_SUFFIX}`, hidden: true };
  const next = builtinProfile(p.id, config);
  if (!next) return p;
  const { subthreads: _legacy, ...rest } = p;
  return { ...rest, name: next.name, policy: next.policy, modelKey: next.modelKey,
    ...(next.descendants ? { descendants: next.descendants, onDescendantsExhausted: p.onDescendantsExhausted ?? next.onDescendantsExhausted } : {}) };
}

/** Короткое имя модели для цепочек: «Opus 5.5» → «Opus». */
export function shortModel(displayName: string): string {
  return displayName.split(/\s+/)[0] || displayName;
}

/**
 * Профили из коробки (0.4.1): «Авто Opus · с Codex / без Codex / подтреды только Codex»,
 * «Авто Fable · …», «Только Opus 5.5», «Только Fable 5.2», «Только Codex».
 */
export function defaultProfiles(config: Pick<CascadeConfig, 'models'>): Profile[] {
  return BUILTIN_ORDER.map(id => builtinProfile(id, config)).filter((p): p is Profile => p !== null);
}

export type PresetKind = 'only-model' | 'model-then-auto' | 'no-codex';
export const PRESETS: readonly { kind: PresetKind; label: string }[] = [
  { kind: 'only-model', label: 'Только модель' },
  { kind: 'model-then-auto', label: 'Модель, потом лучшая' },
  { kind: 'no-codex', label: 'Без Codex' },
];

/** Новый профиль из заготовки «+ Профиль». Модель — первая в общем приоритете. */
export function presetProfile(kind: PresetKind, config: CascadeConfig): Profile {
  const first = config.policies.modelPriority.map(k => config.models.find(r => r.key === k && r.enabled)).find(Boolean)
    ?? config.models.find(r => r.enabled);
  const taken = config.profiles.map(p => p.id);
  const model = first ? shortModel(first.displayName) : 'Модель';
  switch (kind) {
    case 'only-model': return profile({ id: uniqueId(`only-${first?.key ?? 'model'}`, taken), name: `Только ${first?.displayName ?? 'модель'}`, policy: 'only', modelKey: first?.key ?? null });
    case 'model-then-auto': return profile({ id: uniqueId(`${model.toLowerCase()}-then-auto`, taken), name: thenBestName(model), policy: 'prefer-then-any', modelKey: first?.key ?? null });
    case 'no-codex': return profile({ id: uniqueId('auto-no-codex', taken), name: 'Лучшая модель · без Codex', excludedProviders: ['codex'] });
  }
}

export function duplicateProfile(source: Profile, config: CascadeConfig): Profile {
  return { ...structuredClone(source), id: uniqueId(`${source.id}-copy`, config.profiles.map(p => p.id)), name: `${source.name} (копия)` };
}

function uniqueId(base: string, taken: readonly string[]): string {
  const clean = base.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '') || 'profile';
  if (!taken.includes(clean)) return clean;
  let i = 2;
  while (taken.includes(`${clean}-${i}`)) i++;
  return `${clean}-${i}`;
}

// ---- Подписи ----

const NEUTRAL_THREAD = { isSubthread: false, homeHostId: null };

function machineLabel(config: CascadeConfig, hostId: string): string {
  return config.machines.find(m => m.hostId === hostId)?.label ?? hostId;
}

/** «Opus · Tru», «Opus · vclaude Mac», «Codex · Mac»: модель и машина (у шлюза — с его подписью). */
export function attemptLabel(config: CascadeConfig, a: Pick<Attempt, 'stepId' | 'hostId' | 'providerId' | 'rowKey'>): string {
  const step = config.steps.find(s => s.id === a.stepId);
  const row = a.rowKey ? config.models.find(r => r.key === a.rowKey) : undefined;
  const model = row ? shortModel(row.displayName) : providerShort(a.providerId);
  const gateway = step?.authority === 'gateway' && step.label ? `${step.label} ` : '';
  return `${model} · ${gateway}${machineLabel(config, a.hostId)}`;
}

/** «Opus → Fable → Sonnet → Codex»: модели плана в порядке попыток, без повторов. */
export function modelChain(config: CascadeConfig, live: readonly Attempt[]): string {
  const names: string[] = [];
  for (const a of live) {
    const row = a.rowKey ? config.models.find(r => r.key === a.rowKey) : undefined;
    const name = row ? shortModel(row.displayName) : providerShort(a.providerId);
    if (!names.includes(name)) names.push(name);
  }
  return names.join(' → ');
}

/** «Codex — с подтверждением»: провайдер целиком, если все его ступени с подтверждением, иначе ступени. */
function confirmPhrase(config: CascadeConfig, live: readonly Attempt[]): string | null {
  const steps = [...new Map(live.map(a => [a.stepId, a])).values()];
  const asking = steps.filter(a => a.confirm);
  if (asking.length === 0) return null;
  const labels: string[] = [];
  for (const provider of [...new Set(asking.map(a => a.providerId))]) {
    const all = steps.filter(a => a.providerId === provider);
    const some = asking.filter(a => a.providerId === provider);
    if (some.length === all.length) labels.push(providerShort(provider));
    else labels.push(...some.map(a => `${providerShort(provider)} · ${machineLabel(config, a.hostId)}`));
  }
  return `${labels.join(', ')} — с подтверждением`;
}

/**
 * Подпись профиля: первая ступень и правило. Используется и в карточке, и как
 * description модели в списке провайдера.
 * «Старт: Opus · Tru. Сначала Opus на Tru → Mac → UA, потом любые модели; Codex — с подтверждением».
 */
export function describeProfile(config: CascadeConfig, profile: Profile, accounts: readonly DiscoveredAccount[], blocked: BlockedModel = () => false): string {
  const plan = buildPlan({ config, requestedModel: profile.id, accounts, thread: NEUTRAL_THREAD });
  if (!Array.isArray(plan)) return plan.reason === 'unknown-model' ? 'Модель профиля не найдена в таблице' : 'Профиль выключен';
  const configured = plan.filter(a => a.skip === null);
  if (configured.length === 0) return 'Нет ступеней для этого профиля';
  const live = configured.filter(a => a.modelId === null || !blocked(a.hostId, a.modelId));
  if (live.length === 0) return 'Ступени есть, но модели профиля сейчас недоступны на аккаунтах';
  const first = live[0]!;
  const parts: string[] = [];
  const row = profile.modelKey ? config.models.find(r => r.key === profile.modelKey) : undefined;
  const hostsOf = (items: readonly Attempt[]) => [...new Set(items.map(a => machineLabel(config, a.hostId)))].join(' → ');
  if (profile.policy === 'any') {
    // 0.4.0: подзаголовок — цепочка моделей («Opus → Fable → Sonnet»): только модели,
    // которые может запустить хоть одна ступень профиля; модель CLI по умолчанию — именем CLI.
    parts.push(modelChain(config, live));
    parts.push(`Старт: ${attemptLabel(config, first)}; внутри модели — ступени ${hostsOf(live)}`);
  } else {
    const own = live.filter(a => a.phase !== 'any');
    const name = row ? shortModel(row.displayName) : profile.modelKey ?? '';
    parts.push(`Старт: ${attemptLabel(config, first)}`);
    if (profile.policy === 'only') parts.push(own.length > 0 ? `Только ${row?.displayName ?? name} на ${hostsOf(own)}` : `${name} нет ни на одной машине`);
    else {
      // 0.4.1: «Авто <модель>» — подзаголовок тоже цепочка моделей («Opus → Fable → Sonnet → Codex»).
      parts.unshift(modelChain(config, live));
      parts.push(own.length > 0 ? `Сначала ${name} на ${hostsOf(own)}, потом лучшая` : `${name} нет ни на одной машине — сразу лучшая`);
    }
  }
  const excluded = profile.excludedProviders.map(providerShort);
  const confirm = confirmPhrase(config, live);
  let text = parts.join('. ');
  if (excluded.length > 0) text += `, без ${excluded.join(', ')}`;
  if (confirm) text += `; ${confirm}`;
  const note = descendantsNote(config, profile);
  if (note) text += `. ${note}`;
  return text;
}

/** Подпись правила потомков (карточка, список моделей, схема «i»). */
export const SUBTHREADS_CODEX_NOTE = 'Потомки — только Codex на любой машине, без подтверждения, задание из 4 частей';

/** «Потомки — только Codex …; Codex исчерпан — ждут сброса» / «Потомки — по профилю «X»». null — правила нет. */
export function descendantsNote(config: CascadeConfig, profile: Profile): string | null {
  const target = descendantsOf(profile);
  if (!target || target === profile.id) return null;
  const exhausted = (profile.onDescendantsExhausted ?? 'wait') === 'fallback' ? 'исчерпан — потомок на Авто' : 'исчерпан — потомок ждёт сброса';
  return isSubthreadCodexId(target) ? `${SUBTHREADS_CODEX_NOTE}; Codex ${exhausted}` : `Потомки — по профилю «${profileName(config, target)}»; он ${exhausted}`;
}

// ---- Список моделей провайдера = профили ----

const EFFORTS = [
  { reasoningEffort: 'low', description: 'Быстрее и дешевле' },
  { reasoningEffort: 'medium', description: 'Обычный режим' },
  { reasoningEffort: 'high', description: 'Глубже думает' },
] as const;

export interface ProviderModel {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  defaultReasoningEffort: string;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
}

/** Предел SDK для fallback. model/list может отдать больше профилей. */
export const PROVIDER_MODELS_MAX = 64;

export function providerModels(config: CascadeConfig, accounts: readonly DiscoveredAccount[], blocked?: BlockedModel, previous: readonly ProviderModel[] = []): ProviderModel[] {
  const profiles = config.profiles.filter(p => p.enabled && !p.hidden).map((p, i): ProviderModel => ({
    id: p.id, model: p.id, displayName: p.name,
    description: config.steps.length === 0 ? PENDING_STEPS_HINT : describeProfile(config, p, accounts, blocked),
    isDefault: i === 0, defaultReasoningEffort: 'medium', supportedReasoningEfforts: EFFORTS.map(e => ({ ...e })),
  }));
  // Тариф и квота могут изменить маршрут, но не удаляют выбранный пункт.
  const current = new Map(pinnedEntries(config, accounts).map(e => [e.id, {
    id: e.id, model: e.id, displayName: e.label, description: e.description,
    isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: EFFORTS.map(x => ({ ...x })),
  } as ProviderModel]));
  const pinned: ProviderModel[] = [];
  for (const old of previous) {
    const pin = parsePin(config, old.id);
    if (!pin?.step.enabled || !config.machines.some(m => m.hostId === pin.step.hostId && m.enabled)) continue;
    if (pin.modelKey !== null && !config.models.some(row => row.key === pin.modelKey && row.enabled
      && row.providerId === pin.step.providerId && row.cells[pin.step.hostId]?.source !== 'none')) continue;
    // Уже показанный пункт живёт, пока его разрешают настройки; сбой
    // обнаружения или отсутствие CLI видны в маршруте, но не сбрасывают ID.
    pinned.push(current.get(old.id) ?? { ...old, description: 'Закреплённая ступень или её модель сейчас недоступна' });
    current.delete(old.id);
  }
  const slots = Math.max(0, PROVIDER_MODELS_MAX - profiles.length);
  return [...profiles, ...[...pinned, ...current.values()].slice(0, slots)];
}

/** BB принимает эти ID для уже выбранной модели, не показывая их в меню каскада. */
export function selectedOnlyModels(config: CascadeConfig, models: readonly ProviderModel[]): ProviderModel[] {
  const aliases = new Map<string, string>([['gpt-6.2-sol', 'GPT-6.2 Sol']]);
  for (const row of config.models.filter(r => r.enabled)) {
    aliases.set(row.key, row.displayName);
    for (const cell of Object.values(row.cells)) if (cell.modelId) aliases.set(cell.modelId, row.displayName);
  }
  const visible = new Set(models.map(m => m.id));
  return [...aliases].filter(([id]) => !visible.has(id)).slice(0, 1000).map(([id, displayName]) => ({
    id, model: id, displayName, description: 'Выбранная ранее модель CLI. Маршрут определяет каскад.',
    isDefault: false, defaultReasoningEffort: 'medium', supportedReasoningEfforts: EFFORTS.map(e => ({ ...e })),
  }));
}

/** Подпись профиля, пока ступени не найдены (до обнаружения машин). */
export const PENDING_STEPS_HINT = 'Ступени каскада ещё не найдены — машины определятся при первом ходе или в настройках «Каскада».';

// ---- Лимиты для превью и тестовый источник квоты ----

/** StepHealth из сводки экрана (stepLimits) или тестовой записи. */
export function healthFromState(state: QuotaState, resetsAt: number | null): StepHealth {
  return {
    available: state !== 'unavailable', exhausted: state === 'exhausted', unknown: state === 'unknown',
    resetsAt: state === 'exhausted' ? resetsAt : null, reason: state === 'available' ? null : state,
  };
}

/** Тестовая запись → лимит. Исчерпание с прошедшим сбросом — «лимит есть» (S4 на тестовом треде). */
function healthFromTestEntry(entry: TestQuotaEntry | undefined, now: number | null): StepHealth {
  if (!entry) return healthFromState('available', null);
  const at = entry.resetsAt ? Date.parse(entry.resetsAt) : NaN;
  const resetsAt = Number.isFinite(at) ? at : null;
  if (entry.state === 'exhausted' && resetsAt !== null && now !== null && resetsAt <= now) return healthFromState('available', null);
  return healthFromState(entry.state, resetsAt);
}

/**
 * Тестовые лимиты ступеней (без записи — «лимит есть»). С threadId записи
 * этого треда главнее общих; `now` включает автосброс исчерпания.
 */
export function testQuotaLookup(config: CascadeConfig, threadId: string | null = null, now: number | null = null): HealthLookup {
  const own = threadId ? config.testQuota.threads[threadId] : undefined;
  const shared = threadId === null || (config.testQuota.enabled && config.testQuota.threadIds.includes(threadId));
  return stepId => healthFromTestEntry(own?.[stepId] ?? (shared ? config.testQuota.steps[stepId] : undefined), now);
}

/** Действует ли тестовый источник в этом треде: общий флаг со списком или своя подмена треда. */
export function usesTestQuota(config: CascadeConfig, threadId: string): boolean {
  return (config.testQuota.enabled && config.testQuota.threadIds.includes(threadId)) || config.testQuota.threads[threadId] !== undefined;
}

/** Лимиты, которые движок видит в треде: тестовые для тестовых тредов, иначе реальные. */
export function quotaLookupFor(config: CascadeConfig, threadId: string, real: HealthLookup, now: number = Date.now()): HealthLookup {
  return usesTestQuota(config, threadId) ? testQuotaLookup(config, threadId, now) : real;
}

/** Лимиты превью и схемы на экране: тестовые, пока флаг включён, иначе по сводке монитора. */
export function previewLookup(config: CascadeConfig, summary: Readonly<Record<string, { state: QuotaState; resetsAt: number | null }>>): HealthLookup {
  if (config.testQuota.enabled) return testQuotaLookup(config);
  return stepId => {
    const s = summary[stepId];
    return s ? healthFromState(s.state, s.resetsAt) : healthFromState('unknown', null);
  };
}

/** Новый тред без истории — для превью «куда пошёл бы ход сейчас». */
export function previewThread(): ThreadCascadeState {
  return { threadId: 'preview', projectId: 'preview', turnId: 'preview', isSubthread: false, homeHostId: null, currentStepId: null, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [] };
}

/** Превью и схема профиля одним вызовом движка. */
export function profilePreview(config: CascadeConfig, profileId: string, accounts: readonly DiscoveredAccount[], health: HealthLookup, now: number) {
  const explained = explainProfile({ config, requestedModel: profileId, accounts, health, thread: previewThread(), now });
  return { ...explained, text: previewText(config, explained.decision, explained.attempts, now), subthreads: subthreadsPreview(config, profileId, accounts, health, now) };
}

/**
 * Вторая строка схемы «i» (0.3.4): куда пошёл бы подтред треда на этом профиле.
 * null — у профиля нет правила подтредов.
 */
export function subthreadsPreview(config: CascadeConfig, profileId: string, accounts: readonly DiscoveredAccount[], health: HealthLookup, now: number) {
  const p = config.profiles.find(x => x.id === profileId);
  const target = p ? descendantsOf(p) : null;
  if (!p || !target || target === p.id) return null;
  const thread = { ...previewThread(), isSubthread: true };
  const explained = explainProfile({ config, requestedModel: target, accounts, health, thread, now, ignoreHome: isSubthreadCodexId(target) });
  return { attempts: explained.attempts, text: `потомок: ${previewText(config, explained.decision, explained.attempts, now)}`, note: descendantsNote(config, p) ?? '' };
}

/** «сейчас ход пошёл бы на: Opus · vclaude Mac». */
export function previewText(config: CascadeConfig, decision: Decision, attempts: readonly Attempt[], now: number): string {
  const label = (stepId: string | null, modelId: string | null) => {
    const a = attempts.find(x => x.stepId === stepId && x.modelId === modelId && x.skip === null);
    return a ? attemptLabel(config, a) : stepId ?? '—';
  };
  switch (decision.kind) {
    case 'run': return `сейчас ход пошёл бы на: ${label(decision.stepId, decision.modelId)}`;
    case 'confirm': return `сейчас ход пошёл бы на: ${label(decision.stepId, decision.modelId)} — после подтверждения`;
    case 'wait': if (decision.reason === 'busy') return `ступень занята (${decision.running ?? '—'} ход.) — ждёт освобождения`;
      return decision.reason === 'exhausted'
      ? `всё исчерпано — ждать сброса до ${formatTime(decision.until, now)}`
      : `квота неизвестна — перепроверка в ${formatTime(decision.until, now)}`;
    case 'ask-owner': return 'всё исчерпано, сброс не скоро — спросить владельца';
    case 'unavailable': return ({
      'no-steps': 'нет ступеней для этого профиля', 'profile-disabled': 'профиль выключен',
      'unknown-profile': 'профиль не найден', 'unknown-model': 'модель профиля не найдена в таблице',
    } as const)[decision.reason];
  }
}

function formatTime(at: number, now: number): string {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return at - now < 24 * 3_600_000 ? time : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${time}`;
}

/** Чипы ступеней карточки профиля: тот же порядок и исключения, что у движка, плюс подтверждение. */
export function stepChips(config: CascadeConfig, p: Profile): { step: Step; excluded: boolean; confirm: boolean }[] {
  return profileSteps(config, p).map(({ step, excluded }) => ({ step, excluded, confirm: stepConfirm(p, step) }));
}
