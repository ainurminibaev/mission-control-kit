import assert from "node:assert/strict";
import test from "node:test";
import plugin, { INLINE_VIS, PROJECT_MEMORY } from "./server.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Fake host: settings and the instruction provider only.
async function load(initial: { mapProject: string; mapLocation: string }, experiments?: string[]) {
  let provider: ((ctx: { threadId: string; projectId: string }) => string | null) | undefined;
  let change: ((next: typeof initial) => void) | undefined;
  const bb = {
    settings: { define: () => ({ get: async () => initial, onChange: (h: typeof change) => { change = h; } }) },
    agents: { contributeInstructions: (p: typeof provider) => { provider = p; } },
    ...(experiments ? { experimental_experiment: (key: string) => experiments.includes(key) } : {}),
  } as unknown as BbPluginApi;
  await plugin(bb);
  return {
    text: () => provider!({ threadId: "thr_test", projectId: "proj_test" }),
    update: (next: typeof initial) => change?.(next),
  };
}

const BASE = `${PROJECT_MEMORY}\n\n${INLINE_VIS}`;

test("empty setting: project memory and inline-vis blocks only", async () => {
  const h = await load({ mapProject: "", mapLocation: "" });
  assert.equal(h.text(), BASE);
  assert.ok(!h.text()!.includes("[infrastructure map]"));
});

test("configured map: both blocks, short map block with name and place", async () => {
  const h = await load({ mapProject: "Карта", mapLocation: "на сервере: /x" });
  const text = h.text()!;
  assert.ok(text.startsWith(BASE));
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
  assert.equal(h.text(), BASE);
});

test("inline-vis block is short and names the skill", () => {
  assert.ok(INLINE_VIS.includes("навык inline-vis-pack"));
  assert.ok(INLINE_VIS.endsWith("[/inline-vis files]"));
  assert.ok(INLINE_VIS.length <= 220, `inline-vis block is ${INLINE_VIS.length} chars`);
});

test("instruction provider contributes the file-based memory policy", async () => {
  const h = await load({ mapProject: "", mapLocation: "" });
  const text = h.text()!;
  assert.ok(text.includes("## Память проекта"));
  assert.ok(text.includes("[Название](docs/memory/<slug>.md) — суть одной фразой"));
  assert.ok(text.includes("type, date и source"));
  assert.ok(text.includes("kb_search и kb_add"));
  assert.ok(text.includes("не пиши в ~/.claude/projects/*/memory и Codex memories"));
});

test("BB embeds inline-vis assets: no inline-vis block, the rest stays", async () => {
  const h = await load({ mapProject: "Карта", mapLocation: "" }, ["inlineVisEmbedAssets"]);
  const text = h.text()!;
  assert.ok(text.startsWith(PROJECT_MEMORY));
  assert.ok(!text.includes("[inline-vis files]"));
  assert.ok(text.includes("[infrastructure map]"));
});

test("experiment off or unknown BB API: inline-vis block stays", async () => {
  assert.equal((await load({ mapProject: "", mapLocation: "" }, [])).text(), BASE);
  assert.equal((await load({ mapProject: "", mapLocation: "" })).text(), BASE);
});
