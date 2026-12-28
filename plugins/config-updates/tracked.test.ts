import { test } from "node:test";
import assert from "node:assert/strict";
import { compareVersions, freeId, latestFrom, latestUrl, parseTracked, upstreamOf, versionIn } from "./tracked.ts";

const codex = { id: "codex", name: "Codex", command: "codex --version", latest: "npm:@openai/codex", update: "" };
test("список: годные записи работают, негодные названы, встроенные не подменяются", () => {
  assert.deepEqual(parseTracked(""), { items: [], problems: [] });
  assert.equal(parseTracked("{").problems.length, 1);
  const { items, problems } = parseTracked(JSON.stringify([codex, { ...codex }, { ...codex, id: "freehand" }, { ...codex, id: "x", latest: "https://evil" }]));
  assert.deepEqual(items, [codex]); assert.equal(problems.length, 3);
});
test("id из названия не повторяется", () => {
  assert.equal(freeId("Grok Build", []), "grok-build"); assert.equal(freeId("Codex", ["codex"]), "codex-2"); assert.equal(freeId("Фрихенд", []), "tool");
});
test("версии: вывод команды, сравнение, форк KodaForge", () => {
  assert.equal(versionIn("codex-cli 0.180.0\n"), "0.180.0"); assert.equal(versionIn("нет"), null);
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0); assert.ok(compareVersions("1.0.0", "1.0.0-rc.1") > 0); assert.equal(compareVersions("2.1", "2.1.0"), 0);
  assert.equal(upstreamOf("0.7.101"), "0.7.0"); assert.equal(upstreamOf("0.8.312"), "0.8.2"); assert.equal(upstreamOf("0.7.3"), "0.7.3");
});
test("последняя версия из GitHub, npm и PyPI; чужая форма — null", () => {
  assert.equal(latestFrom("github:a/b", [{ name: "v0.9.0" }, { name: "own/v3.0.0" }, { name: "0.10.0" }, { name: "v1.0.0-rc.1" }]), "0.10.0");
  assert.equal(latestFrom("npm:x", { version: "1.2.3" }), "1.2.3"); assert.equal(latestFrom("pypi:x", { info: { version: "4.5.6" } }), "4.5.6");
  for (const source of ["github:a/b", "npm:x", "pypi:x"]) assert.equal(latestFrom(source, null), null);
  assert.equal(latestUrl("npm:@openai/codex"), "https://registry.npmjs.org/@openai%2Fcodex/latest");
});
