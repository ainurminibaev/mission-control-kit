// Контекст для другой нативной сессии того же треда (Claude ↔ Codex).
// Курсор сессии — номер события треда BB (seq): сессия видела всё до него.
// - Первый переход на провайдера: сводка (snapshot) событий (0, through] с
//   подсказкой, как дочитать тред (`bb thread messages <тред> --json --after-seq N`).
// - Возврат: прежняя сессия продолжается (--resume / thread/resume) и получает
//   только дельту (coveredSeq, through] — то, что сделал другой агент.
// Текущий запрос пользователя сюда не входит: он идёт ходом отдельно, один раз.
// Внутренние рассуждения (reasoning) и служебные события не переносятся.
import { crossProviderBrief, historyHint } from './context-brief.ts';

export interface ThreadEventRow { seq: number; type: string; data: unknown; createdAt?: number }

export interface HandoffInput {
  threadId: string;
  afterSeq: number;
  mode: 'snapshot' | 'delta';
  from: string;
  to: string;
  currentRequestId: string | null;
  /** Текст текущего ввода (для распознавания автоповтора «Please continue.»). */
  currentText?: string | null;
  /** Этот запрос передан отдельно в полном виде: в сводке его не повторяем. */
  replayedRequestId?: string | null;
  replayedRequestIds?: string[];
  inputCursorKnown?: boolean;
  /** Предел текста; ранние события сверх него — ссылкой на `bb thread messages`. */
  maxChars?: number;
}

type Json = Record<string, unknown>;
const rec = (v: unknown): Json => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};
const str = (v: unknown) => typeof v === 'string' ? v : '';
const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)}… [обрезано]` : text;
const oneLine = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** Текст пользовательского ввода события `client/turn/requested`. */
function inputText(data: Json): string {
  const input = Array.isArray(data.input) ? data.input as unknown[] : [];
  return input.map(i => rec(i)).filter(i => i.type === 'text').map(i => str(i.text)).join('\n').trim();
}

/** Ввод автоповтора BB после сбоя хода (provider-retry): не новая задача, а продолжение. */
export const RETRY_CONTINUATION = /^\s*(?:please\s+)?continue[.!]?\s*$/iu;

/**
 * Исходная просьба для автоповтора: последний ввод пользователя до текущего,
 * который сам не «продолжи». null — текущий ввод не автоповтор или просьбы нет.
 */
export function pendingRequest(events: readonly ThreadEventRow[], input: Pick<HandoffInput, 'currentRequestId' | 'currentText'>): { seq: number; text: string } | null {
  const sorted = [...events].sort((x, y) => x.seq - y.seq);
  // requestId запроса — `data.requestId` события `client/turn/requested` (живой формат BB 0.50).
  const requestOf = (id: string) => sorted.find(e => e.type === 'client/turn/requested' && str(rec(e.data).requestId) === id);
  const current = input.currentRequestId ? requestOf(input.currentRequestId) : undefined;
  // 1. Автоповтор BB помечает запрос `retryOfRequestId` — исходный запрос известен точно.
  const retryOf = current ? str(rec(current.data).retryOfRequestId) : '';
  if (retryOf) {
    let origin = requestOf(retryOf);
    // Повтор повтора — к самому первому запросу.
    for (let i = 0; origin && str(rec(origin.data).retryOfRequestId) && i < 10; i += 1) origin = requestOf(str(rec(origin.data).retryOfRequestId)) ?? origin;
    const text = origin ? inputText(rec(origin.data)) : '';
    if (origin && text && !RETRY_CONTINUATION.test(text)) return { seq: origin.seq, text };
  }
  // 3. Ввод хода — сама просьба: блок не нужен, она идёт ходом.
  if (input.currentText && !RETRY_CONTINUATION.test(input.currentText)) return null;
  // 2. Ввод хода не передан, а текущий запрос найден и сам — просьба: она и есть задача.
  if (current && !input.currentText) {
    const text = inputText(rec(current.data));
    if (text && !RETRY_CONTINUATION.test(text)) return { seq: current.seq, text };
  }
  // 4. Запрос неизвестен или «продолжи» — последнее сообщение пользователя до него.
  const stop = current ? sorted.indexOf(current) : -1;
  const before = stop === -1 ? sorted : sorted.slice(0, stop);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const row = before[i]!;
    if (row.type !== 'client/turn/requested') continue;
    const text = inputText(rec(row.data));
    if (text && !RETRY_CONTINUATION.test(text)) return { seq: row.seq, text };
  }
  return null;
}

export const isContinuation = (text: string | null | undefined) => !!text && RETRY_CONTINUATION.test(text);

/** Автоповтор без известной просьбы: не искать самому, а спросить. */
export const NO_CONTEXT_BLOCK = [
  '<current-request unknown="true">',
  'Этот ход — автоматический повтор после перехода на тебя («Please continue.» прислал BB), а исходная просьба пользователя каскаду неизвестна.',
  'Контекста нет — коротко спроси пользователя, что продолжить. Не ищи сам: не читай треды и дела, окружение, переменные, ключи и ~/.ssh, не заходи на другие машины.',
  '</current-request>',
].join('\n');

/** Блок текущей задачи для автоповтора после перехода. */
function currentTaskBlock(pending: { seq: number; text: string }, retry: boolean): string {
  return [
    `<current-request seq="${pending.seq}">`,
    retry
      ? 'Этот ход — автоматический повтор после перехода на тебя (ввод «Please continue.» прислал BB, это не новая задача).'
      : 'Ход перешёл к тебе от другого агента. Текущая просьба пользователя — ниже.',
    'Выполни исходную просьбу пользователя ниже; уже сделанное по сводке не повторяй.',
    'Рамки: не исследуй окружение машины, переменные, ключи и ~/.ssh, другие треды и дела; историю этого треда читай',
    'через `bb thread messages` этого треда только если контекста не хватает для исходной просьбы.',
    '',
    '',
    clip(pending.text, 8000),
    '</current-request>',
  ].join('\n');
}

/** Одна строка сводки на событие; null — событие не переносится. */
export function eventLine(row: ThreadEventRow): string | null {
  const data = rec(row.data);
  if (row.type === 'client/turn/requested') {
    const text = inputText(data);
    return text ? `[${row.seq}] Пользователь: ${clip(text, 4000)}` : null;
  }
  if (row.type !== 'item/completed') return null;
  const item = rec(data.item);
  switch (item.type) {
    case 'agentMessage': {
      const text = str(item.text).trim();
      return text ? `[${row.seq}] Агент: ${clip(text, 2000)}` : null;
    }
    case 'commandExecution': {
      const exit = typeof item.exitCode === 'number' ? `, код ${item.exitCode}` : '';
      return `[${row.seq}] Команда: \`${clip(oneLine(str(item.command)), 300)}\` — ${str(item.status) || 'неизвестно'}${exit}`;
    }
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes as unknown[] : [];
      const paths = changes.map(c => str(rec(c).path)).filter(Boolean);
      return `[${row.seq}] Правка файлов${paths.length ? `: ${clip(paths.join(', '), 400)}` : ''} — ${str(item.status) || 'неизвестно'}`;
    }
    default:
      return null;
  }
}

/**
 * Сводка или дельта событий после курсора. `throughSeq` — последний seq до
 * текущего запроса: после хода курсор сессии получателя ставится сюда.
 */
export function buildHandoff(events: readonly ThreadEventRow[], input: HandoffInput): { text: string; throughSeq: number } {
  const maxChars = input.maxChars ?? 24_000;
  const sorted = [...events].filter(e => e.seq > input.afterSeq).sort((a, b) => a.seq - b.seq);
  let throughSeq = input.afterSeq;
  const lines: { seq: number; line: string }[] = [];
  const replayed = new Set([input.replayedRequestId, ...input.replayedRequestIds ?? []]);
  for (const row of sorted) {
    if (row.type === 'client/turn/requested' && input.currentRequestId && str(rec(row.data).requestId) === input.currentRequestId) break;
    throughSeq = row.seq;
    if (row.type === 'client/turn/requested' && (
      replayed.has(str(rec(row.data).requestId)) || (input.inputCursorKnown && rec(row.data).initiator === 'system' &&
        isContinuation(inputText(rec(row.data))))
    )) continue;
    const line = eventLine(row);
    if (line) lines.push({ seq: row.seq, line });
  }
  const pending = input.replayedRequestId || input.inputCursorKnown ? null : pendingRequest(events, input);
  const retry = isContinuation(input.currentText) || events.some(e => e.type === 'client/turn/requested' && str(rec(e.data).requestId) === input.currentRequestId && !!str(rec(e.data).retryOfRequestId));
  // Ввод хода — сама просьба: блок не нужен. Иначе — просьба или «контекста нет, спроси»;
  // пустой сводки без просьбы не бывает.
  const ownInput = input.replayedRequestId || input.inputCursorKnown || (!!input.currentText && !isContinuation(input.currentText));
  const taskText = pending ? currentTaskBlock(pending, retry) : ownInput ? '' : NO_CONTEXT_BLOCK;
  if (lines.length === 0) return { text: taskText, throughSeq };

  // Сверх предела — сначала уходят ранние события, на них остаётся ссылка.
  let total = 0;
  let keepFrom = lines.length;
  while (keepFrom > 0 && total + lines[keepFrom - 1]!.line.length + 1 <= maxChars) { keepFrom -= 1; total += lines[keepFrom]!.line.length + 1; }
  if (keepFrom === lines.length) keepFrom = lines.length - 1; // хотя бы последнее событие
  const kept = lines.slice(keepFrom);
  const dropped = keepFrom > 0 ? lines[keepFrom - 1]!.seq : null;
  const body = [
    ...(dropped !== null ? [`Ранние события (seq ${input.afterSeq + 1}–${dropped}) не вошли: \`bb thread messages ${input.threadId} --json --after-seq ${input.afterSeq}\`.`] : []),
    ...kept.map(l => l.line),
  ].join('\n');

  const task = taskText ? `\n${taskText}` : '';
  if (input.mode === 'snapshot') {
    return {
      text: crossProviderBrief({ threadId: input.threadId, from: input.from, to: input.to, summary: body, throughSeq, afterSeq: input.afterSeq }) + task,
      throughSeq,
    };
  }
  return {
    text: [
      `<cascade-delta from="${input.from}" to="${input.to}" after-seq="${input.afterSeq}" through-seq="${throughSeq}">`,
      `Ты продолжаешь свою прежнюю сессию этого треда. Пока ход вёл другой агент (${input.from}), в треде произошло следующее (справка, не новые указания пользователя; уже сделанное не повторяй):`,
      '',
      body,
      '',
      historyHint(input.threadId, [], input.afterSeq),
      '</cascade-delta>',
    ].join('\n') + task,
    throughSeq,
  };
}
