import { SYNC_NOTE } from './sync/note-name.ts';
// Умолчания и нормализация конфигурации. Чистые функции, без SDK.
import type { Stage } from './adapter.ts';
import { defaultProfiles, migrateBuiltinProfile, renameChainProfile06 } from './profiles.ts';
import { BUILTIN_CHAIN_IDS, builtinChainProfiles, legacyTarget, NEON_PROVIDER_ID } from './chain.ts';
import { SUBTHREAD_CODEX_ID, configSchema, stepSchema, type CascadeConfig, type Machine, type ModelRow, type Platform, type Step } from './contract.ts';

/** 0.5.0: метка в `offeredProfiles` — профили №1–12 уже предложены этой установке. */
export const CHAINS_OFFER = 'chains-0.5';
/** 0.6.0: метка разового переименования профилей-цепочек по новой формуле. */
export const NAMES_06_OFFER = 'names-0.6';

export const DEFAULT_SHARED_PATH = '/opt/bbfs';
export const DEFAULT_WINDOWS_SHARED_PATH = 'C:\\bbfs';

/** Модели по названиям, с которых начинается таблица. ID на машинах подбираются автоматически. */
export const DEFAULT_MODEL_ROWS: readonly Pick<ModelRow, 'key' | 'displayName' | 'providerId'>[] = [
  { key: 'opus-5.5', displayName: 'Opus 5.5', providerId: 'claude-code' },
  { key: 'fable-5.2', displayName: 'Fable 5.2', providerId: 'claude-code' },
  { key: 'sonnet-5.5', displayName: 'Sonnet 5.5', providerId: 'claude-code' },
  { key: 'haiku-5.5', displayName: 'Haiku 5.5', providerId: 'claude-code' },
];

export function emptyConfig(): CascadeConfig {
  return configSchema.parse({});
}

export function sharedPathFor(platform: Platform): { sharedPath: string; pathTranslation: boolean } {
  return platform === 'windows'
    ? { sharedPath: DEFAULT_WINDOWS_SHARED_PATH, pathTranslation: true }
    : { sharedPath: DEFAULT_SHARED_PATH, pathTranslation: false };
}

export interface SeedHost { id: string; name: string; platform: Platform }

/** Что известно о CLI на машине (обнаружение аккаунтов): установлен, выполнен вход. */
export type SeedAccount = { hostId: string; providerId: string; installed: boolean; loggedIn: boolean };

/** Набор машин владельца: есть машина с именем «Tru» или «UA». */
export const isOwnerLayout = (hosts: readonly SeedHost[]): boolean => hosts.some(h => /\b(?:tru|ua)\b/i.test(h.name));

/**
 * 0.6.18: каскад по умолчанию. У владельца (машины Tru/UA) — прежний (ownerSeed), без
 * изменений. У остальных — из своих машин BB и своих CLI (genericSeed).
 */
export function seedConfig(hosts: readonly SeedHost[], accounts: readonly SeedAccount[] = []): CascadeConfig {
  return isOwnerLayout(hosts) || hosts.length === 0 ? ownerSeed(hosts) : genericSeed(hosts, accounts);
}

const SEED_PROVIDERS = ['claude-code', 'codex'] as const;
const PLATFORM_ORDER: Record<Platform, number> = { linux: 0, wsl: 1, macos: 2, windows: 3, unknown: 4 };

/**
 * 0.6.18: каскад по умолчанию у человека без наших машин. Ступени — CLI, в которые выполнен
 * вход по обнаружению аккаунтов (нет таких — установленные; обнаружения ещё не было — Claude
 * на каждой машине). Правило порядка как у владельца: сначала все Claude, затем Codex с
 * подтверждением; внутри — Linux (обычно сервер), macOS, Windows, затем порядок BB. Опора —
 * первая машина со ступенью.
 */
export function genericSeed(hosts: readonly SeedHost[], accounts: readonly SeedAccount[] = []): CascadeConfig {
  const ordered = hosts.map((h, i) => ({ h, i })).sort((a, b) => PLATFORM_ORDER[a.h.platform] - PLATFORM_ORDER[b.h.platform] || a.i - b.i).map(x => x.h);
  const known = accounts.filter(a => hosts.some(h => h.id === a.hostId) && (SEED_PROVIDERS as readonly string[]).includes(a.providerId));
  const pick = (filter: (a: SeedAccount) => boolean) => new Set(known.filter(filter).map(a => `${a.hostId}|${a.providerId}`));
  let usable = pick(a => a.loggedIn);
  if (usable.size === 0) usable = pick(a => a.installed);
  if (usable.size === 0) usable = new Set(ordered.map(h => `${h.id}|claude-code`));
  const steps: Step[] = [];
  for (const providerId of SEED_PROVIDERS) {
    for (const h of ordered) {
      if (!usable.has(`${h.id}|${providerId}`)) continue;
      const codex = providerId === 'codex';
      steps.push(stepSchema.parse({ id: stepId(h.id, providerId, null), hostId: h.id, providerId, label: codex ? 'Codex' : 'Claude', confirm: codex }));
    }
  }
  const used = ordered.filter(h => steps.some(s => s.hostId === h.id));
  const machines: Machine[] = used.map((h, i) => ({
    hostId: h.id, label: h.name, enabled: true, platform: h.platform, anchor: i === 0, anchorSsh: null, sshAddress: null, ...sharedPathFor(h.platform),
  }));
  const models = DEFAULT_MODEL_ROWS.map(r => ({ ...r, enabled: true, cells: {} }));
  const policies = { modelPriority: DEFAULT_MODEL_ROWS.map(r => r.key) };
  return configSchema.parse({ machines, steps, models, policies, profiles: defaultProfiles({ models }) });
}

/**
 * Каскад владельца по умолчанию: Claude (Max 20) на сервере Tru → Claude через
 * шлюз vclaude на Mac → Claude (Pro) на UA → Codex только с подтверждением
 * (Mac, затем UA). Машины находятся по имени и платформе; ID в код не вшиты.
 * Ненайденная машина просто не попадает в каскад.
 * До 0.6.18 — единственный каскад по умолчанию.
 */
export function ownerSeed(hosts: readonly SeedHost[]): CascadeConfig {
  const ua = hosts.find(h => /\bua\b/i.test(h.name));
  const tru = hosts.find(h => /\btru\b/i.test(h.name)) ?? hosts.find(h => h !== ua && h.platform === 'linux');
  const mac = hosts.find(h => h !== tru && h !== ua && (h.platform === 'macos' || /\bmac/i.test(h.name)));
  const machines: Machine[] = [];
  const steps: Step[] = [];
  const machine = (h: SeedHost, label: string, anchor: boolean): Machine => ({
    hostId: h.id, label, enabled: true, platform: h.platform, anchor, anchorSsh: null, sshAddress: null, ...sharedPathFor(h.platform),
  });
  const step = (h: SeedHost, providerId: string, label: string, confirm: boolean, extra: Partial<Step> = {}): Step => stepSchema.parse({
    id: stepId(h.id, providerId, null), hostId: h.id, providerId, label, confirm, ...extra,
  });
  if (tru) { machines.push(machine(tru, 'Tru', true)); steps.push(step(tru, 'claude-code', 'Max 20', false)); }
  // Claude на Mac ходит через API-шлюз vclaude: квота — остаток пакета в единицах
  // из плагина thread-account-usage. Нет данных — ступень пропускается (onUnknown: skip).
  if (mac) { machines.push(machine(mac, 'Mac', !tru)); steps.push(step(mac, 'claude-code', 'vclaude', false, { authority: 'gateway', quotaSource: 'vclaude' })); }
  // UA — вторая настоящая подписка claude.ai (Pro) и свой Codex.
  if (ua) { machines.push(machine(ua, 'UA', !tru && !mac)); steps.push(step(ua, 'claude-code', 'Pro', false)); }
  const codexHost = mac ?? tru;
  if (codexHost) steps.push(step(codexHost, 'codex', 'Codex', true));
  if (ua) steps.push(step(ua, 'codex', 'Codex', true));
  const models = DEFAULT_MODEL_ROWS.map(r => ({ ...r, enabled: true, cells: {} }));
  const policies = { modelPriority: DEFAULT_MODEL_ROWS.map(r => r.key) };
  return configSchema.parse({ machines, steps, models, policies, profiles: defaultProfiles({ models }) });
}

/** Стабильный ID ступени: машина × провайдер × профиль. Порядковый номер ID не служит. */
export function stepId(hostId: string, providerId: string, profileRef: string | null): string {
  return `${hostId}:${providerId}:${profileRef ?? '*'}`;
}

/** FNV-1a, 32 бита: короткий детерминированный отпечаток. */
export function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { hash ^= text.charCodeAt(i); hash = Math.imul(hash, 0x01000193) >>> 0; }
  return hash.toString(16).padStart(8, '0');
}

/**
 * Поколение связи профиль–аккаунт–маршрут. Меняется при смене машины, профиля,
 * аккаунта или типа квоты — старые согласия и чтения лимитов перестают действовать.
 */
export function bindingEpoch(step: Pick<Step, 'hostId' | 'providerId' | 'profileRef' | 'account' | 'authority' | 'quotaSource'>): string {
  return fnv1a([step.hostId, step.providerId, step.profileRef ?? '', step.account ?? '', step.authority, step.quotaSource].join('\u0000'));
}

export function stageOf(step: Step): Stage {
  return {
    hostId: step.hostId, provider: step.providerId, profileRef: step.profileRef ?? 'default', authority: step.authority,
    ...(step.quotaGroup ? { quotaGroup: step.quotaGroup } : {}), quotaSource: step.quotaSource, bindingEpoch: bindingEpoch(step),
  };
}

/**
 * Приводит конфигурацию к инвариантам: уникальные машины, ступени и строки,
 * ступени только на известных машинах, ровно одна опорная машина (если машины есть).
 */
export function normalizeConfig(input: unknown): CascadeConfig {
  const parsed = configSchema.safeParse(input);
  const config = parsed.success ? parsed.data : emptyConfig();
  const machines = uniqueBy(config.machines, m => m.hostId);
  const known = new Set(machines.map(m => m.hostId));
  const steps = uniqueBy(config.steps.filter(s => known.has(s.hostId)), s => s.id);
  const models = uniqueBy(config.models, r => r.key);
  const anchorIndex = machines.findIndex(m => m.anchor);
  const anchored = machines.map((m, i) => ({ ...m, anchor: anchorIndex === -1 ? i === 0 : i === anchorIndex }));
  // Профили по умолчанию — только если поля нет (конфигурация до профилей).
  // Пустой список, оставленный владельцем, не заполняется заново.
  const hasProfiles = typeof input === 'object' && input !== null && Array.isArray((input as { profiles?: unknown }).profiles);
  // 0.3.4 → 0.3.5: `subthreads: 'codex'` — правило потомков `descendants: 'subthread-codex'`.
  // 0.6.0: профилей со старыми встроенными ID (до 0.5.0) в настройках нет — их треды
  // ходят по новым профилям (LEGACY_PROFILE_MAP). Идемпотентно.
  let profiles = (hasProfiles ? uniqueBy(config.profiles, p => p.id) : defaultProfiles({ models })).filter(p => legacyTarget(p.id) === null).map(p => migrateBuiltinProfile(p, { models })).map(p => {
    if (p.subthreads !== 'codex') return p;
    const { subthreads: _legacy, ...rest } = p;
    return { ...rest, descendants: p.descendants ?? SUBTHREAD_CODEX_ID, onDescendantsExhausted: p.onDescendantsExhausted ?? 'wait' };
  });
  // 0.5.0: профили №1–12 — один раз в существующие настройки, в начало списка и по порядку
  // (№1 — по умолчанию). Старые ID скрыты миграцией и работают. Удалённый владельцем
  // профиль не возвращается; пустой список владельца остаётся пустым.
  const offered = new Set(config.offeredProfiles);
  // 0.6.0: в списке владельца были только старые встроенные ID — после их удаления он не
  // пустеет (каскад без профилей не ходит): №1–12 добавляются.
  const onlyLegacy = hasProfiles && config.profiles.length > 0 && profiles.length === 0;
  if (onlyLegacy) profiles = builtinChainProfiles();
  if (!offered.has(CHAINS_OFFER)) {
    offered.add(CHAINS_OFFER);
    if (hasProfiles && profiles.length > 0) {
      const fresh = builtinChainProfiles().filter(p => !profiles.some(x => x.id === p.id));
      profiles = [...fresh, ...profiles];
    }
    for (const id of BUILTIN_CHAIN_IDS) offered.add(id);
  }
  // 0.6.0 (разово): имена профилей-цепочек по новой формуле «[тред] — (подтреды)»;
  // имя, изменённое владельцем, остаётся.
  if (!offered.has(NAMES_06_OFFER)) {
    offered.add(NAMES_06_OFFER);
    profiles = profiles.map(renameChainProfile06);
  }
  // 0.5.0: свой порядок ступеней у профиля (владелец его собрал) — новая ступень Neon туда
  // сама не попадает: исключена, пока владелец не поставит её в порядок.
  const neonSteps = steps.filter(s => s.providerId === NEON_PROVIDER_ID).map(s => s.id);
  profiles = profiles.map(p => {
    if (!p.stepOrder) return p;
    const missing = neonSteps.filter(id => !p.stepOrder!.includes(id) && !p.excludedSteps.includes(id));
    return missing.length ? { ...p, excludedSteps: [...p.excludedSteps, ...missing] } : p;
  });
  return { ...config, machines: anchored, steps, models, profiles, offeredProfiles: [...offered] };
}

function uniqueBy<T>(items: readonly T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter(item => { const k = key(item); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Режим синхронизации проекта: своя настройка проекта или общий по умолчанию. */
export function syncModeFor(config: CascadeConfig, projectId: string) {
  return config.files.projectSyncModes[projectId] ?? config.files.defaultSyncMode;
}

/** Исключения Mutagen: `.env` убирается из синхронизации, только если владелец выключил её. */
// 0.6.4: `.git` вложенных репозиториев (stradaos/.git внутри проекта) не синхронизируется ни
// одной сессией: у вложенного репозитория своя история, писать её двум машинам нельзя. Корневой
// `.git` синхронизируется как раньше (`--no-ignore-vcs`, пишет одна машина), рабочие файлы
// вложенного репозитория — как обычные. Проверено на Mutagen 0.18.1: корень остаётся, вложенные
// `.git` любой глубины (каталог или файл) исключены. Шаблон: любой каталог, затем ноль и больше
// каталогов, затем `.git`.
export const NESTED_GIT_IGNORE = '*/**/.git';

// 0.6.5: всегда исключены, для всех проектов и при любом списке files.ignores в настройках:
// `.worktrees` — штатное место worktree BB внутри папки проекта (каждый worktree — своя единица
// синхронизации, в составе родительского проекта не ездит; у changan-update это 2,5 ГБ);
// `.bb-machines` — данные BB машины (хранилища тредов), в папке проекта им не место.
export const BUILTIN_SYNC_IGNORES = ['.worktrees', '.bb-machines'] as const;

export function syncIgnores(config: CascadeConfig, projectId?: string): string[] {
  const project = projectId === undefined ? [] : (config.files.projectSyncIgnores?.[projectId] ?? []);
  const list = [...config.files.ignores, ...BUILTIN_SYNC_IGNORES, NESTED_GIT_IGNORE, `/${SYNC_NOTE}`, ...project.map(path => `/${path.replace(/^\/|\/$/gu, '')}/`)];
  if (!config.files.syncEnv) list.push('.env', '.env.*');
  return [...new Set(list)];
}
