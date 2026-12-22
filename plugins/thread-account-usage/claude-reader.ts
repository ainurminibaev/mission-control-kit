import { claudeFresh, claudeQuotaDenied, newestReading, CLAUDE_AUTO_PROBE_MS, CLAUDE_PAUSE_MS, type ClaudeReading } from './claude-fallback.ts';
import { usageWindows } from './logic.ts';

/** Автоматически квота Claude читается не чаще; ошибка (кроме отказа) — повтор через полминуты. */
export const CLAUDE_READ_MS = 5 * 60_000;
const CLAUDE_ERROR_MS = 30_000;

export interface ClaudeState {
  /** Последний ответ BB (`usageLimits()['claude-code']`). */
  raw: unknown;
  /** Самое свежее известное чтение; `models` — последнее, где есть окна моделей (Fable). */
  reading: ClaudeReading | null;
  models: ClaudeReading | null;
}
interface Deps {
  read(hostId: string): Promise<unknown>;
  fallback(hostId: string, probe: boolean): Promise<{ cached: ClaudeReading | null; live: ClaudeReading | null } | null>;
  now(): number;
}
interface Entry extends ClaudeState { at: number; probeAt: number; email: string | null }

const emailOf = (raw: unknown): string | null => {
  const email = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).accountEmail : null;
  return typeof email === 'string' && email ? email.toLowerCase() : null;
};
const modelsOf = (...readings: (ClaudeReading | null | undefined)[]): ClaudeReading | null =>
  newestReading(...readings.map(r => r ? { ...r, windows: r.windows.filter(w => w.kind === 'model') } : null));

/** Одно чтение на машину: общий кэш, один запрос для параллельных вызовов, пауза после отказа. */
export function createClaudeReader(deps: Deps): (hostId: string, refresh: boolean) => Promise<ClaudeState> {
  const entries = new Map<string, Entry>();
  const pending = new Map<string, { refresh: boolean; job: Promise<ClaudeState> }>();
  async function load(hostId: string, refresh: boolean): Promise<ClaudeState> {
    const saved = entries.get(hostId);
    const now = deps.now();
    const age = saved ? now - saved.at : Infinity;
    const wasDenied = saved ? claudeQuotaDenied(saved.raw) : false;
    const savedOk = saved ? usageWindows(saved.raw).ok : false;
    const probeDue = refresh || now - (saved?.probeAt ?? 0) >= CLAUDE_AUTO_PROBE_MS;
    const hold = !refresh && age < (savedOk ? CLAUDE_READ_MS : wasDenied ? CLAUDE_PAUSE_MS : CLAUDE_ERROR_MS);
    if (saved && hold && !(wasDenied && probeDue)) return saved;
    const raw = saved && hold ? saved.raw : await deps.read(hostId);
    const at = saved && hold ? saved.at : deps.now();
    const email = emailOf(raw);
    // Другой вход на машине: чтения прежнего аккаунта больше не годятся.
    const same = saved && !(email && saved.email && email !== saved.email) ? saved : undefined;
    const next: Entry = { raw, at, probeAt: same?.probeAt ?? 0, email: email ?? same?.email ?? null, reading: same?.reading ?? null, models: same?.models ?? null };
    const parsed = usageWindows(raw);
    if (parsed.ok) {
      next.reading = { fetchedAt: new Date(at).toISOString(), windows: parsed.windows };
      next.models = modelsOf(same?.models, next.reading);
    } else if (claudeQuotaDenied(raw)) {
      const probe = refresh || deps.now() - next.probeAt >= CLAUDE_AUTO_PROBE_MS;
      if (probe) next.probeAt = deps.now();
      const extra = await deps.fallback(hostId, probe);
      next.reading = newestReading(next.reading, extra?.cached, extra?.live);
      next.models = modelsOf(next.models, extra?.cached);
    }
    entries.set(hostId, next);
    return next;
  }
  return (hostId, refresh) => {
    const running = pending.get(hostId);
    // Кнопка обновления не довольствуется идущим автоматическим чтением: оно могло пропустить запрос.
    if (running && (running.refresh || !refresh)) return running.job;
    const job = (running ? running.job.catch(() => undefined) : Promise.resolve(undefined)).then(() => load(hostId, refresh));
    const mine = { refresh, job };
    pending.set(hostId, mine);
    const drop = () => { if (pending.get(hostId) === mine) pending.delete(hostId); };
    void job.then(drop, drop);
    return job;
  };
}

/**
 * Ответ для других плагинов — та же форма, что у BB, плюс `observedAt` (время данных) у ответа и
 * у окон моделей. Во время отказа Anthropic свежее чтение отдаётся как `ok`; старое — нет, тогда
 * остаётся ошибка BB, и получатель видит «квота неизвестна», а не старые проценты.
 */
export function sharedClaudeUsage(state: ClaudeState, now: number): unknown {
  const parsed = usageWindows(state.raw);
  if (parsed.ok) return { ...state.raw as object, ...(state.reading ? { observedAt: state.reading.fetchedAt } : {}) };
  if (!claudeQuotaDenied(state.raw) || !state.reading || !claudeFresh(state.reading.fetchedAt, now)) return state.raw;
  const models = (state.models?.windows ?? []).filter(w => !state.reading!.windows.some(r => r.kind === 'model' && r.label === w.label)
    && w.resetsAt !== null && Date.parse(w.resetsAt) > now).map(w => ({ ...w, observedAt: state.models!.fetchedAt }));
  const { message: _message, ...base } = state.raw as Record<string, unknown>;
  return { ...base, status: 'ok', observedAt: state.reading.fetchedAt, windows: [...state.reading.windows, ...models] };
}
