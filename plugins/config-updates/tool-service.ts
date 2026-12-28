import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract } from "./host-contract.ts";
import { summarySchema, type Machine, type Tool, type Tools } from "./tools.ts";
import { compareVersions, freeId, latestFrom, latestUrl, parseTracked, RESERVED, trackedSchema, upstreamOf, versionIn, type Tracked } from "./tracked.ts";

/** Инструменты, у которых есть свой плагин: он знает, как их ставить, здесь только общий список. */
const OWNED = [
  { id: "context-mode", name: "Context Mode", plugin: "context-mode-rollout", how: "обновляется само" },
  { id: "freehand", name: "Freehand", plugin: "freehand-icons", how: "обновление кнопкой" },
];
const KODAFORGE = { plugin: "kodaforge", source: "github:Kodaks94/bb-plugin-kodaforge" };
const FRESH_MS = 6 * 3_600_000;

export function createTools(bb: BbPluginApi, setting: { read(): Promise<string>; write(value: string): Promise<void> }) {
  const client = bb.hosts.experimental_client({ contract: hostContract });
  const releases = new Map<string, { at: number; version: string }>();
  async function latest(source: string): Promise<string | null> {
    const saved = releases.get(source);
    if (saved && Date.now() - saved.at < FRESH_MS) return saved.version;
    const version = await fetch(latestUrl(source), { headers: { "user-agent": "bb-plugin-config-updates" }, signal: AbortSignal.timeout(8_000) })
      .then(async (r) => r.ok ? latestFrom(source, await r.json()) : null).catch(() => null);
    if (version) releases.set(source, { at: Date.now(), version });
    return version ?? saved?.version ?? null;
  }
  const row = (host: { id: string; name: string }, extra: Partial<Machine>): Machine =>
    ({ hostId: host.id, name: host.name, connected: true, version: null, checkedAt: Date.now(), state: "ok", hooks: null, problems: [], canUpdate: false, ...extra });

  async function owned(entry: typeof OWNED[number]): Promise<Tool | null> {
    try {
      const summary = await bb.sdk.plugins.callRpc({ pluginId: entry.plugin, method: "summary", input: null, outputSchema: summarySchema });
      return { id: entry.id, name: entry.name, how: entry.how, custom: false, ...summary };
    } catch { return null; } // плагин не установлен или старее
  }
  /** Плагин BB из нашего форка: новую версию автора сливает агент, о ней предупреждает Plugin Keeper. */
  async function kodaforge(): Promise<Tool | null> {
    const plugin = (await bb.sdk.plugins.list().catch(() => null))?.plugins.find((p) => p.id === KODAFORGE.plugin);
    if (!plugin?.version) return null;
    const upstream = await latest(KODAFORGE.source);
    const newer = upstream !== null && compareVersions(upstream, upstreamOf(plugin.version)) > 0;
    return { id: "kodaforge", name: "KodaForge", custom: false, target: plugin.version, latest: newer ? upstream : null,
      how: "новую версию автора вливает агент, дальше ставит BB", machines: [row({ id: "server", name: "Сервер BB" }, { version: plugin.version })] };
  }
  async function custom(item: Tracked): Promise<Tool> {
    const [target, hosts] = await Promise.all([latest(item.latest), bb.sdk.hosts.list()]);
    const machines = await Promise.all(hosts.filter((h) => h.status === "connected").map(async (h) => {
      try {
        const { code, output } = await client.call("run", { command: item.command, timeoutMs: 15_000 }, { hostId: h.id, signal: AbortSignal.timeout(25_000) });
        if (code === 127) return []; // на этой машине инструмента нет
        const version = versionIn(output);
        if (code !== 0 || !version) return [row(h, { state: "problem", problems: [{ text: "команда не вернула версию" }] })];
        return [row(h, { version, canUpdate: !!item.update && target !== null && compareVersions(target, version) > 0 })];
      } catch { return [row(h, { state: "problem", problems: [{ text: "машина не ответила" }] })]; }
    }));
    return { id: item.id, name: item.name, custom: true, target: target ?? "неизвестна", latest: null,
      how: item.update ? "обновление кнопкой" : "обновляете вы", machines: machines.flat() };
  }
  async function list(): Promise<Tools> {
    const { items, problems } = parseTracked(await setting.read());
    const found = await Promise.all([...OWNED.map(owned), kodaforge(), ...items.map(custom)]);
    return { items: found.filter((tool): tool is Tool => tool !== null), problems };
  }

  const running = new Map<string, Promise<void>>();
  async function install(id: string, hostId: string): Promise<void> {
    const entry = OWNED.find((tool) => tool.id === id);
    if (entry) {
      const result = await bb.sdk.plugins.callRpc({ pluginId: entry.plugin, method: "update", input: { hostId }, outputSchema: z.object({ ok: z.boolean(), error: z.string().nullable() }), signal: AbortSignal.timeout(320_000) });
      if (!result.ok) throw new Error(result.error ?? "Обновление не удалось");
      return;
    }
    const item = parseTracked(await setting.read()).items.find((tool) => tool.id === id);
    if (!item?.update) throw new Error("Для этого инструмента команда обновления не задана");
    const version = await latest(item.latest);
    if (!version) throw new Error("Не удалось узнать последнюю версию");
    const { code, output } = await client.call("run", { command: item.update.replaceAll("{version}", version), timeoutMs: 300_000 }, { hostId, signal: AbortSignal.timeout(320_000) });
    if (code !== 0) throw new Error(`Команда завершилась с кодом ${code}: ${output.trim().split("\n").at(-1)?.slice(0, 200) ?? ""}`);
  }
  /** Одно обновление инструмента на машине одновременно. */
  async function update(id: string, hostId: string): Promise<Tools> {
    const key = `${id}:${hostId}`;
    const job = running.get(key) ?? install(id, hostId).finally(() => running.delete(key));
    running.set(key, job);
    await job;
    return list();
  }
  async function save(change: (items: unknown[]) => unknown[]): Promise<Tools> {
    const text = await setting.read();
    const raw: unknown = text.trim() ? JSON.parse(text) : [];
    if (!Array.isArray(raw)) throw new Error("Список инструментов в настройках испорчен: исправьте его там");
    await setting.write(JSON.stringify(change(raw), null, 2));
    return list();
  }
  async function add(input: Omit<Tracked, "id">): Promise<Tools> {
    return save((items) => [...items, trackedSchema.parse({ ...input, id: freeId(input.name, [...RESERVED, ...items.map((item) => String((item as { id?: unknown } | null)?.id))]) })]);
  }
  const remove = (id: string) => save((items) => items.filter((item) => (item as { id?: unknown } | null)?.id !== id));

  /** Раз в сутки: одно push-уведомление на новую версию. О Context Mode и KodaForge сообщают их сторожа. */
  async function announce(): Promise<void> {
    const told = (await bb.storage.kv.get<Record<string, string>>("told-tools")) ?? {};
    const news = (await list()).items.filter((tool) => tool.id === "freehand" || tool.custom).flatMap((tool) => {
      const version = tool.latest ?? (tool.machines.some((m) => m.version && versionIn(tool.target) && compareVersions(tool.target, m.version) > 0) ? tool.target : null);
      return version && told[tool.id] !== version ? [{ id: tool.id, version, text: `${tool.name} ${version}` }] : [];
    });
    if (!news.length) return;
    await bb.sdk.plugins.callRpc({ pluginId: "push-notifications", method: "notifications.send", outputSchema: z.unknown(),
      input: { title: "Вышли новые версии", body: `${news.map((n) => n.text).join(", ")}. Настройки → Обновления доработок`.slice(0, 180) } });
    await bb.storage.kv.set("told-tools", { ...told, ...Object.fromEntries(news.map((n) => [n.id, n.version])) });
  }
  return { list, update, add, remove, announce };
}
