import type { ThreadEventRow } from './handoff.ts';

export type InputItem = Record<string, unknown>;

/** Steer can reach the session while an earlier request is still missing. */
export interface InputCursor {
  /** Earlier history predates delivery tracking. */
  baselineSeq: number;
  throughSeq: number;
  steeredSeqs: number[];
}

function record(value: unknown): InputItem {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as InputItem : {};
}

export function requestedInput(row: ThreadEventRow) {
  const data = record(row.data);
  if (row.type !== 'client/turn/requested' || typeof data.requestId !== 'string' || typeof data.initiator !== 'string') return null;
  const input = Array.isArray(data.input) ? data.input.map(record).filter(item => typeof item.type === 'string') : [];
  return { seq: row.seq, createdAt: row.createdAt, requestId: data.requestId, user: data.initiator === 'user', retry: typeof data.retryOfRequestId === 'string', input };
}

export function recoverInput(events: readonly ThreadEventRow[], cursor: InputCursor, currentSeq: number) {
  const deliveredSteers = new Set(cursor.steeredSeqs);
  const seen = new Set<string>();
  const missing = events.flatMap(row => {
    const request = requestedInput(row);
    return request && request.user && request.input.length && request.seq > cursor.throughSeq &&
      request.seq < currentSeq ? [request] : [];
  }).sort((a, b) => a.seq - b.seq).filter(request => {
    if (seen.has(request.requestId)) return false;
    seen.add(request.requestId);
    return !deliveredSteers.has(request.seq);
  });

  if (missing.length === 0) return { input: [], requestIds: [] };
  const input: InputItem[] = [{ type: 'text', text: '<undelivered-user-messages>' }];
  for (const message of missing) {
    const timestamp = new Date(message.createdAt ?? NaN);
    input.push({
      type: 'text',
      text: Number.isFinite(timestamp.getTime()) ? `[Сообщение пользователя · ${timestamp.toISOString()}]` : `[Сообщение пользователя · #${message.seq}]`,
    }, ...message.input);
  }
  input.push({ type: 'text', text: '</undelivered-user-messages>' });
  return { input, requestIds: missing.map(request => request.requestId) };
}
