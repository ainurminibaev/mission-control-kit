/**
 * 0.6.0: временная прибавка к лимитам («2x») и сохранённые сбросы Claude. Оба — из файла
 * ~/.claude.json, который ведёт сам Claude Code; отдельных запросов и токенов нет.
 * Имена полей внутренние и могут исчезнуть: тогда значков просто нет.
 */
export type ClaudeBoost = { label: string; until: string };
export type ClaudeResets = { checkedAt: string; expiresAt: (string | null)[] };

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const time = (v: unknown): number => typeof v === 'string' ? Date.parse(v) : NaN;

/** Акция узнаётся по форме флага (`from`, `to`, `label: "2x"`), а не по его кодовому имени. */
export function claudeBoost(profile: unknown, now: number): ClaudeBoost | null {
  for (const value of Object.values(rec(rec(profile).cachedFeatureFlags))) {
    const flag = rec(value), from = time(flag.from), to = time(flag.to);
    if (typeof flag.label === 'string' && /^\d+(\.\d+)?x$/i.test(flag.label) && from <= now && now < to)
      return { label: flag.label.toLowerCase(), until: new Date(to).toISOString() };
  }
  return null;
}

/**
 * Сбросы в сохранённом ответе о квоте (`cedar_ember.grants`). null — ответ их не касался:
 * Claude Code спрашивает о сбросах только на своём экране /usage, обычное чтение пишет туда null.
 */
export function claudeResets(profile: unknown): ClaudeResets | null {
  const root = rec(profile), cached = rec(root.cachedUsageUtilization);
  const { grants } = rec(rec(cached.utilization).cedar_ember);
  const at = cached.fetchedAtMs;
  if (!Array.isArray(grants) || typeof at !== 'number' || !Number.isFinite(at) || Math.abs(at) > 8.64e15) return null;
  if (typeof cached.accountUuid !== 'string' || cached.accountUuid !== rec(root.oauthAccount).accountUuid) return null;
  return { checkedAt: new Date(at).toISOString(), expiresAt: grants.map(grant => {
    const end = time(rec(grant).expires_at);
    return Number.isFinite(end) ? new Date(end).toISOString() : null;
  }) };
}

export const newerResets = (a: ClaudeResets | null | undefined, b: ClaudeResets | null | undefined): ClaudeResets | null =>
  !a ? b ?? null : !b ? a : Date.parse(b.checkedAt) > Date.parse(a.checkedAt) ? b : a;

/** Сколько сбросов ещё не истекло. */
export const resetsLeft = (resets: ClaudeResets | null | undefined, now: number): number | null =>
  resets ? resets.expiresAt.filter(end => end === null || Date.parse(end) > now).length : null;
