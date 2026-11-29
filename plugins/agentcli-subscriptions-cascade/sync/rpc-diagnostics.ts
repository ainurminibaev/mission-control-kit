import { randomUUID } from 'node:crypto';

export const RETIRED = /generation \S+ is retired|stale API handle|was reloaded or disabled/iu;

export function describeRpcFailure(error: unknown, elapsedMs: number, aborted: boolean) {
  const full = error instanceof Error ? error.message : String(error);
  const callId = /host plugin call\s+([\da-f-]{36})\b/iu.exec(full)?.[1] ?? null;
  const timeout = aborted || /\b(?:expired|timeout|timed out|deadline exceeded)\b/iu.test(full);
  const message = RETIRED.test(full) ? 'stale API handle'
    : timeout ? `машина не ответила за ${Math.max(1, Math.round(elapsedMs / 1000))} с`
    : 'ошибка вызова машины, подробности в журнале каскада';
  return { full, callId, message };
}

export async function diagnosedRpc<T>(input: {
  hostId: string; step: string; method: string; signal: AbortSignal; log: (line: string) => void;
  call: () => Promise<T>;
}): Promise<T> {
  const requestId = randomUUID();
  const started = performance.now();
  try {
    return await input.call();
  } catch (error) {
    const failure = describeRpcFailure(error, performance.now() - started, input.signal.aborted);
    input.log(`sync RPC step=${input.step} host=${input.hostId} method=${input.method} requestId=${requestId}${failure.callId ? ` callId=${failure.callId}` : ''}: ${failure.full}`);
    throw new Error(failure.message, { cause: error });
  }
}
