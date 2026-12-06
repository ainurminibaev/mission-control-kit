import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin, { io, samePath, type UpdateStatus } from "./server.ts";
import { buildPrompt, newerThan, parseRepository, stableReleases, type LocalStatus } from "./releases.ts";

const SHA = "a".repeat(40);
const release = (tag: string, extra: object = {}) => ({ tag_name: tag, name: `Release ${tag}`, body: `notes ${tag}`, draft: false,
  prerelease: false, html_url: `https://github.com/acme/config/releases/tag/${tag}`, published_at: "2026-11-01T00:00:00Z", ...extra });

function setup(options: { releases?: unknown; installed?: string | null; offline?: boolean; local?: Partial<LocalStatus>; sources?: object[] } = {}) {
  const state = { offline: options.offline ?? false, releases: options.releases ?? [release("v1.0.0"), release("v1.1.0")],
    spawned: [] as Record<string, any>[], archived: false, network: 0,
    archivedIds: [] as string[], acceptCalls: [] as string[], acceptable: false, how: undefined as string | undefined,
    local: options.local ?? {} as Partial<LocalStatus>, installed: options.installed ?? null };
  io.root = () => "/srv/config";
  io.projectRoot = (root) => root;
  io.origin = async () => "https://github.com/acme/config.git\n";
  io.local = async () => ({ installed: state.installed ? { release: state.installed, commit: SHA, how: state.how } : null, partial: null, run: null, ...state.local });
  io.releases = async () => { state.network += 1; if (state.offline) throw new Error("GitHub недоступен: timeout"); return state.releases; };
  io.commit = async () => SHA;
  io.accept = async (_root, tag) => {
    state.acceptCalls.push(tag);
    if (!state.acceptable) return { accepted: false, reason: "v/x has to be applied" };
    state.installed = tag; state.how = "auto-accept";
    return { accepted: true };
  };
  const { bb, harness } = createFakePluginHost({ pluginId: "config-updates", sdk: {
    projects: { list: async () => [{ id: "proj", name: "config", kind: "standard", sources: options.sources ?? [
      { type: "local_path", hostId: "host_mac", path: "/work/other/config", isDefault: true },
      { type: "local_path", hostId: "host_server", path: "/srv/config/", isDefault: false }] }] },
    system: { config: async () => ({ primaryHostId: "host_server" }) },
    plugins: { list: async () => ({ plugins: [] }) },
    threads: {
      spawn: async (args: Record<string, any>) => { state.spawned.push(args); return { id: `thr_${state.spawned.length}` }; },
      get: async ({ threadId }: { threadId: string }) => ({ id: threadId, archivedAt: state.archived ? 1 : null }),
      archive: async ({ threadId }: { threadId: string }) => { state.archivedIds.push(threadId); return {}; },
    },
  } as never });
  const rpc = (method: string) => harness.behavior.callRpc(method, null) as Promise<any>;
  return { bb, harness, state, rpc };
}

/** The CLI path spawns directly; the result line ends with the thread id. */
async function cliStart(s: ReturnType<typeof setup>) {
  const result = await s.harness.behavior.runCli(["start"]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout);
  const threadId = result.stdout.trim().split(" ").at(-1)!;
  return { threadId, existing: /уже выполняется/.test(result.stdout), tag: /до (v[\d.]+\d)/.exec(result.stdout)![1]! };
}

test("only published stable vX.Y.Z releases count; malformed answers are errors", () => {
  const tags = stableReleases([release("v1.2.0"), release("v1.10.0"), release("v2.0.0", { draft: true }),
    release("v1.11.0", { prerelease: true }), release("v1.12.0-rc.1"), release("nightly"), release("v1.9.0")]).map((r) => r.tag);
  assert.deepEqual(tags, ["v1.2.0", "v1.9.0", "v1.10.0"]);
  assert.deepEqual(newerThan(stableReleases([release("v1.2.0"), release("v1.10.0")]), "v1.2.0").map((r) => r.tag), ["v1.10.0"]);
  assert.throws(() => stableReleases({ message: "rate limited" }));
  assert.throws(() => stableReleases([{ tag_name: "v1.0.0" }]));
  assert.equal(parseRepository("git@github.com:acme/bb-config.git"), "acme/bb-config");
  assert.equal(parseRepository("https://token@github.com/acme/bb-config"), "acme/bb-config");
  assert.equal(parseRepository("https://example.org/acme/bb-config.git"), null);
});

test("status drops a failed button job once the journal reaches its release", async () => {
  const s = setup({ installed: "v1.26.0" });
  const job = { state: "failed", tag: "v1.26.0", startedAt: 1, finishedAt: 2, code: 2,
    steps: { applied: 1, existing: 0, other: 0 }, installed: [], updated: [], attention: [], remaining: 3, error: null };
  await s.bb.storage.kv.set("status", { job, installed: "v1.25.0" });
  await plugin(s.bb);
  const cli = (command: string) => s.harness.behavior.runCli([command]);
  assert.match((await cli("status")).stdout!, /v1\.26\.0.*осталось шагов 3/);
  s.state.local = { partial: { release: "v1.27.0", remaining: [{}] } } as Partial<LocalStatus>;
  assert.match((await cli("check")).stdout!, /v1\.26\.0.*осталось шагов 3/);
  s.state.local = {};
  s.state.installed = "v1.36.0";
  assert.doesNotMatch((await cli("check")).stdout!, /Последнее обновление кнопкой/);
  assert.equal((await s.rpc("status")).job, null);
  const restarted = setup({ installed: "v1.26.0" });
  await restarted.bb.storage.kv.set("status", { job, installed: "v1.26.0" });
  await plugin(restarted.bb);
  assert.doesNotMatch((await restarted.harness.behavior.runCli(["status"])).stdout!, /Последнее обновление кнопкой/);
});

test("check lists missed releases, pins the target commit and installs nothing", async () => {
  const s = setup({ installed: "v0.9.0" }); await plugin(s.bb);
  const status: UpdateStatus = await s.rpc("check");
  assert.deepEqual(status.pending.map((r) => r.tag), ["v1.0.0", "v1.1.0"]);
  assert.equal(status.commit, SHA); assert.equal(status.error, null); assert.equal(status.repository, "acme/config");
  assert.equal(s.state.spawned.length, 0);
  const upToDate = setup({ installed: "v1.1.0" }); await plugin(upToDate.bb);
  assert.deepEqual((await upToDate.rpc("check")).pending, []);
  await s.harness.lifecycle.dispose(); await upToDate.harness.lifecycle.dispose();
});

test("a network failure is a failed check that keeps the last known update", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  await s.rpc("check");
  s.state.offline = true;
  const failed: UpdateStatus = await s.rpc("check");
  assert.match(failed.error ?? "", /GitHub недоступен/);
  assert.deepEqual(failed.pending.map((r) => r.tag), ["v1.1.0"]);
  assert.ok(failed.checkedAt >= failed.okAt);
  const cli = await s.harness.behavior.runCli(["status"]);
  assert.equal(cli.exitCode, 1); assert.match(cli.stdout, /ОШИБКА ПРОВЕРКИ/); assert.doesNotMatch(cli.stdout, /релизов нет/);
  await assert.rejects(cliStart(s), /не запущено/);
  assert.equal(s.state.spawned.length, 0);
  const never = setup({ offline: true }); await plugin(never.bb);
  assert.doesNotMatch((await never.harness.behavior.runCli(["check"])).stdout, /релизов нет/);
  await s.harness.lifecycle.dispose(); await never.harness.lifecycle.dispose();
});

test("a failed check after an up-to-date result reports an error in both CLI commands", async () => {
  const s = setup({ installed: "v1.1.0" });
  await plugin(s.bb);
  try {
    const success = await s.harness.behavior.runCli(["check"]);
    assert.equal(success.exitCode, 0);
    assert.match(success.stdout, /Новых стабильных релизов нет/);

    s.state.offline = true;
    for (const command of ["check", "status"]) {
      const result = await s.harness.behavior.runCli([command]);
      assert.equal(result.exitCode, 1);
      assert.match(result.stdout, /ОШИБКА ПРОВЕРКИ/);
      assert.doesNotMatch(result.stdout, /Новых стабильных релизов нет/);
    }
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("start spawns one agent thread on the server checkout with the pinned release", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  const [a, b] = await Promise.all([cliStart(s), cliStart(s)]);
  assert.equal(s.state.spawned.length, 1); assert.deepEqual(a, b);
  const spawn = s.state.spawned[0]!;
  assert.equal(spawn.projectId, "proj");
  assert.deepEqual(spawn.environment, { type: "host", hostId: "host_server", workspace: { type: "unmanaged", path: "/srv/config" } });
  assert.match(spawn.prompt, new RegExp(`apply v1\\.1\\.0 --commit ${SHA}`));
  assert.doesNotMatch(spawn.prompt, /origin\/main|git pull/);
  assert.deepEqual(await cliStart(s), { threadId: "thr_1", existing: true, tag: "v1.1.0" });
  s.state.local = { partial: { release: "v1.1.0", remaining: [{ step: "v1.1.0/x", machine: "server" }] },
    lastRun: { owner: "thr_1", release: "v1.1.0", complete: false, at: "x" } };
  assert.equal((await s.rpc("compose")).threadId, "thr_1"); // the thread that left steps unfinished continues
  s.state.local = {};
  s.state.archived = true; // the old thread is gone: a new one may start
  assert.equal((await cliStart(s)).threadId, "thr_2");
  await s.harness.lifecycle.dispose();
});

test("an open run of another thread is joined, and a missing project is explained", async () => {
  const s = setup({ installed: "v1.0.0", local: { run: { release: "v1.1.0", owner: "thr_other", startedAt: "x" } } }); await plugin(s.bb);
  assert.deepEqual(await cliStart(s), { threadId: "thr_other", existing: true, tag: "v1.1.0" });
  const none = setup({ installed: "v1.0.0", sources: [] }); await plugin(none.bb);
  await assert.rejects(none.rpc("compose"), /как проект BB/);
  const current = setup({ installed: "v1.1.0" }); await plugin(current.bb);
  await assert.rejects(current.rpc("compose"), /релизов нет/);
  for (const each of [s, none, current]) await each.harness.lifecycle.dispose();
});

test("a release-installed updater keeps the original project and reports changed dependencies", async () => {
  const issue = "integration: addon: installed 2.0.0; requires <2.0.0";
  const s = setup({ installed: "v1.0.0", local: { dependencyIssues: [issue] } });
  const runner = `/srv/config/.local/updates/releases/${SHA}`;
  io.root = () => runner;
  io.projectRoot = (root) => { assert.equal(root, runner); return "/srv/config"; };
  await plugin(s.bb);
  try {
    const checked = await s.rpc("check");
    assert.deepEqual(checked.dependencyIssues, [issue]);
    await cliStart(s);
    const spawn = s.state.spawned[0]!;
    assert.equal(spawn.environment.workspace.path, "/srv/config");
    assert.ok(spawn.prompt.includes(runner));
    assert.match(spawn.prompt, /--repository acme\/config/);
  } finally {
    await s.harness.lifecycle.dispose();
  }
});

test("the schedule checks, and the prompt carries missed releases and a partial run", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  const before = s.state.network;
  await s.harness.behavior.runSchedule("check-releases");
  assert.equal(s.state.network, before + 1);
  const pending = stableReleases([release("v1.0.0"), release("v1.1.0")]);
  const prompt = buildPrompt({ repository: "acme/config", root: "/srv/config", target: pending[1]!, commit: SHA, pending,
    local: { installed: null, run: null, partial: { release: "v1.1.0", remaining: [{ step: "v1.1.0/x", machine: "host_b" }] } } });
  assert.match(prompt, /v1\.0\.0, v1\.1\.0/); assert.match(prompt, /частичным/); assert.match(prompt, /не определена/);
  assert.match(prompt, /restore\.py/);
  // Only new and undone attention is listed; standing reminders become one line.
  assert.match(prompt, /new: true/); assert.match(prompt, /постоянных напоминаний без изменений/);
  await s.harness.lifecycle.dispose();
});

test("the button hands the task to the new-thread screen and spawns nothing", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  const plan = await s.rpc("compose");
  assert.equal(s.state.spawned.length, 0);
  assert.deepEqual([plan.tag, plan.threadId, plan.projectId, plan.hostId], ["v1.1.0", null, "proj", "host_server"]);
  assert.match(plan.prompt, new RegExp(`apply v1\\.1\\.0 --commit ${SHA}`));
  assert.match(plan.prompt, /attention/);
  s.state.local = { run: { release: "v1.1.0", owner: "thr_running", startedAt: "x" } };
  assert.deepEqual(await s.rpc("compose"), { tag: "v1.1.0", threadId: "thr_running", projectId: null, hostId: null, prompt: null });
  await s.harness.lifecycle.dispose();
});

test("the thread named by the journal is archived once, only after a complete update", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  const made = Date.parse("2026-11-15T23:30:00Z");
  const idle = (id: string) => s.harness.behavior.emitThreadEvent("thread.idle", { thread: { id, createdAt: made } } as never);
  const finished = (complete: boolean) => ({ lastRun: { owner: "thr_user", release: "v1.1.0", complete, at: "2026-11-16T00:00:00Z" } });
  s.state.local = { run: { release: "v1.1.0", owner: "thr_user", startedAt: "x" } };
  await s.rpc("check"); await idle("thr_user"); // run still open
  s.state.installed = "v1.1.0";
  s.state.local = { ...finished(false), partial: { release: "v1.1.0", remaining: [{ step: "v1.1.0/x", machine: "host_b" }] } };
  await s.rpc("check"); await idle("thr_user"); // partial result keeps the thread
  await idle("thr_unrelated");
  assert.deepEqual(s.state.archivedIds, []);
  s.state.local = finished(true);
  await s.rpc("check"); await idle("thr_unrelated"); await idle("thr_user");
  assert.deepEqual(s.state.archivedIds, ["thr_user"]);
  await idle("thr_user"); // unarchived by the user later: left alone
  assert.equal(s.state.archivedIds.length, 1);
  const status: UpdateStatus = await s.rpc("status");
  assert.equal(status.installed, "v1.1.0"); assert.deepEqual(status.pending, []);
  await s.harness.lifecycle.dispose();
});

test("a long-lived working thread that finished someone else's update is not archived", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  s.state.installed = "v1.1.0";
  s.state.local = { lastRun: { owner: "thr_work", release: "v1.1.0", complete: true, at: "2026-11-16T00:00:00Z" } };
  await s.rpc("check");
  await s.harness.behavior.emitThreadEvent("thread.idle", { thread: { id: "thr_work", createdAt: Date.parse("2026-11-14T10:00:00Z") } } as never);
  assert.deepEqual(s.state.archivedIds, []);
  await s.harness.lifecycle.dispose();
});

test("a release with nothing to apply is accepted at check time and clears the available release", async () => {
  const s = setup({ installed: "v1.0.0" }); await plugin(s.bb);
  let status: UpdateStatus = await s.rpc("check");
  assert.deepEqual(s.state.acceptCalls, ["v1.1.0"]);
  assert.deepEqual(status.pending.map((r) => r.tag), ["v1.1.0"]); // has to be applied: the agent path stays
  s.state.acceptable = true;
  status = await s.rpc("check");
  assert.equal(status.installed, "v1.1.0"); assert.equal(status.installedAuto, true); assert.deepEqual(status.pending, []);
  assert.equal(s.state.spawned.length, 0);
  s.state.releases = [release("v1.2.0")]; s.state.acceptable = false;
  status = await s.rpc("check");
  assert.deepEqual(status.pending.map((r) => r.tag), ["v1.2.0"]);
  await s.harness.lifecycle.dispose();
});

test("an open run is never auto-accepted over", async () => {
  const s = setup({ installed: "v1.0.0", local: { run: { release: "v1.1.0", owner: "thr_x", startedAt: "x" } } }); await plugin(s.bb);
  await s.rpc("check");
  assert.deepEqual(s.state.acceptCalls, []);
  await s.harness.lifecycle.dispose();
});

test("the checkout matches its project source however the path is written", () => {
  assert.equal(samePath("/srv/config/", "/srv/config"), true);
  assert.equal(samePath("/srv/config", "/srv/other"), false);
  // Windows: bb may store forward slashes or another case than realpath returns.
  assert.equal(samePath("d:/Work/BB-Config/", "D:\\Work\\bb-config"), process.platform === "win32");
});

test("the button's run result: installed and updated components, attention, failure answer on stderr", async () => {
  const { summarize, scriptAnswer } = await import("./server.ts");
  const answer = { steps: [
    { step: "v1.5.0/bundle", status: "verified", how: "applied", detail: "converged; installed: voice-mode, handoff; updated: machine-tabs; attention: 2" },
    { step: "v1.3.1/voice-mode-routes-0-2-8", status: "verified", how: "existing" }],
    attention: [{ component: "codex-realtime", type: "auth", text: "codex login", new: true }], remaining: [] };
  const job = summarize("v1.5.0", 1, 0, answer, null);
  assert.equal(job.state, "done");
  assert.deepEqual([job.installed, job.updated], [["voice-mode", "handoff"], ["machine-tabs"]]);
  assert.deepEqual(job.steps, { applied: 1, existing: 1, other: 0 });
  assert.deepEqual(job.attention, [{ component: "codex-realtime", type: "auth", text: "codex login" }]);
  const failed = scriptAnswer({ code: 2, stdout: "", stderr: JSON.stringify({ steps: [], remaining: [{ step: "x" }] }) });
  assert.equal(failed.code, 2);
  const partial = summarize("v1.5.0", 1, failed.code, failed.answer, null);
  assert.deepEqual([partial.state, partial.remaining, partial.error], ["failed", 1, null]);
  const broken = scriptAnswer({ code: 1, stdout: "", stderr: "Traceback" });
  assert.equal(summarize("v1.5.0", 1, broken.code, broken.answer, "Traceback").error, "Traceback");
});

test("findRoot: the configured checkout wins; a missing one falls back", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { findRoot } = await import("./server.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cu-root-")));
  mkdirSync(join(dir, "scripts")); mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, "scripts/updates.py"), "");
  assert.equal(findRoot(dir, null), dir);
  assert.notEqual(findRoot(join(dir, "missing"), null), join(dir, "missing"));
});


test("a release with no steps for this installation: no card, no notice, no thread", async () => {
  const { announcedTag } = await import("./releases.ts");
  const s = setup({ installed: "v1.0.0" }); s.state.acceptable = true; await plugin(s.bb);
  const status: UpdateStatus = await s.rpc("check");
  assert.equal(status.installed, "v1.1.0"); assert.equal(status.installedAuto, true);
  assert.deepEqual(status.pending, []); // the settings card shows no available release
  assert.equal(announcedTag(status), undefined); // the notice (popup) is not shown
  assert.equal(status.job, null);
  assert.equal(s.state.spawned.length, 0); // no update thread
  assert.equal(announcedTag({ error: null, pending: [{ tag: "v1.2.0" }] }), "v1.2.0");
  assert.equal(announcedTag({ error: "offline", pending: [{ tag: "v1.2.0" }] }), undefined);
  await s.harness.lifecycle.dispose();
});

test("the run report lists new and undone attention; standing reminders become one line", async () => {
  const { summarize } = await import("./server.ts");
  const { steadyLine } = await import("./releases.ts");
  const answer = { steps: [], remaining: [], attention: [
    { component: "config-updates", type: "setting", text: "checkout is a project", new: false },
    { component: "bb-config", type: "machine", text: "codex defaults on every machine", new: false },
    { component: "codex-realtime", type: "auth", text: "codex login", new: true },
    { component: "telegram", type: "needs-configuration", text: "bot token", new: false },
    { component: "x", type: "untested", text: "x 2.0 newer than 1.9", new: false }] };
  const job = summarize("v1.5.0", 1, 0, answer, null);
  assert.deepEqual(job.attention.map((item) => item.component), ["codex-realtime", "telegram", "x"]);
  assert.equal(job.steady, 2);
  assert.equal(steadyLine(2), "2 постоянных напоминаний без изменений.");
  assert.equal(steadyLine(21), "21 постоянное напоминание без изменений.");
});
