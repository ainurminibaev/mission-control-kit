// 0.5.0: does Codex run context-mode's hooks here? Codex skips a new or changed hook silently until
// the user allows it. Codex itself answers through `hooks/list` of its app-server (trustStatus);
// this only reads. context-mode's own `setup --yes` records trust for its hooks; what is still
// untrusted after it is left to the user.
import { spawn } from 'node:child_process';

export interface CodexHooks {
  /** trusted — all run; waiting — some need the user's approval; missing — none registered; unknown — Codex could not tell. */
  status: 'trusted' | 'waiting' | 'missing' | 'unknown';
  /** Events of the hooks that wait (preToolUse, …). */
  waiting: string[];
  detail: string | null;
}

const MAX_BYTES = 4 * 1024 * 1024;
const unknown = (detail: string): CodexHooks => ({ status: 'unknown', waiting: [], detail: detail.slice(0, 200) });

/** Reads a `hooks/list` answer tolerantly: unknown fields are ignored, an unreadable answer is «unknown», never «trusted». */
export function parseHooks(result: unknown): CodexHooks {
  const data = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return unknown('неожиданный ответ hooks/list');
  const hooks = data.flatMap(entry => (Array.isArray((entry as { hooks?: unknown })?.hooks) ? (entry as { hooks: unknown[] }).hooks : []))
    .filter((h): h is Record<string, unknown> => !!h && typeof h === 'object')
    .filter(h => typeof h.command === 'string' && /context-mode/u.test(h.command));
  if (!hooks.length) return { status: 'missing', waiting: [], detail: null };
  // A hook the user switched off is their decision, not a pending one.
  const active = hooks.filter(h => h.enabled !== false && h.isManaged !== true);
  if (active.some(h => typeof h.trustStatus !== 'string')) return unknown('Codex не сообщил trustStatus');
  const waiting = [...new Set(active.filter(h => h.trustStatus !== 'trusted' && h.trustStatus !== 'managed').map(h => String(h.eventName ?? '?')))];
  return { status: waiting.length ? 'waiting' : 'trusted', waiting, detail: null };
}

/** Asks `codex app-server` once. Never rejects; the child is always stopped. */
export function readCodexHooks(bin: string, opts: { env: NodeJS.ProcessEnv; cwd: string; signal?: AbortSignal; timeoutMs?: number; shell?: boolean }): Promise<CodexHooks> {
  return new Promise(resolve => {
    let done = false;
    let buffer = '';
    let bytes = 0;
    let kill: NodeJS.Timeout | undefined;
    const child = spawn(bin, ['app-server'], { env: opts.env, cwd: opts.cwd, shell: opts.shell ?? false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const finish = (value: CodexHooks) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      child.stdin.end();
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), 3_000);
      resolve(value);
    };
    const onAbort = () => finish(unknown('проверка прервана'));
    const timer = setTimeout(() => finish(unknown('codex app-server не ответил вовремя')), opts.timeoutMs ?? 30_000);
    const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    child.on('error', error => finish(unknown(error.message)));
    child.on('close', () => { clearTimeout(kill); finish(unknown('codex app-server завершился без ответа')); });
    child.stdin.on('error', () => undefined);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (done) return;
      bytes += chunk.length;
      if (bytes > MAX_BYTES) { finish(unknown('слишком большой ответ codex app-server')); return; }
      buffer += chunk;
      for (let i = buffer.indexOf('\n'); i >= 0 && !done; i = buffer.indexOf('\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let message: { id?: unknown; result?: unknown; error?: { message?: unknown } };
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id !== 1 && message.id !== 2) continue;
        if (message.error) finish(unknown(`Codex: ${String(message.error.message ?? 'ошибка')}`));
        else if (message.id === 1) { send({ method: 'initialized', params: {} }); send({ id: 2, method: 'hooks/list', params: { cwds: [opts.cwd] } }); }
        else finish(parseHooks(message.result));
      }
    });
    if (opts.signal?.aborted) { onAbort(); return; }
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'bb-context-mode-rollout', version: '1' }, capabilities: { experimentalApi: true } } });
  });
}
