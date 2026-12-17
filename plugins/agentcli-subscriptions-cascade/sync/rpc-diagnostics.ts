import { randomUUID } from 'node:crypto';

export const RETIRED = /generation \S+ is retired|stale API handle|was reloaded or disabled/iu;
export const DISCONNECTED = /host is not connected|host (?:is )?disconnected|not connected|is offline|не на связи|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|socket hang up/iu;

/**
 * 0.6.24: строку журнала RPC отдавать сборщику сбоев? Фоновая уборка (gc), упёршаяся в машину
 * не на связи, — не сбой каскада (машина выключена): строка только в журнале.
 */
export function feedsFailureCollector(line: string, background: boolean): boolean {
  return !(background && DISCONNECTED.test(line));
}

export function describeRpcFailure(error: unknown, elapsedMs: number, aborted: boolean) {
  const full = error instanceof Error ? error.message : String(error);
  const callId = /host plugin call\s+([\da-f-]{36})\b/iu.exec(full)?.[1] ?? null;
  const timeout = aborted || /\b(?:expired|timeout|timed out|deadline exceeded)\b/iu.test(full);
  const message = RETIRED.test(full) ? 'stale API handle'
    : DISCONNECTED.test(full) ? 'машина не на связи'
    : timeout ? `машина не ответила за ${Math.max(1, Math.round(elapsedMs / 1000))} с`
    : 'ошибка вызова машины, подробности в журнале каскада';
  return { full, callId, message };
}

/**
 * 0.6.14: рабочий процесс плагина на машине перезапустился посреди вызова (обновление или
 * перезагрузка плагина: «host plugin worker exited»). Вызов не дошёл до конца — повторяется один
 * раз через паузу; вызовы хоста синхронизации повторяемы (flush, снимок, карантин, запись по смещению).
 */
export const WORKER_EXITED = /host plugin worker exited|worker (?:was )?(?:terminated|restarted)/iu;
export const WORKER_RETRY_MS = 2_000;

export async function diagnosedRpc<T>(input: {
  hostId: string; step: string; method: string; signal: AbortSignal; log: (line: string) => void;
  call: () => Promise<T>;
  sleep?: (ms: number) => Promise<void>;
}): Promise<T> {
  const requestId = randomUUID();
  const started = performance.now();
  try {
    try {
      return await input.call();
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      if (!WORKER_EXITED.test(text) || input.signal.aborted) throw error;
      input.log(`sync RPC step=${input.step} host=${input.hostId} method=${input.method} requestId=${requestId}: ${text} — повтор через ${WORKER_RETRY_MS / 1000} с`);
      await (input.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms))))(WORKER_RETRY_MS);
      input.signal.throwIfAborted();
      return await input.call();
    }
  } catch (error) {
    const failure = describeRpcFailure(error, performance.now() - started, input.signal.aborted);
    input.log(`sync RPC step=${input.step} host=${input.hostId} method=${input.method} requestId=${requestId}${failure.callId ? ` callId=${failure.callId}` : ''}: ${failure.full}`);
    throw new Error(failure.message, { cause: error });
  }
}
