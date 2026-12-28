import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import keeper, { resolveCli } from "./server";

const waiting = vi.hoisted(() => ({ next: async () => {} }));
vi.mock("node:timers/promises", () => ({ setTimeout: () => waiting.next() }));
vi.mock("./queue-keeper", () => ({ createQueueKeeper: async () => ({ status: () => null, repair: async () => null, check: async () => {} }) }));

function fakeBb(): string {
  const dir = mkdtempSync(join(tmpdir(), "keeper-cli-"));
  const path = join(dir, "bb");
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return dir;
}

describe("resolveCli", () => {
  it("uses the configured path while it exists", () => {
    const dir = fakeBb();
    expect(resolveCli(join(dir, "bb"), { PATH: "" })).toBe(join(dir, "bb"));
  });

  it("falls back to BB_CLI and then PATH when the saved path is gone after a BB update", () => {
    const stale = "/nonexistent/app-versions/0.49.0/host-daemon/dist/bb";
    const fromEnv = fakeBb();
    expect(resolveCli(stale, { BB_CLI: join(fromEnv, "bb"), PATH: "" })).toBe(join(fromEnv, "bb"));
    const onPath = fakeBb();
    expect(resolveCli(stale, { PATH: ["/nonexistent", onPath].join(delimiter) })).toBe(join(onPath, "bb"));
    expect(resolveCli("", { PATH: onPath })).toBe(join(onPath, "bb"));
  });

  it("returns empty when no CLI is found", () => {
    expect(resolveCli("/nonexistent/bb", { PATH: "/nonexistent" })).toBe("");
  });
});

describe("a check that fails", () => {
  it("warns only after three failures in a row and withdraws the warning after a good pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keeper-loop-"));
    const python = join(dir, "python");
    writeFileSync(python, `#!/bin/sh\necho '{"state":"ready","message":"ok","version":"1"}'\n`);
    chmodSync(python, 0o755);
    const states: string[] = [];
    // Passes: good, 1 failure, good, 3 failures, good.
    const passes = [true, false, true, false, false, false, true];
    const controller = new AbortController();
    let service: { start(signal: AbortSignal): Promise<void> } | undefined;
    let rpc: { status(): { state: string } } | undefined;
    let pass = -1;
    waiting.next = async () => { states.push(rpc!.status().state); if (states.length === passes.length) controller.abort(); };
    const plugin = { id: "voice-mode", enabled: true, rootDir: dir, version: "1" };
    let voiceCheck = true;
    const values: Record<string, unknown> = {};
    const bb = {
      settings: { define: () => ({ get: async () => ({ cliPath: join(fakeBb(), "bb"), pythonPath: python, forceRules: "", retirementNoticeThread: "", ...values }) }) },
      storage: { kv: { get: async () => undefined, set: async () => {} } },
      realtime: { publish: () => {} }, log: { info: () => {}, warn: () => {} }, server: { loopbackBaseUrl: "http://127.0.0.1:1" },
      rpc: { register: (_: unknown, handlers: typeof rpc) => { rpc = handlers; } },
      background: { service: (_: string, value: typeof service) => { service = value; }, schedule: () => {} },
      sdk: { plugins: {
        list: async () => {
          // The loop lists plugins for Voice Mode first, then for the kept ones.
          if (voiceCheck) { pass += 1; voiceCheck = false; if (!passes[pass]) throw new Error("BB is busy"); return { plugins: [plugin] }; }
          return { plugins: [] };
        },
        experimental_updateJobs: { list: async () => [] }, getSettings: async () => ({ values: {}, schema: {} }), updateSettings: async () => {},
      } },
    };
    const wait = waiting.next;
    waiting.next = async () => { voiceCheck = true; await wait(); };
    await keeper(bb as never);
    await service!.start(controller.signal);
    expect(states).toEqual(["ready", "ready", "ready", "ready", "ready", "attention", "ready"]);
  }, 20_000);
});
