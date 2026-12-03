import assert from "node:assert/strict";
import test from "node:test";
import plugin, { PROJECT_MEMORY } from "./server.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Fake host: settings and the instruction provider only.
async function load(initial: { mapProject: string; mapLocation: string }) {
  let provider: ((ctx: { threadId: string; projectId: string }) => string | null) | undefined;
  let change: ((next: typeof initial) => void) | undefined;
  const bb = {
    settings: { define: () => ({ get: async () => initial, onChange: (h: typeof change) => { change = h; } }) },
    agents: { contributeInstructions: (p: typeof provider) => { provider = p; } },
  } as unknown as BbPluginApi;
  await plugin(bb);
  return {
    text: () => provider!({ threadId: "thr_test", projectId: "proj_test" }),
    update: (next: typeof initial) => change?.(next),
  };
}

test("empty setting: only the project memory block", async () => {
  const h = await load({ mapProject: "", mapLocation: "" });
  assert.equal(h.text(), PROJECT_MEMORY);
  assert.ok(!h.text()!.includes("[infrastructure map]"));
});

test("configured map: both blocks, short map block with name and place", async () => {
  const h = await load({ mapProject: "Карта", mapLocation: "на сервере: /x" });
  const text = h.text()!;
  assert.ok(text.startsWith(PROJECT_MEMORY));
  const map = text.slice(text.indexOf("[infrastructure map]"));
  assert.ok(map.includes("«Карта» (на сервере: /x)"));
  assert.ok(map.includes("машины-и-доступы.md"));
  assert.ok(map.includes("INFRASTRUCTURE.md"));
  assert.ok(map.includes("map/README.md"));
  assert.ok(map.includes("навык infrastructure-map"));
  assert.ok(map.endsWith("[/infrastructure map]"));
  assert.ok(map.length <= 520, `map block is ${map.length} chars`);
});

test("setting change applies to the next thread; clearing removes the block", async () => {
  const h = await load({ mapProject: "", mapLocation: "" });
  h.update({ mapProject: "Карта", mapLocation: "" });
  assert.ok(h.text()!.includes("проекте BB «Карта»: карта"));
  assert.ok(!h.text()!.includes("()"));
  h.update({ mapProject: "  ", mapLocation: "x" });
  assert.equal(h.text(), PROJECT_MEMORY);
});
