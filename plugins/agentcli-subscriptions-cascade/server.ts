// Сервер плагина «Каскад подписок»: настройки, обнаружение аккаунтов,
// регистрация провайдера с динамическим списком моделей, мастер «Настроить».
// Исполнитель хода — bridge/ (мост, маршрутизатор) и launcher/ (запуск CLI на машине ступени).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { defaultRegistry } from './adapters.ts';
import { readUsage, SHARED_USAGE_METHOD, SHARED_USAGE_PLUGIN } from './shared-usage.ts';
import { neonLaunchFrom, neonWorks, offerNeonStep } from './neon.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { normalizeConfig, seedConfig, sharedPathFor, stageOf, stepId } from './config.ts';
import {
  PROVIDER_ID, hostContract, rpcContract, stepSchema,
  type CascadeConfig, type CascadeState, type DiscoveredAccount, type Machine, type Platform, type WizardMachineState,
  type Step,
} from './contract.ts';
import { catalogFromModels, catalogMissing, toDiscoveredAccount } from './discovery.ts';
import { registerExecutor } from './bridge/server-register.ts';
import { describeReading, healthFromReading, LimitMonitor, PollGate, readForReturn, readingFromUsageLimits, readingStale } from './limits.ts';
import { RETIRED, type SyncPort } from './bridge/route-service.ts';
import { checkStep, isAcpStep, limitsReport, tauStateOf, withReadiness, type StepCheck } from './readiness.ts';
import { foreignMachineRefusal } from './bridge/route-service.ts';
import { FOREIGN_MACHINE_ENV } from './bridge/machine-visibility.ts';
import { applyAutoMatches, resolveCell, suggestRows } from './models.ts';
import { PROVIDER_MODELS_MAX, providerModels, quotaLookupFor, selectedOnlyModels } from './profiles.ts';
import { revokeSsh, runWizard, wizardPlan, type ExecResult, type ProbeResult, type WizardDeps } from './wizard.ts';
import { MUTAGEN_FIND } from './sync/setup.ts';
import { MUTAGEN_LABEL } from './sync/mutagen.ts';
import { timelineExtensionKinds } from './timeline/contract.ts';
import { registerTimelineServer } from './timeline/server.ts';
import { registerSyncServer, syncModeOf } from './sync/service.ts';

const execFileAsync = promisify(execFile);

/** 0.8.0: читает список источников каталога «Инструменты» через `bb tools sources --json` с BB_THREAD_ID (кэш по треду 60 с). */
const catalogSourcesCache = new Map<string, { at: number; ok: boolean; sources: Array<{ id: string; server: string; host?: string; status: string; disabled?: boolean }> }>();
export async function readCatalogSources(threadId: string): Promise<{ ok: boolean; sources: Array<{ id: string; server: string; host?: string; status: string; disabled?: boolean }> }> {
  const now = Date.now();
  const cached = catalogSourcesCache.get(threadId);
  if (cached && now - cached.at < 60_000) return { ok: cached.ok, sources: cached.sources };
  try {
    const cli = process.env.BB_CLI || 'bb';
    const { stdout } = await execFileAsync(cli, ['tools', 'sources', '--json'], {
      timeout: 12_000,
      maxBuffer: 2 * 1024 * 1024,
      env: { ...process.env, BB_THREAD_ID: threadId },
    });
    const parsed = JSON.parse(stdout) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
          .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
          .map(x => ({
            id: String(x.id ?? ''),
            server: String(x.server ?? ''),
            ...(typeof x.host === 'string' ? { host: x.host } : {}),
            status: String(x.status ?? ''),
            ...(typeof x.disabled === 'boolean' ? { disabled: x.disabled } : {}),
          }))
          .filter(x => x.id && x.server)
      : [];
    catalogSourcesCache.set(threadId, { at: now, ok: true, sources: list });
    if (catalogSourcesCache.size > 200) {
      const oldest = catalogSourcesCache.keys().next().value;
      if (oldest) catalogSourcesCache.delete(oldest);
    }
    return { ok: true, sources: list };
  } catch {
    if (cached && cached.ok) return { ok: true, sources: cached.sources };
    return { ok: false, sources: [] };
  }
}

export const CATALOG_KEY = 'provider:catalog:last';
const catalogModelSchema = z.object({
  id: z.string().min(1), model: z.string().min(1), displayName: z.string(), description: z.string(),
  isDefault: z.boolean(), defaultReasoningEffort: z.string(),
  supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string(), description: z.string() })),
});
const catalogSchema = z.object({ models: z.array(catalogModelSchema), selectedOnly: z.array(catalogModelSchema) });
type ProviderCatalog = z.infer<typeof catalogSchema>;

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    config: {
      type: 'string', experimental_multiline: true, default: '',
      label: 'Конфигурация каскада (JSON)',
      description: 'Редактируется на экране ниже. Пусто — каскад по умолчанию: Claude на Tru → Claude на Mac → Claude на UA → Codex с подтверждением.',
    },
  });
  // Лента треда: RPC действий из строк; исполнитель подписывается через timeline.onAction.
  const timeline = registerTimelineServer(bb);
  const hostClient = bb.hosts.experimental_client({ contract: hostContract });
  // 0.3.7: жизнь экземпляра. После dispose или отзыва handle («stale API handle» после
  // переустановки) регистрация провайдера снимается, фоновые опросы не идут: ходы
  // обслуживает новый экземпляр со свежими данными.
  let alive = true;
  function retire(): void {
    if (!alive) return;
    alive = false;
    try { registration?.dispose(); } catch { /* уже снята */ }
    registration = null;
    bb.log.info('экземпляр «Каскада подписок» отозван: регистрация провайдера и фоновые опросы остановлены');
  }
  bb.onDispose(() => retire());
  const connected = new Set<string>();
  // Один запрос usageLimits на машину отдаёт все провайдеры: объединяем параллельные вызовы.
  const usageInFlight = new Map<string, Promise<Record<string, unknown>>>();
  const usageLimits = (hostId: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
    if (!alive) return Promise.reject(new Error('экземпляр плагина отозван'));
    const running = usageInFlight.get(hostId);
    if (running) return running;
    // 0.6.26: Claude — общее чтение thread-account-usage, запасной путь — прямой запрос; Codex — напрямую.
    const job = readUsage({
      shared: id => bb.sdk.plugins.callRpc({ pluginId: SHARED_USAGE_PLUGIN, method: SHARED_USAGE_METHOD, input: { hostId: id },
        outputSchema: z.object({ claude: z.unknown() }), signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) }),
      direct: (id, providerId) => bb.sdk.system.usageLimits({ hostId: id, providerId, refresh: true, signal }),
    }, hostId)
      .catch(error => { if (RETIRED.test(String(error))) retire(); throw error; })
      .finally(() => usageInFlight.delete(hostId));
    usageInFlight.set(hostId, job);
    return job;
  };
  // Пакет vclaude читает плагин thread-account-usage (его кабинет, ключи и адрес остаются там).
  const vclaudeUsage = (refresh: boolean, signal: AbortSignal) => bb.sdk.plugins.callRpc({
    pluginId: 'thread-account-usage', method: 'vclaude', input: { refresh }, signal,
    outputSchema: z.object({ usage: z.unknown(), error: z.string().nullable() }),
  });
  const codexRateLimits = (hostId: string, signal: AbortSignal) => hostClient.call('codexRateLimits', {}, { hostId, signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]) });
  // 0.5.0: окна Antigravity (ступень Neon) — те же, что на карточке thread-account-usage (`agy usage`).
  const antigravityUsage = (hostId: string, signal: AbortSignal) => bb.sdk.plugins.callRpc({
    pluginId: 'thread-account-usage', method: 'antigravity', input: { hostId, refresh: false }, signal,
    outputSchema: z.object({ account: z.unknown(), error: z.string().nullable() }),
  });
  const registry = defaultRegistry({ usageLimits, vclaudeUsage, codexRateLimits, antigravityUsage, now: () => Date.now() });
  // Модуль мониторинга лимитов: по LimitsAdapter на провайдер; движок читает его через healthFromReading.
  const monitor = new LimitMonitor(provider => registry.get(provider)?.limits);
  const pollGate = new PollGate();
  /** Общий бюджет чтения приоритетных ступеней перед решением хода. */
  const FRESHEN_BUDGET_MS = 4_000;
  // Синхронизация файлов (Mutagen): исполнитель вызывает fileSync.prepareTurn / finishTurn вокруг хода.
  const fileSync = registerSyncServer(bb, () => loadConfig());
  // Исполнитель хода (путь B): RPC routeTurn/finishTurn для запускателя, паспорт треда, CLI.
  const executor = registerExecutor(bb, {
    providerId: PROVIDER_ID,
    loadConfig: async () => (await loadConfig()).config,
    configSeeded: async () => (await loadConfig()).seeded,
    onRetired: () => retire(),
    setup: input => setup(input),
    gc: options => fileSync.gc(options),
    blockModel: async (hostId, modelId, reason, kind = 'plan') => {
      modelBlocks = Object.fromEntries(Object.entries(modelBlocks).filter(([, b]) => b.until > Date.now()));
      modelBlocks[`${hostId}|${modelId}`] = { until: Date.now() + (kind === 'quota' ? 3_600_000 : 24 * 3_600_000), reason: reason.slice(0, 200), kind, at: Date.now() };
      await bb.storage.kv.set(MODEL_BLOCKS_KEY, modelBlocks);
    },
    saveConfig: async config => { await settings.experimental_set({ config: JSON.stringify(normalizeConfig(config), null, 2) }); },
    accounts: () => accounts,
    hosts: () => hosts.map(h => ({ hostId: h.hostId, name: h.name })),
    blockedModel: (hostId, modelId) => planBlocked(hostId, modelId),
    ensureDiscovered: () => discover(false),
    health: (config, threadId) => quotaLookupFor(config, threadId, (id, modelId) => {
      const step = config.steps.find(s => s.id === id);
      const blocked = step ? blockedModel(step.hostId, modelId) : null;
      if (blocked && blocked.kind !== 'quota') return { available: false, exhausted: false, unknown: false, resetsAt: null, reason: `недоступна на этой ступени: ${blocked.reason}` };
      const health = healthFromReading(step ? monitor.current(stageOf(step)) : undefined, modelId, { connected: step ? connected.has(step.hostId) : false, now: Date.now(), policies: config.policies });
      // 0.4.2: «лимит тарифа исчерпан» держится, пока кабинет не покажет остаток после блока.
      if (blocked?.kind === 'quota') {
        if (health.packageOkAt != null && blocked.at != null && health.packageOkAt > blocked.at) {
          delete modelBlocks[`${step!.hostId}|${modelId}`];
          void bb.storage.kv.set(MODEL_BLOCKS_KEY, modelBlocks).catch(() => undefined);
        } else return { available: true, exhausted: true, unknown: false, resetsAt: blocked.until, reason: `лимит модели на ступени исчерпан: ${blocked.reason}` };
      }
      // 0.3.5: неготовая ступень (check) недоступна с причиной — маршрут её пропускает.
      const mark = readinessMark(id);
      return withReadiness(health, mark && !mark.ready ? mark.reason ?? 'проверка не пройдена' : null);
    }),
    freshenLimits: async (config, candidates, force) => {
      const now = Date.now();
      const budget = Math.min(FRESHEN_BUDGET_MS, config.policies.preTurnBudgetMs);
      // 0.4.24: ступень, на которую тред должен вернуться, — надёжное чтение (свой срок, один повтор);
      // общий бюджет остальных ступеней и общие политики не меняются.
      const returns = Promise.all(candidates.filter(c => c.returnTo).map(async ({ stepId, modelId }) => {
        const step = config.steps.find(s => s.id === stepId);
        if (!step) return null;
        const reason = await readForReturn(monitor, stageOf(step), {
          modelId: modelId ?? null, connected: connected.has(step.hostId), now: () => Date.now(), policies: config.policies, force,
          gate: { allowed: () => pollGate.allowed(step, Date.now()), mark: () => pollGate.mark(step, Date.now()) },
        }).catch(error => `ошибка чтения: ${String(error).slice(0, 120)}`);
        return reason === null ? null : { stepId, reason };
      }));
      const jobs = candidates.filter(c => !c.returnTo).flatMap(({ stepId, unknown }) => {
        const step = config.steps.find(s => s.id === stepId);
        if (!step || !connected.has(step.hostId) || !pollGate.allowed(step, now)) return [];
        const stage = stageOf(step);
        if (!force && !unknown && !readingStale(monitor.current(stage), now, config.policies.positiveFreshSeconds)) return [];
        pollGate.mark(step, now);
        return [monitor.refresh(stage, budget)];
      });
      if (jobs.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled(jobs),
            new Promise<void>(resolve => { timer = setTimeout(resolve, budget); }),
          ]);
        } finally { clearTimeout(timer); }
      }
      const failed = (await returns).filter((x): x is { stepId: string; reason: string } => x !== null);
      return { failed };
    },
    refreshLimits: async (config, steps) => {
      // 0.6.27: «не на связи» по старому списку машин — не повод отклонять ход.
      await recheckOffline(steps.map(s => s.hostId)).catch(() => undefined);
      // Неготовые ступени перепроверяются в фоне не чаще раза в 10 минут: починили — ступень вернётся сама.
      const stale = steps.filter(s => {
        const mark = readiness[s.id];
        // 0.5.2: отметка ACP-ступени по старой проверке (как CLI) — перепроверка сразу.
        return mark && !mark.ready && (Date.now() - mark.at > 10 * 60_000 || readinessMark(s.id) === undefined);
      }).map(s => s.id);
      if (stale.length > 0) void checkSteps({ stepIds: stale }).catch(() => undefined);
      // 0.3.6: опрос квоты не держит ход. Есть показание — ход идёт по нему, опрос в фоне;
      // нет показания (первый ход ступени) — ждём не дольше preTurnBudgetMs.
      // 0.4.2: ступень с блоком «лимит» (402) и показанием кабинета старше 2 мин — свежее
      // показание ждём в пределах бюджета: пополненный пакет снимет блок уже в этом ходе.
      const quotaBlocked = (s: Step) => Object.entries(modelBlocks).some(([k, b]) => k.startsWith(`${s.hostId}|`) && b.kind === 'quota' && b.until > Date.now());
      const stalePackage = (s: Step) => { const r = monitor.current(stageOf(s)); return r?.kind !== 'sample' || r.receivedAt < Date.now() - 120_000; };
      // 0.4.9: и пакет, исчерпанный по старому показанию (его могли пополнить, пока ходов не было).
      const packageEmpty = (s: Step) => {
        const r = monitor.current(stageOf(s));
        return r?.kind === 'sample' && (r.admission?.state === 'rejected' || r.windows.some(w => w.remaining !== undefined && w.remaining.amount <= 0));
      };
      const now = Date.now();
      const first = steps.filter(s => pollGate.allowed(s, now) && (!monitor.current(stageOf(s)) || (s.quotaSource === 'vclaude' && (quotaBlocked(s) || packageEmpty(s)) && stalePackage(s))));
      // Кабинет vclaude перечитывается при выборе ступени или при фоновом опросе монитора.
      for (const s of steps) if (s.quotaSource !== 'vclaude' && monitor.current(stageOf(s)) && !first.includes(s) && pollGate.allowed(s, now)) { pollGate.mark(s, now); void monitor.refresh(stageOf(s), 20_000).catch(() => undefined); }
      for (const s of first) pollGate.mark(s, now);
      await Promise.all(first.map(s => monitor.refresh(stageOf(s), config.policies.preTurnBudgetMs).catch(() => undefined)));
    },
    // 0.3.7: по умолчанию — последние показания монитора, без опроса и обнаружения (ответ
    // за доли секунды). `--refresh` — свежий опрос каждой ступени параллельно, не дольше 10 с.
    limits: async (options = {}) => {
      const { config } = await loadConfig();
      const lines = await Promise.all(config.steps.filter(s => s.enabled).map(async step => {
        const reading = options.refresh ? await monitor.refresh(stageOf(step), 10_000).catch(() => monitor.current(stageOf(step))) : monitor.current(stageOf(step));
        const health = healthFromReading(reading, null, { connected: connected.has(step.hostId), now: Date.now(), policies: config.policies });
        return { step, health, text: describeReading(reading, health).text };
      }));
      return limitsReport(config, step => lines.find(l => l.step.id === step.id)!);
    },
    check: filter => checkSteps(filter),
    observeLimit: (_config, step, event) => monitor.observe(stageOf(step), event, Date.now()),
    sync: { copyThreadAttachments: fileSync.copyThreadAttachments, readStageImage: fileSync.readStageImage, attachmentPaths: fileSync.attachmentPaths, threadStoragePaths: fileSync.threadStoragePaths, homePaths: fileSync.homePaths, deliverServerAttachments: fileSync.deliverServerAttachments, worktreeOnAnchor: fileSync.worktreeOnAnchor, projectFolderOn: fileSync.projectFolderOn, refreshProjectNote: fileSync.refreshProjectNote, prepareTurn: (t, s, progress) => fileSync.prepareTurn(t, s, progress), finishTurn: (t, s) => fileSync.finishTurn(t, s), refreshReplica: (t, hostId) => fileSync.refreshReplica(t, hostId), writerOf: t => fileSync.writerOf(t), modeOf: (config, projectId) => syncModeOf(config, projectId),
      // 0.7.1: доставка навыков и инструкций на машину ступени — в 0.7.0 сюда не передавалась и не работала.
      skillHas: fileSync.skillHas, skillPut: fileSync.skillPut, skillAssemble: fileSync.skillAssemble, bundleFile: fileSync.bundleFile, instructionHashes: fileSync.instructionHashes,
      // 0.8.0: список источников каталога «Инструменты» (кэш 60 с) для заметки об убранных MCP на ступени.
      catalogSources: readCatalogSources,
      // Поля SyncPort необязательны ради тестов; здесь забытое поле — ошибка компиляции (folderOn пока не подключён).
    } satisfies { [K in Exclude<keyof SyncPort, 'folderOn'>]: SyncPort[K] },
  });
  // Схема каскада в метке ступени — тот же движок и состояние треда, что у исполнителя.
  timeline.provideScheme(threadId => executor.scheme(threadId));

  // Модели, недоступные на аккаунте машины (ответ CLI в ходе): `hostId|modelId` → до когда и почему.
  const MODEL_BLOCKS_KEY = 'model-blocks';
  let modelBlocks: Record<string, { until: number; reason: string; kind?: 'plan' | 'quota'; at?: number }> = {};
  void bb.storage.kv.get<typeof modelBlocks>(MODEL_BLOCKS_KEY).then(v => { if (v) modelBlocks = v; }).catch(() => undefined);
  const blockedModel = (hostId: string, modelId: string | null) => {
    const b = modelId ? modelBlocks[`${hostId}|${modelId}`] : undefined;
    return b && b.until > Date.now() ? b : null;
  };
  /** Модель недоступна на тарифе ступени (а не временно исчерпана). */
  const planBlocked = (hostId: string, modelId: string | null) => { const b = blockedModel(hostId, modelId); return b !== null && b.kind !== 'quota'; };

  let accounts: DiscoveredAccount[] = [];
  let hosts: CascadeState['hosts'] = [];
  let discoveredAt = 0;

  // 0.3.5: готовность ступеней (check) — в хранилище плагина, переживает перезагрузку.
  const READINESS_KEY = 'readiness';
  let readiness: Record<string, { ready: boolean; reason: string | null; at: number; v?: number }> = {};
  void bb.storage.kv.get<typeof readiness>(READINESS_KEY).then(v => { if (v && typeof v === 'object') readiness = { ...v, ...readiness }; }).catch(() => undefined);
  // 0.5.2: до 0.5.2 ACP-ступень проверялась как CLI по имени провайдера и всегда была «не готова».
  // Такие отметки (без v) не действуют: ступень идёт в ход, фоновая проверка пересчитает её сразу.
  const READINESS_VERSION = 2;
  const readinessMark = (stepId: string) => {
    const mark = readiness[stepId];
    return mark && stepId.includes(':acp-') && mark.v !== READINESS_VERSION ? undefined : mark;
  };

  /** 0.5.2: штатный каталог ACP-провайдера на машине (агент из customAgents) — для check. */
  async function acpCatalog(hostId: string, providerId: string, refresh: boolean): Promise<{ models: ReturnType<typeof catalogFromModels>['models']; error: string | null }> {
    try {
      const raw = await bb.sdk.providers.models({ hostId, providerId, preferCached: !refresh, signal: AbortSignal.timeout(30_000) });
      const catalog = catalogFromModels(Array.isArray(raw) ? { models: raw } : raw);
      return { models: catalog.models, error: catalog.error };
    } catch (error) {
      return { models: [], error: (error instanceof Error ? error.message : String(error)).slice(0, 200) };
    }
  }

  /** Аккаунты Thread Account Usage для сверки (её кэш, без обновления). Не установлен — null. */
  async function tauAccounts(): Promise<unknown[] | null> {
    return bb.sdk.plugins.callRpc({
      pluginId: 'thread-account-usage', method: 'accounts', input: { refresh: false }, signal: AbortSignal.timeout(15_000),
      outputSchema: z.object({ accounts: z.array(z.unknown()) }),
    }).then(r => r.accounts).catch(() => null);
  }

  /** Проверка готовности ступеней: пробы машин, обнаружение, мастер, лимиты, сверка с TAU. */
  async function checkSteps(filter: { stepIds?: string[]; hostIds?: string[] }): Promise<StepCheck[]> {
    if (accounts.length === 0) await discover(false).catch(() => undefined); else void discover(false).catch(() => undefined);
    const { config } = await loadConfig();
    const steps = config.steps.filter(s => (!filter.stepIds || filter.stepIds.includes(s.id)) && (!filter.hostIds || filter.hostIds.includes(s.hostId)));
    const hostIds = [...new Set(steps.map(s => s.hostId))];
    const probes = new Map(await Promise.all(hostIds.map(async id => {
      const m = config.machines.find(x => x.hostId === id);
      return [id, connected.has(id) && m ? await probe(id, m.sharedPath).catch(() => null) : null] as const;
    })));
    const wizard = new Map((await wizardStates(config)).map(w => [w.hostId, w]));
    const tau = await tauAccounts();
    const threshold = 100 - config.policies.minRemainingPercent;
    const checks = await Promise.all(steps.map(async step => {
      const stage = stageOf(step);
      const reading = await monitor.refresh(stage, 10_000).catch(() => monitor.current(stage));
      const health = healthFromReading(reading, null, { connected: connected.has(step.hostId), now: Date.now(), policies: config.policies });
      const percents = reading?.kind === 'sample' ? reading.windows.map(w => w.usedPercent).filter((x): x is number => x !== null) : [];
      const steps = wizard.get(step.hostId)?.steps as Record<string, { status: string; message?: string | null }> | undefined;
      const acp = isAcpStep(step) && connected.has(step.hostId) ? await acpCatalog(step.hostId, step.providerId, true) : null;
      return checkStep(config, step, {
        acp,
        connected: connected.has(step.hostId), probe: probes.get(step.hostId) ?? null,
        account: accounts.find(a => a.hostId === step.hostId && a.providerId === step.providerId), health,
        tau: tau ? tauStateOf(tau, step, threshold) : null, usedPercent: percents.length ? Math.max(...percents) : null,
        wizard: { folder: steps?.folder, mutagen: steps?.mutagen, ssh: steps?.ssh },
        anchor: config.machines.find(m => m.hostId === step.hostId)?.anchor === true,
      });
    }));
    const at = Date.now();
    for (const c of checks) readiness[c.stepId] = { ready: c.ready, reason: c.reason, at, v: READINESS_VERSION };
    await bb.storage.kv.set(READINESS_KEY, readiness).catch(() => undefined);
    return checks;
  }

  // 0.3.7: последняя рабочая конфигурация — в хранилище плагина. Настройки пусты или битые
  // (переустановка: remove → install → config set) — ход идёт по ней, а не по умолчанию.
  const LAST_CONFIG_KEY = 'config:last';
  let lastSavedRaw: string | null = null;
  async function loadConfig(readMachines = true): Promise<{ config: CascadeConfig; seeded: boolean; restored?: boolean }> {
    const raw = (await settings.get()).config.trim();
    if (raw) {
      try {
        const config = normalizeConfig(JSON.parse(raw));
        if (raw !== lastSavedRaw) { lastSavedRaw = raw; void bb.storage.kv.set(LAST_CONFIG_KEY, raw).catch(() => undefined); }
        return { config, seeded: false };
      } catch { /* битый JSON — сохранённая копия или умолчание и issue */ }
    }
    const last = await bb.storage.kv.get<string>(LAST_CONFIG_KEY).catch(() => undefined);
    if (typeof last === 'string' && last.trim()) {
      try { return { config: normalizeConfig(JSON.parse(last)), seeded: false, restored: true }; } catch { /* копия битая — умолчание */ }
    }
    // Пустые настройки: каскад по умолчанию строится по машинам BB. До первого
    // обнаружения берём лёгкий список машин (без проб), иначе каскад без машин
    // не даёт ни ступеней, ни каталога моделей.
    if (readMachines && hosts.length === 0) await quickHosts().catch(() => undefined);
    return { config: seedConfig(hosts.map(h => ({ id: h.hostId, name: h.name, platform: h.platform })), accounts), seeded: true };
  }

  /** Машины BB одним вызовом, без проб и лимитов: имя и платформа по имени. */
  async function quickHosts(): Promise<void> {
    const list = await bb.sdk.hosts.list({ signal: AbortSignal.timeout(10_000) });
    if (hosts.length > 0) return; // обнаружение успело раньше
    hosts = list.filter(h => h.lifecycle.phase === 'active').map(h => ({
      hostId: h.id, name: h.name, connected: h.status === 'connected',
      platform: (/\bmac/i.test(h.name) ? 'macos' : /\bwin/i.test(h.name) ? 'windows' : 'linux') as Platform,
    }));
  }

  async function probe(hostId: string, sharedPath: string): Promise<ProbeResult> {
    return hostClient.call('probe', { sharedPath }, { hostId, signal: AbortSignal.timeout(15_000) });
  }

  // Обнаружение: один проход по машинам, на машину — usageLimits, providerCliStatus, probe и models по адаптерам.
  // Одно обнаружение за раз: параллельные ходы и экран ждут общий проход.
  let discovering: Promise<void> | null = null;
  function discover(refresh: boolean): Promise<void> {
    if (!alive) return Promise.resolve();
    // 0.6.23: каталог моделей не получен — перечитать не раньше чем через 30 с, без кэша BB.
    const retryCatalog = !refresh && catalogMissing(accounts) && Date.now() - discoveredAt >= 30_000;
    if (!refresh && !retryCatalog && Date.now() - discoveredAt < 120_000 && hosts.length > 0) return Promise.resolve();
    if (discovering) return discovering;
    discovering = discoverOnce(refresh || retryCatalog).finally(() => { discovering = null; });
    return discovering;
  }
  /**
   * 0.6.27: список машин живёт до 2 минут. После перезапуска BB он снимается раньше, чем машины
   * подключатся, и ходы получали «Машина ступени не на связи» при живой машине (22.12.2026). Перед
   * решением хода отключённые по списку машины сверяются с BB (не чаще раза в 3 с); подключилась —
   * обнаружение повторяется, ход ждёт его не дольше 15 с.
   */
  const RECHECK_MS = 3_000;
  let recheckedAt = 0;
  let rechecking: Promise<void> | null = null;
  function recheckOffline(hostIds: readonly string[]): Promise<void> {
    if (!alive || hostIds.every(id => connected.has(id))) return Promise.resolve();
    if (rechecking) return rechecking;
    if (Date.now() - recheckedAt < RECHECK_MS) return Promise.resolve();
    recheckedAt = Date.now();
    rechecking = (async () => {
      const list = await bb.sdk.hosts.list({ signal: AbortSignal.timeout(5_000) });
      const back = list.filter(h => h.status === 'connected' && !connected.has(h.id)).map(h => h.id);
      if (back.length === 0) return;
      for (const id of back) connected.add(id);
      hosts = hosts.map(h => back.includes(h.hostId) ? { ...h, connected: true } : h);
      // Идущее обнаружение могло начаться до подключения — дожидаемся его и читаем заново.
      const again = (async () => {
        await discovering?.catch(() => undefined);
        discoveredAt = 0;
        await discover(false);
      })().catch(() => undefined);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([again, new Promise<void>(resolve => { timer = setTimeout(resolve, 15_000); })]).finally(() => clearTimeout(timer));
    })().finally(() => { rechecking = null; });
    return rechecking;
  }
  async function discoverOnce(refresh: boolean): Promise<void> {
    const list = await bb.sdk.hosts.list({ signal: AbortSignal.timeout(10_000) });
    connected.clear();
    for (const h of list) if (h.status === 'connected') connected.add(h.id);
    const now = new Date().toISOString();
    const perHost = await Promise.all(list.filter(h => h.lifecycle.phase === 'active').map(async h => {
      const live = h.status === 'connected';
      const [facts, cli, usage] = live ? await Promise.all([
        probe(h.id, '/opt/bbfs').catch(() => null),
        bb.sdk.hosts.providerCliStatus({ hostId: h.id, signal: AbortSignal.timeout(15_000) }).catch(() => null),
        usageLimits(h.id, AbortSignal.timeout(20_000)).catch(() => ({} as Record<string, unknown>)),
      ]) : [null, null, {} as Record<string, unknown>];
      const at = Date.now();
      // 0.3.5: квота ступеней по подписке (Codex, Claude) известна до первого хода —
      // ответ usageLimits обнаружения уходит в монитор лимитов (шлюзы читаются своим источником).
      if (live) {
        const config = await loadConfig().then(r => r.config).catch(() => null);
        for (const step of config?.steps ?? []) {
          // Без квоты в ответе (403 у Codex) — не кладём «неизвестно»: ступень опросится в фоне своим адаптером.
          if (step.hostId !== h.id || step.authority !== 'subscription' || (usage[step.providerId] as { status?: unknown } | undefined)?.status !== 'ok') continue;
          const stage = stageOf(step);
          monitor.ingest(stage, readingFromUsageLimits(usage[step.providerId], stage, at, true), at);
        }
      }
      // 0.5.0: ступень Neon (ACP) не входит в «найденные аккаунты» — её предлагает offerNeon
      // (запуск из customAgents provider-acp). «Любой Neon»: машина с Neon — та, где штатный
      // каталог ACP-агента отдаёт модели Neon (кэш, как у остальных провайдеров; ошибка — нет Neon).
      const neon = live ? neonWorks(await bb.sdk.providers.models({ hostId: h.id, providerId: NEON_PROVIDER_ID, preferCached: !refresh, signal: AbortSignal.timeout(20_000) }).catch(() => null)) : false;
      const found = live ? await Promise.all(registry.list().filter(adapter => adapter.id !== NEON_PROVIDER_ID).map(async adapter => toDiscoveredAccount({
        hostId: h.id, providerId: adapter.id, cliStatus: cli, now, usage: usage[adapter.id],
        models: await bb.sdk.providers.models({ hostId: h.id, providerId: adapter.id, preferCached: !refresh, signal: AbortSignal.timeout(20_000) }).catch(() => null),
        reading: readingFromUsageLimits(usage[adapter.id], { hostId: h.id, provider: adapter.id, profileRef: 'default', authority: 'subscription', bindingEpoch: 'discovery' }, at, true),
      }))) : [];
      return { host: { hostId: h.id, name: h.name, connected: live, platform: (facts?.platform ?? 'unknown') as Platform }, found, neon };
    }));
    // 0.3.8: ступени без показания (шлюз vclaude после переустановки, новые ступени) — опрос
    // в фоне сразу после обнаружения: `limits` и первый ход видят квоту, а не «неизвестно».
    void loadConfig().then(({ config }) => {
      for (const step of config.steps) if (step.enabled && !monitor.current(stageOf(step))) void monitor.refresh(stageOf(step), 20_000).catch(() => undefined);
    }).catch(() => undefined);
    hosts = perHost.map(p => p.host);
    accounts = perHost.flatMap(p => p.found);
    discoveredAt = Date.now();
    void offerNeon(perHost.filter(p => p.neon).map(p => p.host.hostId)).catch(error => bb.log.warn(`ступень Neon: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * 0.5.0: ступень Neon — один раз на каждую машину, где работает агент Neon («любой Neon»),
   * запуск агента из customAgents provider-acp как есть (команда и аргументы, без env); при
   * каждом обнаружении запуск обновляется. Пустые или восстановленные настройки не трогаются.
   */
  async function offerNeon(neonHosts: string[]): Promise<void> {
    const acp = await bb.sdk.plugins.getSettings({ pluginId: 'provider-acp' }).catch(() => null);
    const { config, seeded, restored } = await loadConfig(false);
    if (seeded || restored) return;
    const next = offerNeonStep(config, neonLaunchFrom(acp), neonHosts);
    if (next !== config) await save(next);
  }

  // BB 0.50.1: заменить каталог через handle нельзя, а повторная регистрация
  // живого id отклоняется. Для нового набора id заменяем без await между вызовами.
  let registration: { dispose(): void } | null = null;
  let advertised: ProviderCatalog | null = null;
  let catalogWrites = Promise.resolve();
  let savedCatalog: string | null = null;
  function buildCatalog(config: CascadeConfig): ProviderCatalog {
    const models = providerModels(config, accounts, planBlocked, advertised?.models);
    return { models, selectedOnly: selectedOnlyModels(config, models) };
  }
  function catalogIds(catalog: ProviderCatalog): string {
    return JSON.stringify([catalog.models.map(m => m.id).sort(), catalog.selectedOnly.map(m => m.id).sort()]);
  }
  // 0.6.29: мост узнаёт, что его машины нет в списке каскада, и BB убирает каскад из выбора на ней.
  bb.providers.experimental_contributeEnv(PROVIDER_ID, async ({ hostId, threadId }) => {
    if (threadId !== null) return [];
    const { config, seeded } = await loadConfig();
    return !seeded && foreignMachineRefusal(config, hostId)
      ? [{ name: FOREIGN_MACHINE_ENV, value: '1', reason: 'Машины нет в списке каскада — каскад на ней не предлагается' }] : [];
  });

  function registerCatalog({ models, selectedOnly }: ProviderCatalog) {
    const bridgeModels = (values: typeof models) => values.map(m => ({ ...m, reasoningDiscovery: 'known' }));
    return bb.providers.register({
      id: PROVIDER_ID,
      displayName: 'Каскад подписок',
      icon: './assets/icon.svg',
      strings: {
        signInHint: 'Каскад использует CLI, залогиненные на машинах. Войдите в Claude Code или Codex на нужной машине.',
        expiredHint: 'Вход в CLI одной из машин истёк. Войдите заново на этой машине.',
        installUrl: 'https://getbb.app',
      },
      // Возможности — как у штатного Claude Code (ход исполняет его импортированный мост).
      capabilities: {
        supportsServiceTier: false, supportsNativeUserQuestion: true, fork: 'none', supportsManualCompaction: true,
        supportsThreadArchive: false, supportsThreadRename: false, permissionModes: ['accept-edits', 'auto', 'full'], reasoningLevels: ['low', 'medium', 'high'],
      },
      reasoningLevels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }],
      composerActions: ['plan'],
      env: { passthrough: ['CLAUDE_CODE_OAUTH_TOKEN'] },
      extensionKinds: timelineExtensionKinds,
      experimental_visibility: 'installed',
      maintenance: { health: true, usage: false, installation: false },
      models: { scope: 'host', fallback: models.slice(0, PROVIDER_MODELS_MAX).map(m => ({ id: m.id, displayName: m.displayName, description: m.description, supportedReasoningEfforts: m.supportedReasoningEfforts, defaultReasoningEffort: m.defaultReasoningEffort, isDefault: m.isDefault })) },
      experimental_bridgeOptions: { catalog: bridgeModels(models), selectedOnlyModels: bridgeModels(selectedOnly) },
      deriveProviderOptions: ctx => executor.deriveProviderOptions(ctx) as never,
    });
  }

  function syncProvider(catalog: ProviderCatalog): void {
    if (!alive) return;
    if (!advertised || catalogIds(advertised) !== catalogIds(catalog)) {
      const previous = advertised;
      registration?.dispose();
      registration = null;
      advertised = null;
      try {
        registration = registerCatalog(catalog);
        advertised = catalog;
      } catch (error) {
        if (previous) {
          try { registration = registerCatalog(previous); advertised = previous; }
          catch (restoreError) { bb.log.warn(`восстановление каталога каскада: ${String(restoreError)}`); }
        }
        throw error;
      }
    }
    // Свежие подписи пригодятся при следующем запуске, даже если id те же.
    const snapshot = JSON.stringify(catalog);
    if (snapshot !== savedCatalog) {
      savedCatalog = snapshot;
      catalogWrites = catalogWrites.then(() => bb.storage.kv.set(CATALOG_KEY, catalog)).catch(error => {
        if (savedCatalog === snapshot) savedCatalog = null;
        if (alive) bb.log.warn(`сохранение каталога каскада: ${String(error)}`);
      });
    }
  }

  function refreshCatalog(config: CascadeConfig): void { syncProvider(buildCatalog(config)); }

  async function state(refresh: boolean): Promise<CascadeState> {
    await discover(refresh).catch(error => bb.log.warn(`обнаружение: ${error instanceof Error ? error.message : String(error)}`));
    const { config, seeded, restored } = await loadConfig();
    const raw = (await settings.get()).config.trim();
    const issues: string[] = [];
    if (restored) issues.push('Настройки каскада пусты или не читаются — работает последняя сохранённая копия. Сохраните настройки, чтобы закрепить их.');
    if (seeded && raw) issues.push('Сохранённая конфигурация не читается — показан каскад по умолчанию. Сохраните заново.');
    else if (seeded) issues.push('Показан каскад по умолчанию; он ещё не сохранён.');
    const cells: CascadeState['cells'] = {};
    for (const row of config.models) {
      cells[row.key] = Object.fromEntries(config.machines.map(m => {
        const cell = resolveCell(row, m.hostId, accounts.find(a => a.hostId === m.hostId && a.providerId === row.providerId));
        const found = blockedModel(m.hostId, cell.modelId);
        // Лимит модели (402 «лимит исчерпан») — временное, в таблице только тариф (0.4.2).
        const blocked = found?.kind === 'quota' ? null : found;
        return [m.hostId, blocked ? { ...cell, status: 'blocked' as const, reason: `${blocked.reason} (до ${new Date(blocked.until).toISOString().slice(0, 16).replace('T', ' ')} UTC)` } : cell];
      }));
    }
    for (const step of config.steps) {
      const account = accounts.find(a => a.hostId === step.hostId && a.providerId === step.providerId);
      if (account && !account.loggedIn) issues.push(`${label(config, step.hostId)} · ${step.providerId}: CLI не залогинен — ступень будет пропускаться.`);
    }
    try { refreshCatalog(config); } catch (error) { issues.push(`Каталог провайдера: ${String(error)}`); }
    issues.push(...executor.issues());
    const projects = (await bb.sdk.projects.list().catch(() => [])).map(p => ({ id: p.id, name: p.name }));
    const stepLimits: CascadeState['stepLimits'] = {};
    await Promise.all(config.steps.map(async step => {
      const stage = stageOf(step);
      const reading = refresh || !monitor.current(stage) ? await monitor.refresh(stage, config.policies.preTurnBudgetMs) : monitor.current(stage);
      const health = healthFromReading(reading, null, { connected: connected.has(step.hostId), now: Date.now(), policies: config.policies });
      stepLimits[step.id] = { ...describeReading(reading, health), resetsAt: health.resetsAt };
    }));
    return { config, hosts, accounts, cells, wizard: await wizardStates(config), stepLimits, projects, issues, readiness };
  }

  async function save(config: CascadeConfig): Promise<CascadeState> {
    const normalized = normalizeConfig(config);
    // Машина выключена — ключ каскада снимается с опоры (в фоне, без ошибок наружу).
    const before = (await loadConfig().catch(() => null))?.config;
    const anchor = normalized.machines.find(m => m.anchor) ?? null;
    for (const m of normalized.machines) {
      const was = before?.machines.find(x => x.hostId === m.hostId);
      if (was?.enabled && !m.enabled && !m.anchor) void revokeSsh(m, { exec, anchor }).then(n => bb.log.info(`машина ${m.label} выключена: ${n.join('; ')}`)).catch(() => undefined);
    }
    await settings.experimental_set({ config: JSON.stringify(normalized, null, 2) });
    // 0.3.5: новая ступень — проверка готовности (в фоне; «не готова» видно в настройках и схеме).
    const added = normalized.steps.filter(s => !before?.steps.some(x => x.id === s.id)).map(s => s.id);
    if (added.length > 0) await checkSteps({ stepIds: added }).catch(error => bb.log.warn(`проверка новых ступеней: ${String(error)}`));
    return state(false);
  }

  async function adopt(): Promise<CascadeState> {
    await discover(true);
    let { config } = await loadConfig();
    const machines: Machine[] = [...config.machines];
    for (const h of hosts) {
      if (machines.some(m => m.hostId === h.hostId)) continue;
      // Новые машины добавляются выключенными: включает владелец.
      machines.push({ hostId: h.hostId, label: h.name, enabled: false, platform: h.platform, anchor: false, anchorSsh: null, sshAddress: null, ...sharedPathFor(h.platform) });
    }
    const steps = [...config.steps];
    for (const a of accounts.filter(a => a.installed)) {
      const id = stepId(a.hostId, a.providerId, null);
      if (steps.some(s => s.id === id)) continue;
      // Новая ступень — в конец каскада и с подтверждением: профили с общим
      // порядком подхватят её последней, переход на неё спросит владельца.
      // CLI залогинен, а квота подписки недоступна (auth) — похоже на API-шлюз; владелец уточнит.
      const gateway = a.providerId === 'claude-code' && a.loggedIn && a.limitsStatus === 'auth';
      steps.push(stepSchema.parse({ id, hostId: a.hostId, providerId: a.providerId, label: a.plan ?? (gateway ? 'шлюз' : ''), confirm: true, authority: gateway ? 'gateway' : 'subscription' }));
    }
    config = { ...config, machines, steps };
    config = { ...config, models: [...config.models, ...suggestRows(config, accounts)] };
    return save(applyAutoMatches(config, accounts));
  }

  // ---- Мастер «Настроить» ----
  const wizardKey = (hostId: string) => `wizard:${hostId}`;
  async function wizardStates(config: CascadeConfig): Promise<WizardMachineState[]> {
    const out: WizardMachineState[] = [];
    for (const m of config.machines) {
      const saved = await bb.storage.kv.get<WizardMachineState>(wizardKey(m.hostId)).catch(() => undefined);
      if (saved) out.push(saved);
    }
    return out;
  }

  /** Команда на машине через штатный терминал BB; ждём выхода процесса. */
  async function exec(machine: Machine, platform: Platform, command: string, timeoutMs: number): Promise<ExecResult> {
    const argv = platform === 'windows' ? ['powershell', '-NoProfile', '-NonInteractive', '-Command', command] : ['/bin/sh', '-lc', command];
    const terminal = await bb.sdk.terminals.create({ cols: 120, rows: 30, title: 'Каскад: мастер', scope: { kind: 'host_path', hostId: machine.hostId, cwd: null }, start: { mode: 'argv', argv } });
    const deadline = Date.now() + timeoutMs;
    let output = '';
    let since: number | undefined;
    try {
      while (Date.now() < deadline) {
        const page = await bb.sdk.terminals.output({ terminalId: terminal.id, ...(since === undefined ? {} : { sinceSeq: since }), signal: AbortSignal.timeout(10_000) });
        for (const chunk of page.chunks) output += Buffer.from(chunk.dataBase64, 'base64').toString('utf8');
        since = page.nextSeq;
        if (page.status === 'exited' || page.status === 'disconnected') return { exitCode: page.exitCode, output: output.slice(-4000) };
        await new Promise(r => setTimeout(r, 1_000));
      }
      return { exitCode: null, output: `${output.slice(-3000)}\nПревышено время ожидания` };
    } finally {
      await bb.sdk.terminals.close({ terminalId: terminal.id, mode: 'force' }).catch(() => undefined);
    }
  }

  const wizardDeps: WizardDeps = {
    probe: machine => probe(machine.hostId, machine.sharedPath),
    exec,
    async writeProbe(machine) {
      const path = `${machine.sharedPath.replace(/[\\/]+$/, '')}/.bb-cascade-probe`;
      await bb.sdk.files.write({ hostId: machine.hostId, path, content: 'ok' } as Parameters<typeof bb.sdk.files.write>[0]);
      await bb.sdk.files.remove({ hostId: machine.hostId, path });
      return true;
    },
    save: s => bb.storage.kv.set(wizardKey(s.hostId), s),
    now: () => new Date().toISOString(),
    async setAnchorSsh(hostId, target) {
      const { config } = await loadConfig();
      await save({ ...config, machines: config.machines.map(m => (m.hostId === hostId ? { ...m, anchorSsh: target } : m)) });
    },
  };

  /**
   * Мастер целиком на сервере: состояние шагов в bb.storage.kv, повтор продолжает
   * с места остановки; экран, CLI и ленивая настройка хода вызывают одно и то же.
   */
  async function setup(input: { hostIds?: string[]; dryRun?: boolean; recheck?: boolean; reset?: boolean; allowSsh?: string[] }): Promise<{ wizard: WizardMachineState[]; notes: string[] }> {
    const { config } = await loadConfig();
    const anchor = config.machines.find(m => m.anchor) ?? null;
    const machines = config.machines.filter(m => !input.hostIds || input.hostIds.includes(m.hostId));
    const notes: string[] = [];
    if (input.reset && !input.dryRun) {
      // «Настроить с нуля»: сессии Mutagen каскада, выданные ключи и шаги; файлы проектов и общий путь не трогаем.
      for (const m of machines) {
        if (!m.anchor) {
          const r = await exec(m, m.platform, `${MUTAGEN_FIND}; [ -n "$m" ] && "$m" sync terminate --label-selector ${MUTAGEN_LABEL}=1 || true`, 120_000).catch(() => null);
          notes.push(r?.exitCode === 0 ? `${m.label}: сессии Mutagen каскада сняты` : `${m.label}: сессии не сняты (${(r?.output ?? 'нет связи').slice(-120)})`);
          notes.push(...await revokeSsh(m, { exec, anchor }));
        }
        await bb.storage.kv.delete(wizardKey(m.hostId));
      }
      if (machines.some(m => !m.anchor && m.anchorSsh?.startsWith('bb-'))) {
        await save({ ...config, machines: config.machines.map(m => (machines.includes(m) && m.anchorSsh?.startsWith('bb-') ? { ...m, anchorSsh: null } : m)) });
      }
    }
    const states = new Map((await wizardStates((await loadConfig()).config)).map(st => [st.hostId, st]));
    const wizard = await runWizard(machines, states, { ...wizardDeps, anchor }, { dryRun: input.dryRun ?? false, recheck: input.recheck ?? false, allowSsh: new Set(input.allowSsh ?? []) });
    // 0.3.5: после мастера — готовность ступеней этих машин (тот же отчёт, что `check`).
    if (!input.dryRun) {
      const checks = await checkSteps({ hostIds: machines.map(m => m.hostId) }).catch(() => []);
      for (const c of checks) notes.push(`${c.ready ? '✓' : '✗'} ${c.title}: ${c.ready ? 'готова' : `не готова — ${c.reason}`}`);
    }
    return { wizard, notes };
  }

  let wizardRunning: Promise<WizardMachineState[]> | null = null;
  bb.rpc.register(rpcContract, {
    state: ({ refresh }) => state(refresh),
    saveConfig: ({ config }) => save(config),
    adoptDiscovered: () => adopt(),
    wizardPlan: async ({ hostId }) => {
      const { config } = await loadConfig();
      const machine = config.machines.find(m => m.hostId === hostId);
      if (!machine) return { steps: [] };
      const facts = await probe(hostId, machine.sharedPath).catch(() => null);
      return { steps: wizardPlan(machine, { platform: facts?.platform ?? machine.platform, isRoot: facts?.isRoot ?? false }) };
    },
    wizardRun: async ({ hostIds, dryRun, recheck, reset, allowSsh }) => {
      if (wizardRunning) return { wizard: await wizardRunning };  // повторный клик не запускает второй проход
      wizardRunning = setup({ hostIds, dryRun, recheck, reset, allowSsh }).then(r => r.wizard);
      try { return { wizard: await wizardRunning }; } finally { wizardRunning = null; }
    },
  }, { experimental_discoverable: true, experimental_description: 'Каскад подписок: состояние и настройки экрана, мастер «Настроить» (wizardPlan, wizardRun: recheck — перепроверить, reset — с нуля, allowSsh — разрешить вход на опору по ключу).' });

  // Хранилище локальное. Регистрация входит в транзакцию загрузки плагина и
  // происходит до обнаружения машин. На чистой установке хватает настроек.
  const cached = catalogSchema.safeParse(await bb.storage.kv.get(CATALOG_KEY).catch(() => undefined));
  syncProvider(cached.success ? cached.data : buildCatalog((await loadConfig(false)).config));
  void discover(false).then(() => loadConfig()).then(({ config }) => refreshCatalog(config))
    .catch(error => bb.log.warn(`обнаружение при запуске: ${String(error)}`));
  settings.onChange(() => {
    void loadConfig().then(({ config }) => refreshCatalog(config)).catch(error => bb.log.warn(`каталог каскада: ${String(error)}`));
    void executor.refreshTestFlags();
  });
}

function label(config: CascadeConfig, hostId: string): string {
  return config.machines.find(m => m.hostId === hostId)?.label ?? hostId;
}
