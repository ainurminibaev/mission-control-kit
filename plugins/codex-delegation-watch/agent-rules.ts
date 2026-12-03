// Правила исполнителя Codex (0.4.0): блок инструкций только для тредов Codex.
// Один источник текста — codex/AGENTS.codex-worker.md: его же ставит в
// глобальные инструкции Codex скрипт codex/install-rules.mjs.

import { readFileSync } from "node:fs";
import { isCascadeProvider } from "./cascade-passport.ts";

export const SKILLS = ["codex-delegation"] as const;
/** Рядом с исходником и на уровень выше: собранный сервер лежит в dist/. */
export const RULES_FILES = [
  new URL("./codex/AGENTS.codex-worker.md", import.meta.url),
  new URL("../codex/AGENTS.codex-worker.md", import.meta.url),
];

/** Текст правил из первого найденного файла; ни одного нет — null, и блок не добавляется. */
export function loadRules(files: readonly URL[] = RULES_FILES): string | null {
  for (const file of files) {
    try {
      const text = readFileSync(file, "utf8").trim();
      if (text !== "") return text;
    } catch {
      // следующий вариант
    }
  }
  return null;
}

/** Блок для треда Codex в BB: правила и кто здесь постановщик. */
export function codexRules(rules: string, hasParent: boolean): string {
  const boss = hasParent
    ? "В BB задачу поставил родительский тред: вопросы и согласование — ему."
    : "У этого треда нет родительского: задачу поставил пользователь, вопросы — ему.";
  return `${rules}\n\n${boss}`;
}

export interface RulesContext {
  thread: { id: string; parentThreadId: string | null };
  provider: { id: string };
}

/**
 * Конфигурация агента: навык плагина — всем тредам (configure фильтрует
 * навыки плагина, без него навык пропал бы), правила — только Codex.
 * `cascadeStep` — известная ступень треда каскада (синхронный кэш паспорта),
 * null — неизвестна: тогда правил нет.
 */
export function agentConfiguration(ctx: RulesContext, cascadeStep: string | null, rules: string | null): { tools: string[]; skills: string[]; instructions?: string } {
  const codex = ctx.provider.id === "codex" || (isCascadeProvider(ctx.provider.id) && cascadeStep === "codex");
  const base = { tools: [] as string[], skills: [...SKILLS] };
  return codex && rules !== null ? { ...base, instructions: codexRules(rules, ctx.thread.parentThreadId !== null) } : base;
}
