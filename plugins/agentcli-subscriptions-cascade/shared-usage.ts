/**
 * Квота Claude — из общего чтения thread-account-usage (0.5.0, RPC `claudeUsage`): Anthropic отказывает,
 * когда её запрашивают несколько плагинов порознь. Плагина нет, он старый или не ответил — прямой
 * запрос через BB, как раньше. Codex всегда читается напрямую.
 */
export const SHARED_USAGE_PLUGIN = 'thread-account-usage';
export const SHARED_USAGE_METHOD = 'claudeUsage';
export interface SharedUsageDeps {
  shared(hostId: string): Promise<unknown>;
  direct(hostId: string, providerId: string): Promise<unknown>;
}
const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

export async function readUsage(deps: SharedUsageDeps, hostId: string): Promise<Record<string, unknown>> {
  const one = async (id: string) => rec(await deps.direct(hostId, id))[id];
  const claude = async () => {
    const answer = rec(rec(await deps.shared(hostId).catch(() => null)).claude);
    return typeof answer.status === 'string' ? answer : one('claude-code');
  };
  const [claudeCode, codex] = await Promise.all([claude(), one('codex')]);
  return { ...(claudeCode === undefined ? {} : { 'claude-code': claudeCode }), ...(codex === undefined ? {} : { codex }) };
}
