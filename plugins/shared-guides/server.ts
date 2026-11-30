import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Skills live in skills/ (BB loads them from the manifest). The only runtime
// piece is one short trigger appended to every thread's instructions: the
// global Custom instructions field is full (4096 characters).
export const PROJECT_MEMORY = `[project memory]
Что стоит помнить о проекте (решения, договорённости, как запускать, грабли) — сохраняй в файлах проекта так, как принято в нём (AGENTS.md, docs/, ADR, README). Места нет — сам предложи владельцу, куда, одной строкой. Авто-память агента (~/.claude, ~/.codex) привязана к машине и не в Git — её не считай хранилищем, полезное переноси в проект. Личное межпроектное — в базу знаний. Подробности — навык project-memory.
[/project memory]`;

export default async function sharedGuides(bb: BbPluginApi) {
  bb.agents.contributeInstructions(() => PROJECT_MEMORY);
}
