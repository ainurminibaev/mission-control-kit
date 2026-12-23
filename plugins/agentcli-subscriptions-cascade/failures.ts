// 0.6.17: «Фиксер сбоев». Каскад сам замечает свои повторяющиеся сбои и запускает в проекте
// bb-config тред-фиксер: тот разбирается (код не правит, ничего не выпускает) и присылает
// владельцу в Telegram «что случилось / почему / что предлагаю» с вопросом «делать?».
//
// Чистая часть (без BB): нормализация текста в сигнатуру, порог, окно, дедупликация, лимит
// в сутки, выключатель, задание фиксеру. Обвязка — FailureWatch (хранилище + запуск треда),
// её подключает bridge/server-register.ts.
import { issueDraft, issueKey, type IssueDraft } from './failures-issue.ts';

/** Откуда пришёл сбой. */
export type FailureKind = 'refusal' | 'route-error' | 'finish-error' | 'sync-error' | 'replica' | 'sync-rpc';

export interface FailureEvent {
  kind: FailureKind;
  /** Текст сбоя как в журнале или ленте (секреты вырезаются здесь же). */
  text: string;
  /** Машина BB (hostId), если известна; иначе ищется в тексте. */
  hostId?: string | null;
  /** Имя машины для задания («Mac», «Tru»). */
  machine?: string | null;
  threadId?: string | null;
  /** Отказ хода, который блокирует работу (не повторится сам). Срабатывает с первого раза. */
  blocking?: boolean;
  at: number;
}

export const FIXER_RULES = {
  /** Окно повтора одной сигнатуры. */
  windowMs: 6 * 3_600_000,
  /** Сколько повторов в окне — уже не разовый сбой. */
  repeat: 2,
  /** На одну сигнатуру — один фиксер, следующий не раньше. */
  cooldownMs: 24 * 3_600_000,
  /** Не больше фиксеров за скользящие сутки. */
  dailyCap: 5,
  /** Повтор той же сигнатуры чаще — тот же случай (повторы одного хода), новым не считается. */
  burstMs: 2 * 60_000,
  /** «Машина не на связи» считается, только если держится дольше. */
  offlineGraceMs: 10 * 60_000,
  /** Сколько сигнатур помнить (старые по последнему появлению уходят). */
  maxSignatures: 200,
  /** Строк журнала в задании фиксеру. */
  sampleLines: 8,
} as const;
export type FixerRules = typeof FIXER_RULES;

export interface SignatureEntry {
  kind: FailureKind;
  hostId: string | null;
  machine: string | null;
  /** Нормализованный текст (часть сигнатуры). */
  norm: string;
  /** Моменты появления в окне. */
  hits: number[];
  firstAt: number;
  lastAt: number;
  /** Последние строки как были (без секретов) — выдержка журнала для фиксера. */
  samples: { at: number; text: string; threadId: string | null }[];
  threadIds: string[];
  /** Когда запущен фиксер по этой сигнатуре и какой. */
  fixerAt?: number;
  fixerThreadId?: string;
}

export interface FixerState {
  v: 1;
  signatures: Record<string, SignatureEntry>;
  /** Запуски фиксеров (для лимита в сутки). */
  spawns: { at: number; signature: string; threadId: string | null }[];
  /**
   * 0.6.18: о чём уже сообщено автору плагина (ишью или ссылка), ключ — issueKey (вид +
   * обезличенный текст). Не истекает: та же поломка второго ишью не даёт.
   */
  reported?: Record<string, ReportedIssue>;
}

export interface ReportedIssue { at: number; via: 'gh' | 'link' | 'none'; url: string | null }
/** Сколько записей «уже сообщено» помнить. */
const MAX_REPORTED = 200;

export const emptyFixerState = (): FixerState => ({ v: 1, signatures: {}, spawns: [] });

/** Читает сохранённое состояние терпимо: чужое или битое — пустое. */
export function parseFixerState(raw: unknown): FixerState {
  const r = raw as Partial<FixerState> | null | undefined;
  if (!r || typeof r !== 'object' || r.v !== 1 || typeof r.signatures !== 'object' || r.signatures === null || !Array.isArray(r.spawns)) return emptyFixerState();
  const signatures: Record<string, SignatureEntry> = {};
  for (const [k, e] of Object.entries(r.signatures)) {
    if (e && typeof e === 'object' && Array.isArray(e.hits) && typeof e.norm === 'string') signatures[k] = { ...e, samples: Array.isArray(e.samples) ? e.samples : [], threadIds: Array.isArray(e.threadIds) ? e.threadIds : [] };
  }
  const reported: Record<string, ReportedIssue> = {};
  if (r.reported && typeof r.reported === 'object') {
    for (const [k, e] of Object.entries(r.reported)) if (e && typeof e === 'object' && typeof e.at === 'number') reported[k] = { at: e.at, via: e.via === 'gh' || e.via === 'link' ? e.via : 'none', url: typeof e.url === 'string' ? e.url : null };
  }
  return { v: 1, signatures, spawns: r.spawns.filter(s => s && typeof s.at === 'number' && typeof s.signature === 'string'), ...(Object.keys(reported).length ? { reported } : {}) };
}

const SECRET_PATTERNS: RegExp[] = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|github_pat|xox[abpr])[-_][A-Za-z0-9_-]{12,}/gu,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/giu,
  /\b((?:api[_-]?key|token|secret|password|passwd|authorization|cookie)\s*[=:]\s*)("?)[^\s"',;]{4,}\2/giu,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/gu,
  /\b[A-Za-z0-9+/]{40,}={0,2}/gu,
];

/** Вырезать похожее на секреты: ключи, токены, длинные base64. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const re of SECRET_PATTERNS) out = out.replace(re, (m, prefix?: string) => (typeof prefix === 'string' && /[=:]\s*$/u.test(prefix) ? `${prefix}[скрыто]` : '[скрыто]'));
  return out;
}

/**
 * Нормализованный текст для сигнатуры: без ID тредов, проектов, машин, UUID, путей, чисел и
 * времени — одинаковый сбой в разных тредах и в разное время даёт одну сигнатуру.
 */
export function normalizeFailure(text: string): string {
  return redactSecrets(text)
    .toLowerCase()
    .replace(/\b(?:thr|proj|env|host|ws|turn|msg|req)_[a-z0-9]+\b/gu, '<id>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, '<uuid>')
    .replace(/\b\d{4}-\d{2}-\d{2}t[\d:.]+z?\b/gu, '<time>')
    .replace(/(?:~|\b[a-z]:)?(?:[\\/][\w.@+-]+){2,}[\\/]?/gu, '<path>')
    .replace(/\b[0-9a-f]{12,}\b/gu, '<hex>')
    .replace(/\d+(?:[.,]\d+)?/gu, '<n>')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 240);
}

/** hostId из текста («→ host_abc», «host=host_abc»). */
export function hostFromText(text: string): string | null {
  return /\bhost_[a-z0-9]+\b/iu.exec(text)?.[0] ?? null;
}
export function threadFromText(text: string): string | null {
  return /\bthr_[a-z0-9]+\b/iu.exec(text)?.[0] ?? null;
}

/**
 * Переходные сбои, которые не считаются: обрыв при обновлении или перезагрузке плагина,
 * отмена хода владельцем, выключенный каскад (выбор владельца), исчерпанные лимиты (это
 * не поломка — каскад ждёт сброса).
 */
export const TRANSIENT = /экземпляр плагина отозван|stale API handle|generation \S+ is retired|was reloaded or disabled|host plugin worker exited|worker (?:was )?(?:terminated|restarted)|\bAbortError\b|the operation was aborted|ход отменён|отменено владельцем|каскад выключен|режим исполнения «Выключено»/iu;
/** «Машина не на связи» — считается, только если держится дольше offlineGraceMs. */
export const OFFLINE = /не на связи|нет связи|offline|not connected|host (?:is )?disconnected|недоступна по сети|машина не ответила|timed out opening terminal session/iu;

export function signatureOf(e: Pick<FailureEvent, 'kind' | 'text' | 'hostId' | 'machine'>): { signature: string; norm: string; hostId: string | null } {
  const hostId = e.hostId ?? hostFromText(e.text);
  const norm = normalizeFailure(e.text);
  // Один обрыв машины даёт сразу несколько видов сбоев (sync-rpc, finish-error, refusal) —
  // сводим их в одну сигнатуру по машине, чтобы не плодить параллельные треды-фиксеры.
  const target = hostId ?? (e.machine ? e.machine.toLowerCase() : null);
  if (OFFLINE.test(e.text) && target) return { signature: `offline|${target}|host-offline`, norm, hostId };
  return { signature: `${e.kind}|${hostId ?? '-'}|${norm}`, norm, hostId };
}

export type Observation =
  | { action: 'spawn'; signature: string; entry: SignatureEntry; reason: 'repeat' | 'blocking' }
  | { action: 'skip'; signature: string | null; reason: 'off' | 'transient' | 'offline-grace' | 'below-threshold' | 'cooldown' | 'daily-cap' };

/**
 * Учесть сбой. Возвращает новое состояние (исходное не меняется) и решение: запускать фиксер
 * или почему нет. При `spawn` в состоянии уже отмечен запуск (fixerAt, spawns) — повторный
 * сбой, пришедший до конца запуска, второго фиксера не даст.
 */
export function observeFailure(prev: FixerState, event: FailureEvent, options: { enabled: boolean; rules?: FixerRules }): { state: FixerState; result: Observation } {
  const rules = options.rules ?? FIXER_RULES;
  if (!options.enabled) return { state: prev, result: { action: 'skip', signature: null, reason: 'off' } };
  if (TRANSIENT.test(event.text)) return { state: prev, result: { action: 'skip', signature: null, reason: 'transient' } };
  const now = event.at;
  const { signature, norm, hostId } = signatureOf(event);
  const state: FixerState = { ...prev, v: 1, signatures: { ...prev.signatures }, spawns: prev.spawns.filter(s => now - s.at < rules.cooldownMs) };
  const old = state.signatures[signature];
  const kept = (old?.hits ?? []).filter(t => now - t < rules.windowMs);
  const last = kept.at(-1);
  const hits = last !== undefined && now - last < rules.burstMs ? kept : [...kept, now];
  const threadId = event.threadId ?? threadFromText(event.text);
  const sample = { at: now, text: redactSecrets(event.text).slice(0, 600), threadId };
  const entry: SignatureEntry = {
    kind: event.kind, hostId, machine: event.machine ?? old?.machine ?? null, norm, hits,
    firstAt: hits[0], lastAt: now,
    samples: [...(old?.samples ?? []), sample].slice(-rules.sampleLines),
    threadIds: threadId ? [...new Set([...(old?.threadIds ?? []), threadId])].slice(-10) : old?.threadIds ?? [],
    ...(old?.fixerAt !== undefined ? { fixerAt: old.fixerAt } : {}),
    ...(old?.fixerThreadId ? { fixerThreadId: old.fixerThreadId } : {}),
  };
  state.signatures[signature] = entry;
  prune(state, now, rules);
  const skip = (reason: Extract<Observation, { action: 'skip' }>['reason']) => ({ state, result: { action: 'skip' as const, signature, reason } });
  const offline = OFFLINE.test(event.text);
  if (offline && now - entry.firstAt < rules.offlineGraceMs) return skip('offline-grace');
  const repeat = hits.length >= rules.repeat;
  const blocking = event.blocking === true && !offline;
  if (!repeat && !blocking) return skip('below-threshold');
  if (entry.fixerAt !== undefined && now - entry.fixerAt < rules.cooldownMs) return skip('cooldown');
  if (state.spawns.length >= rules.dailyCap) return skip('daily-cap');
  entry.fixerAt = now;
  delete entry.fixerThreadId;
  state.spawns = [...state.spawns, { at: now, signature, threadId: null }];
  return { state, result: { action: 'spawn', signature, entry, reason: repeat ? 'repeat' : 'blocking' } };
}

/** Запуск не удался — снять отметку, чтобы следующий повтор попробовал снова. */
export function spawnFailed(prev: FixerState, signature: string, at: number): FixerState {
  const entry = prev.signatures[signature];
  if (!entry || entry.fixerAt !== at) return prev;
  const { fixerAt: _a, fixerThreadId: _b, ...rest } = entry;
  return { ...prev, signatures: { ...prev.signatures, [signature]: rest }, spawns: prev.spawns.filter(s => !(s.signature === signature && s.at === at)) };
}

export function spawnSucceeded(prev: FixerState, signature: string, at: number, threadId: string): FixerState {
  const entry = prev.signatures[signature];
  if (!entry) return prev;
  return {
    ...prev,
    signatures: { ...prev.signatures, [signature]: { ...entry, fixerThreadId: threadId } },
    spawns: prev.spawns.map(s => (s.signature === signature && s.at === at ? { ...s, threadId } : s)),
  };
}

/** 0.6.18: отметить «сообщено автору» (ишью/ссылка) по ключу issueKey. */
export function markReported(prev: FixerState, key: string, issue: ReportedIssue): FixerState {
  const entries = Object.entries({ ...(prev.reported ?? {}), [key]: issue }).sort((a, b) => a[1].at - b[1].at).slice(-MAX_REPORTED);
  return { ...prev, reported: Object.fromEntries(entries) };
}

/** Повтор уже сообщённого: отметка фиксера остаётся (запрет повтора), в лимит суток не идёт. */
export function reportRepeated(prev: FixerState, signature: string, at: number, ref: string): FixerState {
  const next = spawnSucceeded(prev, signature, at, ref);
  return { ...next, spawns: next.spawns.filter(s => !(s.signature === signature && s.at === at)) };
}

function prune(state: FixerState, now: number, rules: FixerRules): void {
  // Сигнатура без свежих повторов и без действующего запрета повтора больше не нужна.
  for (const [k, e] of Object.entries(state.signatures)) {
    const live = now - e.lastAt < rules.windowMs || (e.fixerAt !== undefined && now - e.fixerAt < rules.cooldownMs);
    if (!live) delete state.signatures[k];
  }
  const keys = Object.keys(state.signatures);
  if (keys.length > rules.maxSignatures) {
    keys.sort((a, b) => state.signatures[a].lastAt - state.signatures[b].lastAt);
    for (const k of keys.slice(0, keys.length - rules.maxSignatures)) delete state.signatures[k];
  }
}

export const KIND_TEXT: Record<FailureKind, string> = {
  refusal: 'отказ хода (routeTurn)',
  'route-error': 'ошибка выбора ступени (routeTurn)',
  'finish-error': 'ошибка конца хода (finishTurn)',
  'sync-error': 'ошибка синхронизации хода (syncTurn)',
  replica: 'отказ выравнивания реплики (refreshReplica)',
  'sync-rpc': 'сбой вызова машины синхронизации (sync RPC)',
};

const fmt = (ms: number, timeZone?: string) => {
  try { return new Date(ms).toLocaleString('ru-RU', { timeZone, hour12: false }); } catch { return new Date(ms).toISOString(); }
};

export function fixerTitle(entry: SignatureEntry): string {
  const short = entry.samples.at(-1)?.text.replace(/\s+/gu, ' ').slice(0, 60) ?? entry.norm.slice(0, 60);
  return `Фиксер каскада: ${short}`;
}

/** Задание треду-фиксеру: /goal, контекст с выдержкой журнала, как делать, критерии приёмки. */
export function fixerBrief(entry: SignatureEntry, input: { reason: 'repeat' | 'blocking'; signature: string; version: string; timeZone?: string }): string {
  const where = entry.machine ?? entry.hostId ?? 'не определена';
  const log = entry.samples.map(s => `[${fmt(s.at, input.timeZone)}]${s.threadId ? ` ${s.threadId}` : ''} ${s.text}`).join('\n');
  const why = input.reason === 'blocking' ? 'отказ хода, который блокирует работу треда' : `повтор ${entry.hits.length} раз за ${Math.round(FIXER_RULES.windowMs / 3_600_000)} ч`;
  return [
    '/goal Разобрать повторяющийся сбой «Каскада подписок» и прислать владельцу в Telegram одно сообщение: что случилось / почему / что предлагаю, с вопросом «делать?»; готово, когда сообщение отправлено через личного помощника и в итоге хода есть его текст',
    '',
    '## Контекст',
    `Тебя запустил сам плагин «Каскад подписок» ${input.version} (agentcli-subscriptions-cascade): его сборщик сбоев увидел ${why}.`,
    `- Вид сбоя: ${KIND_TEXT[entry.kind]}`,
    `- Машина: ${where}${entry.hostId && entry.machine ? ` (${entry.hostId})` : ''}`,
    `- Треды, где случилось: ${entry.threadIds.length ? entry.threadIds.join(', ') : 'не определены'}`,
    `- Первый раз: ${fmt(entry.firstAt, input.timeZone)}, последний: ${fmt(entry.lastAt, input.timeZone)}, повторов в окне: ${entry.hits.length}`,
    `- Сигнатура: ${input.signature}`,
    '',
    'Выдержка журнала (секреты вырезаны):',
    '```',
    log,
    '```',
    '',
    'Код плагина — plugins/agentcli-subscriptions-cascade в этом проекте (ARCHITECTURE.md — по версиям). Журнал плагина: `bb plugin logs agentcli-subscriptions-cascade` (если команды нет — `bb plugin --help`). Паспорт треда: `bb subscriptions-cascade status --thread <id>`; готовность ступеней: `bb subscriptions-cascade check`.',
    '',
    '## Как делать',
    '1. Прочитай журнал плагина вокруг этих моментов и паспорт треда; найди место в коде, откуда идёт сообщение.',
    '2. Пойми причину: поломка каскада, настройка, машина или внешний сервис. Не угадывай — опирайся на журнал и код.',
    '3. НЕ правь код, НЕ коммить, НЕ ставь и не выпускай плагин, не трогай чужие треды и базу BB. Только чтение и проверки.',
    '4. Отправь владельцу ОДНО сообщение через личного помощника: адрес — `bb personal-assistant owner-thread`, отправка — `bb thread tell <адрес> --message-file -` с heredoc. Первая строка: «Владельцу в Telegram от bb-config / фиксер каскада (<ID этого треда из $BB_THREAD_ID>)». Дальше коротко, живым языком: «Что случилось:», «Почему:», «Что предлагаю:» и в конце один вопрос «Делать?». Без секретов, путей с личными данными и длинных логов.',
    '5. Ответ владельца придёт в этот тред — тогда (и только тогда) действуй по нему.',
    '',
    '## Критерии приёмки',
    '- Владельцу ушло ровно одно сообщение по форме выше (команда tell прошла без ошибки).',
    '- В итоге хода: текст сообщения, причина с опорой на строки журнала или кода, ничего не изменено в файлах.',
  ].join('\n');
}

type NoteLike = { kind?: unknown; message?: unknown; stage?: { machine?: unknown } | null };
const problemNotes = (notes: unknown): { message: string; machine: string | null }[] => (Array.isArray(notes) ? notes as NoteLike[] : [])
  .filter(n => n && n.kind === 'problem' && typeof n.message === 'string' && n.message)
  .map(n => ({ message: n.message as string, machine: typeof n.stage?.machine === 'string' ? n.stage.machine : null }));
/** Отказы по лимитам — не поломка: каскад ждёт сброса или спрашивает владельца. */
const LIMIT_REFUSAL = /Каскад подписок → лимиты:/u;
/** Тред на машине вне каскада — намеренный отказ (foreignMachineRefusal), чинить нечего. */
const FOREIGN_MACHINE_REFUSAL = /Каскад подписок → машина треда:/u;
/** Строка ленты об отказе выравнивания реплики после хода (route-service, finishTurn). */
const REPLICA_NOTE = /^Файлы на .+ не обновлены после хода:/u;

/**
 * События сбоев из ответа RPC хода. routeTurn: отказ со строкой «problem» в ленте (блокирующий —
 * без повтора, кроме лимитов). syncTurn: !ok или строки problem. finishTurn: строки problem.
 */
export function eventsFromOutput(method: 'routeTurn' | 'syncTurn' | 'finishTurn', output: unknown, threadId: string | null, at: number, hostId: string | null = null): FailureEvent[] {
  const out = (output && typeof output === 'object' ? output : {}) as { action?: unknown; ok?: unknown; retryable?: unknown; message?: unknown; notes?: unknown };
  const problems = problemNotes(out.notes);
  if (method === 'routeTurn') {
    if (out.action !== 'refuse' || problems.length === 0) return [];
    const text = typeof out.message === 'string' && out.message ? out.message : problems[0].message;
    if (LIMIT_REFUSAL.test(text) || FOREIGN_MACHINE_REFUSAL.test(text)) return [];
    return [{ kind: 'refusal', text, hostId, threadId, machine: problems.find(p => p.machine)?.machine ?? null, blocking: out.retryable === false, at }];
  }
  if (method === 'syncTurn') {
    if (typeof out.message === 'string' && FOREIGN_MACHINE_REFUSAL.test(out.message)) return [];
    if (out.ok === false && typeof out.message === 'string' && out.message) return [{ kind: 'sync-error', text: out.message, hostId, threadId, machine: problems.find(p => p.machine)?.machine ?? null, at }];
    return problems.map(p => ({ kind: 'sync-error' as const, text: p.message, hostId, threadId, machine: p.machine, at }));
  }
  // 0.6.22: «Файлы на … не обновлены после хода» — тот же отказ refreshReplica, что уже пришёл
  // строкой журнала (вид replica). Раньше он считался дважды под разными сигнатурами, и на один
  // сбой запускались два фиксера.
  return problems.filter(p => !REPLICA_NOTE.test(p.message)).map(p => ({
    kind: 'finish-error' as const,
    text: p.message,
    hostId,
    threadId,
    machine: p.machine,
    at,
  }));
}

/** Строки журнала плагина, которые считаются сбоем (остальные — нет). */
export function eventFromLogLine(line: string, at: number): FailureEvent | null {
  if (/^refreshReplica \S+ \S+ → \S+: отказ \(/u.test(line)) return { kind: 'replica', text: line, at };
  // Повтор после перезапуска рабочего процесса — не сбой; итог вызова пишется отдельной строкой.
  if (/^sync RPC step=/u.test(line) && !/— повтор через/u.test(line)) return { kind: 'sync-rpc', text: line, at };
  return null;
}

export interface FixerPorts {
  enabled(): Promise<boolean>;
  load(): Promise<unknown>;
  save(state: FixerState): Promise<void>;
  /** Запуск треда-фиксера; ID нового треда. */
  spawn(input: { title: string; prompt: string }): Promise<string>;
  log(line: string): void;
  version(): Promise<string>;
  timeZone?(): Promise<string | undefined>;
  /**
   * 0.6.18: путь без проекта bb-config. `hasProject()` false — вместо треда-фиксера ишью
   * автору плагина (failures-issue.ts). Нет порта — прежнее поведение.
   */
  issue?: IssuePorts;
}

export interface IssuePorts {
  hasProject(): Promise<boolean>;
  /** Имена машин и прочее, что нельзя выносить в ишью (вырезаются из текста). */
  names(): Promise<string[]>;
  os(): string;
  /** Отправить ишью; null — репозиторий плагина не определён. Ссылку в ленту кладёт сам порт. */
  file(input: { draft: IssueDraft; threadId: string | null }): Promise<{ via: 'gh' | 'link'; url: string } | null>;
}

/**
 * Сборщик сбоев: последовательно (одна очередь) учитывает события, хранит состояние в kv и
 * запускает фиксер. Ошибки сборщика не выходят наружу — ход не страдает.
 */
export class FailureWatch {
  private queue: Promise<unknown> = Promise.resolve();
  private state: FixerState | null = null;
  private readonly ports: FixerPorts;
  constructor(ports: FixerPorts) { this.ports = ports; }

  report(event: FailureEvent): Promise<Observation | null> {
    const job = this.queue.then(() => this.handle(event)).catch(error => {
      this.ports.log(`фиксер сбоев: ${String(error).slice(0, 300)}`);
      return null;
    });
    this.queue = job;
    return job;
  }

  async status(): Promise<FixerState> {
    await this.queue.catch(() => undefined);
    return this.state ?? parseFixerState(await this.ports.load());
  }

  private async handle(event: FailureEvent): Promise<Observation> {
    const enabled = await this.ports.enabled();
    if (!enabled) return { action: 'skip', signature: null, reason: 'off' };
    if (!this.state) this.state = parseFixerState(await this.ports.load());
    const { state, result } = observeFailure(this.state, event, { enabled });
    this.state = state;
    await this.ports.save(state);
    if (result.action !== 'spawn') return result;
    const at = event.at;
    const issue = this.ports.issue;
    if (issue && !(await issue.hasProject().catch(() => true))) {
      await this.reportIssue(issue, result, at, event.threadId ?? result.entry.threadIds.at(-1) ?? null);
      await this.ports.save(this.state);
      return result;
    }
    try {
      const timeZone = await this.ports.timeZone?.().catch(() => undefined);
      const threadId = await this.ports.spawn({ title: fixerTitle(result.entry), prompt: fixerBrief(result.entry, { reason: result.reason, signature: result.signature, version: await this.ports.version().catch(() => '?'), timeZone }) });
      this.state = spawnSucceeded(this.state, result.signature, at, threadId);
      this.ports.log(`фиксер сбоев: запущен ${threadId} (${result.reason}) — ${result.signature.slice(0, 200)}`);
    } catch (error) {
      this.state = spawnFailed(this.state, result.signature, at);
      this.ports.log(`фиксер сбоев: запуск не удался — ${String(error).slice(0, 300)}`);
    }
    await this.ports.save(this.state);
    return result;
  }

  /** 0.6.18: сообщить автору плагина (один раз на обезличенную сигнатуру). */
  private async reportIssue(issue: IssuePorts, result: Extract<Observation, { action: 'spawn' }>, at: number, threadId: string | null): Promise<void> {
    try {
      const names = await issue.names().catch(() => []);
      const key = issueKey(result.entry, names);
      const known = this.state!.reported?.[key];
      if (known) {
        this.state = reportRepeated(this.state!, result.signature, at, known.url ? `issue:${known.url}` : 'issue:-');
        this.ports.log(`фиксер сбоев: об этом сбое уже сообщено (${known.via}) — новое ишью не нужно`);
        return;
      }
      const draft = issueDraft(result.entry, { version: await this.ports.version().catch(() => '?'), os: issue.os(), reason: result.reason, names });
      const filed = await issue.file({ draft, threadId });
      this.state = markReported(this.state!, key, filed ? { at, via: filed.via, url: filed.url } : { at, via: 'none', url: null });
      this.state = spawnSucceeded(this.state, result.signature, at, filed ? `issue:${filed.url}` : 'issue:-');
      this.ports.log(filed
        ? `фиксер сбоев: проекта bb-config нет — ${filed.via === 'gh' ? `ишью создано ${filed.url}` : 'ссылка на форму ишью отправлена в ленту треда'} (${result.reason})`
        : 'фиксер сбоев: проекта bb-config нет, репозиторий плагина не определён — ишью не подготовлено');
    } catch (error) {
      this.state = spawnFailed(this.state!, result.signature, at);
      this.ports.log(`фиксер сбоев: ишью не подготовлено — ${String(error).slice(0, 300)}`);
    }
  }
}

// Строки журнала (sync/service.ts) идут сюда; приёмник ставит текущий экземпляр плагина.
let logSink: ((event: FailureEvent) => void) | null = null;
export function setFailureLogSink(sink: ((event: FailureEvent) => void) | null): void { logSink = sink; }
/** Строка журнала синхронизации: сбой — в сборщик, остальное — мимо. Никогда не бросает. */
export function noteFailureLine(line: string): void {
  try {
    const event = logSink ? eventFromLogLine(line, Date.now()) : null;
    if (event) logSink!(event);
  } catch { /* сборщик не мешает журналу */ }
}
