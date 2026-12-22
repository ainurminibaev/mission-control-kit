// Мониторинг лимитов: модуль плагина, по LimitsAdapter на провайдер.
// Правила (limits-adapters.md): unknown не равен ни нулю, ни полному запасу;
// положительное решение — только по свежему показанию с известным временем;
// известное исчерпание держится до сброса; при нескольких блокирующих окнах
// возврат — после самого позднего сброса.
import type { Instant, LimitsAdapter, Reading, Stage, WindowSample } from './adapter.ts';
import type { Policies } from './contract.ts';
import { canonicalModelKey } from './models.ts';

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const str = (v: unknown): string | null => typeof v === 'string' && v.length > 0 ? v : null;
const finite = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;

/** ISO с часовым поясом или Unix-секунды/миллисекунды → Instant; иначе null. */
export function toInstant(value: unknown): Instant | null {
  const n = finite(value);
  if (n !== null) return n > 1e12 ? n : n * 1000;
  const s = str(value);
  if (!s || !/(Z|[+-]\d{2}:?\d{2})$/.test(s)) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

export function periodOf(label: string, kind: unknown): WindowSample['period'] {
  const text = `${typeof kind === 'string' ? kind : ''} ${label}`.toLowerCase();
  if (/five|5[- ]?h|session/.test(text)) return 'five-hour';
  if (/week|seven/.test(text)) return 'weekly';
  if (/day|daily/.test(text)) return 'daily';
  if (/month/.test(text)) return 'monthly';
  return 'other';
}

const FAMILIES = ['opus', 'sonnet', 'fable', 'haiku', 'gpt', 'codex', 'gemini'];

/**
 * Ответ `bb.sdk.system.usageLimits({ hostId, refresh })[provider]` → Reading.
 * refresh=true даёт `direct-read`; иначе время источника неизвестно (`unknown-cache`).
 */
export function readingFromUsageLimits(raw: unknown, stage: Stage, receivedAt: Instant, refreshed: boolean): Reading {
  const data = rec(raw);
  const status = str(data.status);
  if (raw === undefined || raw === null) return { kind: 'unknown', reason: 'empty', checkedAt: receivedAt };
  if (status === 'unauthenticated' || status === 'expired') return { kind: 'unknown', reason: 'auth', checkedAt: receivedAt };
  if (status === 'rate_limited' || status === 'throttled') return { kind: 'unknown', reason: 'throttled', checkedAt: receivedAt };
  // 0.3.7: `error` — источник ответил ошибкой (у Codex — «usage request failed (HTTP 403)»),
  // а не «не поддерживается (шлюз?)»: подписка ChatGPT, просто квоту не отдали.
  if (status === 'error') return { kind: 'unknown', reason: 'source-error', checkedAt: receivedAt, ...(str(data.message) ? { detail: str(data.message)!.slice(0, 160) } : {}) };
  if (status !== 'ok') return { kind: 'unknown', reason: status ? 'unsupported' : 'malformed', checkedAt: receivedAt };
  // 0.6.26: общее чтение thread-account-usage называет время данных (у окна модели — своё).
  const observedAt = toInstant(data.observedAt);
  const list = Array.isArray(data.windows) ? data.windows : [];
  const windows: WindowSample[] = list.flatMap(item => {
    const w = rec(item);
    const label = str(w.label) ?? str(w.kind);
    if (!label) return [];
    const used = finite(w.usedPercent);
    const model = str(w.model) ?? FAMILIES.find(f => label.toLowerCase().includes(f) && str(w.kind) === 'model') ?? null;
    return [{
      meter: stage.provider, windowId: `${str(w.kind) ?? 'window'}:${label}`, period: periodOf(label, w.kind),
      scope: model ? { kind: 'model', id: model } : { kind: 'account' },
      usedPercent: used === null ? null : Math.max(0, used), resetsAt: toInstant(w.resetsAt),
      observedAt: toInstant(w.observedAt) ?? observedAt ?? (refreshed ? receivedAt : null), receivedAt,
      timeBasis: observedAt !== null ? 'source' : refreshed ? 'direct-read' : 'unknown-cache', origin: 'bb',
    } satisfies WindowSample];
  });
  if (windows.length === 0) return { kind: 'unknown', reason: 'empty', checkedAt: receivedAt };
  const subject = str(data.accountKey) ?? str(data.accountEmail)?.toLowerCase();
  return { kind: 'sample', windows, coverage: 'snapshot', bindingEpoch: stage.bindingEpoch, ...(subject ? { subjectRef: subject } : {}), receivedAt };
}

/**
 * Пакет шлюза vclaude из RPC `thread-account-usage.vclaude` → Reading.
 * Остаток — в единицах пакета (remaining), не процент окна; у пакета нет
 * периодического сброса, есть окончание срока (expiresAt). Ключи и адреса
 * кабинета остаются в thread-account-usage.
 */
export function readingFromPackageUsage(raw: unknown, stage: Stage, receivedAt: Instant): Reading {
  const data = rec(rec(raw).usage);
  const error = str(rec(raw).error);
  const limit = finite(data.limitUnits);
  const left = finite(data.remainingUnits);
  if (limit === null || left === null) return { kind: 'unknown', reason: error ? 'unsupported' : 'empty', checkedAt: receivedAt };
  if (limit === 0) return { kind: 'sample', windows: [], coverage: 'snapshot', bindingEpoch: stage.bindingEpoch, subjectRef: 'vclaude', receivedAt, admission: { state: 'rejected', observedAt: toInstant(data.fetchedAt) } };
  const observedAt = toInstant(data.fetchedAt);
  const window: WindowSample = {
    meter: 'gateway-package', windowId: 'package:vclaude', period: 'other', scope: { kind: 'package', id: 'vclaude' },
    usedPercent: Math.max(0, 100 * (1 - left / limit)), remaining: { amount: Math.max(0, left), unit: 'ед.', estimated: false },
    resetsAt: null, ...(toInstant(data.endsAt) ? { expiresAt: toInstant(data.endsAt)! } : {}),
    observedAt, receivedAt, timeBasis: observedAt === null ? 'unknown-cache' : 'source', origin: 'gateway-cabinet',
  };
  return { kind: 'sample', windows: [window], coverage: 'snapshot', bindingEpoch: stage.bindingEpoch, subjectRef: 'vclaude', receivedAt };
}

/**
 * 0.5.0: окна Antigravity из RPC `thread-account-usage.antigravity` → Reading ступени Neon.
 * Берутся окна группы Gemini (scope содержит gemini): неделя и 5 ч, проценты как на
 * карточке. «Неизвестное» окно (нет источника) пропускается; окно из прошлого снимка
 * `agy usage` идёт с его временем (`asOf`).
 */
export function readingFromAntigravity(raw: unknown, stage: Stage, receivedAt: Instant): Reading {
  const account = rec(rec(raw).account);
  const error = str(rec(raw).error);
  const status = str(account.status);
  // 0.5.3: Google не пускает аккаунт машины по стране (thread-account-usage 0.4.1, `blocked`) — машина не рабочая.
  if (account.blocked === 'location') return { kind: 'unknown', reason: 'region', checkedAt: receivedAt };
  if (!status) return { kind: 'unknown', reason: error ? 'source-error' : 'empty', checkedAt: receivedAt, ...(error ? { detail: error.slice(0, 160) } : {}) };
  const fetchedAt = toInstant(account.fetchedAt);
  const windows: WindowSample[] = (Array.isArray(account.windows) ? account.windows : []).flatMap(item => {
    const w = rec(item);
    const label = str(w.label);
    const used = finite(w.usedPercent);
    const scope = Array.isArray(w.scope) ? w.scope : [];
    if (!label || used === null || w.unknown === true || !scope.includes('gemini')) return [];
    const observedAt = toInstant(w.asOf) ?? fetchedAt;
    return [{
      meter: stage.provider, windowId: `${str(w.kind) ?? 'window'}:${label}`, period: periodOf(label, w.kind),
      // Ступень Neon исполняет только модели Gemini (Claude через Google не берём) — окна группы
      // Gemini действуют на всю ступень.
      scope: { kind: 'account' }, usedPercent: Math.max(0, used), resetsAt: toInstant(w.resetsAt),
      observedAt, receivedAt, timeBasis: observedAt === null ? 'unknown-cache' : 'source', origin: 'gateway-cabinet',
    } satisfies WindowSample];
  });
  if (windows.length === 0) return { kind: 'unknown', reason: status === 'unavailable' ? 'source-error' : 'empty', checkedAt: receivedAt, ...(str(account.message) ? { detail: str(account.message)!.slice(0, 160) } : {}) };
  return { kind: 'sample', windows, coverage: 'snapshot', bindingEpoch: stage.bindingEpoch, subjectRef: 'antigravity', receivedAt };
}

const windowKey = (w: WindowSample) => `${w.meter}|${w.windowId}`;
/** Исчерпано: пакет — по единицам и сроку; окно — по проценту. */
function exhaustedAt(w: WindowSample, threshold: number, now?: Instant): boolean {
  if (w.remaining) return w.remaining.amount <= 0 || (w.expiresAt !== undefined && now !== undefined && w.expiresAt <= now);
  return w.usedPercent !== null && w.usedPercent >= threshold;
}

/**
 * 0.6.25: окна из событий хода Codex (`rpc:primary`/`rpc:secondary`) описывают те же лимиты, что и
 * прямое чтение BB (`usageLimits` с refresh), но под другими ключами. Исчерпание из события держалось
 * «до сброса», даже когда свежее прямое чтение показывало запас: живой случай 21.12.2026 — после
 * переавторизации Tru «primary 99%» старого окна блокировало Codex до 23:01 при реальных 26% в неделю,
 * а новых ходов, которые бы его заменили, не было. Прямой снимок BB новее события — событие снимается.
 */
function staleCodexEventsDropped(prev: Extract<Reading, { kind: 'sample' }>, next: Reading): Extract<Reading, { kind: 'sample' }> {
  if (next.kind !== 'sample' || next.coverage !== 'snapshot' || next.windows.length === 0) return prev;
  if (!next.windows.every(w => w.origin === 'bb' && w.timeBasis === 'direct-read')) return prev;
  const fresh = Math.min(...next.windows.map(w => w.observedAt ?? next.receivedAt));
  const windows = prev.windows.filter(w => !(w.origin === 'codex-event' && (w.observedAt ?? -1) < fresh));
  return windows.length === prev.windows.length ? prev : { ...prev, windows };
}

/**
 * Слияние показаний: более новое окно заменяет старое; известное исчерпание
 * держится до сброса, даже если новый частичный ответ его не содержит.
 * Показание другого bindingEpoch отбрасывает старое целиком.
 */
export function mergeReading(prev: Reading | undefined, next: Reading, now: Instant, threshold = 99): Reading {
  if (!prev || prev.kind !== 'sample') return next;
  if (next.kind === 'sample' && next.bindingEpoch !== prev.bindingEpoch) return next;
  prev = staleCodexEventsDropped(prev, next);
  const held = prev.windows.filter(w => exhaustedAt(w, threshold) && (w.resetsAt === null || w.resetsAt > now));
  // 0.5.3: отказ по стране важнее старых окон — ступень недоступна, а не «исчерпана до сброса».
  if (next.kind === 'unknown' && next.reason === 'region') return next;
  if (next.kind === 'unknown') {
    // Отказ источника не обнуляет подтверждённое исчерпание.
    return held.length > 0 ? { ...prev, windows: held, coverage: 'partial' } : next;
  }
  // 0.6.26: снимок со своим временем (общее чтение, до 15 минут давности) не отменяет отказ, который
  // провайдер прислал в ходе позже этого снимка.
  const refusal = prev.admission?.state === 'rejected' && !next.admission && next.coverage === 'snapshot'
    && (prev.admission.retryAt === undefined || prev.admission.retryAt > now)
    && next.windows.length > 0 && next.windows.every(w => w.timeBasis === 'source' && w.origin === 'bb')
    && Math.max(...next.windows.map(w => w.observedAt ?? 0)) < (prev.admission.observedAt ?? prev.receivedAt) ? prev.admission : null;
  const byKey = new Map(next.windows.map(w => [windowKey(w), w]));
  // 0.4.24: частичное показание (событие CLI: rate_limit_event «allowed» без процента, строка
  // статуса) говорит только о своих окнах. Прочие окна снимка остаются, и квота не становится
  // «неизвестной» после каждого хода (до этого событие без окон стирало снимок целиком).
  const partial = next.coverage === 'partial';
  for (const w of prev.windows) {
    const fresh = byKey.get(windowKey(w));
    const stamp = (x: WindowSample) => x.observedAt ?? -1;
    if (fresh && stamp(fresh) < stamp(w) && w.timeBasis !== 'unknown-cache') byKey.set(windowKey(w), w);  // запоздалое не заменяет новое
    if (!fresh && (held.includes(w) || partial)) byKey.set(windowKey(w), w);
  }
  return { ...next, ...(refusal ? { admission: refusal } : {}), ...(partial ? { coverage: prev.coverage, ...(prev.subjectRef && !next.subjectRef ? { subjectRef: prev.subjectRef } : {}) } : {}), windows: [...byKey.values()] };
}

/** Относится ли окно к модели: окна аккаунта и пакета — ко всем; модельное — к своей модели. */
export function windowAppliesTo(w: WindowSample, modelId: string | null): boolean {
  if (w.scope.kind !== 'model') return true;
  if (!w.scope.id) return true;
  if (!modelId) return false;
  const want = canonicalModelKey(w.scope.id);
  const have = canonicalModelKey(modelId);
  return have === want || have.includes(want);
}

/** Состояние ступени для движка. */
export interface StepHealth {
  /** CLI готов: установлен, вход выполнен, машина на связи. */
  available: boolean;
  exhausted: boolean;
  /** Квота неизвестна (нет данных, данные устарели, источник не поддерживается). */
  unknown: boolean;
  /** Когда можно вернуться: самый поздний сброс блокирующих окон; null — неизвестно. */
  resetsAt: Instant | null;
  window?: string;
  resetEstimated?: boolean;
  reason: string | null;
  /**
   * 0.4.2: когда получено показание пакета шлюза с остатком > 0 (кабинет vclaude). По нему
   * снимается блок «лимит тарифа исчерпан» (402), поставленный раньше этого показания.
   */
  packageOkAt?: Instant | null;
}

export function healthFromReading(reading: Reading | undefined, modelId: string | null, args: {
  connected: boolean; now: Instant; policies: Pick<Policies, 'minRemainingPercent' | 'positiveFreshSeconds'> & { staleOkMinutes?: number; packageFreshMinutes?: number };
}): StepHealth {
  const { now } = args;
  if (!args.connected) return { available: false, exhausted: false, unknown: true, resetsAt: null, reason: 'машина не на связи' };
  if (!reading) return { available: true, exhausted: false, unknown: true, resetsAt: null, reason: 'лимиты неизвестны' };
  if (reading.kind === 'unknown' && reading.reason === 'region')
    return { available: false, exhausted: false, unknown: true, resetsAt: null, reason: 'Недоступно: Google не пускает аккаунт в этой стране' };
  if (reading.kind === 'unknown') {
    const why: Record<typeof reading.reason, string> = {
      unsupported: 'источник лимитов не поддерживается (шлюз?)', auth: 'нет входа или нет доступа к квоте', identity: 'аккаунт не подтверждён',
      offline: 'машина не на связи', throttled: 'источник ограничил запросы', timeout: 'чтение не уложилось в срок',
      malformed: 'непонятный ответ', empty: 'окон нет', stale: 'данные устарели', 'source-error': 'источник квоты ответил ошибкой', region: 'Google не пускает аккаунт в этой стране',
    };
    return { available: reading.reason !== 'offline', exhausted: false, unknown: true, resetsAt: reading.retryAt ?? null, reason: `квота неизвестна: ${why[reading.reason]}${reading.detail ? ` (${reading.detail})` : ''}` };
  }
  const threshold = 100 - args.policies.minRemainingPercent;
  const freshMs = args.policies.positiveFreshSeconds * 1000;
  // 0.3.8: пакет шлюза (остаток в единицах, без периодического сброса) — кабинет обновляется
  // раз в 10–15 мин, это норма источника: показание свежее до packageFreshMinutes (20) при
  // любом проценте. Процент большого пакета обманчив (98 % израсходовано = 7 млн ед. остатка);
  // исчерпание видно по остатку ≤ 0, а в ходе — событием.
  const packageMs = (args.policies.packageFreshMinutes ?? 20) * 60_000;
  const isPackage = (w: WindowSample) => w.remaining !== undefined && w.scope.kind === 'package';
  // 0.4.9: у пакета нет сброса — его пополняют покупкой. Старое «исчерпан» (остаток 0, срок
  // вышел, отказ кабинета) не держит ступень бессрочно: после packageFreshMinutes без нового
  // показания квота «неизвестна», и лучшая модель шлюза пробуется раньше худшей ступени
  // (Codex). Пакет правда пуст — ход получит 402, блок «лимит» уведёт его дальше.
  const stalePackage = (w: WindowSample) => isPackage(w) && (w.observedAt === null || now - w.observedAt > packageMs);
  const staleExhausted: StepHealth = { available: true, exhausted: false, unknown: true, resetsAt: null, reason: 'квота неизвестна: пакет был исчерпан, показание устарело (пакет могли пополнить)' };
  if (reading.admission?.state === 'rejected' && (reading.admission.retryAt === undefined || reading.admission.retryAt > now)) {
    const observed = reading.admission.observedAt ?? reading.receivedAt;
    if (reading.subjectRef === 'vclaude' && reading.admission.retryAt === undefined && now - observed > packageMs) return staleExhausted;
    return { available: true, exhausted: true, unknown: false, resetsAt: reading.admission.retryAt ?? null, reason: 'провайдер отклонил ход по лимиту' };
  }
  const applicable = reading.windows.filter(w => windowAppliesTo(w, modelId));
  const exhaustedNow = applicable.filter(w => exhaustedAt(w, threshold, now) && (w.resetsAt === null || w.resetsAt > now));
  const blocking = exhaustedNow.filter(w => !stalePackage(w));
  if (blocking.length > 0) {
    const resets = blocking.map(w => w.resetsAt);
    const resetsAt = resets.some(r => r === null) ? null : Math.max(...(resets as number[]));
    const window = blocking.map(w => w.windowId.split(':').slice(1).join(':') || w.windowId).join(', ');
    return { available: true, exhausted: true, unknown: false, resetsAt, reason: window, window };
  }
  if (exhaustedNow.length > 0) return staleExhausted;
  const fresh = applicable.length > 0 && reading.coverage === 'snapshot'
    && applicable.every(w => w.timeBasis !== 'unknown-cache' && w.observedAt !== null && now - w.observedAt <= (isPackage(w) ? Math.max(freshMs, packageMs) : freshMs));
  const pkg = applicable.filter(w => isPackage(w) && (w.remaining?.amount ?? 0) > 0 && w.observedAt !== null);
  const packageOkAt = pkg.length > 0 ? Math.max(...pkg.map(w => w.observedAt!)) : null;
  const withPkg = (h: StepHealth): StepHealth => (packageOkAt !== null ? { ...h, packageOkAt } : h);
  if (!fresh) {
    // 0.3.5: показание старше positiveFreshSeconds, но не старше staleOkMinutes — квота
    // известна. 0.4.14: без порога «≤ 90 % использовано» — пока окно не исчерпано, ступень
    // работает до 100 %; исчерпание в ходе приходит событием и держится отдельно.
    // Пакет шлюза (vclaude) с остатком > 0 — рабочий при любой давности показания: у пакета
    // нет сброса, тратится он только ходами, а пустой пакет даст 402 в ходе.
    const graceMs = (args.policies.staleOkMinutes ?? 15) * 60_000;
    const recent = applicable.length > 0 && applicable.every(w => w.timeBasis !== 'unknown-cache' && w.observedAt !== null
      && (isPackage(w) ? (w.remaining?.amount ?? 0) > 0 : now - w.observedAt <= graceMs && w.usedPercent !== null));
    if (recent) return withPkg({ available: true, exhausted: false, unknown: false, resetsAt: null, reason: null });
    return withPkg({ available: true, exhausted: false, unknown: true, resetsAt: null, reason: 'квота неизвестна: данные устарели' });
  }
  return withPkg({ available: true, exhausted: false, unknown: false, resetsAt: null, reason: null });
}

const millions = (n: number) => n >= 1e6 ? `${(n / 1e6).toLocaleString('ru-RU', { maximumFractionDigits: 2 })} млн` : n.toLocaleString('ru-RU', { maximumFractionDigits: 0 });
const day = (t: Instant) => new Date(t).toLocaleDateString('ru-RU', { day: 'numeric', month: 'short' }).replace('.', '');

/** Строка лимитов ступени для экрана: пакет — в единицах, окна — в процентах. */
export function describeReading(reading: Reading | undefined, health: StepHealth): { state: 'available' | 'exhausted' | 'unknown' | 'unavailable'; text: string } {
  const state = !health.available ? 'unavailable' : health.exhausted ? 'exhausted' : health.unknown ? 'unknown' : 'available';
  if (!reading || reading.kind === 'unknown') return { state, text: health.reason ?? 'квота неизвестна' };
  const parts = reading.windows.map(w => {
    if (w.remaining && w.usedPercent !== null && w.usedPercent < 100) {
      const total = w.remaining.amount / (1 - w.usedPercent / 100);
      return `осталось ${millions(w.remaining.amount)} из ${millions(total)} ${w.remaining.unit}${w.expiresAt ? `, до ${day(w.expiresAt)}` : ''}`;
    }
    const label = w.windowId.split(':').slice(1).join(':') || w.windowId;
    return `${label} ${w.usedPercent === null ? '?' : Math.round(w.usedPercent)}%`;
  });
  const text = parts.join(' · ') || (health.reason ?? '');
  return { state, text: health.unknown && health.reason ? `${text} (${health.reason})` : text };
}

/**
 * 0.4.14: показание ступени старше `positiveFreshSeconds` (или его нет) — перед решением
 * хода его стоит перечитать одним коротким запросом.
 */
export function readingStale(reading: Reading | undefined, now: Instant, freshSeconds: number): boolean {
  if (!reading) return true;
  const at = reading.kind === 'sample' ? reading.receivedAt : reading.checkedAt;
  return now - at > freshSeconds * 1000;
}

/** 0.4.14: кабинет vclaude (пакет шлюза) обновляется раз в 10–15 мин — читаем его не чаще. */
export const PACKAGE_POLL_MIN_MS = 5 * 60_000;

/**
 * Ограничитель опросов: пакет шлюза (quotaSource vclaude) — не чаще PACKAGE_POLL_MIN_MS
 * на ступень; остальные источники (usageLimits BB) — без ограничения.
 */
export class PollGate {
  private readonly last = new Map<string, Instant>();
  private readonly minMs: number;
  constructor(minMs = PACKAGE_POLL_MIN_MS) { this.minMs = minMs; }
  allowed(step: { id: string; quotaSource?: string | null }, now: Instant): boolean {
    if (step.quotaSource !== 'vclaude') return true;
    const t = this.last.get(step.id);
    return t === undefined || now - t >= this.minMs;
  }
  mark(step: { id: string }, now: Instant): void { this.last.set(step.id, now); }
}

/** Ключ общей квоты: подтверждённая группа или своя запись ступени. */
export const quotaKey = (stage: Stage) => stage.quotaGroup ? `group:${stage.quotaGroup}` : `${stage.hostId}|${stage.provider}|${stage.profileRef}|${stage.bindingEpoch}`;

/**
 * Кэш показаний по ключу квоты. Параллельные чтения одного субъекта
 * объединяются; перед ходом общий бюджет ожидания — preTurnBudgetMs.
 */
export class LimitMonitor {
  private readonly readings = new Map<string, Reading>();
  private readonly pending = new Map<string, Promise<Reading>>();
  private readonly adapters: (provider: string) => LimitsAdapter | undefined;
  private readonly threshold: number;
  /** Через сколько зависший запрос перестаёт быть общим (новый вызов делает новый запрос). */
  private readonly hangMs: number;
  constructor(adapters: (provider: string) => LimitsAdapter | undefined, threshold = 99, hangMs = 60_000) {
    this.adapters = adapters;
    this.threshold = threshold;
    this.hangMs = hangMs;
  }

  /** 0.4.24: идёт ли уже запрос к источнику этой квоты (к нему можно присоединиться). */
  inFlight(stage: Stage): boolean { return this.pending.has(quotaKey(stage)); }

  current(stage: Stage): Reading | undefined { return this.readings.get(quotaKey(stage)); }

  /** Готовое показание источника (обнаружение машин уже прочитало usageLimits, 0.3.5). */
  ingest(stage: Stage, reading: Reading, receivedAt: Instant): void { this.store(stage, reading, receivedAt); }

  /** Пассивное событие нативного CLI (rate_limit_event, account/rateLimits/updated, statusline). */
  observe(stage: Stage, event: unknown, receivedAt: Instant): void {
    const reading = this.adapters(stage.provider)?.onNativeEvent(stage, event, receivedAt);
    if (reading) this.store(stage, reading, receivedAt);
  }

  async refresh(stage: Stage, budgetMs: number): Promise<Reading | undefined> {
    const adapter = this.adapters(stage.provider);
    if (!adapter || !adapter.supports(stage).poll) return this.current(stage);
    const key = quotaKey(stage);
    // 0.4.24: общим для параллельных вызовов остаётся только сам запрос к источнику; каждый
    // вызов ждёт его в свой срок. До этого общим был итог гонки с таймером первого вызова:
    // повтор после тайм-аута получал уже завершившийся тайм-аут, а чтение со своим сроком,
    // присоединившись к фоновому опросу, ждало по его сроку.
    let read = this.pending.get(key);
    if (!read) {
      // Сам запрос не обрывается: опоздавший ответ (кабинет vclaude, медленный usageLimits)
      // сохраняется и виден следующему ходу, схеме и `limits` (0.3.5).
      const startedAt = Date.now();
      const job: Promise<Reading> = adapter.read(stage, new AbortController().signal)
        .catch((): Reading => ({ kind: 'unknown', reason: 'malformed', checkedAt: Date.now() }));
      const drop = () => { if (this.pending.get(key) === job) this.pending.delete(key); };
      // Ответ сохраняется один раз, раньше, чем его увидят ожидающие вызовы. 0.4.24: поздняя
      // ошибка раннего запроса не заменяет показание, полученное после его начала.
      void job.then(r => {
        const current = this.current(stage);
        const currentAt = current ? (current.kind === 'sample' ? current.receivedAt : current.checkedAt) : -Infinity;
        if (!(r.kind === 'unknown' && currentAt > startedAt)) this.store(stage, r, Date.now());
        drop();
      });
      // Зависший источник не держит ключ вечно: через hangMs (минута) — новый запрос.
      (setTimeout(drop, this.hangMs) as { unref?: () => void }).unref?.();
      this.pending.set(key, job);
      read = job;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Бюджет соблюдается, даже если адаптер не слушает сигнал: гонка с таймером этого вызова.
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), budgetMs); });
    const reading = await Promise.race([read, timeout]).finally(() => clearTimeout(timer));
    // Источник не ответил в срок: последнее показание остаётся доступным до позднего ответа.
    if (reading === null && !this.current(stage)) this.store(stage, { kind: 'unknown', reason: 'timeout', checkedAt: Date.now() }, Date.now());
    return this.current(stage);
  }

  private store(stage: Stage, reading: Reading, now: Instant): void {
    const key = quotaKey(stage);
    // Результат опроса старого поколения связи игнорируется.
    if (reading.kind === 'sample' && reading.bindingEpoch !== stage.bindingEpoch) return;
    this.readings.set(key, mergeReading(this.readings.get(key), reading, now, this.threshold));
  }
}

/** 0.4.24: срок чтения квоты ступени, на которую тред должен вернуться, и срок одного повтора. */
export const RETURN_READ_MS = 8_000;
export const RETURN_RETRY_MS = 4_000;

/**
 * 0.4.24: надёжное чтение квоты ступени возврата перед ходом. Возврат на приоритетную ступень
 * идёт только по известной квоте, поэтому её не читают «в пределах общего бюджета» (4 с), как
 * остальные ступени: свой срок и один повтор. Повтор либо дожидается того же запроса (он не
 * обрывается по сроку), либо, если чтение кончилось ошибкой, делает новый.
 * Возвращает null — квота известна и свежа; иначе — причину, почему прочитать не удалось.
 */
export async function readForReturn(monitor: Pick<LimitMonitor, 'current' | 'refresh' | 'inFlight'>, stage: Stage, args: {
  modelId: string | null; connected: boolean; now: () => Instant;
  policies: Pick<Policies, 'minRemainingPercent' | 'positiveFreshSeconds'> & { staleOkMinutes?: number; packageFreshMinutes?: number };
  force?: boolean; readMs?: number; retryMs?: number;
  /** Ограничитель опросов ступени (пакет vclaude — не чаще раза в 5 мин): чтение пропускается, причина остаётся. */
  gate?: { allowed(): boolean; mark(): void };
}): Promise<string | null> {
  const health = () => healthFromReading(monitor.current(stage), args.modelId, { connected: args.connected, now: args.now(), policies: args.policies });
  if (!args.connected) return health().reason ?? 'машина не на связи';
  const known = () => { const h = health(); return !h.unknown || h.exhausted; };
  if (!args.force && known() && !readingStale(monitor.current(stage), args.now(), args.policies.positiveFreshSeconds)) return null;
  // Интервал опроса источника (пакет vclaude) закрыт: новый запрос делать нельзя, но к уже
  // идущему можно присоединиться и ждать его в свой срок. Запроса нет — по известной квоте
  // решение есть, по неизвестной тред остаётся, и причина названа.
  const gated = Boolean(args.gate && !args.gate.allowed());
  const tooEarly = 'источник квоты опрашивается не чаще раза в 5 мин, свежего показания нет';
  if (gated && !monitor.inFlight(stage)) return known() ? null : tooEarly;
  if (!gated) args.gate?.mark();
  const start = monitor.current(stage);
  const budgets = [args.readMs ?? RETURN_READ_MS, args.retryMs ?? RETURN_RETRY_MS];
  for (const [index, ms] of budgets.entries()) {
    // При закрытом интервале — только ожидание идущего запроса, нового не начинать. Интервал
    // пересчитывается на каждой попытке: свой первый запрос его закрывает, и после быстрого
    // отказа источника с интервалом повторного запроса нет — причина возвращается сразу.
    if (index === 0 ? gated && !monitor.inFlight(stage) : Boolean(args.gate && !args.gate.allowed()) && !monitor.inFlight(stage)) {
      if (index === 0) return known() ? null : tooEarly;
      break;
    }
    const before = monitor.current(stage);
    await monitor.refresh(stage, ms).catch(() => undefined);
    const after = monitor.current(stage);
    // Новое показание получено и квота по нему известна — решение о возврате можно принимать.
    if (after !== before && known()) return null;
  }
  const reading = monitor.current(stage);
  const seconds = Math.round(budgets.reduce((a, b) => a + b, 0) / 1000);
  // Показание не сменилось ни разу (или осталась только отметка срока) — источник не ответил.
  if (reading === start || (reading?.kind === 'unknown' && reading.reason === 'timeout')) return `источник квоты не ответил за ${seconds} с`;
  return (health().reason ?? 'квота неизвестна').replace(/^квота неизвестна: /, '');
}
