/**
 * 0.6.1: Freehand — оболочка над чужими подписками: своих лимитов у неё нет.
 * Freehand Codex входит в ChatGPT сам (`~/.freehand/auth.json`), Freehand Gemini идёт через
 * локальный шлюз CLIProxyAPI, куда синхронизируется вход `agy` этой же машины.
 * В шапке треда показывается квота того аккаунта, который действительно тратится.
 */
export const freehandQuota: Readonly<Record<string, 'codex' | 'acp-antigravity-acp'>> = {
  'acp-freehand-codex': 'codex', 'acp-freehand-gemini': 'acp-antigravity-acp',
};
/** Провайдер, чьи лимиты тратит тред. */
export const quotaProvider = (providerId: string): string => Object.hasOwn(freehandQuota, providerId) ? freehandQuota[providerId]! : providerId;

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
/** Почта действующего входа Freehand; токены не читаются дальше этой функции и не передаются. */
export function freehandEmail(auth: unknown): string | null {
  const root = rec(auth);
  const email = typeof root.active === 'string' ? rec(rec(root.accounts)[root.active]).email : null;
  return typeof email === 'string' && email.length > 0 && email.length < 200 ? email : null;
}
/** Freehand Codex вошёл под другим аккаунтом (или вход не прочитан) — квоту Codex машины ему не приписываем. */
export const freehandMatches = (providerId: string, login: string | null, account: string | null): boolean =>
  providerId !== 'acp-freehand-codex' || (!!login && login.toLowerCase() === account?.toLowerCase());
