// `bb subscriptions-cascade resolve "<просьба>"` (0.3.0): «Codex 6.2 на Tru»,
// «на аккаунте vclaude», «Opus на UA» → закреплённая ступень каскада.
// Только чтение настроек и таблицы моделей (плюс уже обнаруженные каталоги
// машин для запасного пути), без вызова моделей. Чистые функции.
//
//   { match: { profileId, label } }        — совпадение одно;
//   { candidates: [{ profileId, label }] } — несколько, спросить владельца;
//   { fallback: { provider, machine, machineLabel, model, reason, nearest } }
//                                           — такой ступени в каскаде нет:
//     подтред запускается штатным провайдером с предупреждением.
import { CODEX_SUBTHREAD_EFFORT, CODEX_SUBTHREAD_MODEL, LEGACY_PROFILE_MAP, chainProfileName05, isTier, parseChainSubprofileId } from './chain.ts';
import type { CascadeConfig, DiscoveredAccount, ModelRow, Step } from './contract.ts';
import { effectiveModelId } from './models.ts';
import { parsePin, pinnedEntries, stepTitle, type BlockedModel, type PinEntry } from './pins.ts';
import { SUBTHREAD_CODEX_ID } from './contract.ts';
import { BRIEF_TEMPLATE } from './brief.ts';

export interface ResolveChoice { profileId: string; label: string }

/**
 * 0.3.5: совпадение с тем, что агент передаёт в `bb thread spawn` дословно:
 * model — модель CLI, на которой пойдёт ход (таблица моделей каскада; null — модель
 * CLI по умолчанию или выберет каскад по приоритету); effort — effort родителя, если
 * в просьбе нет явного; spawn — готовые аргументы запуска.
 */
export interface ResolveMatch extends ResolveChoice { model: string | null; effort: string | null; spawn: string[]; /** 0.4.4: шаблон задания, если правило дерева требует 4 части. */ brief?: string }

export interface ResolveFallback {
  /** Штатный провайдер BB (`claude-code`, `codex`); null — не понятно, какой. */
  provider: string | null;
  /** ID машины для `--machine`; null — машина не названа. */
  machine: string | null;
  machineLabel: string | null;
  /** ID модели у CLI машины; null — модель CLI по умолчанию. */
  model: string | null;
  /** 0.3.5: effort родителя или явный из просьбы. */
  effort?: string | null;
  /** 0.3.5: аргументы штатного запуска; нет провайдера — пусто. */
  spawn?: string[];
  reason: string;
  /** Ближайшие закреплённые ступени каскада (без условия на модель). */
  nearest: ResolveChoice[];
}

export type ResolveResult =
  | { match: ResolveMatch }
  | { candidates: ResolveChoice[]; effort?: string | null }
  | { fallback: ResolveFallback };

export interface ResolveInput {
  config: CascadeConfig;
  accounts: readonly DiscoveredAccount[];
  /** Машины BB (обнаружение): имя → ID, в том числе не входящие в каскад. */
  hosts: readonly { hostId: string; name: string }[];
  blocked?: BlockedModel;
  text: string;
  parentWorkspace?: { hostId: string | null; gitWorktree: boolean };
  /** 0.4.4: подтреды этого треда пойдут по правилу, требующему задание из 4 частей. */
  briefRequired?: boolean;
  /** 0.3.5: effort родителя (последний ход треда, откуда вызван resolve); null — неизвестен. */
  parentEffort?: string | null;
}

const EFFORT_WORDS: readonly { effort: string; test: RegExp }[] = [
  { effort: 'xhigh', test: /(^|[^\p{L}])x-?high([^\p{L}]|$)/iu },
  { effort: 'max', test: /(^|[^\p{L}])(max|максимальн\p{L}*)\s*(effort|усили\p{L}*)?([^\p{L}]|$)/iu },
  { effort: 'high', test: /(^|[^\p{L}-])high([^\p{L}]|$)|подумай\s+(как\s+следует|хорошо|глубоко)|глубоко\s+подумай/iu },
  { effort: 'low', test: /(^|[^\p{L}])low([^\p{L}]|$)|подумай\s+поменьше|без\s+глубокого/iu },
];

/** Явный effort в просьбе («high», «xhigh», «low», «подумай как следует»); null — не назван. */
export function effortFromText(text: string): string | null {
  return EFFORT_WORDS.find(e => e.test.test(text))?.effort ?? null;
}

/** Слова effort не участвуют в поиске машины, модели и аккаунта. */
function stripEffort(text: string): string {
  return text.replace(/\bx-?high\b|\bhigh\b|\blow\b|подумай\s+(как\s+следует|хорошо|глубоко|поменьше)|глубоко\s+подумай|без\s+глубокого/giu, ' ');
}

/** effort родителя — из последнего запроса хода треда (`client/turn/requested.data.execution.reasoningLevel`). */
export function lastReasoningLevel(events: readonly { seq: number; type: string; data: unknown }[]): string | null {
  const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
  const rows = events.filter(e => e.type === 'client/turn/requested').sort((a, b) => b.seq - a.seq);
  for (const row of rows) {
    const level = rec(rec(row.data).execution).reasoningLevel;
    if (typeof level === 'string' && level) return level;
  }
  return null;
}

const CYR: Record<string, string> = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'h', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sch', ъ: '', ы: 'y', ь: '', э: 'e', ю: 'yu', я: 'ya',
};

/** Слово для сравнения: латиница, нижний регистр, c → k («маке» ≈ «mac»). */
export function fold(word: string): string {
  return [...word.toLowerCase()].map(ch => CYR[ch] ?? ch).join('').replace(/c/gu, 'k').replace(/[^a-z0-9.]+/gu, '');
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^\p{L}\p{N}.,-]+/u).map(w => w.replace(/^[-.,]+|[-.,]+$/gu, '')).filter(Boolean);
}

/** Слово просьбы совпадает с меткой: короткая (до 2 знаков) — целиком, длиннее — как начало слова. */
function wordMatches(word: string, label: string): boolean {
  const w = fold(word);
  const l = fold(label);
  if (!l || !w) return false;
  return l.length <= 2 ? w === l : w.startsWith(l);
}

const PROVIDERS: { id: string; words: string[] }[] = [
  { id: 'codex', words: ['codex', 'кодекс'] },
  { id: 'claude-code', words: ['claude', 'клод', 'клауд'] },
  { id: 'gemini-cli', words: ['gemini', 'гемини'] },
];
const ACCOUNT_WORD = /^(аккаунт|аккаунте|аккаунта|аккаунтом|account|акк)$/u;
const VERSION = /^\d+(?:[.,]\d+)?$/u;

function rowFamily(row: ModelRow): string {
  return fold(row.displayName.split(/[\s-]+/u)[0] ?? '');
}

function rowVersions(row: ModelRow): string[] {
  return [...row.displayName.matchAll(/\d+(?:\.\d+)?/gu)].map(m => m[0]);
}

const choice = (e: PinEntry): ResolveChoice => ({ profileId: e.id, label: e.label });

export function resolveRequest(input: ResolveInput): ResolveResult {
  const asked = effortFromText(input.text);
  const inherited = asked ?? input.parentEffort ?? null;
  const core = resolveCore({ ...input, text: stripEffort(input.text) });
  // 0.5.0 (решение владельца): подтред на Codex — effort high, если в просьбе не назван другой
  // (effort родителя на Codex не переносится).
  const effortFor = (codex: boolean) => asked ?? (codex ? CODEX_SUBTHREAD_EFFORT : inherited);
  const levelFor = (effort: string | null) => (args: string[]) => (effort ? [...args, '--reasoning-level', effort] : args);
  const effort = inherited;
  const level = levelFor(effort);
  if ('match' in core) {
    const m = core.match;
    const codex = goesToCodex(input, m.profileId);
    const own = effortFor(codex);
    // Задание из 4 частей нужно, если правило дерева родителя ведёт подтред на Codex
    // (наследование) или подтред сам идёт по «Подтред · Codex».
    // Закреплённая ступень — явный выбор: правило дерева на неё не действует (0.3.5), задание обычное.
    const brief = m.profileId === SUBTHREAD_CODEX_ID || (input.briefRequired && !m.profileId.startsWith('pin:')) ? BRIEF_TEMPLATE : undefined;
    const pin = parsePin(input.config, m.profileId);
    const spawn = ['--provider', 'subscriptions-cascade', '--model', m.profileId];
    if (pin) {
      spawn.push('--machine', pin.step.hostId);
      // Git worktree каскада поддерживается на опоре. При смене машины нужен свой worktree там.
      if (input.parentWorkspace?.gitWorktree && input.parentWorkspace.hostId !== pin.step.hostId &&
          input.config.machines.some(machine => machine.hostId === pin.step.hostId && machine.anchor)) {
        spawn.push('--new-environment', 'worktree');
      }
    }
    return { match: { ...m, model: matchModel(input, m.profileId), effort: own, spawn: levelFor(own)(spawn), ...(brief ? { brief } : {}) } };
  }
  if ('candidates' in core) return { candidates: core.candidates, effort };
  const f = core.fallback;
  if (f.provider === 'codex') {
    // Штатный Codex без названной модели — GPT-6.2 Sol (если он есть на машине), effort high.
    const own = effortFor(true);
    const model = f.model ?? codexDefaultOn(input, f.machine);
    return { fallback: { ...f, model, effort: own, spawn: levelFor(own)(['--provider', f.provider, ...(f.machine ? ['--machine', f.machine] : []), ...(model ? ['--model', model] : [])]) } };
  }
  return { fallback: { ...f, effort, spawn: f.provider ? level(['--provider', f.provider, ...(f.machine ? ['--machine', f.machine] : []), ...(f.model ? ['--model', f.model] : [])]) : [] } };
}

/** Совпадение ведёт подтред на Codex: «Подтред · Codex», цепочка подтредов с Codex в начале, ступень Codex. */
function goesToCodex(input: ResolveInput, profileId: string): boolean {
  if (profileId === SUBTHREAD_CODEX_ID) return true;
  const chain = parseChainSubprofileId(profileId);
  if (chain) return chain[0] === 'codex';
  return parsePin(input.config, profileId)?.step.providerId === 'codex';
}

/** GPT-6.2 Sol у Codex машины (или любой машины, если она не названа); нет — null (модель CLI). */
function codexDefaultOn(input: ResolveInput, hostId: string | null): string | null {
  return input.accounts.some(a => a.providerId === 'codex' && (hostId === null || a.hostId === hostId) && a.models.some(m => m.id === CODEX_SUBTHREAD_MODEL)) ? CODEX_SUBTHREAD_MODEL : null;
}

/** Модель CLI совпадения: закреплённая модель; ступень — первая по приоритету на машине; «Codex · любая машина» — первая Codex по приоритету. */
function matchModel(input: ResolveInput, profileId: string): string | null {
  const entries = pinnedEntries(input.config, input.accounts, input.blocked);
  const pin = entries.find(e => e.id === profileId);
  if (pin?.modelId) return pin.modelId;
  // 0.5.0: ступень Codex без названной модели и правило подтредов на Codex — GPT-6.2 Sol по умолчанию.
  if (pin && pin.providerId === 'codex') return entries.find(e => e.stepId === pin.stepId && e.modelId === CODEX_SUBTHREAD_MODEL)?.modelId ?? codexDefaultOn(input, parsePin(input.config, profileId)?.step.hostId ?? null) ?? entries.find(e => e.stepId === pin.stepId && e.modelId !== null)?.modelId ?? null;
  if (pin) return entries.find(e => e.stepId === pin.stepId && e.modelId !== null)?.modelId ?? null;
  if (goesToCodex(input, profileId)) return entries.find(e => e.providerId === 'codex' && e.modelId === CODEX_SUBTHREAD_MODEL)?.modelId ?? codexDefaultOn(input, null) ?? entries.find(e => e.providerId === 'codex' && e.modelId !== null)?.modelId ?? null;
  return null;
}

type CoreResult = { match: ResolveChoice } | { candidates: ResolveChoice[] } | { fallback: ResolveFallback };

function resolveCore(input: ResolveInput): CoreResult {
  const { config } = input;
  const all = words(input.text);
  const used = new Set<number>();

  // Профиль по имени («Авто · без Codex», «auto»): просьба целиком — имя профиля.
  const whole = fold(input.text);
  // 0.6.0: прежние имена (0.5: «Opus → Neon · подтреды Neon») и старые ID («auto») — синонимы новых профилей.
  const legacyId = Object.keys(LEGACY_PROFILE_MAP).find(id => fold(id) === whole);
  const oldName = (p: CascadeConfig['profiles'][number]) => p.chain?.every(isTier) ? chainProfileName05(p.chain.filter(isTier), p.descendantsChain?.filter(isTier) ?? null) : null;
  const named = config.profiles.find(p => p.enabled && (fold(p.name) === whole || fold(p.id) === whole))
    ?? (legacyId ? config.profiles.find(p => p.enabled && p.id === LEGACY_PROFILE_MAP[legacyId]) : undefined)
    ?? config.profiles.find(p => p.enabled && (n => n !== null && fold(n) === whole)(oldName(p)));
  if (named) return { match: { profileId: named.id, label: named.name } };

  // Аккаунт: «на аккаунте X» — явная просьба; иначе подпись ступени в тексте.
  const accountLabels = (s: Step) => [s.label, s.account ?? ''].map(l => l.trim()).filter(l => l && fold(l) !== fold(providerShortOf(s.providerId)));
  let accountAsked: string | null = null;
  let accountSteps: Step[] | null = null;
  for (let i = 0; i < all.length; i += 1) {
    if (!ACCOUNT_WORD.test(all[i]!)) continue;
    used.add(i);
    const next = all[i + 1];
    if (next) { accountAsked = next; used.add(i + 1); }
  }
  const labelHits = (from: readonly string[]) => config.steps.filter(s => accountLabels(s).some(label => {
    const parts = words(label);
    return parts.length > 0 && from.some((_, i) => parts.every((p, k) => from[i + k] !== undefined && fold(from[i + k]!) === fold(p)));
  }));
  if (accountAsked) {
    const tail = all.slice(all.indexOf(accountAsked));
    accountSteps = labelHits(tail.slice(0, 3));
  } else {
    const hits = labelHits(all);
    if (hits.length > 0) {
      accountSteps = hits;
      for (const s of hits) for (const label of accountLabels(s)) {
        const parts = words(label);
        all.forEach((w, i) => { if (parts.some(p => fold(p) === fold(w))) used.add(i); });
      }
    }
  }

  // Провайдер.
  let provider: string | null = null;
  all.forEach((w, i) => {
    if (used.has(i)) return;
    const hit = PROVIDERS.find(p => p.words.some(x => fold(w).startsWith(fold(x))));
    if (hit) { provider = hit.id; used.add(i); }
  });

  // Машина: сначала метки машин каскада, затем имена машин BB (для запасного пути).
  const machines = new Set<string>();
  all.forEach((w, i) => {
    if (used.has(i)) return;
    for (const m of config.machines) if (wordMatches(w, m.label)) { machines.add(m.hostId); used.add(i); }
  });
  let outsideHost: { hostId: string; name: string } | null = null;
  if (machines.size === 0) {
    for (let i = 0; i < all.length && !outsideHost; i += 1) {
      const w = fold(all[i]!);
      if (used.has(i) || w.length < 3) continue;
      const host = input.hosts.find(h => words(h.name).some(hw => fold(hw).length >= 3 && (fold(hw) === w || fold(hw).startsWith(w))));
      if (host) { outsideHost = host; used.add(i); }
    }
    const inCascade = outsideHost ? config.machines.find(m => m.hostId === outsideHost!.hostId) : undefined;
    if (inCascade) { machines.add(inCascade.hostId); outsideHost = null; }
  }

  // Модель: семейство («Opus», «GPT»), версия («6.2»), остальные слова названия.
  const rows = config.models.filter(r => r.enabled);
  const families = new Set(rows.map(rowFamily).filter(f => f.length >= 3));
  const askedFamilies = new Set<string>();
  const askedVersions = new Set<string>();
  const extra: string[] = [];
  all.forEach((w, i) => {
    if (used.has(i)) return;
    const f = fold(w);
    const fam = [...families].find(x => f.startsWith(x));
    if (fam) { askedFamilies.add(fam); used.add(i); return; }
    if (VERSION.test(w)) { askedVersions.add(w.replace(',', '.')); used.add(i); return; }
    const dashed = /^([\p{L}]+)-(\d+(?:[.,]\d+)?)/u.exec(w);
    if (dashed) {
      const fam2 = [...families].find(x => fold(dashed[1]!).startsWith(x));
      if (fam2) { askedFamilies.add(fam2); askedVersions.add(dashed[2]!.replace(',', '.')); used.add(i); return; }
    }
    if (f.length >= 3) extra.push(f);
  });
  const modelAsked = askedFamilies.size > 0 || askedVersions.size > 0;
  let matchedRows = rows.filter(r => (askedFamilies.size === 0 || askedFamilies.has(rowFamily(r)))
    && (askedVersions.size === 0 || [...askedVersions].every(v => rowVersions(r).includes(v)))
    && (provider === null || r.providerId === provider));
  // Уточняющие слова названия («Sol», «Astra») сужают выбор, если совпали.
  const narrowed = matchedRows.filter(r => extra.some(x => words(r.displayName).slice(1).some(p => fold(p) === x)));
  if (narrowed.length > 0) matchedRows = narrowed;
  const impliedProviders = new Set(modelAsked ? matchedRows.map(r => r.providerId) : []);

  const nothing = !modelAsked && provider === null && machines.size === 0 && !outsideHost && !accountSteps && !accountAsked;
  const fallback = (reason: string, nearest: PinEntry[], extraHint: { hostId?: string | null; providerId?: string | null } = {}): ResolveResult => {
    const prov = provider ?? extraHint.providerId ?? (impliedProviders.size === 1 ? [...impliedProviders][0]! : null)
      ?? (accountSteps && new Set(accountSteps.map(s => s.providerId)).size === 1 ? accountSteps[0]!.providerId : null);
    const hostId = extraHint.hostId ?? (machines.size === 1 ? [...machines][0]! : outsideHost?.hostId ?? null);
    const label = hostId ? config.machines.find(m => m.hostId === hostId)?.label ?? input.hosts.find(h => h.hostId === hostId)?.name ?? hostId : null;
    return { fallback: { provider: prov, machine: hostId, machineLabel: label, model: modelAsked && prov ? fallbackModel(input, hostId, prov, askedFamilies, askedVersions, matchedRows) : null, reason, nearest: nearest.slice(0, 5).map(choice) } };
  };

  if (nothing) return fallback('в просьбе нет ни машины, ни CLI, ни аккаунта, ни модели — уточните у владельца', []);
  if (config.policies.executionMode === 'off') return fallback('Каскад подписок выключен (режим исполнения «Выключено»)', []);

  // Названа машина BB, которой нет в каскаде, — каскад туда не пойдёт.
  if (outsideHost) return fallback(`машины «${outsideHost.name}» нет в каскаде`, []);

  const entries = pinnedEntries(config, input.accounts, input.blocked);
  const where = entries.filter(e => (machines.size === 0 || machines.has(e.hostId))
    && (provider === null || e.providerId === provider)
    && (!accountSteps || accountSteps.some(s => s.id === e.stepId))
    && (!modelAsked || impliedProviders.size === 0 || impliedProviders.has(e.providerId)));
  const hits = where.filter(e => modelAsked ? e.modelKey !== null && matchedRows.some(r => r.key === e.modelKey) : e.modelKey === null);

  if (hits.length === 1) return { match: choice(hits[0]!) };
  // 0.3.5: «передай Codex» — только провайдер Codex, без машины, аккаунта и модели:
  // профиль «Codex · любая машина» (порядок ступеней каскада), а не вопрос владельцу.
  if (hits.length > 1 && provider === 'codex' && machines.size === 0 && !accountSteps && !modelAsked) {
    return { match: { profileId: SUBTHREAD_CODEX_ID, label: 'Codex · любая машина' } };
  }
  if (hits.length > 1) return { candidates: hits.map(choice) };

  // Нет совпадения — объяснить, чего нет, и предложить ближайшее.
  const nearest = where.filter(e => e.modelKey === null);
  if (accountAsked && (!accountSteps || accountSteps.length === 0)) return fallback(`аккаунт «${accountAsked}» не подключён к каскаду`, []);
  if (machines.size > 0 && provider) {
    const stepsThere = config.steps.filter(s => machines.has(s.hostId) && s.providerId === provider);
    const machineNames = [...machines].map(h => config.machines.find(m => m.hostId === h)?.label ?? h).join(', ');
    if (stepsThere.length === 0) return fallback(`в каскаде нет ступени ${providerShortOf(provider)} на ${machineNames}`, []);
    const off = stepsThere.filter(s => !s.enabled || !config.machines.find(m => m.hostId === s.hostId)?.enabled);
    if (off.length === stepsThere.length) return fallback(`ступень ${stepTitle(config, off[0]!)} выключена в каскаде`, []);
  }
  if (where.length === 0 && accountSteps && accountSteps.length > 0) {
    const off = accountSteps.find(s => !s.enabled);
    if (off) return fallback(`ступень ${stepTitle(config, off)} выключена в каскаде`, []);
  }
  if (modelAsked) {
    const name = [...askedFamilies, ...askedVersions].join(' ') || input.text.trim();
    const scope = nearest.length === 1 ? ` на ступени ${nearest[0]!.label}` : '';
    const hint = nearest.length === 1 ? { hostId: nearest[0]!.hostId, providerId: nearest[0]!.providerId } : {};
    return fallback(`модели «${name}» нет в таблице каскада${scope} (или она недоступна на аккаунте)`, nearest, hint);
  }
  return fallback('такой ступени в каскаде нет', nearest);
}

function providerShortOf(id: string): string {
  return id === 'claude-code' ? 'Claude' : id === 'codex' ? 'Codex' : id === 'gemini-cli' ? 'Gemini' : id;
}

/** ID модели для штатного запуска: строка таблицы на этой машине или каталог машины. */
function fallbackModel(input: ResolveInput, hostId: string | null, provider: string, families: ReadonlySet<string>, versions: ReadonlySet<string>, rows: readonly ModelRow[]): string | null {
  const account = hostId ? input.accounts.find(a => a.hostId === hostId && a.providerId === provider) : undefined;
  if (hostId) {
    const ids = [...new Set(rows.filter(r => r.providerId === provider).map(r => effectiveModelId(r, hostId, account)).filter((x): x is string => x !== null))];
    if (ids.length === 1) return ids[0]!;
  }
  const catalog = account?.models ?? [];
  const hits = catalog.filter(m => {
    const name = fold(`${m.displayName}${m.id}`);
    return [...families].every(f => name.includes(f)) && [...versions].every(v => name.includes(v));
  });
  return hits.length === 1 ? hits[0]!.id : null;
}

/** 0.6.19: машина первой ступени подтреда, если она не машина родителя (route-service `subthreadHome`). */
export interface ParentSpawnHome { hostId: string; machine: string; environment: string | null; stage: string; parentMachine: string }

/**
 * 0.6.19: `resolve` без просьбы — аргументы подтреда по профилю родителя (шаг 1 навыка).
 * Первая ступень подтреда на другой машине — `--machine` и `--environment` (папка проекта
 * там, не worktree): иначе BB создаёт папку подтреда на машине родителя, и каскад
 * оставляет ему только ступени этой машины. Совпадение — `{match}`, как у `resolve "<просьба>"`.
 */
export function parentSpawn(input: { profileId: string; label: string; effort: string | null; home: ParentSpawnHome | null; brief?: boolean }): { match: ResolveMatch & { home?: ParentSpawnHome; note?: string } } {
  const spawn = ['--provider', 'subscriptions-cascade', '--model', input.profileId];
  const home = input.home;
  if (home) {
    spawn.push('--machine', home.hostId);
    if (home.environment) spawn.push('--environment', home.environment);
  }
  if (input.effort) spawn.push('--reasoning-level', input.effort);
  const note = home ? `Первая ступень подтреда — ${home.stage}: подтред создаётся на ${home.machine}${home.environment ? ` в ${home.environment}` : ''}, а не в папке на ${home.parentMachine}.` : undefined;
  return { match: { profileId: input.profileId, label: input.label, model: null, effort: input.effort, spawn, ...(input.brief ? { brief: BRIEF_TEMPLATE } : {}), ...(home ? { home, note } : {}) } };
}

/** Текст для человека: совпадение, кандидаты или запасной путь с командой. */
export function formatResolve(result: ResolveResult): string {
  const q = (id: string) => `'${id.replace(/'/gu, `'\\''`)}'`;
  if ('match' in result) {
    const m = result.match;
    const note = (m as { note?: string }).note;
    return `Ступень: ${m.label}${m.model ? ` · модель ${m.model}` : ''}${m.effort ? ` · effort ${m.effort}` : ''}\n${note ? `${note}\n` : ''}Запуск: bb thread spawn … ${m.spawn.map(a => (a.startsWith('--') ? a : q(a))).join(' ')}\n${m.brief ? `Задание — из 4 частей, иначе ход не начнётся:\n${m.brief}\n` : ''}`;
  }
  if ('candidates' in result) {
    if (result.candidates.length === 0) return 'Подходящих ступеней нет.\n';
    return `Несколько ступеней — уточните у владельца:\n${result.candidates.map(c => `  ${c.label} — ${c.profileId}`).join('\n')}\n`;
  }
  const f = result.fallback;
  const lines = [`Мимо каскада: ${f.reason}.`];
  if (f.provider) lines.push(`Запуск: bb thread spawn … ${(f.spawn ?? []).map(a => (a.startsWith('--') ? a : q(a))).join(' ')}`);
  if (f.nearest.length > 0) lines.push(`Ближайшее в каскаде: ${f.nearest.map(n => `${n.label} (${n.profileId})`).join('; ')}`);
  lines.push('Владельцу — одна строка: «запущен мимо каскада: <причина>; лимиты не переключаются».');
  return `${lines.join('\n')}\n`;
}
