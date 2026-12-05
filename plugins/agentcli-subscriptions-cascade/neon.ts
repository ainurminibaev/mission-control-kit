// 0.5.0: ступень Antigravity (Gemini 4 Neon) — предложение ступени и запуск ACP-агента.
//
// Ступень — `<машина>:acp-antigravity-acp:*` на каждой машине с работающим Neon: штатный ACP-мост BB (provider-acp)
// запускает агента из `customAgents` его настроек (`antigravity-acp` → `agy acp`).
// Каскад хранит в ступени только команду и аргументы (без env и секретов) и обновляет
// их при обнаружении. Квота — окна группы Gemini из thread-account-usage.
import { stepId } from './config.ts';
import type { CascadeConfig, ModelRow, Step } from './contract.ts';
import { NEON_MODEL_KEY, NEON_MODEL_NAME, NEON_PROVIDER_ID } from './chain.ts';

/** Префикс меток в `offeredProfiles`: ступень Neon уже предложена машине (см. neonOffer). */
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

/** Метка «ступень Neon на этой машине уже предлагалась» (удалённая владельцем не вернётся). */
export const neonOffer = (hostId: string) => `${NEON_OFFER}@${hostId}`;

/**
 * Модели ACP-агента Neon на машине (`bb.sdk.providers.models`) → Neon на ней работает:
 * есть модель `gemini-4-neon*` и нет ошибки загрузки. Нет агента (ENOENT), нет прав
 * (EACCES), не вошёл — false: ступени там нет, проверка повторится при обнаружении.
 */
export function neonWorks(models: unknown): boolean {
  const data = rec(models);
  const list: unknown[] = Array.isArray(models) ? models : Array.isArray(data.models) ? data.models : [];
  if (!Array.isArray(models) && rec(data.modelLoadError).code !== undefined) return false;
  return list.some(m => typeof rec(m).id === 'string' && String(rec(m).id).startsWith(NEON_MODEL_KEY));
}

/**
 * 0.5.0 («любой Neon»): ступень Neon — на каждой машине из `hosts`, где работает агент Neon,
 * как «Codex · любая машина»: `<машина>:acp-antigravity-acp:*`, в общем порядке перед Codex.
 * Каждая машина предлагается один раз (метка `neon-step-0.5@<машина>`); строка модели
 * «Gemini 4 Neon» получает ячейку машины (`gemini-4-neon`, effort — из треда). При каждом вызове
 * обновляет запуск у существующих ступеней Neon. Агента в customAgents нет — ничего не добавляет.
 * `hosts` не задан — опорная машина (как до «любого Neon»).
 * Возвращает ту же конфигурацию, если менять нечего.
 */
export function offerNeonStep(config: CascadeConfig, launch: NeonLaunch | null, hosts?: readonly string[]): CascadeConfig {
  let changed = false;
  let steps = config.steps.map(s => {
    if (s.providerId !== NEON_PROVIDER_ID || !launch || sameLaunch(s.launch, launch)) return s;
    changed = true;
    return { ...s, launch: launchOf(launch) };
  });
  let models = config.models;
  let policies = config.policies;
  let offeredProfiles = config.offeredProfiles;
  const anchor = config.machines.find(m => m.anchor)?.hostId ?? null;
  const targets = [...new Set(hosts ?? (anchor ? [anchor] : []))]
    // Опорная машина — первой: порядок ступеней Neon совпадает с порядком машин каскада.
    .sort((a, b) => Number(b === anchor) - Number(a === anchor));
  for (const hostId of launch ? targets : []) {
    if (offeredProfiles.includes(neonOffer(hostId))) continue;
    offeredProfiles = [...offeredProfiles, neonOffer(hostId)];
    changed = true;
    const id = stepId(hostId, NEON_PROVIDER_ID, null);
    if (!steps.some(s => s.id === id)) {
      const step: Step = {
        id, hostId, providerId: NEON_PROVIDER_ID, account: null, authority: 'subscription', profileRef: null,
        quotaGroup: null, quotaSource: 'antigravity', onUnknown: 'try', label: 'Neon', enabled: true, confirm: false,
        maxConcurrent: null, onBusy: 'wait', launch: launchOf(launch!),
      };
      // После последней ступени Neon, иначе перед первой ступенью Codex (ранг: Neon выше Codex).
      const lastNeon = steps.map(s => s.providerId).lastIndexOf(NEON_PROVIDER_ID);
      const codexAt = steps.findIndex(s => s.providerId === 'codex');
      const at = lastNeon !== -1 ? lastNeon + 1 : codexAt === -1 ? steps.length : codexAt;
      steps = [...steps.slice(0, at), step, ...steps.slice(at)];
    }
    const row = models.find(r => r.key === NEON_MODEL_KEY);
    if (!row) {
      const fresh: ModelRow = { key: NEON_MODEL_KEY, displayName: NEON_MODEL_NAME, providerId: NEON_PROVIDER_ID, enabled: true,
        cells: { [hostId]: { modelId: NEON_MODEL_KEY, source: 'manual' } } };
      const codexRow = models.findIndex(r => r.providerId === 'codex');
      models = codexRow === -1 ? [...models, fresh] : [...models.slice(0, codexRow), fresh, ...models.slice(codexRow)];
    } else if (!row.cells[hostId]) {
      models = models.map(r => r === row ? { ...r, cells: { ...r.cells, [hostId]: { modelId: NEON_MODEL_KEY, source: 'manual' as const } } } : r);
    }
    if (!policies.modelPriority.includes(NEON_MODEL_KEY)) {
      const order = policies.modelPriority;
      const codexKey = order.findIndex(k => config.models.find(r => r.key === k)?.providerId === 'codex');
      policies = { ...policies, modelPriority: codexKey === -1 ? [...order, NEON_MODEL_KEY] : [...order.slice(0, codexKey), NEON_MODEL_KEY, ...order.slice(codexKey)] };
    }
  }
  return changed ? { ...config, steps, models, policies, offeredProfiles } : config;
}

const launchOf = (launch: NeonLaunch): NonNullable<Step['launch']> =>
  ({ ...(launch.displayName ? { displayName: launch.displayName } : {}), command: launch.command, args: [...launch.args] });
