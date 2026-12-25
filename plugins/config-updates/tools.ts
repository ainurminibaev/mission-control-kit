import type { MachineTools } from "./server";

type Machine = MachineTools["machines"][number];

/** One machine in plain words: the version there and what is wrong, if anything. */
export function machineNote(machine: Machine, target: string): string {
  const notes = machine.problems.map((problem) => problem.text);
  if (!notes.length && machine.version === null) notes.push(machine.state === "no-agents" ? "нет Claude Code и Codex" : "ещё не проверено");
  if (!notes.length && machine.version !== target && !machine.connected) notes.push("обновится, когда машина подключится");
  if (!machine.connected) notes.push("не на связи");
  return notes.join("; ");
}

export function toolLines(tools: MachineTools | null): string[] {
  if (!tools) return [];
  return [`${tools.name} (актуальная ${tools.target}):`, ...tools.machines.map((machine) => {
    const note = machineNote(machine, tools.target);
    return `  ${machine.problems.length ? "!" : "·"} ${machine.name}: ${machine.version ?? "—"}${note ? ` — ${note}` : ""}`;
  })];
}
