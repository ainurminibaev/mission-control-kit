// 0.5.0: цепочки моделей «только вниз». Чистые функции, без SDK.
//
// Ранг моделей владельца: Fable 5.2 > Opus 5.5 > Gemini 4 Neon > Codex (любые модели
// Codex/GPT). Цепочка — непрерывный отрезок ранга сверху вниз; ход никогда не идёт
// выше начала цепочки. Профиль = цепочка самого треда + цепочка подтредов; цепочка
// подтредов не начинается выше цепочки треда. Конец цепочки исчерпан — ход ждёт
// сброса или спрашивает владельца, на другую модель не уходит.
import type { ModelRow, Profile } from './contract.ts';

export const TIERS = ['fable', 'opus', 'neon', 'codex'] as const;
export type Tier = typeof TIERS[number];

export const TIER_NAME: Record<Tier, string> = { fable: 'Fable', opus: 'Opus', neon: 'Neon', codex: 'Codex' };

/** Провайдер BB ступени Neon: Antigravity CLI (`agy acp`) через штатный ACP-мост. */
export const NEON_PROVIDER_ID = 'acp-antigravity-acp';
/** Строка таблицы моделей «Gemini 4 Neon». */
export const NEON_MODEL_KEY = 'gemini-4-neon';
export const NEON_MODEL_NAME = 'Gemini 4 Neon';
/** Вариант Neon по умолчанию (как в settings.json agy). */
export const NEON_DEFAULT_VARIANT = 'high';
export const NEON_VARIANTS = ['low', 'medium', 'high', 'xhigh'] as const;

/** Префикс синтетического профиля подтредов: `chain:neon-codex`. */
export const CHAIN_PROFILE_PREFIX = 'chain:';

export const isTier = (value: unknown): value is Tier => typeof value === 'string' && (TIERS as readonly string[]).includes(value);
/** Чем меньше, тем выше модель. */
export const tierRank = (tier: Tier): number => TIERS.indexOf(tier);
export const higher = (a: Tier, b: Tier): boolean => tierRank(a) < tierRank(b);

/** Отрезок ранга от `from` до `to` включительно (from не ниже to). */
export function segment(from: Tier, to: Tier): Tier[] {
  const a = tierRank(from); const b = tierRank(to);
  return a <= b ? TIERS.slice(a, b + 1) as Tier[] : [];
}

/** Ошибка цепочки или null. `what` — «треда» / «подтредов» для текста. */
export function validateChain(chain: readonly unknown[] | null | undefined, what = 'треда'): string | null {
  if (!chain || chain.length === 0) return `Цепочка ${what} пуста`;
  const bad = chain.find(t => !isTier(t));
  if (bad !== undefined) return `Цепочка ${what}: неизвестная модель «${String(bad)}» (допустимы ${TIERS.map(t => TIER_NAME[t]).join(', ')})`;
  const tiers = chain as readonly Tier[];
  for (let i = 1; i < tiers.length; i += 1) {
    const prev = tiers[i - 1]!; const next = tiers[i]!;
    if (tierRank(next) <= tierRank(prev)) return `Цепочка ${what} идёт вверх: ${TIER_NAME[prev]} → ${TIER_NAME[next]} (только вниз: ${TIERS.map(t => TIER_NAME[t]).join(' > ')})`;
    if (tierRank(next) !== tierRank(prev) + 1) return `Цепочка ${what} с пропуском: ${TIER_NAME[prev]} → ${TIER_NAME[next]} (без ${segment(prev, next).slice(1, -1).map(t => TIER_NAME[t]).join(', ')})`;
  }
  return null;
}

/** Ошибка профиля-цепочки (тред + подтреды) или null. */
export function validateChainProfile(p: { chain?: readonly unknown[] | null; descendantsChain?: readonly unknown[] | null }): string | null {
  const own = validateChain(p.chain, 'треда');
  if (own) return own;
  if (p.descendantsChain === undefined || p.descendantsChain === null) return null;
  const sub = validateChain(p.descendantsChain, 'подтредов');
  if (sub) return sub;
  const top = p.chain![0] as Tier; const subTop = p.descendantsChain[0] as Tier;
  if (higher(subTop, top)) return `Цепочка подтредов начинается с ${TIER_NAME[subTop]} — выше цепочки треда (${TIER_NAME[top]})`;
  return null;
}

/** Ошибка профиля любого вида (для сохранения настроек и движка); null — профиль годен. */
export function profileProblem(p: Pick<Profile, 'policy'> & { chain?: readonly unknown[] | null; descendantsChain?: readonly unknown[] | null }): string | null {
  // Политика не «цепочка» — поля цепочки не действуют (читаем терпимо).
  return p.policy === 'chain' ? validateChainProfile(p) : null;
}

const sameChain = (a: readonly Tier[] | null | undefined, b: readonly Tier[] | null | undefined) =>
  !!a && !!b && a.length === b.length && a.every((t, i) => t === b[i]);

/** «Opus → Neon» / «Только Opus» (тред) или «Neon» (подтреды). */
export function chainLabel(chain: readonly Tier[], part: 'thread' | 'sub' = 'thread'): string {
  const names = chain.map(t => TIER_NAME[t]);
  if (names.length === 1) return part === 'thread' ? `Только ${names[0]}` : names[0]!;
  return names.join(' → ');
}

/** Подпись подтредов, идущих той же цепочкой, что тред. */
export const SAME_CHAIN_LABEL = 'так же';

/**
 * Имя профиля по формуле владельца (0.6.0): «[<цепочка треда>] — (<цепочка подтредов>)»;
 * подтреды той же цепочкой — «(так же)»: «[Только Opus] — (Neon)», «[Только Neon] — (так же)».
 */
export function chainProfileName(chain: readonly Tier[], descendantsChain?: readonly Tier[] | null): string {
  const own = chainLabel(chain, 'thread');
  const sub = descendantsChain && !sameChain(chain, descendantsChain) ? chainLabel(descendantsChain, 'sub') : SAME_CHAIN_LABEL;
  return `[${own}] — (${sub})`;
}

/** Имя профиля по формуле 0.5.x («Opus → Neon · подтреды Neon»): такое имя владелец не менял. */
export function chainProfileName05(chain: readonly Tier[], descendantsChain?: readonly Tier[] | null): string {
  const own = chainLabel(chain, 'thread');
  return descendantsChain && !sameChain(chain, descendantsChain) ? `${own} · подтреды ${chainLabel(descendantsChain, 'sub')}` : own;
}

/** Детерминированный ID: `ch-opus-neon.sub-neon`; подтреды как тред — без `.sub-`. */
export function chainProfileId(chain: readonly Tier[], descendantsChain?: readonly Tier[] | null): string {
  const own = `ch-${chain.join('-')}`;
  return descendantsChain && !sameChain(chain, descendantsChain) ? `${own}.sub-${descendantsChain.join('-')}` : own;
}

/** ID синтетического профиля подтредов: `chain:neon-codex`. */
export const chainSubprofileId = (chain: readonly Tier[]): string => `${CHAIN_PROFILE_PREFIX}${chain.join('-')}`;
export const isChainSubprofileId = (id: string | null | undefined): boolean => typeof id === 'string' && id.startsWith(CHAIN_PROFILE_PREFIX);

/** 0.6.0: подпись синтетического профиля подтредов в модели треда: «По правилу родителя — (Neon → Codex)». */
export function ruleProfileName(chain: readonly Tier[]): string {
  return `По правилу родителя — (${chainLabel(chain, 'sub')})`;
}

/** 0.6.0: все допустимые цепочки подтредов (отрезки ранга) — ID `chain:…` для каталога. */
export function allChainSegments(): Tier[][] {
  const out: Tier[][] = [];
  for (const from of TIERS) for (const to of TIERS) { const seg = segment(from, to); if (seg.length) out.push(seg); }
  return out;
}

/** `chain:neon-codex` → ['neon','codex']; неверный — null. */
export function parseChainSubprofileId(id: string): Tier[] | null {
  if (!isChainSubprofileId(id)) return null;
  const tiers = id.slice(CHAIN_PROFILE_PREFIX.length).split('-');
  return validateChain(tiers) ? null : tiers as Tier[];
}

/** Цепочка подтредов профиля; нет поля — как у треда. */
export function descendantsChainOf(p: Pick<Profile, 'chain' | 'descendantsChain'>): Tier[] | null {
  const own = (p.chain ?? null) as Tier[] | null;
  return (p.descendantsChain ?? own) as Tier[] | null;
}

/** Профиль-цепочка с умолчаниями схемы. */
export function chainProfile(chain: readonly Tier[], descendantsChain: readonly Tier[] | null = null, patch: Partial<Profile> = {}): Profile {
  const sub = descendantsChain && !sameChain(chain, descendantsChain) ? [...descendantsChain] : undefined;
  return {
    id: chainProfileId(chain, sub), name: chainProfileName(chain, sub), enabled: true, policy: 'chain', modelKey: null,
    stepOrder: null, excludedSteps: [], excludedProviders: [], confirm: {},
    chain: [...chain], ...(sub ? { descendantsChain: sub, onDescendantsExhausted: 'wait' as const } : {}),
    ...patch,
  };
}

/** Профили №1–12 владельца: порядок в выборе модели, №1 — по умолчанию, №1–8 — «Топ». */
export const BUILTIN_CHAINS: readonly { chain: Tier[]; sub: Tier[] | null; top: boolean }[] = [
  { chain: ['opus'], sub: ['neon'], top: true },
  { chain: ['opus'], sub: ['neon', 'codex'], top: true },
  { chain: ['opus', 'neon'], sub: ['neon'], top: true },
  { chain: ['opus', 'neon'], sub: ['neon', 'codex'], top: true },
  { chain: ['fable'], sub: ['neon'], top: true },
  { chain: ['fable'], sub: ['neon', 'codex'], top: true },
  { chain: ['fable', 'opus', 'neon'], sub: ['neon'], top: true },
  { chain: ['fable', 'opus', 'neon'], sub: ['neon', 'codex'], top: true },
  { chain: ['opus', 'neon', 'codex'], sub: null, top: false },
  { chain: ['opus', 'neon', 'codex'], sub: ['codex'], top: false },
  { chain: ['neon'], sub: null, top: false },
  { chain: ['codex'], sub: null, top: false },
];

export function builtinChainProfiles(): Profile[] {
  return BUILTIN_CHAINS.map(({ chain, sub, top }) => chainProfile(chain, sub, top ? { top: true } : {}));
}
export const BUILTIN_CHAIN_IDS: readonly string[] = BUILTIN_CHAINS.map(({ chain, sub }) => chainProfileId(chain, sub));

/**
 * 0.6.0: старые ID профилей (до 0.5.0) → профиль из №1–12 (решение владельца 06.12.2026).
 * Профилей со старыми ID в настройках больше нет: тред со старым ID ходит по новому профилю
 * (строка «Профиль X заменён на Y», модель треда переводится), BB принимает старый ID как
 * скрытый (selectedOnly). Пары без точного аналога согласованы: only-opus-5.5, only-fable-5.2
 * (подтреды — Neon), auto-no-codex (подтреды — Neon), fable-* (тред до Neon, подтреды Neon/Neon → Codex).
 */
export const LEGACY_PROFILE_MAP: Readonly<Record<string, string>> = {
  auto: 'ch-opus-neon-codex',
  'opus-then-auto': 'ch-opus-neon-codex',
  'auto-no-codex': 'ch-opus-neon.sub-neon',
  'auto-codex-children': 'ch-opus-neon-codex.sub-codex',
  'fable-then-auto': 'ch-fable-opus-neon.sub-neon-codex',
  'fable-no-codex': 'ch-fable-opus-neon.sub-neon',
  'fable-codex-children': 'ch-fable-opus-neon.sub-neon-codex',
  'only-opus-5.5': 'ch-opus.sub-neon',
  'only-fable-5.2': 'ch-fable.sub-neon',
  'only-codex': 'ch-codex',
};

/** 0.6.0: профиль по ID; старого ID в настройках нет — профиль, которым его заменили. */
export function findProfile<P extends { id: string }>(profiles: readonly P[], id: string | null | undefined): P | undefined {
  if (!id) return undefined;
  const own = profiles.find(p => p.id === id);
  if (own) return own;
  const target = legacyTarget(id);
  return target ? profiles.find(p => p.id === target) : undefined;
}

/** Новый ID для старого; не старый ID — null. */
export const legacyTarget = (id: string | null | undefined): string | null =>
  typeof id === 'string' && Object.hasOwn(LEGACY_PROFILE_MAP, id) ? LEGACY_PROFILE_MAP[id]! : null;

/** Модель строки таблицы → звено ранга; не из ранга (Sonnet, Haiku) — null. */
export function tierOfRow(row: Pick<ModelRow, 'key' | 'providerId' | 'displayName'>): Tier | null {
  if (row.providerId === 'codex') return 'codex';
  if (row.providerId === NEON_PROVIDER_ID) return /neon/i.test(`${row.key} ${row.displayName}`) ? 'neon' : null;
  if (row.providerId !== 'claude-code') return null;
  if (/^fable/i.test(row.key) || /^fable/i.test(row.displayName)) return 'fable';
  if (/^opus/i.test(row.key) || /^opus/i.test(row.displayName)) return 'opus';
  return null;
}

/** Звено модели CLI по умолчанию (строки нет): Claude Code — Opus, Codex — Codex, Antigravity — Neon. */
export function tierOfProvider(providerId: string): Tier | null {
  if (providerId === 'codex') return 'codex';
  if (providerId === NEON_PROVIDER_ID) return 'neon';
  if (providerId === 'claude-code') return 'opus';
  return null;
}

/** Цепочка, обрезанная потолком подтреда (звенья не выше `ceiling`). */
export function capChain(chain: readonly Tier[], ceiling: Tier | null | undefined): Tier[] {
  return ceiling ? chain.filter(t => !higher(t, ceiling)) : [...chain];
}

/** Ниже из двух потолков (потолок по дереву только опускается). */
export function lowerCeiling(a: Tier | null | undefined, b: Tier | null | undefined): Tier | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return higher(a, b) ? b : a;
}

/** Все допустимые пары «цепочка треда × цепочка подтредов» для конструктора «+ Профиль». */
export function constructorPairs(): { chain: Tier[]; sub: Tier[] | null; id: string; name: string }[] {
  const out: { chain: Tier[]; sub: Tier[] | null; id: string; name: string }[] = [];
  for (const from of TIERS) for (const to of TIERS) {
    const chain = segment(from, to);
    if (!chain.length) continue;
    out.push({ chain, sub: null, id: chainProfileId(chain), name: chainProfileName(chain) });
    for (const subFrom of TIERS) for (const subTo of TIERS) {
      const sub = segment(subFrom, subTo);
      if (!sub.length || sameChain(sub, chain) || validateChainProfile({ chain, descendantsChain: sub })) continue;
      out.push({ chain, sub, id: chainProfileId(chain, sub), name: chainProfileName(chain, sub) });
    }
  }
  return out;
}

/** Effort треда → вариант Neon: low/medium/high/xhigh как есть, max → xhigh, прочее — high. */
/**
 * 0.5.0 (решение владельца): подтред на ступени Codex по умолчанию — GPT-6.2 Sol с effort high.
 * 0.6.21 (решение владельца 14.12.2026): GPT-6.3 Astra с effort medium.
 * Явная модель (закреплённая ступень с моделью) или явный effort в просьбе главнее.
 */
export const CODEX_SUBTHREAD_MODEL = 'gpt-6.3-astra';
export const CODEX_SUBTHREAD_EFFORT = 'medium';
const SOL = /gpt-?6\.3-?astra/iu;
/** Строка таблицы — модель подтредов Codex по умолчанию (по ключу, названию или ID в ячейке). */
export function isCodexSubthreadModel(row: Pick<ModelRow, 'key' | 'displayName' | 'providerId'> & { cells?: Record<string, { modelId: string | null }> }): boolean {
  if (row.providerId !== 'codex') return false;
  return SOL.test(row.key) || SOL.test(row.displayName) || Object.values(row.cells ?? {}).some(c => !!c.modelId && SOL.test(c.modelId));
}
/** Приоритет моделей для подтреда на Codex: модель по умолчанию — первой среди строк Codex. */
export function codexSubthreadPriority<T extends Pick<ModelRow, 'key' | 'displayName' | 'providerId'> & { cells?: Record<string, { modelId: string | null }> }>(rows: readonly T[]): T[] {
  const first = rows.findIndex(r => r.providerId === 'codex');
  if (first === -1) return [...rows];
  const sol = rows.filter(isCodexSubthreadModel);
  const rest = rows.filter(r => !isCodexSubthreadModel(r));
  const at = rest.findIndex(r => r.providerId === 'codex');
  return at === -1 ? [...rest, ...sol] : [...rest.slice(0, at), ...sol, ...rest.slice(at)];
}

export function neonVariant(effort: string | null | undefined): string {
  if (effort === 'max') return 'xhigh';
  return (NEON_VARIANTS as readonly string[]).includes(effort ?? '') ? effort! : NEON_DEFAULT_VARIANT;
}

/**
 * ID модели agy для Neon — `gemini-4-neon`, как в каталоге штатного ACP-моста; effort идёт
 * отдельно (`reasoningLevel` → опция сессии `thought_level`, её ставит штатный мост).
 * Старая ячейка с вариантом (`gemini-4-neon-high`) сводится к базе.
 */
export function neonModelId(base: string | null | undefined): string {
  return (base ?? NEON_MODEL_KEY).replace(/-(low|medium|high|xhigh)$/u, '');
}
