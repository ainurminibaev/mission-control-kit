import { z } from "zod";

const machineSchema = z.object({ hostId: z.string(), name: z.string(), connected: z.boolean(), version: z.string().nullable(), checkedAt: z.number(),
  state: z.string(), hooks: z.string().nullable(), problems: z.array(z.object({ text: z.string() })), canUpdate: z.boolean().default(false) });
export type Machine = z.infer<typeof machineSchema>;
/** Ответ `summary` плагина, который сам ведёт свой инструмент. Читается терпимо: новая версия может добавить поля. */
export const summarySchema = z.object({ target: z.string(), latest: z.string().nullable().default(null), machines: z.array(machineSchema) });
/** Одна строка общего списка. `how` — кто ставит новую версию. */
export const toolSchema = summarySchema.extend({ id: z.string(), name: z.string(), how: z.string(), custom: z.boolean() });
export type Tool = z.infer<typeof toolSchema>;
export const toolsSchema = z.object({ items: z.array(toolSchema), problems: z.array(z.string()) });
export type Tools = z.infer<typeof toolsSchema>;

/** One machine in plain words: the version there and what is wrong, if anything. */
export function machineNote(machine: Machine, target: string): string {
  const notes = machine.problems.map((problem) => problem.text);
  if (!notes.length && machine.version === null) notes.push(machine.state === "no-agents" ? "нет Claude Code и Codex" : "ещё не проверено");
  if (!notes.length && machine.version !== target && !machine.connected) notes.push("обновится, когда машина подключится");
  if (!notes.length && machine.canUpdate) notes.push("нужно обновить");
  if (!machine.connected) notes.push("не на связи");
  return notes.join("; ");
}
export function toolLines(tools: Tools): string[] {
  return [...tools.items.flatMap((tool) => [
    `${tool.name} (актуальная ${tool.target}; ${tool.how})${tool.latest ? ` — вышла ${tool.latest}` : ""}:`,
    ...tool.machines.map((machine) => {
      const note = machineNote(machine, tool.target);
      return `  ${machine.problems.length ? "!" : "·"} ${machine.name}: ${machine.version ?? "—"}${note ? ` — ${note}` : ""}`;
    })]), ...tools.problems.map((problem) => `! ${problem}`)];
}
