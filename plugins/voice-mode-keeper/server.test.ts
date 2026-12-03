import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { resolveCli } from "./server";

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
