import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Skills live in skills/ (BB loads them from the manifest). The runtime piece
// is short triggers appended to every thread's instructions: the global Custom
// instructions field is full (4096 characters).
export const PROJECT_MEMORY = `[project memory]
Память проекта веди в разделе «## Память проекта» в AGENTS.md. Строка индекса: - [Название](docs/memory/<slug>.md) — суть одной фразой. Около 40 строк максимум; более объёмный материал переносится в docs/, README или INFRASTRUCTURE.md. У заметки поля type, date и source, затем факт или правило, «Почему» и «Как применять».
В командном проекте сохраняй общее для команды, личное по проекту — в личной части проекта, межпроектное — через kb_search и kb_add. Чувствительное личное оставь на решение владельца. Указывай только место ключа и порядок доступа. Общие правила из блоков BB не дублируй. Авто-память CLI должна быть выключена: не пиши в ~/.claude/projects/*/memory и Codex memories. Формат и шаблон — в навыке project-memory.
[/project memory]`;

// A recommendation, not an order: the thread picks the tests itself.
export const TESTING = `[testing]
Пишешь, меняешь или запускаешь тесты, планируешь проверку или выпуск, либо полный прогон идёт дольше 10 минут – сначала открой навык testing: уровень теста выбираешь сам по модулю, время прогонов записываешь.
[/testing]`;

// inline-vis (BB 0.51.0) loads a file page's neighbours from a sandboxed frame
// without the remote login cookie; the skill packs them into the page.
// BB 0.52.0 embeds them itself when the experiment below is on: no block then.
export const EMBED_EXPERIMENT = "inlineVisEmbedAssets";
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

export function instructions(settings: MapSettings, embedsAssets = false): string {
  const blocks = [PROJECT_MEMORY, TESTING];
  if (!embedsAssets) blocks.push(INLINE_VIS);
  const map = infrastructureMap(settings);
  if (map) blocks.push(map);
  return blocks.join("\n\n");
}

// BB older than 0.52.0 has no experiment API: keep the block there.
export function embedsAssets(bb: unknown): boolean {
  const read = (bb as { experimental_experiment?: (key: string) => boolean }).experimental_experiment;
  if (typeof read !== "function") return false;
  try { return read.call(bb, EMBED_EXPERIMENT) === true; } catch { return false; }
}

export default async function sharedGuides(bb: BbPluginApi) {
  // Read in the factory: BB reloads the plugin when this experiment changes.
  const embed = embedsAssets(bb);
  const settings = bb.settings.define({
    mapProject: { type: "string", label: "Карта инфраструктуры: название проекта BB (пусто — блок [infrastructure map] не добавляется)", default: "" },
    mapLocation: { type: "string", label: "Карта инфраструктуры: где лежит проект (машина и папка, необязательно)", default: "" },
  });
  // contributeInstructions must be synchronous: keep the last known settings.
  let current: MapSettings = { mapProject: "", mapLocation: "" };
  try { current = await settings.get(); } catch { /* keep project memory only */ }
  settings.onChange((next) => { current = next; });
  bb.agents.contributeInstructions(() => instructions(current, embed));
}
