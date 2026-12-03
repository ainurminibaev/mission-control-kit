import { test } from "node:test";
import assert from "node:assert/strict";
import { checkBrief, headingOf, requestTexts, weakBriefText } from "./brief.ts";
import { DEFAULTS, briefOutcome, newWatch, type Snapshot } from "./policy.ts";
import { agentConfiguration, codexRules, loadRules } from "./agent-rules.ts";

const pad = "Подробности задачи. ".repeat(20);
const FULL = [
  "/goal Добавить проверку задания; готово, когда npm test зелёный",
  pad,
  "",
  "## Контекст",
  "- plugins/codex-delegation-watch, ветка от main",
  "",
  "## Как делать",
  "1. Написать brief.ts",
  "",
  "## Допущения",
  "- первое сообщение доступно через events.list",
  "",
  "## Границы",
  "- код каскада не трогать",
  "",
  "## Критерии приёмки",
  "- [ ] npm test → зелёный",
].join("\n");
const WEAK = `Сделай, пожалуйста, проверку задания в плагине надзора. ${pad}`;

test("a full brief in the 6-part template passes", () => {
  const c = checkBrief([FULL]);
  assert.equal(c.short, false);
  assert.deepEqual(c.missing, []);
});

test("a long brief without sections lacks every part", () => {
  assert.deepEqual(checkBrief([WEAK]).missing, ["goal", "context", "limits", "acceptance"]);
});

test("a short instruction is not checked", () => {
  const c = checkBrief(["Выполни pwd и назови папку."]);
  assert.equal(c.short, true);
});

test("headings are recognised in several formats and languages", () => {
  assert.equal(headingOf("**Constraints:** no new deps")?.section, "limits");
  assert.equal(headingOf("Допущения / границы:")?.section, "limits");
  assert.equal(headingOf("3. Критерии приёмки (проверка):")?.section, "acceptance");
  assert.equal(headingOf("### Done when")?.section, "acceptance");
  assert.equal(headingOf("Контекстный поиск работает плохо"), null);
  assert.equal(headingOf("Context")?.section, "context");
});

test("a heading without content does not count", () => {
  const c = checkBrief([FULL.replace("- [ ] npm test → зелёный", "")]);
  assert.deepEqual(c.missing, ["acceptance"]);
});

test("a brief completed by a second message passes; the tell header is ignored", () => {
  const first = `[bb message from thread:thr_x]\n/goal Сделать отчёт; готово, когда файл есть\n${pad}`;
  const second = "Контекст: папка reports\nГраницы: только чтение\nКритерии приёмки: ls reports/out.md → файл есть";
  assert.deepEqual(checkBrief([first, second]).missing, []);
});

test("request texts skip retries, continuations and the supervisor's own messages", () => {
  const row = (data: object) => ({ type: "client/turn/requested", data });
  const texts = requestTexts([
    row({ input: [{ type: "text", text: "задание" }] }),
    row({ retryOfRequestId: "r1", input: [{ type: "text", text: "задание" }] }),
    row({ input: [{ type: "text", text: "Please continue." }] }),
    row({ input: [{ type: "text", text: "[Надзор Codex] вызови create_goal" }] }),
    { type: "turn/started", data: {} },
  ]);
  assert.deepEqual(texts, ["задание"]);
});

test("the weak-brief message names the gaps, the template and the skill", () => {
  const text = weakBriefText(["context", "acceptance"], "Задача", "thr_child");
  assert.match(text, /^Задание слабое: нет контекста, критериев приёмки/);
  assert.match(text, /bb thread tell thr_child/);
  assert.match(text, /## Критерии приёмки/);
  assert.doesNotMatch(text, /## Допущения/);
  assert.match(text, /навык codex-delegation/);
});

// ---- One-time decision ----

const T0 = 1_000_000_000;
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  now: T0 + 120_000, exists: true, archived: false, title: "Задача", status: "active", goal: null,
  pendingInteractionIds: [], queuedCount: 0, firstTurnStartedAt: T0, lastEventAt: T0, lastEventSeq: 1, ...over,
});
const child = newWatch("thr_child", "thr_parent", "supervise", T0);

test("a weak brief produces one alert for the parent", () => {
  const out = briefOutcome(child, snap(), DEFAULTS, [WEAK]);
  assert.ok(out?.alert);
  assert.match(out.alert, /^Задание слабое/);
});

test("a full or short brief produces no message", () => {
  assert.equal(briefOutcome(child, snap(), DEFAULTS, [FULL])?.alert, null);
  assert.equal(briefOutcome(child, snap(), DEFAULTS, ["pwd"])?.alert, null);
});

test("a child without a parent is not checked and nobody is told", () => {
  const out = briefOutcome(newWatch("thr_child", null, "observe", T0), snap(), DEFAULTS, [WEAK]);
  assert.deepEqual(out, { alert: null, summary: "задание не проверено: нет родителя" });
});

test("an already checked brief is not reported again", () => {
  assert.equal(briefOutcome({ ...child, briefChecked: true }, snap(), DEFAULTS, [WEAK]), null);
});

test("nothing is decided before the first turn or without texts; the setting turns it off", () => {
  assert.equal(briefOutcome(child, snap({ firstTurnStartedAt: null }), DEFAULTS, [WEAK]), null);
  assert.equal(briefOutcome(child, snap(), DEFAULTS, []), null);
  assert.equal(briefOutcome(child, snap(), { ...DEFAULTS, checkBrief: false }, [WEAK]), null);
});

test("observe mode records a weak brief without writing", () => {
  const out = briefOutcome({ ...child, mode: "observe" }, snap(), DEFAULTS, [WEAK]);
  assert.equal(out?.alert, null);
  assert.match(out?.summary ?? "", /слабое/);
});

// ---- Rules for Codex threads ----

const RULES = loadRules();
const ctx = (provider: string, parent: string | null = "thr_parent") => ({ thread: { id: "thr_c", parentThreadId: parent }, provider: { id: provider } });

test("the rules file is the single source and covers the required points", () => {
  assert.ok(RULES);
  for (const part of [/план/, /допущени/, /принятый в проекте/, /спроси/, /заглуш/, /отключённых/, /покажи вывод/, /Отчёт/]) assert.match(RULES, part);
});

test("a Codex thread gets the executor rules and the skill", () => {
  const c = agentConfiguration(ctx("codex"), null, RULES);
  assert.deepEqual(c.skills, ["codex-delegation"]);
  assert.ok(c.instructions?.startsWith(RULES!));
  assert.match(c.instructions ?? "", /родительский тред/);
});

test("other providers keep the skill but get no rules", () => {
  assert.deepEqual(agentConfiguration(ctx("claude-code"), null, RULES), { tools: [], skills: ["codex-delegation"] });
});

test("a cascade thread gets the rules only on a known Codex step", () => {
  assert.ok(agentConfiguration(ctx("subscriptions-cascade"), "codex", RULES).instructions);
  assert.equal(agentConfiguration(ctx("subscriptions-cascade"), "claude-code", RULES).instructions, undefined);
  assert.equal(agentConfiguration(ctx("subscriptions-cascade"), null, RULES).instructions, undefined);
});

test("without a parent the user is the one to ask; a missing rules file adds nothing", () => {
  assert.match(codexRules("правила", false), /пользователь/);
  assert.equal(loadRules([new URL("./nope.md", import.meta.url)]), null);
  assert.equal(agentConfiguration(ctx("codex"), null, null).instructions, undefined);
  assert.ok(agentConfiguration(ctx("codex"), null, RULES).instructions!.length <= 1000);
});

test("the bundled server in dist/ finds the rules one level up", () => {
  const fromDist = [new URL("./dist/codex/AGENTS.codex-worker.md", import.meta.url), new URL("./dist/../codex/AGENTS.codex-worker.md", import.meta.url)];
  assert.equal(loadRules(fromDist), RULES);
});
