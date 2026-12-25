import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { PluginCliError, cliCommand, defineCli } from '@get-bb/plugin-sdk';
import { hostContract, rpcContract } from './contract.ts';
import { bbAgentsFrom, type BbAgent } from './agents.ts';
import { z } from 'zod';
import { VERSION_RE, pickCandidates, shouldRun, type Candidate } from './logic.ts';
import { alertText, describe, dueAlerts, isOffline, quietList, type Machine, type Sent, type StoredHost } from './report.ts';

const TICK_MS = 2 * 60 * 1000;
const CALL_TIMEOUT_MS = 30 * 60 * 1000;
// Used only when the npm registry cannot be reached and nothing was resolved before.
const FALLBACK: Candidate[] = [{ version: '2.2.1', node: '>=24.15.0' }];
const REGISTRY_URL = 'https://registry.npmjs.org/context-mode';
const REGISTRY_TTL_MS = 60 * 60 * 1000;
const KEY = 'host:';
const TARGET_KEY = 'target';
const SENT_KEY = 'alerts-sent';

type Stored = StoredHost;
const loose = z.object({}).passthrough();
const bridgeStatus = z.object({ chatBindings: z.array(z.object({ topicId: z.number().optional(), threadId: z.string().nullish() }).passthrough()) }).passthrough();

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    autoInstall: { type: 'boolean', label: 'Автоматически ставить и чинить context-mode на подключённых машинах', default: true },
    version: { type: 'string', label: 'Версия context-mode: latest — актуальная с npm (после выдержки), или конкретная X.Y.Z (более новую не откатываем)', default: 'latest' },
    minAgeDays: { type: 'number', label: 'Выдержка нового релиза перед раскаткой, дней (для latest)', default: 2 },
    notify: { type: 'boolean', label: 'Сообщать, если на машине context-mode не обновляется или хуки Codex ждут разрешения', default: true },
    quietMachines: { type: 'string', label: 'О каких машинах не сообщать: имена или ID через запятую (в списке версий они остаются)', default: '' },
    notifyThread: { type: 'string', label: 'Тред для этих сообщений (thr_…). Пусто — личный помощник в Telegram, а без него уведомление BB', default: '' },
  });
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;
  const busy = new Set<string>();

  const config = async () => {
    const v = (await settings.get()) as { autoInstall?: unknown; version?: unknown; minAgeDays?: unknown };
    const raw = typeof v.version === 'string' ? v.version.trim() : 'latest';
    const minAgeDays = typeof v.minAgeDays === 'number' && v.minAgeDays >= 0 ? v.minAgeDays : 2;
    return { autoInstall: v.autoInstall !== false, version: VERSION_RE.test(raw) ? raw : 'latest', minAgeDays };
  };

  interface Target { version: string; candidates: Candidate[]; source: string; resolvedAt: number }
  let cached: (Target & { key: string }) | null = null;

  /**
   * What to roll out now. `candidates` are the allowed releases newest first with their
   * engines.node: each host installs the newest one its own Node can run.
   */
  async function target(): Promise<Target> {
    const { version, minAgeDays } = await config();
    const key = `${version}:${minAgeDays}`;
    if (cached?.key === key && Date.now() - cached.resolvedAt < REGISTRY_TTL_MS) return cached;
    try {
      const res = await fetch(REGISTRY_URL, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`npm registry HTTP ${res.status}`);
      const data = (await res.json()) as { 'dist-tags'?: { latest?: unknown }; time?: Record<string, string>; versions?: Record<string, { engines?: { node?: unknown } }> };
      const engines: Record<string, string | null> = {};
      for (const [v, meta] of Object.entries(data.versions ?? {})) engines[v] = typeof meta?.engines?.node === 'string' ? meta.engines.node : null;
      let candidates: Candidate[];
      let source: string;
      if (version !== 'latest') {
        if (!(version in engines)) throw new Error(`версии ${version} нет в npm`);
        candidates = [{ version, node: engines[version] ?? null }];
        source = 'закреплена в настройках';
      } else {
        const latest = typeof data['dist-tags']?.latest === 'string' ? data['dist-tags'].latest : undefined;
        candidates = pickCandidates(latest, data.time ?? {}, engines, Date.now(), minAgeDays * 24 * 60 * 60 * 1000);
        source = `npm latest ${latest ?? '?'}, выдержка ${minAgeDays} дн.`;
      }
      if (!candidates.length) throw new Error('в npm нет подходящих стабильных версий');
      const t: Target = { version: candidates[0]!.version, candidates, source, resolvedAt: Date.now() };
      cached = { ...t, key };
      await kv.set(TARGET_KEY, t);
      return t;
    } catch (error) {
      const last = (await kv.get(TARGET_KEY)) as Target | undefined;
      const candidates = version !== 'latest' ? [{ version, node: null }] : last?.candidates?.length ? last.candidates : FALLBACK;
      bb.log.warn(`npm registry: ${errText(error)}; беру ${candidates[0]!.version}`);
      return { version: candidates[0]!.version, candidates, source: `npm недоступен (${errText(error)}), последняя известная`, resolvedAt: Date.now() };
    }
  }

  /**
   * 0.4.3: agents BB sees on the host — its providers (one `providers.list` call) and provider-acp
   * customAgents. null when BB cannot answer: the host then detects agents itself, as before.
   */
  async function bbAgents(hostId: string): Promise<BbAgent[] | null> {
    try {
      const providers = await bb.sdk.providers.list({ hostId, signal: AbortSignal.timeout(20_000) });
      const acp = await bb.sdk.plugins.getSettings({ pluginId: 'provider-acp' }).catch(() => null);
      return bbAgentsFrom(providers, acp).slice(0, 100);
    } catch (error) {
      bb.log.warn(`providers.list ${hostId}: ${errText(error)}`);
      return null;
    }
  }

  /** When the current run of failures began (records before 0.5.0 have no mark: their last run). */
  const failingSince = (prev: Stored | undefined) => prev?.failingSince ?? (prev && !prev.ok && !isOffline(prev.error) ? prev.lastRunAt : Date.now());

  async function machines(): Promise<{ target: string; machines: Machine[] }> {
    const [{ version }, hosts] = await Promise.all([target(), bb.sdk.hosts.list()]);
    const now = Date.now();
    return { target: version, machines: await Promise.all(hosts.map(async h =>
      describe(h.id, (await kv.get(KEY + h.id)) as Stored | undefined, { name: h.name, connected: h.status === 'connected' }, version, now))) };
  }

  /** The assistant conversation that reaches the owner in Telegram, as the Telegram bridge reports it now; null without one. */
  async function ownerThread(): Promise<string | null> {
    const configured = String(((await settings.get()) as { notifyThread?: unknown }).notifyThread ?? '').trim();
    if (configured) return configured;
    try {
      const status = await bb.sdk.plugins.callRpc({ pluginId: 'telegram-projects', method: 'status', input: null, outputSchema: bridgeStatus });
      return status.chatBindings.find(b => b.topicId === 0 && b.threadId)?.threadId ?? null;
    } catch { return null; }
  }

  async function deliver(text: string): Promise<void> {
    const threadId = await ownerThread();
    if (threadId) {
      const message = `Владельцу в Telegram от BB / Context Mode Rollout (автоматическая проверка, отвечать треду не нужно)\n\n${text}`;
      await bb.sdk.threads.send({ threadId, mode: 'auto', input: [{ type: 'text', text: message, mentions: [] }] });
      return;
    }
    const [title = '', ...body] = text.split('\n');
    await bb.sdk.plugins.callRpc({ pluginId: 'push-notifications', method: 'notifications.send', input: { title: title.slice(0, 80), body: body.join(' ').slice(0, 180) }, outputSchema: loose });
  }

  async function alertOwner(): Promise<void> {
    const { notify, quietMachines } = (await settings.get()) as { notify?: unknown; quietMachines?: unknown };
    if (notify === false) return;
    const quiet = quietList(quietMachines);
    const report = await machines();
    const sent = ((await kv.get(SENT_KEY)) as Sent | undefined) ?? {};
    const { due, keep, next } = dueAlerts(report.machines.filter(m => !quiet(m)), sent, Date.now());
    let marks = keep;
    if (due.length) {
      try { await deliver(alertText(due, report.target)); marks = next; } catch (error) { bb.log.warn(`сообщение владельцу не ушло: ${errText(error)}`); }
    }
    if (JSON.stringify(marks) !== JSON.stringify(sent)) await kv.set(SENT_KEY, marks);
  }

  async function ensure(hostId: string, hostName: string, apply: boolean, verify: boolean): Promise<Stored> {
    if (busy.has(hostId)) throw new PluginCliError(`на ${hostName} проверка уже идёт`, { code: 'busy' });
    busy.add(hostId);
    try {
      const { candidates: all } = await target();
      const prev = (await kv.get(KEY + hostId)) as Stored | undefined;
      const bad = new Set(prev?.bad ?? []);
      // Skip releases that broke this host before; a newer release is tried again.
      const candidates = all.filter(c => !bad.has(c.version));
      if (!candidates.length) throw new Error(`все доступные версии (${all.map(c => c.version).join(', ')}) уже откатывались на этой машине`);
      const result = await host.call('ensure', { candidates, apply, verify, bbAgents: await bbAgents(hostId) }, { hostId, timeoutMs: CALL_TIMEOUT_MS });
      if (result.failedVersion) bad.add(result.failedVersion);
      // The server compares `offered` with the newest release; report the unfiltered one so a skipped bad release does not re-trigger.
      result.offered = all[0]!.version;
      const failed = result.state === 'error';
      const stored: Stored = { hostName, lastRunAt: Date.now(), ok: !failed, result, error: null, bad: [...bad], failingSince: failed ? failingSince(prev) : null };
      if (apply) await kv.set(KEY + hostId, stored);
      bb.log.info(`${hostName}: ${result.state} — ${result.message}`);
      return stored;
    } catch (error) {
      const prev = (await kv.get(KEY + hostId).catch(() => undefined)) as Stored | undefined;
      // The last known result stays: a machine that went away still has the version it had.
      const text = errText(error);
      const stored: Stored = { hostName, lastRunAt: Date.now(), ok: false, result: prev?.result ?? null, error: text, bad: prev?.bad ?? [], failingSince: isOffline(text) ? prev?.failingSince ?? null : failingSince(prev) };
      if (apply) await kv.set(KEY + hostId, stored);
      bb.log.warn(`${hostName}: ${stored.error}`);
      return stored;
    } finally {
      busy.delete(hostId);
    }
  }

  // No "machine connected" event exists: watch the host list and react to a host that appears
  // or comes back online, plus a daily re-check that repairs drift (a CLI reinstalled, a reset profile).
  bb.background.service('rollout', {
    async start(signal: AbortSignal) {
      let online = new Set<string>();
      let first = true;
      while (!signal.aborted) {
        try {
          const { autoInstall } = await config();
          const hosts = await bb.sdk.hosts.list();
          const now = new Set(hosts.filter(h => h.status === 'connected').map(h => h.id));
          if (autoInstall) {
            const { version } = await target();
            for (const h of hosts) {
              if (signal.aborted || h.status !== 'connected' || busy.has(h.id)) continue;
              const record = (await kv.get(KEY + h.id)) as Stored | undefined;
              const justConnected = !first && !online.has(h.id);
              // A new target version (release passed the quarantine) rolls out at once, not at the daily check.
              const newTarget = record?.ok === true && record.result !== null && record.result.offered !== version;
              if (newTarget || shouldRun(record && { ...record, hooksWaiting: record.result?.codexHooks?.status === 'waiting' }, justConnected, Date.now())) void ensure(h.id, h.name, true, false).catch(() => undefined);
            }
          }
          online = now;
          first = false;
          await alertOwner();
        } catch (error) {
          bb.log.warn(`tick failed: ${errText(error)}`);
        }
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, TICK_MS);
          signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
    },
  });

  const HOOKS = { trusted: 'разрешены', waiting: 'ждут разрешения', missing: 'не зарегистрированы', unknown: 'не удалось узнать' };
  const line = (s: Stored) => {
    const when = new Date(s.lastRunAt).toISOString().replace('T', ' ').slice(0, 16);
    if (s.error !== null || !s.result) return `${s.hostName}: ошибка вызова (${when}) — ${s.error}${s.result?.versionAfter ? `; раньше стоял context-mode ${s.result.versionAfter}` : ''}`;
    const r = s.result;
    const agents = r.agents.map(a => `${a.id}=${a.status}${a.detail ? ` (${a.detail})` : ''}`).join(' ');
    const skipped = s.bad?.length ? ` (пропущены после отката: ${s.bad.join(', ')})` : '';
    return `${s.hostName}: ${r.state} (${when}) context-mode ${r.versionAfter ?? '—'}, Node ${r.nodeVersion ?? '—'} [${agents || r.clis.join(',') || 'нет CLI'}] — ${r.message}${skipped}${r.codexHooks ? `; хуки Codex: ${HOOKS[r.codexHooks.status]}${r.codexHooks.waiting.length ? ` (${r.codexHooks.waiting.join(', ')})` : ''}` : ''}`;
  };

  const resolveHosts = async (machine: string | undefined) => {
    const hosts = (await bb.sdk.hosts.list()).filter(h => h.status === 'connected');
    if (!machine) return hosts;
    const found = hosts.filter(h => h.id === machine || h.name === machine);
    if (!found.length) throw new PluginCliError(`подключённая машина «${machine}» не найдена`, { code: 'host_not_found' });
    return found;
  };

  const machineOpt = { type: 'string', description: 'ID или имя машины (по умолчанию все подключённые)' } as const;
  const jsonOpt = { type: 'boolean', description: 'JSON' } as const;

  bb.rpc.register(rpcContract, { summary: () => machines() });

  bb.cli.register(
    defineCli({
      name: 'context-mode-rollout',
      summary: 'context-mode во всех агентах BB на всех машинах (Claude Code, Codex, Antigravity и др.): состояние, сухой прогон, установка',
      commands: {
        status: cliCommand({
          summary: 'Последний результат автоустановки по каждой машине',
          options: { json: jsonOpt },
          async run(input) {
            const { autoInstall } = await config();
            const t = await target();
            const all = await Promise.all((await kv.list(KEY)).map(async key => (await kv.get(key)) as Stored));
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify({ autoInstall, target: t, hosts: all }, null, 2) };
            const head = `Автоустановка: ${autoInstall ? 'включена' : 'выключена'}; целевая версия ${t.version} (${t.source})`;
            return { exitCode: 0, stdout: [head, ...(all.length ? all.map(line) : ['Машины ещё не проверялись.'])].join('\n') };
          },
        }),
        check: cliCommand({
          summary: 'Сухой прогон на машине: что поставил бы установщик (ничего не меняет)',
          options: { machine: machineOpt, verify: { type: 'boolean', description: 'Также запустить context-mode doctor (около минуты)' }, json: jsonOpt },
          async run(input) {
            const hosts = await resolveHosts(input.options.machine);
            const out = await Promise.all(hosts.map(h => ensure(h.id, h.name, false, Boolean(input.options.verify))));
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(out, null, 2) };
            return { exitCode: out.every(s => s.ok) ? 0 : 1, stdout: out.map(line).join('\n') };
          },
        }),
        apply: cliCommand({
          summary: 'Установить/починить сейчас и проверить doctor',
          options: { machine: machineOpt, json: jsonOpt },
          async run(input) {
            const hosts = await resolveHosts(input.options.machine);
            const out = await Promise.all(hosts.map(h => ensure(h.id, h.name, true, true)));
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(out, null, 2) };
            return { exitCode: out.every(s => s.ok) ? 0 : 1, stdout: out.map(line).join('\n') };
          },
        }),
      },
    }),
  );
}
