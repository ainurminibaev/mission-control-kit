import { z } from "zod";

/** Где узнать последнюю версию: теги GitHub, npm или PyPI. */
const SOURCE = /^(github:[\w.-]+\/[\w.-]+|npm:(@[\w.-]+\/)?[\w.-]+|pypi:[\w.-]+)$/;
/** Инструмент, добавленный пользователем: чем узнать версию на машине, где новая, чем обновить. */
export const trackedSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,40}$/), name: z.string().trim().min(1).max(60),
  command: z.string().trim().min(1).max(300), latest: z.string().trim().regex(SOURCE),
  /** Пусто — обновляет человек; `{version}` заменяется новой версией. */
  update: z.string().trim().max(500).default(""),
});
export type Tracked = z.infer<typeof trackedSchema>;
export const RESERVED = ["context-mode", "freehand", "kodaforge"];

/** Настройка `trackedTools`. Негодная запись пропускается с причиной, остальные работают. */
export function parseTracked(text: string): { items: Tracked[]; problems: string[] } {
  if (!text.trim()) return { items: [], problems: [] };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return { items: [], problems: ["Список инструментов — не JSON"] }; }
  if (!Array.isArray(raw)) return { items: [], problems: ["Список инструментов должен быть массивом"] };
  const items: Tracked[] = [], problems: string[] = [];
  raw.forEach((entry, index) => {
    const parsed = trackedSchema.safeParse(entry);
    if (!parsed.success) problems.push(`Запись ${index + 1}: неверное поле ${parsed.error.issues[0]?.path.join(".") || "—"}`);
    else if (RESERVED.includes(parsed.data.id) || items.some((item) => item.id === parsed.data.id)) problems.push(`Запись ${index + 1}: «${parsed.data.id}» уже есть`);
    else items.push(parsed.data);
  });
  return { items, problems };
}
/** ID из названия; кириллица и знаки дают запасной номер. */
export function freeId(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "tool";
  for (let n = 1; ; n += 1) { const id = n === 1 ? base : `${base}-${n}`; if (!taken.includes(id)) return id; }
}

const VERSION = /\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.]+)?/;
export const versionIn = (output: string): string | null => VERSION.exec(output)?.[0] ?? null;
export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => { const [core = "", pre = ""] = v.split(/-(.*)/s); return { n: core.split(".").map(Number), pre }; }) as [{ n: number[]; pre: string }, { n: number[]; pre: string }];
  for (let i = 0; i < 3; i += 1) if ((x.n[i] ?? 0) !== (y.n[i] ?? 0)) return (x.n[i] ?? 0) - (y.n[i] ?? 0);
  return x.pre === y.pre ? 0 : !x.pre ? 1 : !y.pre ? -1 : x.pre < y.pre ? -1 : 1;
}
/** Форк KodaForge: патч = (патч автора + 1) × 100 + сборка (`scripts/plugin_fork.py`) → версия автора. */
export function upstreamOf(version: string): string {
  const [major, minor, patch = 0] = version.split(".").map(Number);
  return patch >= 100 ? `${major}.${minor}.${Math.floor(patch / 100) - 1}` : version;
}

export function latestUrl(source: string): string {
  const [kind, name] = [source.slice(0, source.indexOf(":")), source.slice(source.indexOf(":") + 1)];
  return kind === "github" ? `https://api.github.com/repos/${name}/tags?per_page=100`
    : kind === "npm" ? `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest` : `https://pypi.org/pypi/${name}/json`;
}
/** Последняя стабильная версия из ответа источника; незнакомая форма — null. */
export function latestFrom(source: string, body: unknown): string | null {
  if (source.startsWith("github:")) {
    const versions = (Array.isArray(body) ? body : []).flatMap((tag) => { const m = /^v?(\d+\.\d+\.\d+)$/.exec(String((tag as { name?: unknown } | null)?.name ?? "")); return m ? [m[1]!] : []; });
    return versions.sort(compareVersions).at(-1) ?? null;
  }
  const root = (body ?? {}) as { version?: unknown; info?: { version?: unknown } };
  const version = source.startsWith("npm:") ? root.version : root.info?.version;
  return typeof version === "string" ? versionIn(version) : null;
}
