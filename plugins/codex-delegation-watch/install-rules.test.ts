import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// @ts-expect-error — plain .mjs script without types
import { BEGIN, END, locate } from "./codex/install-rules.mjs";

const SCRIPT = fileURLToPath(new URL("./codex/install-rules.mjs", import.meta.url));
const RULES = readFileSync(new URL("./codex/AGENTS.codex-worker.md", import.meta.url), "utf8").trim();

function withHome(fn: (home: string, file: string) => void) {
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  try { fn(home, join(home, "AGENTS.md")); } finally { rmSync(home, { recursive: true, force: true }); }
}
const run = (home: string, ...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, CODEX_HOME: home }, encoding: "utf8" });

test("apply creates the block in an empty CODEX_HOME, check passes, repeat changes nothing", () => withHome((home, file) => {
  assert.equal(run(home, "--check").status, 1);
  assert.equal(run(home, "--apply").status, 0);
  const once = readFileSync(file, "utf8");
  assert.ok(once.startsWith(BEGIN) && once.includes(RULES) && once.trimEnd().endsWith(END));
  assert.equal(run(home, "--check").status, 0);
  assert.equal(run(home, "--apply").status, 0);
  assert.equal(readFileSync(file, "utf8"), once);
}));

test("foreign text is kept; remove restores the file exactly", () => withHome((home, file) => {
  const own = "# Мои правила\n\nОтвечай по-русски.\n";
  writeFileSync(file, own);
  run(home, "--apply");
  const applied = readFileSync(file, "utf8");
  assert.ok(applied.startsWith(own.trimEnd()));
  assert.equal(run(home, "--remove").status, 0);
  assert.equal(readFileSync(file, "utf8"), own);
}));

test("an outdated block is replaced in place, text around it survives", () => withHome((home, file) => {
  writeFileSync(file, `до\n\n${BEGIN}\nстарые правила\n${END}\n\nпосле\n`);
  assert.equal(run(home, "--check").status, 1);
  run(home, "--apply");
  const text = readFileSync(file, "utf8");
  assert.ok(text.startsWith("до\n\n") && text.endsWith("\n\nпосле\n"));
  assert.ok(!text.includes("старые правила") && text.includes(RULES));
}));

test("remove of the only content deletes the file; remove without a block is a no-op", () => withHome((home, file) => {
  run(home, "--apply");
  run(home, "--remove");
  assert.equal(existsSync(file), false);
  assert.equal(run(home, "--remove").status, 0);
}));

test("broken markers stop the script without touching the file", () => withHome((home, file) => {
  const broken = `текст\n${BEGIN}\nбез конца\n`;
  writeFileSync(file, broken);
  assert.equal(run(home, "--apply").status, 2);
  assert.equal(readFileSync(file, "utf8"), broken);
  assert.throws(() => locate(`${BEGIN}\n${END}\n${BEGIN}\n${END}`));
}));

test("--file targets another instructions file; no action is a usage error", () => withHome((home) => {
  const other = join(home, "other.md");
  assert.equal(run(home, "--apply", "--file", other).status, 0);
  assert.ok(readFileSync(other, "utf8").includes(RULES));
  assert.equal(existsSync(join(home, "AGENTS.md")), false);
  assert.equal(run(home).status, 2);
}));
