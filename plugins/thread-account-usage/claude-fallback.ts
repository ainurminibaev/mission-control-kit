import type { QuotaWindow } from './contract.ts';
/**
 * 0.4.2: Anthropic ограничивает частоту запроса квоты (HTTP 429, пауза до часа). BB тогда отвечает
 * только «could not read this account's plan usage». Запасные источники — без этого запроса:
 * последний полный ответ, который Claude Code хранит в ~/.claude.json (`cachedUsageUtilization`),
 * и `rate_limit_event` обычного ответа модели (`unifiedWindows`) — по кнопке обновления.
 */
export type ClaudeReading = { fetchedAt: string; windows: QuotaWindow[] };
/** Сколько не повторять автоматический запрос квоты после отказа. */
export const CLAUDE_PAUSE_MS = 15 * 60_000;
/** Не чаще одного запроса к модели на машину, даже если кнопку нажимают подряд. */
export const CLAUDE_PROBE_GAP_MS = 2 * 60_000;

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const iso = (v: unknown): string | null => {
  const at = typeof v === 'number' ? v * 1000 : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(at) && Math.abs(at) < 8.64e15 ? new Date(at).toISOString() : null;
};

export function claudeQuotaDenied(usage: unknown): boolean {
  const u = rec(usage);
  return u.status === 'error' && typeof u.message === 'string' && /could not read this account's plan usage|\b429\b|rate.?limited/i.test(u.message);
}

/** `.claude.json` → последний сохранённый ответ о квоте; чужой аккаунт или неизвестная форма — null. */
export function claudeCachedReading(profile: unknown): ClaudeReading | null {
  const root = rec(profile), cached = rec(root.cachedUsageUtilization), usage = rec(cached.utilization);
  const at = num(cached.fetchedAtMs);
  const fetchedAt = at === null ? null : iso(at / 1000);
  const signedIn = rec(root.oauthAccount).accountUuid;
  if (!fetchedAt || typeof cached.accountUuid !== 'string' || cached.accountUuid !== signedIn) return null;
  const windows: QuotaWindow[] = [];
  for (const [field, label, kind] of [['five_hour', 'Current session', 'five-hour'], ['seven_day', 'Weekly limit', 'weekly']] as const) {
    const w = rec(usage[field]), used = num(w.utilization);
    if (used !== null) windows.push({ label, kind, usedPercent: used, resetsAt: iso(w.resets_at) });
  }
  for (const item of Array.isArray(usage.limits) ? usage.limits : []) {
    const w = rec(item), label = rec(rec(w.scope).model).display_name, used = num(w.percent);
    if (w.kind === 'weekly_scoped' && typeof label === 'string' && label && used !== null)
      windows.push({ label, kind: 'model', usedPercent: used, resetsAt: iso(w.resets_at) });
  }
  return windows.length ? { fetchedAt, windows } : null;
}

/** Строка stream-json Claude Code → окна 5 часов и недели (доля 0–1, сброс в секундах). */
export function claudeEventWindows(line: string): QuotaWindow[] {
  let event: Record<string, unknown>;
  try { event = rec(JSON.parse(line)); } catch { return []; }
  if (event.type !== 'rate_limit_event') return [];
  const unified = rec(rec(event.rate_limit_info).unifiedWindows);
  return ([['five_hour', 'Current session', 'five-hour'], ['seven_day', 'Weekly limit', 'weekly']] as const).flatMap(([field, label, kind]) => {
    const w = rec(unified[field]), used = num(w.utilization);
    return used === null ? [] : [{ label, kind, usedPercent: Math.round(used * 1000) / 10, resetsAt: iso(w.resetsAt) }];
  });
}

export function newestReading(...readings: (ClaudeReading | null | undefined)[]): ClaudeReading | null {
  return readings.reduce<ClaudeReading | null>((best, r) =>
    r && r.windows.length && (!best || Date.parse(r.fetchedAt) > Date.parse(best.fetchedAt)) ? r : best, null);
}

/** 0.4.3: чтение не старше этого — действующие данные, строка не серая. */
export const CLAUDE_FRESH_MS = 30 * 60_000;
/**
 * Пока Anthropic отказывает, запрос к модели без нажатия кнопки — не чаще этого. 0.5.0: 12 минут —
 * каскад считает квоту известной, пока показание не старше 15 минут (`staleOkMinutes`).
 */
export const CLAUDE_AUTO_PROBE_MS = 12 * 60_000;
export const claudeFresh = (fetchedAt: string | null | undefined, now: number): boolean =>
  !!fetchedAt && now - Date.parse(fetchedAt) < CLAUDE_FRESH_MS;

/** `modelsAt` — время последних данных о моделях (Fable), если они старше остальных окон. */
export function claudeDeniedMessage(fetchedAt: string | null, now: number, modelsAt: string | null = null): string {
  if (!fetchedAt) return 'Anthropic временно не отдаёт лимиты';
  const age = (at: string) => {
    const minutes = Math.max(0, Math.round((now - Date.parse(at)) / 60_000));
    return minutes < 1 ? 'только что' : minutes < 60 ? `${minutes} мин назад` : `${Math.floor(minutes / 60)} ч назад`;
  };
  const models = modelsAt && Date.parse(fetchedAt) - Date.parse(modelsAt) > 60_000 ? `, Fable — ${age(modelsAt)}` : '';
  return `Обновлено ${age(fetchedAt)}${models}${claudeFresh(fetchedAt, now) ? '' : ' · Anthropic не отдаёт лимиты'}`;
}
