import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Skills live in skills/ (BB loads them from the manifest). The runtime piece
// is short triggers appended to every thread's instructions: the global Custom
// instructions field is full (4096 characters).
export const PROJECT_MEMORY = `[project memory]
Что стоит помнить о проекте (решения, договорённости, как запускать, грабли) — сохраняй в файлах проекта так, как принято в нём (AGENTS.md, docs/, ADR, README). Места нет — сам предложи владельцу, куда, одной строкой. Авто-память агента (~/.claude, ~/.codex) привязана к машине и не в Git — её не считай хранилищем, полезное переноси в проект. Личное межпроектное — в базу знаний. Подробности — навык project-memory.
[/project memory]`;

// inline-vis (BB 0.51.0) loads a file page's neighbours from a sandboxed frame
// without the remote login cookie; the skill packs them into the page.
export const INLINE_VIS = `[inline-vis files]
HTML-файл с соседними картинками, CSS или JS показывай в inline-vis только упакованным — навык inline-vis-pack: при удалённом BB соседние файлы иначе не грузятся.
[/inline-vis files]`;

export interface MapSettings { mapProject: string; mapLocation: string }

// The infrastructure map is personal (a private BB project), so its name and
// place come from this plugin's settings; nothing is shown until they are set.
export function infrastructureMap({ mapProject, mapLocation }: MapSettings): string | null {
  const name = (mapProject ?? "").trim();
  if (!name) return null;
  const place = (mapLocation ?? "").trim();
  return `[infrastructure map]
Машины, серверы и доступы — в проекте BB «${name}»${place ? ` (${place})` : ""}: карта map/README.md собирается сама из INFRASTRUCTURE.md проектов и того, что знает BB; машины-и-доступы.md — доступы между машинами BB. Ищешь доступ — сначала туда. Меняешь сервер, деплой, доступ или MCP проекта — правь его INFRASTRUCTURE.md; доступ между машинами BB — машины-и-доступы.md. Без секретов. Подробности — навык infrastructure-map.
[/infrastructure map]`;
}

export function instructions(settings: MapSettings): string {
  const map = infrastructureMap(settings);
  const base = `${PROJECT_MEMORY}\n\n${INLINE_VIS}`;
  return map ? `${base}\n\n${map}` : base;
}

export default async function sharedGuides(bb: BbPluginApi) {
  const settings = bb.settings.define({
    mapProject: { type: "string", label: "Карта инфраструктуры: название проекта BB (пусто — блок [infrastructure map] не добавляется)", default: "" },
    mapLocation: { type: "string", label: "Карта инфраструктуры: где лежит проект (машина и папка, необязательно)", default: "" },
  });
  // contributeInstructions must be synchronous: keep the last known settings.
  let current: MapSettings = { mapProject: "", mapLocation: "" };
  try { current = await settings.get(); } catch { /* keep project memory only */ }
  settings.onChange((next) => { current = next; });
  bb.agents.contributeInstructions(() => instructions(current));
}
