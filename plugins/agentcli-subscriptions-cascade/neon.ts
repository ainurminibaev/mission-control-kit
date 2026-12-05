// 0.5.0: ступень Antigravity (Gemini 4 Neon) — предложение ступени и запуск ACP-агента.
//
// Ступень — `<опорная машина>:acp-antigravity-acp:*`: штатный ACP-мост BB (provider-acp)
// запускает агента из `customAgents` его настроек (`antigravity-acp` → `agy acp`).
// Каскад хранит в ступени только команду и аргументы (без env и секретов) и обновляет
// их при обнаружении. Квота — окна группы Gemini из thread-account-usage.
import { stepId } from './config.ts';
import type { CascadeConfig, ModelRow, Step } from './contract.ts';
import { NEON_DEFAULT_VARIANT, NEON_MODEL_KEY, NEON_MODEL_NAME, NEON_PROVIDER_ID } from './chain.ts';

/** Метка в `offeredProfiles`: ступень Neon уже предложена этой установке (удалённая не вернётся). */
export const NEON_OFFER = 'neon-step-0.5';
/** ID агента в `customAgents` provider-acp; провайдер BB — `acp-<id>`. */
export const NEON_AGENT_ID = NEON_PROVIDER_ID.replace(/^acp-/, '');

export type NeonLaunch = { displayName?: string; command: string; args: string[] };

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/**
 * Настройки provider-acp (`getSettings` / `bb plugin config provider-acp --json`) → запуск
 * агента Neon. Берутся только displayName, command и args; env и прочее не читаются.
 * null — агента нет или запись непонятна.
 */
export function neonLaunchFrom(settings: unknown): NeonLaunch | null {
  const values = rec(settings).values !== undefined ? rec(rec(settings).values) : rec(settings);
  let agents: unknown = values.customAgents;
  if (typeof agents === 'string') { try { agents = JSON.parse(agents); } catch { return null; } }
  if (!Array.isArray(agents)) return null;
  const agent = rec(agents.find(a => rec(a).id === NEON_AGENT_ID));
  const command = typeof agent.command === 'string' && agent.command.trim() ? agent.command.trim() : null;
  if (!command || command.length > 1000) return null;
  const args = Array.isArray(agent.args) ? agent.args.filter((a): a is string => typeof a === 'string' && a.length <= 1000).slice(0, 64) : [];
  const displayName = typeof agent.displayName === 'string' && agent.displayName.trim() ? agent.displayName.trim().slice(0, 200) : undefined;
  return { ...(displayName ? { displayName } : {}), command, args };
}

const sameLaunch = (a: Step['launch'], b: NeonLaunch | null) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ? { ...(b.displayName ? { displayName: b.displayName } : {}), command: b.command, args: b.args } : null);

/**
 * Один раз добавляет ступень Neon на опорную машину и строку модели «Gemini 4 Neon»
 * (ячейка — `gemini-4-neon-high`, вариант по умолчанию); при каждом вызове обновляет
 * запуск у существующих ступеней Neon. Агента нет — ничего не добавляет (повтор позже).
 * Возвращает ту же конфигурацию, если менять нечего.
 */
export function offerNeonStep(config: CascadeConfig, launch: NeonLaunch | null): CascadeConfig {
  let changed = false;
  let steps = config.steps.map(s => {
    if (s.providerId !== NEON_PROVIDER_ID || !launch || sameLaunch(s.launch, launch)) return s;
    changed = true;
    return { ...s, launch: { ...(launch.displayName ? { displayName: launch.displayName } : {}), command: launch.command, args: launch.args } };
  });
  let models = config.models;
  let policies = config.policies;
  let offeredProfiles = config.offeredProfiles;
  const anchor = config.machines.find(m => m.anchor);
  if (!config.offeredProfiles.includes(NEON_OFFER) && launch && anchor) {
    offeredProfiles = [...offeredProfiles, NEON_OFFER];
    const id = stepId(anchor.hostId, NEON_PROVIDER_ID, null);
    if (!steps.some(s => s.id === id)) {
      const step: Step = {
        id, hostId: anchor.hostId, providerId: NEON_PROVIDER_ID, account: null, authority: 'subscription', profileRef: null,
        quotaGroup: null, quotaSource: 'antigravity', onUnknown: 'try', label: 'Neon', enabled: true, confirm: false,
        maxConcurrent: null, onBusy: 'wait',
        launch: { ...(launch.displayName ? { displayName: launch.displayName } : {}), command: launch.command, args: launch.args },
      };
      // Перед первой ступенью Codex: порядок ступеней совпадает с рангом (Neon выше Codex).
      const codexAt = steps.findIndex(s => s.providerId === 'codex');
      steps = codexAt === -1 ? [...steps, step] : [...steps.slice(0, codexAt), step, ...steps.slice(codexAt)];
    }
    if (!models.some(r => r.key === NEON_MODEL_KEY)) {
      const row: ModelRow = { key: NEON_MODEL_KEY, displayName: NEON_MODEL_NAME, providerId: NEON_PROVIDER_ID, enabled: true,
        cells: { [anchor.hostId]: { modelId: `${NEON_MODEL_KEY}-${NEON_DEFAULT_VARIANT}`, source: 'manual' } } };
      const codexRow = models.findIndex(r => r.providerId === 'codex');
      models = codexRow === -1 ? [...models, row] : [...models.slice(0, codexRow), row, ...models.slice(codexRow)];
    }
    if (!policies.modelPriority.includes(NEON_MODEL_KEY)) {
      const order = policies.modelPriority;
      const codexKey = order.findIndex(k => config.models.find(r => r.key === k)?.providerId === 'codex');
      policies = { ...policies, modelPriority: codexKey === -1 ? [...order, NEON_MODEL_KEY] : [...order.slice(0, codexKey), NEON_MODEL_KEY, ...order.slice(codexKey)] };
    }
    changed = true;
  }
  return changed ? { ...config, steps, models, policies, offeredProfiles } : config;
}
