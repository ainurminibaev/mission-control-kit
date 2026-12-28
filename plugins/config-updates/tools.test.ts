import { test } from "node:test";
import assert from "node:assert/strict";
import { toolLines } from "./tools.ts";

const machine = (extra: object) => ({ hostId: "h", name: "A", connected: true, version: "2.2.24", checkedAt: 1, state: "ok", hooks: null, problems: [], canUpdate: false, ...extra });

test("machine versions in plain words; nothing without the rollout plugin", () => {
  assert.deepEqual(toolLines({ items: [], problems: [] }), []);
  const lines = toolLines({ problems: [], items: [{ id: "context-mode", name: "context-mode", how: "обновляется само", custom: false, latest: null, target: "2.2.24", machines: [machine({}), machine({ name: "B", connected: false, version: "2.2.20" }),
    machine({ name: "C", version: null, state: "problem", problems: [{ text: "не обновляется: не найден Node.js" }] }), machine({ name: "D", version: null, state: "no-agents" })] }] });
  assert.deepEqual(lines.slice(1), ["  · A: 2.2.24", "  · B: 2.2.20 — обновится, когда машина подключится; не на связи",
    "  ! C: — — не обновляется: не найден Node.js", "  · D: — — нет Claude Code и Codex"]);
});
