import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const dir = path.dirname(new URL(import.meta.url).pathname);

test("manifest declares app, server, and SVG icon", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  assert.equal(pkg.name, "bb-plugin-freehand-icons");
  assert.equal(pkg.bb.app, "./app.tsx");
  assert.equal(pkg.bb.server, "./server.ts");
  assert.equal(pkg.bb.branding.icon, "./icon.svg");
  assert.ok(fs.existsSync(path.join(dir, "icon.svg")));
});

test("app.tsx registers both Freehand ACP providers with distinct icons", () => {
  const src = fs.readFileSync(path.join(dir, "app.tsx"), "utf8");
  assert.match(src, /providerKind:\s*"agent"/);
  assert.match(src, /providerId:\s*"acp-freehand-codex"/);
  assert.match(src, /providerId:\s*"acp-freehand-gemini"/);
  assert.match(src, /icon:\s*FreehandCodexIcon/);
  assert.match(src, /icon:\s*FreehandGeminiIcon/);
  assert.match(src, /useId\(\)/);
});

test("built dist bundles exist after build", () => {
  const appJs = path.join(dir, "dist", "app.js");
  const serverJs = path.join(dir, "dist", "server.js");
  assert.ok(fs.existsSync(appJs), "dist/app.js must exist");
  assert.ok(fs.existsSync(serverJs), "dist/server.js must exist");
  const built = fs.readFileSync(appJs, "utf8");
  assert.ok(built.includes("acp-freehand-codex"));
  assert.ok(built.includes("acp-freehand-gemini"));
});
