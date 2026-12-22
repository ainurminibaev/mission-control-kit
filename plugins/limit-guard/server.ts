import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { PluginCliError, cliCommand, defineCli } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { hostContract, rpcContract, type PriorityView, type SnapshotResult } from './contract.ts';
import {
  agentRules, assess, blockingReset, classifyWindow, clock, DEFAULT_THRESHOLDS, etaMinutes, normalizeThresholds, notification, render, resumeText, resumeWindow,
  setTimeZone, shouldNotify, stuckText, thresholdMessage,
  type Assessment, type Mode, type QuotaWindow, type RetryState, type StuckThread, type Thresholds,
} from './logic.ts';
import { snapshotMessage, snapshotRef } from './snapshot-logic.ts';
import { staleNoteDecision } from './note-dispatch.ts';
import { CASCADE_PLUGIN_ID, CASCADE_STATUS_METHOD, isCascadeProvider, passportCache } from './cascade-passport.ts';
import { readUsage, SHARED_USAGE_METHOD, SHARED_USAGE_PLUGIN } from './shared-usage.ts';
import { forCascade, runtimeOf, type Runtime } from './cascade-logic.ts';
import { accountPlan, claudeProfilePlan, DEFAULT_ACCOUNT_RULES, parseAccountRules, policiesForAccount, ruleFor, thresholdsFor, type AccountInfo, type AccountRule } from './account-logic.ts';
import {
  decideHold, DEFAULT_POLICIES, holdReason, mergePolicies, MODE_LABEL, nextCheckAt, normalizePolicy, parseMode, parsePolicySpec, POLICY_LABEL, priorityStatus,
  type CustomPolicies, type HoldDecision, type PolicyKey, type Policies, type PriorityMode,
} from './priority-logic.ts';

const SUPPORTED = new Set(['claude-code', 'codex']);
const CACHE_MS = 60_000;
const RANK: Record<Mode, number> = { unknown: -1, normal: 0, economy: 1, finish: 2 };

const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

interface HostUsage { at: number; fetchedAt: string | null; raw: Record<string, unknown> }
type ThreadRow = { id: string; status: string; providerId: string; projectId: string | null; title: string | null; titleFallback?: string | null;
  environmentId: string | null; environmentHostId: string | null; environmentPath: string | null; environmentIsWorktree?: boolean | null;
  environmentBranchName?: string | null; originPluginId?: string | null; archivedAt?: number | null };
interface SnapshotRecord {
  environmentId: string; hostId: string; path: string; ref: string; at: number; reason: string; threadIds: string[];
  result: SnapshotResult;
}

export interface Status {
  threadId: string; providerId: string; model: string | null; hostId: string | null; hostName: string | null;
  fetchedAt: string | null; thresholds: Thresholds; assessment: Assessment;
  /** The account the numbers belong to, and the per-account rule that applies to it. */
  account?: { plan: string | null; rule: AccountRule | null } | null;
}

export default function plugin(bb: BbPluginApi) {
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const settings = bb.settings.define({
    shortEconomy: { type: 'number', label: '5-часовое окно: экономный режим с, %', default: DEFAULT_THRESHOLDS.short.economy },
    shortFinish: { type: 'number', label: '5-часовое окно: финиш с, %', default: DEFAULT_THRESHOLDS.short.finish },
    longEconomy: { type: 'number', label: 'Недельное окно и окно модели: экономный с, %', default: DEFAULT_THRESHOLDS.long.economy },
    longFinish: { type: 'number', label: 'Недельное окно и окно модели: финиш с, %', default: DEFAULT_THRESHOLDS.long.finish },
    etaEconomy: { type: 'number', label: 'Экономный, если до упора меньше, мин', default: DEFAULT_THRESHOLDS.etaEconomyMinutes,
      description: 'По темпу расхода 5-часового окна за последние полчаса (соседние треды тоже его тратят).' },
    etaFinish: { type: 'number', label: 'Финиш, если до упора меньше, мин', default: DEFAULT_THRESHOLDS.etaFinishMinutes },
    steer: { type: 'boolean', label: 'Сообщать агенту в идущий ход, когда режим ухудшился', default: true },
    snapshots: {
      type: 'select', label: 'Снимки незаконченной работы', options: ['local', 'push-private', 'off'], default: 'local',
      experimental_optionLabels: {
        'push-private': 'Сохранять и отправлять в приватный репозиторий (если нет похожих на секреты файлов)',
        local: 'Только на машине треда', off: 'Выключено',
      },
      description: 'Снимок — коммит состояния папки под refs/wip/bb/<окружение>; файлы, ветка и индекс не меняются. Папка с файлом .bb/hands-off не трогается.',
    },
    onLimit: {
      type: 'select', label: 'Когда тред упёрся в лимит', options: ['suggest', 'off'], default: 'suggest',
      experimental_optionLabels: { suggest: 'Уведомить и предложить другой сервис или модель', off: 'Ничего не делать' },
      description: 'Передачу плагин только предлагает; сам тред не переносит.',
    },
    notifyAfterMinutes: {
      type: 'number', label: 'Уведомлять, если ждать дольше, мин', default: 60,
      description: 'Короткую паузу BB переждёт сам (provider-retry). Если автоповтора нет, уведомление приходит всегда.',
    },
    accountRules: {
      type: 'string', label: 'Пороги по аккаунтам', default: DEFAULT_ACCOUNT_RULES,
      description: 'Работа идёт до N% окна на аккаунтах с этим тарифом или адресом: «<тариф или часть адреса>: <5 часов>/<неделя>», несколько — через «;». '
        + 'По умолчанию «$200: 80/85» — подписки за $200 (Claude Max 20x, ChatGPT Pro) работают до 80% 5-часового и 85% недельного окна: '
        + 'экономный режим и темп не раньше этого, неприоритетные треды не ждут ниже этого. Пусто — одни пороги для всех.',
    },
    timeZone: { type: 'string', label: 'Часовой пояс для времени в уведомлениях', default: '', description: 'Например Europe/Moscow. Пусто — пояс сервера BB.' },
    priShortOn: { type: 'boolean', label: 'Неприоритетные треды: учитывать 5-часовое окно', default: true },
    priShortLow: { type: 'number', label: '5-часовое окно: порог сразу после сброса, %', default: 40 },
    priShortHigh: { type: 'number', label: '5-часовое окно: порог перед сбросом, %', default: 90 },
    priShortNear: { type: 'number', label: '5-часовое окно: «перед сбросом» — за сколько минут', default: 30 },
    priLongOn: { type: 'boolean', label: 'Неприоритетные треды: учитывать недельное окно', default: true },
    priLongLow: { type: 'number', label: 'Недельное окно: порог сразу после сброса, %', default: 60 },
    priLongHigh: { type: 'number', label: 'Недельное окно: порог перед сбросом, %', default: 95 },
    priLongNear: { type: 'number', label: 'Недельное окно: «перед сбросом» — за сколько минут', default: 720 },
    priModelOn: { type: 'boolean', label: 'Неприоритетные треды: учитывать окно модели (например, fable)', default: true },
    priModelLow: { type: 'number', label: 'Окно модели (например, Fable): порог сразу после сброса, %', default: 60 },
    priModelHigh: { type: 'number', label: 'Окно модели (например, Fable): порог перед сбросом, %', default: 95 },
    priModelNear: { type: 'number', label: 'Окно модели (например, Fable): «перед сбросом» — за сколько минут', default: 720 },
  });
  let thresholds: Thresholds = DEFAULT_THRESHOLDS;
  let accountRules: AccountRule[] = parseAccountRules(DEFAULT_ACCOUNT_RULES).rules;
  let policies: Policies = DEFAULT_POLICIES;
  let cfg = { steer: true, snapshots: 'local', onLimit: 'suggest', notifyAfterMinutes: 60 };
  const load = (v: Awaited<ReturnType<typeof settings.get>>) => {
    thresholds = normalizeThresholds({ shortEconomy: v.shortEconomy, shortFinish: v.shortFinish, longEconomy: v.longEconomy, longFinish: v.longFinish, etaEconomy: v.etaEconomy, etaFinish: v.etaFinish });
    cfg = { steer: v.steer, snapshots: v.snapshots, onLimit: v.onLimit, notifyAfterMinutes: Number.isFinite(v.notifyAfterMinutes) ? Math.max(0, v.notifyAfterMinutes) : 60 };
    setTimeZone(v.timeZone);
    const parsed = parseAccountRules(typeof v.accountRules === 'string' ? v.accountRules : DEFAULT_ACCOUNT_RULES);
    accountRules = parsed.rules;
    if (parsed.errors.length) bb.log.warn(`Limit Guard: непонятные правила аккаунтов пропущены: ${parsed.errors.join('; ')}`);
    policies = {
      short: normalizePolicy({ enabled: v.priShortOn, low: v.priShortLow, high: v.priShortHigh, nearMinutes: v.priShortNear }, DEFAULT_POLICIES.short),
      long: normalizePolicy({ enabled: v.priLongOn, low: v.priLongLow, high: v.priLongHigh, nearMinutes: v.priLongNear }, DEFAULT_POLICIES.long),
      model: normalizePolicy({ enabled: v.priModelOn, low: v.priModelLow, high: v.priModelHigh, nearMinutes: v.priModelNear }, DEFAULT_POLICIES.model),
    };
  };
  void settings.get().then(load).catch(() => undefined);
  settings.onChange(next => load(next));
  // Паспорт «Каскада подписок»: спрашивается только для его тредов; нет ответа — как без каскада.
  const passportOf = passportCache((threadId, signal) => bb.sdk.plugins.callRpc({
    pluginId: CASCADE_PLUGIN_ID, method: CASCADE_STATUS_METHOD, input: { threadId }, outputSchema: z.unknown(), signal }));
  const runtime = async (row: { id: string; providerId: string; environmentHostId: string | null }): Promise<Runtime | null> =>
    runtimeOf(row, await passportOf(row), SUPPORTED);

  // ---------- Usage, cached per machine in memory; recent samples give the pace ----------
  const cache = new Map<string, HostUsage>();
  const pending = new Map<string, Promise<HostUsage>>();
  const samples = new Map<string, { at: number; used: number }[]>();
  function remember(hostId: string, raw: Record<string, unknown>, at: number) {
    for (const [providerId, value] of Object.entries(raw)) {
      const entry = record(value);
      if (entry.status !== 'ok' || !Array.isArray(entry.windows)) continue;
      for (const item of entry.windows) {
        const w = record(item);
        if (typeof w.label !== 'string' || typeof w.usedPercent !== 'number') continue;
        const used = w.usedPercent;
        const key = `${hostId}|${providerId}|${w.label}`;
        // A shared reading carries its own time: the same reading seen again is not a new sample of the pace.
        const observed = Date.parse(text(w.observedAt) ?? text(entry.observedAt) ?? '');
        const when = Number.isFinite(observed) ? Math.min(observed, at) : at;
        if ((samples.get(key) ?? []).some(s => s.at >= when)) continue;
        // A drop means the window was reset: start the pace over.
        const list = (samples.get(key) ?? []).filter(s => at - s.at < 60 * 60_000 && s.used <= used);
        list.push({ at: when, used });
        samples.set(key, list.slice(-40));
      }
    }
  }
  async function hostUsage(hostId: string, refresh: boolean): Promise<HostUsage> {
    const saved = cache.get(hostId);
    if (!refresh && saved && Date.now() - saved.at < CACHE_MS) return saved;
    const running = pending.get(hostId);
    if (running) return running;
    const job = (async () => {
      try {
        const raw = await readUsage({
          shared: id => bb.sdk.plugins.callRpc({ pluginId: SHARED_USAGE_PLUGIN, method: SHARED_USAGE_METHOD, input: { hostId: id },
            outputSchema: z.object({ claude: z.unknown() }), signal: AbortSignal.timeout(20_000) }),
          direct: (id, providerId) => bb.sdk.system.usageLimits({ hostId: id, providerId, refresh: true, signal: AbortSignal.timeout(20_000) }),
        }, hostId);
        const value = { at: Date.now(), fetchedAt: new Date().toISOString(), raw };
        cache.set(hostId, value);
        remember(hostId, raw, value.at);
        return value;
      } catch (error) {
        if (saved) return saved;
        throw error;
      }
    })();
    pending.set(hostId, job);
    try { return await job; } finally { pending.delete(hostId); }
  }
  function windowsOf(usage: HostUsage, hostId: string, providerId: string): { windows: QuotaWindow[]; error: string | null } {
    const entry = record(usage.raw[providerId]);
    if (entry.status !== 'ok') return { windows: [], error: text(entry.message) ?? `лимиты недоступны (${String(entry.status ?? 'нет данных')})` };
    const windows = (Array.isArray(entry.windows) ? entry.windows : []).flatMap(item => {
      const w = record(item);
      if (typeof w.label !== 'string' || typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent)) return [];
      return [{ label: w.label, kind: classifyWindow(w.label, w.kind, w.model), model: text(w.model), usedPercent: w.usedPercent,
        resetsAt: text(w.resetsAt), etaMinutes: etaMinutes(samples.get(`${hostId}|${providerId}|${w.label}`) ?? []) } satisfies QuotaWindow];
    });
    return { windows, error: null };
  }
  // ---------- Account of a thread's numbers: plan and e-mail, for the per-account rule ----------
  const profiles = new Map<string, { at: number; plan: string | null; email: string | null }>();
  async function claudeProfile(hostId: string): Promise<{ plan: string | null; email: string | null }> {
    const saved = profiles.get(hostId);
    if (saved && Date.now() - saved.at < 10 * 60_000) return saved;
    try {
      const p = await host.call('claudeProfile', null, { hostId, timeoutMs: 4_000 });
      const value = { at: Date.now(), plan: claudeProfilePlan(p.organizationType, p.rateLimitTier), email: p.email };
      profiles.set(hostId, value);
      return value;
    } catch {
      // An older plugin build on the machine, or it is offline: BB's own label is the fallback.
      const value = { at: Date.now(), plan: saved?.plan ?? null, email: saved?.email ?? null };
      profiles.set(hostId, value);
      return value;
    }
  }
  async function accountOf(usage: HostUsage, hostId: string, providerId: string): Promise<AccountInfo & { rule: AccountRule | null }> {
    const entry = record(usage.raw[providerId]);
    const email = text(entry.accountEmail);
    let profilePlan: string | null = null;
    if (providerId === 'claude-code' && accountRules.length) {
      const p = await claudeProfile(hostId);
      // The profile file may belong to another sign-in than the one BB reads: use it only when they agree.
      if (p.plan && (!email || !p.email || p.email.toLowerCase() === email.toLowerCase())) profilePlan = p.plan;
    }
    const plan = accountPlan(providerId, text(entry.planLabel), profilePlan);
    return { email, plan, rule: ruleFor(accountRules, { email, plan }) };
  }
  async function thresholdsAt(usage: HostUsage, hostId: string, providerId: string): Promise<Thresholds> {
    return accountRules.length ? thresholdsFor(thresholds, (await accountOf(usage, hostId, providerId)).rule) : thresholds;
  }
  async function policiesAt(usage: HostUsage | null, hostId: string | null, providerId: string): Promise<Policies> {
    if (!usage || !hostId || !accountRules.length) return policies;
    return policiesForAccount(policies, (await accountOf(usage, hostId, providerId)).rule);
  }
  async function threadModel(threadId: string): Promise<string | null> {
    try {
      const events = await bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'desc', limit: '1' });
      return text(record(record(events[0]?.data).execution).model);
    } catch { return null; }
  }
  let poolNote: { at: number; text: string | null } = { at: 0, text: null };
  async function poolReason() {
    if (Date.now() - poolNote.at < 5 * 60_000) return poolNote.text;
    try {
      const plugins = await bb.sdk.plugins.list();
      poolNote = { at: Date.now(), text: plugins.plugins.some(p => (p.id === 'account-pool' || p.id === 'account-pool-balanced') && p.enabled)
        ? 'включён пул аккаунтов: цифры относятся к аккаунту машины, не обязательно к этому треду' : null };
    } catch { poolNote = { at: Date.now(), text: null }; }
    return poolNote.text;
  }

  async function status(threadId: string, refresh: boolean): Promise<Status> {
    const thread = await bb.sdk.threads.get({ threadId });
    const base = { threadId, providerId: thread.providerId, model: null as string | null, hostId: null as string | null,
      hostName: null as string | null, fetchedAt: null as string | null, thresholds };
    const unknown = (reason: string): Status => ({ ...base, assessment: assess([], null, thresholds, reason) });
    // Тред каскада — лимиты текущей ступени (её машина и провайдер); остальные — как раньше.
    const cascade = isCascadeProvider(thread.providerId);
    const passport = cascade ? await passportOf({ id: threadId, providerId: thread.providerId }) : null;
    const step = passport?.step ?? null;
    const providerId = step?.providerId ?? thread.providerId;
    base.providerId = providerId;
    if (!SUPPORTED.has(providerId)) return unknown(cascade && passport ? 'каскад ещё не выбрал ступень' : 'этот провайдер не сообщает лимиты подписки');
    if (step && step.kind !== 'subscription') return unknown('ступень каскада идёт через шлюз: квоты подписки у неё нет, остаток считает каскад');
    let hostId: string;
    if (step) hostId = step.hostId;
    else {
      if (!thread.environmentId) return unknown('у треда ещё нет рабочей машины');
      hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
    }
    base.hostId = hostId;
    try { base.hostName = (await bb.sdk.hosts.get({ hostId })).name; } catch { /* cosmetic */ }
    base.model = step?.model ?? await threadModel(threadId);
    let usage: HostUsage;
    try { usage = await hostUsage(hostId, refresh); }
    catch (error) { return unknown(`машина не ответила: ${message(error)}`); }
    base.fetchedAt = text(record(usage.raw[base.providerId]).observedAt) ?? usage.fetchedAt;
    const { windows, error } = windowsOf(usage, hostId, providerId);
    if (error) return unknown(error);
    const account = await accountOf(usage, hostId, providerId);
    const t = thresholdsFor(thresholds, account.rule);
    return { ...base, thresholds: t, account: { plan: account.plan, rule: account.rule }, assessment: forCascade(assess(windows, base.model, t, await poolReason()), cascade) };
  }
  const describe = (s: Status) => render(s.assessment, Date.now(), { provider: s.providerId, model: s.model, host: s.hostName, fetchedAt: s.fetchedAt })
    + (s.account?.rule ? `\nТариф ${s.account.plan ?? 'аккаунта'}: работа идёт до ${s.account.rule.short}% 5-часового и ${s.account.rule.long}% недельного окна (правило «${s.account.rule.match}» в настройке «Пороги по аккаунтам»).` : '');

  // ---------- Snapshots of unfinished work ----------
  const lastSnapshotAt = new Map<string, number>();
  async function snapshot(row: { environmentId: string | null; environmentHostId: string | null; environmentPath: string | null; environmentBranchName?: string | null },
    reason: string, threadIds: string[], minIntervalMs = 0): Promise<SnapshotRecord | null> {
    if (cfg.snapshots === 'off' || !row.environmentId || !row.environmentHostId || !row.environmentPath) return null;
    const last = lastSnapshotAt.get(row.environmentId) ?? 0;
    if (minIntervalMs && Date.now() - last < minIntervalMs) return null;
    lastSnapshotAt.set(row.environmentId, Date.now());
    const ref = snapshotRef(row.environmentId);
    const result = await host.call('snapshot', {
      path: row.environmentPath, ref, push: cfg.snapshots === 'push-private',
      message: snapshotMessage({ reason, branch: row.environmentBranchName ?? null, at: Date.now() }),
    }, { hostId: row.environmentHostId, timeoutMs: 300_000 });
    const entry: SnapshotRecord = { environmentId: row.environmentId, hostId: row.environmentHostId, path: row.environmentPath, ref, at: Date.now(), reason, threadIds, result };
    if (result.changed || result.removed || result.error || result.nested.some(n => n.commit)) {
      if (result.removed) await bb.storage.kv.delete(`snap:${row.environmentId}`);
      else await bb.storage.kv.set(`snap:${row.environmentId}`, entry);
    }
    if (result.error) bb.log.warn(`Limit Guard: snapshot of ${row.environmentPath} failed: ${result.error}`);
    return entry;
  }
  /** Thread facts from the thread and its environment; works for archived threads too. */
  async function threadRow(threadId: string): Promise<ThreadRow | null> {
    const thread = await bb.sdk.threads.get({ threadId }) as unknown as Record<string, unknown>;
    if (!thread) return null;
    const environmentId = text(thread.environmentId);
    const env = environmentId ? record(await bb.sdk.environments.get({ environmentId }).catch(() => null)) : {};
    return {
      id: threadId, status: String(thread.status ?? ''), providerId: String(thread.providerId ?? ''), projectId: text(thread.projectId),
      title: text(thread.title), titleFallback: text(thread.titleFallback), environmentId,
      environmentHostId: text(env.hostId), environmentPath: text(env.path), environmentIsWorktree: env.isWorktree === true,
      environmentBranchName: text(env.branchName), originPluginId: text(thread.originPluginId),
    };
  }
  const snapshotLater = (threadId: string, reason: string, minIntervalMs = 0, onlyWorktree = false) => {
    void threadRow(threadId).then(row => row && (!onlyWorktree || row.environmentIsWorktree)
      ? snapshot(row, reason, [threadId], minIntervalMs) : null)
      .catch(error => bb.log.warn(`Limit Guard: snapshot (${reason}) failed: ${message(error)}`));
  };

  // ---------- Steer a short note into running turns when their mode gets worse ----------
  // One note per thread, window and reset: kept in storage so restarts and new turns do not repeat it.
  type Sent = { key: string; mode: Mode; at: number };
  async function sentFor(threadId: string) { return (await bb.storage.kv.get<Sent[]>(`sent:${threadId}`)) ?? []; }
  async function markSent(threadId: string, entry: Sent) {
    const list = (await sentFor(threadId)).filter(item => item.key !== entry.key && Date.now() - item.at < 8 * 24 * 60 * 60_000);
    await bb.storage.kv.set(`sent:${threadId}`, [...list, entry].slice(-20));
  }
  async function poll() {
    const all = await bb.sdk.threads.list({ archived: false, limit: 500, includeHidden: true }) as unknown;
    const active = ((Array.isArray(all) ? all : record(all).threads ?? []) as ThreadRow[])
      .filter(row => row.status === 'active' && (SUPPORTED.has(row.providerId) || isCascadeProvider(row.providerId)));
    // Тред каскада считается по своей текущей ступени; без паспорта он пропускается, как раньше.
    const rows: (ThreadRow & { rt: Runtime })[] = [];
    for (const row of active) { const rt = await runtime(row); if (rt && !rt.gateway) rows.push({ ...row, rt }); }
    // Every connected machine, not only those running a turn: held threads may sit on a quiet one.
    const connected = await bb.sdk.hosts.list().then(list => list.filter(h => h.status === 'connected').map(h => h.id)).catch(() => [] as string[]);
    const hosts = [...new Set([...rows.map(row => row.rt.hostId), ...connected])];
    const usage = new Map<string, HostUsage>();
    await Promise.all(hosts.map(async hostId => { try { usage.set(hostId, await hostUsage(hostId, true)); } catch { /* offline */ } }));
    // A low-priority thread gets the priority note only: two notes in a row say the same thing twice.
    const lowPriority = new Set<string>();
    for (const row of rows) {
      if ((await effectiveMode(row.id)).mode !== 'normal') lowPriority.add(row.id);
      await notePriority(row, row.rt, usage).catch(error => bb.log.warn(`Limit Guard: priority note: ${message(error)}`));
    }
    for (const row of rows) {
      const u = usage.get(row.rt.hostId);
      if (!u) continue;
      const { windows } = windowsOf(u, row.rt.hostId, row.rt.providerId);
      const a = forCascade(assess(windows, await threadModel(row.id), await thresholdsAt(u, row.rt.hostId, row.rt.providerId)), row.rt.cascade);
      if (!a.driver || a.mode === 'unknown' || a.mode === 'normal') continue;
      // The reset time jitters by seconds between reads: round it so one window stays one key.
      const resetKey = a.driver.resetsAt ? Math.round(Date.parse(a.driver.resetsAt) / 600_000) : '';
      const key = `${a.driver.label}|${resetKey}`;
      const earlier = (await sentFor(row.id)).find(item => item.key === key);
      if (earlier && RANK[a.mode] <= RANK[earlier.mode]) continue;
      if (a.mode === 'finish') void snapshot(row, 'финиш по лимиту', [row.id]).catch(() => undefined);
      if (lowPriority.has(row.id)) { await markSent(row.id, { key, mode: a.mode, at: Date.now() }); continue; }
      if (!cfg.steer) { await markSent(row.id, { key, mode: a.mode, at: Date.now() }); continue; }
      try {
        // Strict steer: BB refuses it unless a turn is running. steer-if-active would start a new
        // turn for a thread in error (stopped by the limit) — that happened on 22.11.2026 (R12).
        await bb.sdk.threads.send({ threadId: row.id, mode: 'steer', input: [{ type: 'text', text: thresholdMessage(a, Date.now(), row.rt.providerId), mentions: [] }] });
        await markSent(row.id, { key, mode: a.mode, at: Date.now() });
      } catch (error) { bb.log.warn(`Limit Guard: could not message ${row.id}: ${message(error)}`); }
    }
  }
  // ---------- Low-priority threads: new turns wait above a floating threshold ----------
  const modes = new Map<string, PriorityMode>();
  /** A thread's own thresholds, for the windows it overrides; subthreads inherit them with the mode. */
  const customs = new Map<string, CustomPolicies>();
  const modesReady = (async () => {
    for (const key of await bb.storage.kv.list('prio:')) {
      const value = await bb.storage.kv.get<{ mode: PriorityMode; custom?: CustomPolicies }>(key);
      // An explicit 'normal' is kept too: it stops a subthread from inheriting its parent's mode.
      if (value) { modes.set(key.slice(5), value.mode); if (value.custom) customs.set(key.slice(5), value.custom); }
    }
  })().catch(error => bb.log.warn(`Limit Guard: could not load priorities: ${message(error)}`));
  const held = new Set<string>();
  const unknownTries = new Map<string, number>();
  /** The thread's own mode, or the nearest ancestor's: subthreads inherit. */
  async function effectiveMode(threadId: string, parentHint?: string | null): Promise<{ mode: PriorityMode; from: string | null; custom: CustomPolicies | null }> {
    await modesReady;
    let id: string | null = threadId;
    let parent: string | null | undefined = parentHint;
    for (let depth = 0; id && depth < 10; depth++) {
      const own = modes.get(id);
      if (own) return { mode: own, from: id === threadId ? null : id, custom: customs.get(id) ?? null };
      if (parent === undefined) parent = ((await bb.sdk.threads.get({ threadId: id }).catch(() => null)) as { parentThreadId?: string | null } | null)?.parentThreadId ?? null;
      id = parent; parent = undefined;
    }
    return { mode: 'normal', from: null, custom: null };
  }
  /** Usage for a dispatch decision: cached data within ten minutes, otherwise a quick fresh read; never slow. */
  async function quickUsage(hostId: string): Promise<HostUsage | null> {
    const saved = cache.get(hostId);
    if (saved && Date.now() - saved.at < 10 * 60_000) return saved;
    const fresh = await Promise.race([hostUsage(hostId, true).catch(() => null), new Promise<null>(resolve => setTimeout(() => resolve(null), 5_000))]);
    // BB slow or offline: the last numbers up to an hour old beat "no data", which lets low-priority work through (R11).
    if (fresh) return fresh;
    const last = cache.get(hostId);
    return last && Date.now() - last.at < 60 * 60_000 ? last : null;
  }
  async function priorityFor(threadId: string, parentHint?: string | null, wasHeld = false): Promise<{ mode: PriorityMode; from: string | null; custom: CustomPolicies | null; base: Policies; decision: HoldDecision }> {
    const { mode, from, custom } = await effectiveMode(threadId, parentHint);
    if (mode === 'normal') return { mode, from, custom, base: policies, decision: { hold: false, unknown: false, closest: null } };
    const row = await threadRow(threadId);
    const rt = row ? await runtime(row) : null;
    const usage = rt && !rt.gateway ? await quickUsage(rt.hostId) : null;
    const windows = usage && rt ? windowsOf(usage, rt.hostId, rt.providerId) : null;
    const base = await policiesAt(usage, rt?.hostId ?? null, rt?.providerId ?? '');
    return { mode, from, custom, base, decision: decideHold(mode, mergePolicies(base, custom), windows && !windows.error ? windows.windows : null, await threadModel(threadId), Date.now(), wasHeld) };
  }
  /** `custom` undefined keeps the thread's own thresholds, null drops them, an object replaces the windows it names. */
  async function setMode(threadId: string, mode: PriorityMode, custom?: CustomPolicies | null) {
    await modesReady;
    if (custom === null) customs.delete(threadId);
    else if (custom) customs.set(threadId, { ...(customs.get(threadId) ?? {}), ...custom });
    if (mode === 'normal') {
      customs.delete(threadId);
      // Keep 'normal' explicitly only where it overrides an inherited mode; otherwise just forget the thread.
      const parent = ((await bb.sdk.threads.get({ threadId }).catch(() => null)) as { parentThreadId?: string | null } | null)?.parentThreadId ?? null;
      const inherited = parent ? (await effectiveMode(parent)).mode : 'normal';
      if (inherited !== 'normal') { modes.set(threadId, 'normal'); await bb.storage.kv.set(`prio:${threadId}`, { mode: 'normal' }); }
      else { modes.delete(threadId); await bb.storage.kv.delete(`prio:${threadId}`); }
    }
    else { modes.set(threadId, mode); await bb.storage.kv.set(`prio:${threadId}`, { mode, ...(customs.get(threadId) ? { custom: customs.get(threadId) } : {}) }); }
    await bb.experimental_hooks.recheck('message.dispatch').catch(() => undefined);
  }

  const rulesText = (mode: PriorityMode, custom: CustomPolicies | null = null, base: Policies = policies) => {
    if (mode === 'normal') return [];
    const merged = mergePolicies(base, custom);
    return (['short', 'long', 'model'] as const).map(k => {
      const p = mode === 'background' ? { ...merged[k], low: Math.max(5, merged[k].low - 20), high: Math.max(5, merged[k].high - 20) } : merged[k];
      return `${POLICY_LABEL[k]}: ${p.enabled ? `${p.low}% → ${p.high}% за ${p.nearMinutes >= 60 ? `${Math.round(p.nearMinutes / 60)} ч` : `${p.nearMinutes} мин`} до сброса` : 'не учитывается'}${custom?.[k] ? ' (свои для треда)' : ''}`;
    });
  };
  async function priorityView(threadId: string): Promise<PriorityView> {
    const p = await priorityFor(threadId);
    const d = p.decision;
    // "Paused" only when a message really waits; a running turn above the threshold is not paused.
    const waiting = d.hold && held.has(threadId);
    const text = d.hold && !waiting
      ? `Режим «${MODE_LABEL[p.mode]}»${p.from ? ` (от родителя ${p.from})` : ''}: «${d.label}» ${d.used}% выше порога ${d.threshold}% — новые задания этого треда будут ждать.`
      : priorityStatus(p.mode, d, p.from);
    return {
      mode: p.mode, from: p.from, holding: waiting, unknown: !d.hold && d.unknown, text,
      window: d.hold ? d.label : d.closest?.label ?? null, used: d.hold ? d.used : d.closest?.used ?? null,
      threshold: d.hold ? d.threshold : d.closest?.threshold ?? null, rules: rulesText(p.mode, p.custom, p.base),
      policies: (['short', 'long', 'model'] as const).map(k => {
        const m = mergePolicies(p.base, p.custom)[k];
        return { key: k, label: POLICY_LABEL[k], enabled: m.enabled, low: m.low, high: m.high, nearMinutes: m.nearMinutes, custom: Boolean(p.custom?.[k]) };
      }),
    };
  }
  bb.rpc.register(rpcContract, {
    priority: ({ threadId }) => priorityView(threadId),
    setPriority: async ({ threadId, mode, custom }) => {
      // The panel sends the whole set it shows, so replace rather than merge.
      if (custom !== undefined) { await modesReady; customs.delete(threadId); }
      await setMode(threadId, mode, custom === undefined ? undefined : custom ?? null);
      bb.realtime.publish('priority', { threadId });
      return priorityView(threadId);
    },
    marks: async ({ threadIds }) => {
      await modesReady;
      const out: Record<string, { mode: 'low' | 'background'; holding: boolean; title: string }> = {};
      for (const id of threadIds) {
        const own = modes.get(id);
        if (!own || own === 'normal') continue;
        out[id] = { mode: own, holding: held.has(id), title: held.has(id) ? `${MODE_LABEL[own]} тред на паузе: ждёт, пока лимит станет ниже порога` : `${MODE_LABEL[own]} тред` };
      }
      return out;
    },
  });

  // ---------- Resume after a reset: a real queue row, scheduled for the window's reset ----------
  type Resume = { threadId: string; queuedMessageId: string; at: number; window: string; createdAt: number };
  const resumes = new Map<string, Resume>();
  const resumesReady = (async () => {
    for (const key of await bb.storage.kv.list('resume:')) {
      const value = await bb.storage.kv.get<Resume>(key);
      if (value) resumes.set(value.queuedMessageId, value);
    }
  })().catch(error => bb.log.warn(`Limit Guard: could not load resumes: ${message(error)}`));
  async function scheduleResume(threadId: string, note: string | null): Promise<string> {
    await resumesReady;
    const s = await status(threadId, true);
    const pressing = resumeWindow(s.assessment.windows, s.model, s.thresholds, Date.now());
    const reset = pressing?.resetsAt ? Date.parse(pressing.resetsAt) : Number.NaN;
    // No window is pressing: continue in a minute; if the turn hits the limit, BB's own retry waits for the reset.
    const d = pressing ?? { label: 'лимит сейчас не давит' };
    const at = Number.isFinite(reset) ? Math.max(reset, Date.now()) + 30_000 : Date.now() + 60_000;
    for (const [id, r] of resumes) if (r.threadId === threadId) {
      await bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: id }).catch(() => undefined);
      resumes.delete(id);
    }
    const created = await bb.sdk.threads.queuedMessages.create({ threadId, input: [{ type: 'text', text: resumeText(note), mentions: [] }] }) as unknown;
    const row = record(record(created).queuedMessage ?? created);
    const id = text(row.id);
    if (!id) throw new Error('BB не вернул строку очереди');
    const entry: Resume = { threadId, queuedMessageId: id, at, window: d.label, createdAt: Date.now() };
    resumes.set(id, entry);
    await bb.storage.kv.set(`resume:${threadId}`, entry);
    // The time on the row gives the thread a clock in lists; our hook below holds it until then anyway.
    try {
      if (typeof row.updatedAt === 'number') await bb.sdk.threads.queuedMessages.update({ threadId, queuedMessageId: id, expectedUpdatedAt: row.updatedAt, sendAt: at });
    } catch (error) { bb.log.warn(`Limit Guard: could not set the resume time: ${message(error)}`); }
    return `Продолжение поставлено в очередь треда на ${clock(at)} (${pressing ? `после сброса «${d.label}»` : 'лимит сейчас не давит; если ход упрётся, BB повторит его сам после сброса'}). Закончи текущий шаг и заверши ход.`;
  }
  async function forgetResume(queuedMessageId: string) {
    const r = resumes.get(queuedMessageId);
    if (!r) return;
    resumes.delete(queuedMessageId);
    if ((await bb.storage.kv.get<Resume>(`resume:${r.threadId}`))?.queuedMessageId === queuedMessageId) await bb.storage.kv.delete(`resume:${r.threadId}`);
  }
  bb.events.on('message.dispatched', ({ entry }) => { void forgetResume((entry as { id: string }).id); });
  bb.events.on('message.cancelled', ({ entry }) => { void forgetResume((entry as { id: string }).id); });

  /** Stale limit notes being dropped: a row that comes back is refused instead. */
  const droppingNotes = new Set<string>();
  bb.experimental_hooks.on('message.dispatch', async ctx => {
    // A resume row waits for its reset, then goes like any message (priority rules still apply below).
    await resumesReady;
    const resume = ctx.queuedMessages.map(m => resumes.get((m as { id: string }).id)).find(Boolean);
    if (resume && Date.now() < resume.at) return { action: 'wait', reason: `Продолжение после сброса «${resume.window}» в ${clock(resume.at)}`, sendAt: resume.at };
    // A limit note must never start a turn of its own.
    // A batch of rows reports originPluginId "mixed": look at the rows themselves too.
    const rows = ctx.queuedMessages as { originPluginId?: string | null }[];
    const ours = ctx.originPluginId === bb.pluginId || (rows.length > 0 && rows.every(m => m.originPluginId === bb.pluginId));
    if (!resume && ours && ctx.attempt === 'start-turn') {
      // The turn it was meant for has ended: park the row and delete it, so it
      // never shows as a failed message (bb's error glyph on a healthy thread).
      const ids = (ctx.queuedMessages as { id?: string }[]).map(m => m.id ?? '');
      const d = staleNoteDecision(ids, droppingNotes, Date.now());
      if (d.action === 'reject') return d;
      const threadId = ctx.thread.id;
      for (const id of d.ids) droppingNotes.add(id);
      setTimeout(() => {
        for (const id of d.ids) {
          void bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: id })
            .then(() => { droppingNotes.delete(id); }, (e: unknown) => bb.log.warn(`Limit Guard: could not drop a stale limit note ${id}: ${String(e)}`));
        }
      }, 0);
      return { action: 'wait', reason: d.reason, sendAt: d.sendAt };
    }
    // A steer into a running turn is the user talking to work already under way.
    if (ctx.attempt !== 'start-turn') return { action: 'proceed' };
    try {
      const { mode, decision } = await priorityFor(ctx.thread.id, ctx.thread.parentThreadId ?? null, held.has(ctx.thread.id));
      // No data yet (a cold start, a slow reading): a low-priority thread waits a little instead of slipping through.
      if (mode !== 'normal' && !decision.hold && decision.unknown) {
        const tries = (unknownTries.get(ctx.thread.id) ?? 0) + 1;
        unknownTries.set(ctx.thread.id, tries);
        bb.log.info(`Limit Guard: no limit data for ${ctx.thread.id} (try ${tries})`);
        if (tries <= 2) return { action: 'wait', reason: 'Проверяю лимит перед запуском неприоритетного треда', sendAt: Date.now() + 60_000 };
        unknownTries.delete(ctx.thread.id); // let this one through; the next message waits again (R9)
      } else unknownTries.delete(ctx.thread.id);
      if (!decision.hold) { if (held.delete(ctx.thread.id)) bb.realtime.publish('priority', { threadId: ctx.thread.id }); return { action: 'proceed' }; }
      if (!held.has(ctx.thread.id)) { held.add(ctx.thread.id); bb.realtime.publish('priority', { threadId: ctx.thread.id }); }
      return { action: 'wait', reason: holdReason(mode, decision), sendAt: nextCheckAt(decision, Date.now()) };
    } catch (error) {
      bb.log.warn(`Limit Guard: priority check failed, letting the message through: ${message(error)}`);
      return { action: 'proceed' };
    }
  });

  /** A running low-priority turn above its threshold is asked once to finish its step and stop. */
  async function notePriority(row: ThreadRow, rt: Runtime, usage: Map<string, HostUsage>) {
    const { mode, custom } = await effectiveMode(row.id);
    if (mode === 'normal' || !cfg.steer) return;
    const u = usage.get(rt.hostId);
    if (!u) return;
    const { windows, error } = windowsOf(u, rt.hostId, rt.providerId);
    if (error) return;
    // The same rules as the dispatch hook: account rule, then the thread's own thresholds.
    const d = decideHold(mode, mergePolicies(await policiesAt(u, rt.hostId, rt.providerId), custom), windows, await threadModel(row.id), Date.now());
    if (!d.hold) return;
    const key = `prio|${d.label}|${d.resetsAt ? Math.round(d.resetsAt / 600_000) : ''}`;
    if ((await sentFor(row.id)).some(item => item.key === key)) return;
    try {
      await bb.sdk.threads.send({ threadId: row.id, mode: 'steer', input: [{ type: 'text', text: `[limit-guard] ${holdReason(mode, d)} Доведи текущий шаг до рабочего состояния, коротко напиши «что сделано / что дальше» и остановись: следующие задания подождут. Если по задаче осталась работа — вызови limit_resume_after_reset, и тред сам продолжит.`, mentions: [] }] });
      await markSent(row.id, { key, mode: 'finish', at: Date.now() });
    } catch (error) { bb.log.warn(`Limit Guard: could not message ${row.id}: ${message(error)}`); }
  }

  // Warm the usage cache right after a start or reload: dispatch decisions must not meet an empty cache.
  setTimeout(() => { void poll().catch(error => bb.log.warn(`Limit Guard: first poll failed: ${message(error)}`)); }, 3_000);
  bb.background.schedule('poll', '*/2 * * * *', async () => {
    await poll();
    // Waiting messages are re-decided by the limit itself, not by a timer guess.
    if (held.size) await bb.experimental_hooks.recheck('message.dispatch').catch(() => undefined);
  });

  // ---------- A turn already hit the limit ----------
  const stuck = new Map<string, StuckThread>();
  const stuckReady = (async () => {
    for (const key of await bb.storage.kv.list('stuck:')) {
      const value = await bb.storage.kv.get<StuckThread>(key);
      if (value) stuck.set(value.threadId, value);
    }
  })().catch(error => bb.log.warn(`Limit Guard: could not load stuck threads: ${message(error)}`));
  async function forget(threadId: string) {
    await stuckReady;
    if (stuck.delete(threadId)) await bb.storage.kv.delete(`stuck:${threadId}`);
  }
  const loose = z.any();
  async function retryDecision(threadId: string, requestId: string): Promise<{ state: RetryState; at: number | null }> {
    // provider-retry records its decision after queueing; give it up to a minute.
    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10_000));
      try {
        const raw = record(await bb.sdk.plugins.callRpc({ pluginId: 'provider-retry', method: 'decision.get', input: { threadId }, outputSchema: loose }));
        if (text(raw.requestId) !== requestId) continue;
        const decision = record(raw.decision);
        if (decision.kind !== 'retry') return { state: 'none', at: null };
        const at = Number(decision.sendAt ?? decision.retryAt);
        return { state: 'queued', at: Number.isFinite(at) ? at : null };
      } catch { return { state: 'unknown', at: null }; }
    }
    return { state: 'unknown', at: null };
  }
  async function alternativeFor(providerId: string, hostId: string): Promise<StuckThread['alternative']> {
    const other = [...SUPPORTED].find(id => id !== providerId);
    if (!other) return null;
    try {
      const u = await hostUsage(hostId, false);
      const { windows, error } = windowsOf(u, hostId, other);
      if (error) return { providerId: other, mode: 'unknown', percent: null };
      const a = assess(windows.filter(w => w.kind !== 'model'), null, await thresholdsAt(u, hostId, other));
      return { providerId: other, mode: a.mode, percent: a.driver?.usedPercent ?? null };
    } catch { return { providerId: other, mode: 'unknown', percent: null }; }
  }
  async function onTurnFailed(event: { threadId: string; requestId: string; errorInfo: { category?: string } | null; rateLimits: unknown }) {
    const row = await threadRow(event.threadId);
    if (!row) return;
    // Whatever stopped the turn, and whichever agent ran it, keep what it left in the folder.
    void snapshot(row, `ход прервался (${event.errorInfo?.category ?? 'ошибка'})`, [row.id]).catch(error => bb.log.warn(`Limit Guard: snapshot failed: ${message(error)}`));
    if (!SUPPORTED.has(row.providerId) || cfg.onLimit === 'off' || event.errorInfo?.category !== 'rate-limit' || !row.environmentHostId) return;
    await stuckReady;
    const windows = Array.isArray(record(event.rateLimits).windows) ? record(event.rateLimits).windows as { usedPercent?: number | null; resetsAtMs?: number | null; label?: string }[] : [];
    const model = await threadModel(row.id);
    let modelLimited: string | null = null;
    try {
      const { windows: current } = windowsOf(await hostUsage(row.environmentHostId, true), row.environmentHostId, row.providerId);
      const full = current.filter(w => w.usedPercent >= 100);
      if (full.length && full.every(w => w.kind === 'model') && model) modelLimited = full[0]!.label;
    } catch { /* keep null */ }
    const decision = await retryDecision(row.id, event.requestId);
    const previous = stuck.get(row.id);
    const entry: StuckThread = {
      threadId: row.id, title: row.title || row.titleFallback || 'Тред без названия', providerId: row.providerId, failedAt: Date.now(),
      resetAt: blockingReset(windows), retry: decision.state, retryAt: decision.at, modelLimited,
      alternative: modelLimited ? null : await alternativeFor(row.providerId, row.environmentHostId), notified: previous?.notified ?? false,
    };
    if (shouldNotify(entry, Date.now(), cfg.notifyAfterMinutes)) {
      try {
        await bb.sdk.plugins.callRpc({ pluginId: 'push-notifications', method: 'notifications.send', input: { ...notification(entry, Date.now()), threadId: row.id }, outputSchema: loose });
        entry.notified = true;
      } catch (error) { bb.log.warn(`Limit Guard: notification failed: ${message(error)}`); }
    }
    stuck.set(entry.threadId, entry);
    await bb.storage.kv.set(`stuck:${entry.threadId}`, entry);
  }
  /** A handoff of a stuck thread: drop the source's automatic retry so two agents do not do the same work. */
  async function onHandoffStarted(threadId: string) {
    await stuckReady;
    if (!stuck.size || await bb.storage.kv.get<boolean>(`handoff:${threadId}`)) return;
    await bb.storage.kv.set(`handoff:${threadId}`, true);
    const thread = await bb.sdk.threads.get({ threadId }) as unknown as { createdAt?: number; sourceThreadId?: string | null };
    const createdAt = typeof thread.createdAt === 'number' ? thread.createdAt : Date.now();
    const first = await bb.sdk.threads.events.list({ threadId, types: ['client/turn/requested'], order: 'asc', limit: '1' });
    const body = JSON.stringify(first[0]?.data ?? '');
    for (const source of [...stuck.keys()]) {
      const named = thread.sourceThreadId ? thread.sourceThreadId === source : new RegExp(`@thread:${source}\\b|\\b${source}\\b`).test(body);
      if (!named || (stuck.get(source)?.failedAt ?? Infinity) > createdAt) continue;
      const queued = await bb.sdk.threads.queuedMessages.list({ threadId: source }) as unknown;
      const rows = (Array.isArray(queued) ? queued : record(queued).queuedMessages ?? record(queued).messages ?? []) as { id: string; payload?: { kind?: string } }[];
      for (const q of rows) if (q.payload?.kind === 'retry') await bb.sdk.threads.queuedMessages.delete({ threadId: source, queuedMessageId: q.id });
      bb.log.info(`Limit Guard: ${source} handed off to ${threadId}; automatic retry cancelled`);
      await forget(source);
    }
  }

  bb.events.on('turn.failed', event => { void onTurnFailed(event as never).catch(error => bb.log.warn(`Limit Guard: turn.failed handler: ${message(error)}`)); });
  bb.events.on('thread.active', ({ thread }) => {
    void forget(thread.id);
    if ((thread as { originPluginId?: string | null }).originPluginId === 'handoff') void onHandoffStarted(thread.id).catch(error => bb.log.warn(`Limit Guard: handoff check: ${message(error)}`));
  });
  // A thread that went quiet with changes left in its folder: at most every 10 minutes per folder.
  bb.events.on('thread.idle', ({ thread }) => { snapshotLater(thread.id, 'тред затих с правками', 10 * 60_000); });
  // A worktree is removed five minutes after its last thread is archived: keep its state first.
  bb.events.on('thread.archived', ({ thread }) => {
    void forget(thread.id);
    snapshotLater(thread.id, 'перед удалением worktree', 0, true);
  });
  bb.events.on('thread.deleted', ({ thread }) => { void forget(thread.id); });

  // ---------- Agent surface ----------
  bb.agents.registerTool({
    name: 'limit_status',
    description: 'Остаток лимита подписки для этого треда и режим работы: обычный, экономный или финиш. Плагин сам сообщает о переходе порога; вызывай, например, перед большой задачей.',
    presentation: { label: { pending: 'Проверяю лимит', completed: 'Проверил лимит' }, suppress: true },
    parameters: z.object({ refresh: z.boolean().optional().describe('Запросить свежие данные, а не кэш за минуту') }),
    async execute({ refresh }, ctx) {
      try { return describe(await status(ctx.threadId, refresh ?? false)); }
      catch (error) { return { content: [{ type: 'text', text: `Лимит не удалось узнать: ${message(error)}` }], isError: true }; }
    },
  });
  bb.agents.registerTool({
    name: 'limit_resume_after_reset',
    description: 'В режиме финиша, если по задаче осталась работа: поставить в очередь этого треда продолжение на момент сброса окна лимита. Тред сам продолжит, когда окно сбросится.',
    presentation: { label: { pending: 'Ставлю продолжение после сброса лимита', completed: 'Поставил продолжение после сброса лимита' } },
    parameters: z.object({ next: z.string().max(600).optional().describe('Коротко: что сделать дальше, когда тред продолжится') }),
    async execute({ next }, ctx) {
      try { return await scheduleResume(ctx.threadId, next ?? null); }
      catch (error) { return { content: [{ type: 'text', text: `Продолжение не поставлено: ${message(error)}` }], isError: true }; }
    },
  });
  bb.agents.configure(context => SUPPORTED.has(context.provider.id)
    ? { tools: ['limit_status', 'limit_resume_after_reset'], skills: [], instructions: agentRules() }
    // Тред каскада: остаток текущей ступени виден, а переход на другую подписку каскад делает сам.
    : isCascadeProvider(context.provider.id)
      ? { tools: ['limit_status'], skills: [], instructions: 'Лимиты (плагин limit-guard). Тред ведёт «Каскад подписок»: когда подписка подходит к концу, он сам переходит на следующую между ходами. Не сворачивай работу из-за лимита; в экономном режиме делай короткие законченные шаги. Остаток текущей ступени — инструмент limit_status.' }
      : { tools: [], skills: [] });

  // ---------- CLI ----------
  const threadOption = { type: 'string', description: 'ID треда; внутри треда можно не указывать' } as const;
  const jsonOption = { type: 'boolean', description: 'Вывод в JSON' } as const;
  const requireThread = (value: string | undefined, ctx: { threadId?: string }) => {
    const threadId = value ?? ctx.threadId;
    if (!threadId) throw new PluginCliError('не указан тред', { code: 'thread_required', hint: 'Добавьте --thread <id> или запустите команду внутри треда.' });
    return threadId;
  };
  const describeSnapshot = (s: SnapshotRecord) => {
    const r = s.result;
    const state = r.kind === 'hands-off' ? 'папка помечена .bb/hands-off — не трогаю'
      : r.kind === 'missing' ? 'папка не найдена' : r.kind === 'error' ? `ошибка: ${r.error}`
      : r.kind === 'skipped' ? 'не сохранено'
      : r.removed ? 'работа уже в ветке — снимок не нужен (старый убран)'
      : r.kept ? `папка чистая, но работа из прошлого снимка ${r.commit?.slice(0, 8)} не в ветке — снимок сохранён`
      : !r.commit ? 'изменений нет' : `${r.commit.slice(0, 8)}, файлов: ${r.files}${r.skippedFiles ? ` (пропущено крупных/лишних: ${r.skippedFiles})` : ''}${r.pushed ? ', отправлен на сервер' : ''}`;
    return `${new Date(s.at).toISOString().slice(0, 16).replace('T', ' ')} UTC  ${s.path}\n  ${s.reason}: ${state}${r.pushNote ? `\n  ${r.pushNote}` : ''}${r.secrets.length ? `\n  похоже на секреты: ${r.secrets.slice(0, 5).join(', ')}` : ''}${r.kind === 'git' && r.commit ? `\n  ссылка: ${s.ref}` : ''}${r.nested.map(n => `\n  внутри ${n.path}/: ${n.error ? `ошибка: ${n.error}` : n.commit ? `${n.commit.slice(0, 8)}, файлов: ${n.files}` : 'изменений нет'}`).join('')}`;
  };
  bb.cli.register(defineCli({
    name: 'limit',
    summary: 'Лимиты подписки и снимки незаконченной работы (limit-guard)',
    commands: {
      priority: cliCommand({
        summary: 'Режим треда: обычный, неприоритетный (ждёт выше плавающего порога) или фоновый (строже); без значения — показать',
        positionals: [{ name: 'mode', description: 'normal | low | background (обычный | неприоритетный | фоновый)' }],
        options: {
          thread: threadOption, json: jsonOption,
          short: { type: 'string', aliases: ['5h'], description: 'Свои пороги 5-часового окна для треда: 40-90, 40-90@30 (минут до сброса), off, default' },
          long: { type: 'string', aliases: ['week'], description: 'Свои пороги недельного окна: 60-95@12h, off, default' },
          model: { type: 'string', description: 'Свои пороги окна модели: 60-95@12h, off, default' },
          reset: { type: 'boolean', description: 'Убрать свои пороги треда: снова общие из настроек' },
        },
        async run(input, ctx) {
          const threadId = requireThread(input.options.thread, ctx);
          let custom: CustomPolicies | null | undefined = input.options.reset ? null : undefined;
          const drop: PolicyKey[] = [];
          for (const key of ['short', 'long', 'model'] as const) {
            const raw = input.options[key];
            if (raw === undefined) continue;
            const spec = parsePolicySpec(raw);
            if (spec === null) throw new PluginCliError(`не понял «${raw}» для --${key}`, { code: 'bad_policy', hint: 'Примеры: 40-90, 40-90@30, 60-95@12h, off, default.' });
            if (spec === 'default') { drop.push(key); continue; }
            custom = { ...(custom ?? {}), [key]: spec };
          }
          await modesReady;
          if (drop.length && customs.has(threadId)) {
            const left = { ...customs.get(threadId)! };
            for (const key of drop) delete left[key];
            customs.set(threadId, left);
          }
          const current = (await effectiveMode(threadId)).mode;
          const mode = input.positionals.mode !== undefined ? parseMode(input.positionals.mode) : (custom || drop.length || input.options.reset) && current === 'normal' ? 'low' : current;
          if (!mode) throw new PluginCliError(`неизвестный режим «${input.positionals.mode}»`, { code: 'bad_mode', hint: 'Режимы: normal, low, background.' });
          if (input.positionals.mode !== undefined || custom !== undefined || drop.length) await setMode(threadId, mode, custom);
          const p = await priorityFor(threadId);
          if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ threadId, ...p, policies: p.base }, null, 2) };
          const rules = rulesText(p.mode, p.custom, p.base).map(line => `  ${line}`);
          return { exitCode: 0, stdout: [priorityStatus(p.mode, p.decision, p.from), ...(p.mode === 'normal' ? [] : [`Пороги (${MODE_LABEL[p.mode]}${p.mode === 'background' ? ', на 20 ниже' : ''}):`, ...rules])].join('\n') };
        },
      }),
      status: cliCommand({
        summary: 'Показать лимит и режим: обычный, экономный, финиш',
        options: { thread: threadOption, refresh: { type: 'boolean', description: 'Не брать кэш за последнюю минуту' }, json: jsonOption },
        async run(input, ctx) {
          const s = await status(requireThread(input.options.thread, ctx), input.options.refresh ?? false);
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(s, null, 2) : describe(s) };
        },
      }),
      stuck: cliCommand({
        summary: 'Треды, которые упёрлись в лимит: до когда ждать и что можно сделать',
        options: { json: jsonOption },
        async run(input) {
          await stuckReady;
          await resumesReady;
          const list = [...stuck.values()].sort((a, b) => b.failedAt - a.failedAt);
          const waiting = [...resumes.values()].sort((a, b) => a.at - b.at);
          if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ stuck: list, resumes: waiting }, null, 2) };
          const lines = [...list.map(item => stuckText(item, Date.now())),
            ...waiting.map(r => `${r.threadId}  продолжение в очереди на ${clock(r.at)} (после сброса «${r.window}», строка ${r.queuedMessageId})`)];
          return { exitCode: 0, stdout: lines.length ? lines.join('\n') : 'Тредов, ждущих лимит, нет.' };
        },
      }),
      resume: cliCommand({
        summary: 'Поставить в очередь треда продолжение на момент сброса окна лимита (строка очереди со временем)',
        options: { thread: threadOption, next: { type: 'string', description: 'Что сделать дальше (до 600 символов)' } },
        async run(input, ctx) {
          return { exitCode: 0, stdout: await scheduleResume(requireThread(input.options.thread, ctx), input.options.next ?? null) };
        },
      }),
      snapshot: cliCommand({
        summary: 'Сделать снимок незаконченной работы в папке треда сейчас (файлы, ветка и индекс не меняются)',
        options: { thread: threadOption, json: jsonOption },
        async run(input, ctx) {
          const threadId = requireThread(input.options.thread, ctx);
          const row = await threadRow(threadId);
          if (!row) throw new PluginCliError('тред не найден', { code: 'thread_not_found' });
          if (cfg.snapshots === 'off') throw new PluginCliError('снимки выключены в настройках', { code: 'snapshots_off', hint: 'bb plugin config limit-guard set snapshots local' });
          const done = await snapshot(row, 'вручную', [threadId]);
          if (!done) throw new PluginCliError('у треда нет папки', { code: 'no_environment' });
          return { exitCode: 0, stdout: input.options.json ? JSON.stringify(done, null, 2) : describeSnapshot(done) };
        },
      }),
      snapshots: cliCommand({
        summary: 'Последние снимки по папкам: где, когда, почему и куда сохранены',
        options: { json: jsonOption },
        async run(input) {
          const list: SnapshotRecord[] = [];
          for (const key of await bb.storage.kv.list('snap:')) { const value = await bb.storage.kv.get<SnapshotRecord>(key); if (value) list.push(value); }
          list.sort((a, b) => b.at - a.at);
          if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(list, null, 2) };
          return { exitCode: 0, stdout: list.length ? list.map(describeSnapshot).join('\n') : 'Снимков нет.' };
        },
      }),
      restore: cliCommand({
        summary: 'Разложить снимок другой папки как незакоммиченные правки в чистой папке треда (только если она на той же базе)',
        options: {
          thread: threadOption,
          from: { type: 'string', description: 'ID окружения, чей снимок взять (см. bb limit snapshots)' },
          json: jsonOption,
        },
        async run(input, ctx) {
          const threadId = requireThread(input.options.thread, ctx);
          if (!input.options.from) throw new PluginCliError('не указан снимок', { code: 'from_required', hint: 'Добавьте --from <environmentId> из `bb limit snapshots`.' });
          const row = await threadRow(threadId);
          if (!row?.environmentHostId || !row.environmentPath) throw new PluginCliError('у треда нет папки', { code: 'no_environment' });
          const result = await host.call('restore', { path: row.environmentPath, ref: snapshotRef(input.options.from) }, { hostId: row.environmentHostId, timeoutMs: 180_000 });
          return { exitCode: result.ok ? 0 : 1, stdout: input.options.json ? JSON.stringify(result) : result.message };
        },
      }),
    },
  }));
}
