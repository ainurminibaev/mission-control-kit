import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { createQueueKeeper } from "./queue-keeper";
import { QueueStatus } from "./queue-status";

const State = z.enum(["idle", "checking", "ready", "attention"]);
/** A catalog plugin whose small source fix is kept across updates (patch_keeper.py). */
const Kept = z.object({ plugin: z.string(), name: z.string(), state: State.or(z.literal("retired")), message: z.string(), version: z.string() });
const Status = z.object({ state: State, message: z.string(), version: z.string(), kept: z.array(Kept).default([]) });
export type KeeperStatus = z.infer<typeof Status>;
export const rpcContract = defineRpcContract({
  status: { input: z.null(), output: Status },
  queueStatus: { input: z.null(), output: QueueStatus },
  repairQueue: { input: z.null(), output: z.object({ threadId: z.string() }) },
});
const PREFERENCE_KEYS = ["voice", "connection", "messageText", "prefixMessages", "widgetStyle", "vadThreshold", "silenceDurationMs", "noiseReduction"];
const INITIAL: KeeperStatus = { state: "checking", message: "Проверяю совместимость Voice Mode…", version: "", kept: [] };
const KEPT_PLUGINS = ["inbox", "tokenomics", "kodaforge", "usage"];
/** Recheck kept fixes this often even without an update (cheap when in place). */
const KEPT_RECHECK_MS = 10 * 60_000;

const WINDOWS = process.platform === "win32";
/** Set from the plugin setting before each run; empty means the default interpreter name. */
const runtime = { python: "" };

/**
 * Starts a Python worker with the bb CLI first on PATH. Elsewhere it leads its
 * own process group. Windows has no `python3` unless one was put on PATH, reads
 * files in the ANSI code page without UTF-8 mode, and gives every child of a
 * console-less process its own window, so there the worker gets one hidden
 * console that its children share.
 */
function startWorker(args: string[], cliPath: string, env: NodeJS.ProcessEnv) {
  return spawn(runtime.python || (WINDOWS ? "python" : "python3"), [...(WINDOWS ? ["-X", "utf8"] : []), ...args], {
    detached: !WINDOWS, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...env, BB_CLI: cliPath, PATH: `${dirname(cliPath)}${delimiter}${process.env.PATH ?? ""}` },
  });
}

/** Stops the worker with everything it started: its process group, or its process tree on Windows. */
function stopWorker(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return;
  try {
    if (WINDOWS) spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    else process.kill(-pid, signal);
  } catch { /* already exited */ }
}

function workerPath() {
  const directory = dirname(fileURLToPath(import.meta.url));
  const paths = [resolve(directory, "../voice-mode/auto_update.py"), resolve(directory, "../../voice-mode/auto_update.py")];
  const path = paths.find(existsSync);
  if (!path) throw new Error("Исходники сопровождения Voice Mode не найдены в bb-config.");
  return path;
}

/** Runs patch_keeper.py; one JSON status line per kept plugin. */
async function runPatchKeeper(cliPath: string, serverUrl: string, forceRules: string, noticeThread: string, signal: AbortSignal): Promise<z.infer<typeof Kept>[]> {
  const script = resolve(dirname(fileURLToPath(import.meta.url)), "../patch_keeper.py");
  const path = existsSync(script) ? script : resolve(dirname(fileURLToPath(import.meta.url)), "patch_keeper.py");
  return new Promise((resolveResult, reject) => {
    const child = startWorker([path], cliPath, {
      BB_SERVER_URL: serverUrl, BB_KEEPER_FORCE_RULES: forceRules, BB_KEEPER_NOTICE_THREAD: noticeThread,
    });
    let output = "";
    const stop = () => stopWorker(child.pid, "SIGTERM");
    const timeout = setTimeout(stop, 300_000);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-65_536); });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", stop);
      if (signal.aborted) return reject(new Error("Cancelled"));
      const rows = output.split("\n").filter(Boolean).flatMap((line) => {
        try { return [Kept.parse(JSON.parse(line))]; } catch { return []; }
      });
      resolveResult(rows);
    });
  });
}

const FAILURES_BEFORE_NOTICE = 3;

async function runWorker(script: string, cliPath: string, serverUrl: string, signal: AbortSignal, snapshot = false): Promise<KeeperStatus> {
  return new Promise((resolveResult, reject) => {
    // The CLI otherwise targets the default port, which on a machine with a
    // second BB (or one on another port) is a different server.
    const child = startWorker([script, ...(snapshot ? ["--snapshot"] : [])], cliPath,
      { BB_SERVER_URL: serverUrl, VOICE_KEEPER_NODE: process.execPath });
    let output = "";
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const terminate = () => {
      if (!child.pid) return;
      stopWorker(child.pid, "SIGTERM");
      killTimer = setTimeout(() => stopWorker(child.pid, "SIGKILL"), 2000);
    };
    const timeout = setTimeout(terminate, 180_000);
    signal.addEventListener("abort", terminate, { once: true });
    if (signal.aborted) terminate();
    child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-16_384); });
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timeout);
      clearTimeout(killTimer);
      signal.removeEventListener("abort", terminate);
      if (signal.aborted) return reject(new Error("Cancelled"));
      try { resolveResult(Status.parse(JSON.parse(output.trim().split("\n").at(-1)!))); }
      catch { reject(new Error("Не удалось проверить обновление Voice Mode.")); }
    });
  });
}

// The bb CLI lives under a versioned app directory that BB removes after an
// update, so a saved absolute path goes stale. The setting is only an override:
// a missing file falls back to BB_CLI and then to `bb` on the host's PATH,
// which BB points at the running version.
export function resolveCli(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [configured.trim(), env.BB_CLI ?? "",
    ...(env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, "bb"))];
  return candidates.find((path) => path && existsSync(path)) ?? "";
}

export default async function keeper(bb: BbPluginApi) {
  const settings = bb.settings.define({
    cliPath: { type: "string", label: "BB CLI executable", default: "",
      description: "Optional absolute path to the bb CLI. Empty or missing: the running BB's CLI is used." },
    forceRules: { type: "string", label: "Автоотключённые правила, которым разрешено работать", default: "",
      description: "ID через запятую, например tokenomics. Пока ID в этом списке, правило работает без автоотключения." },
    retirementNoticeThread: { type: "string", label: "Кому сообщать о новых версиях и снятых правках", default: "",
      description: "auto — тому, кто сейчас говорит с владельцем (Personal Assistant), иначе push-уведомлением. Или ID треда: если он в архиве, сообщение уйдёт так же, как при auto. Пустое значение сохраняет результат только в статусе Keeper." },
    pythonPath: { type: "string", label: "Python interpreter (3.11+)", default: "",
      description: "Runs the keeper scripts. Empty: python3 from the server's PATH (python on Windows). On Windows give the full path when python on PATH is the Microsoft Store stub." },
  });
  let status = (await bb.storage.kv.get<KeeperStatus>("status")) ?? INITIAL;
  let observed = "";
  let failures = 0;
  let preferences = (await bb.storage.kv.get<Record<string, string | number | boolean>>("preferences")) ?? {};
  let preferenceInstall = (await bb.storage.kv.get<string>("preference-install")) ?? "";
  const script = workerPath();
  const policy = createHash("sha256").update(readFileSync(resolve(dirname(script), "changes.json"))).digest("hex");
  let kept: z.infer<typeof Kept>[] = status.kept ?? [];
  let keptObserved = "";
  let keptCheckedAt = 0;
  let keptOptions = "";
  const publish = async (incoming: KeeperStatus) => {
    const next = { ...incoming, kept };
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    status = next;
    await bb.storage.kv.set("status", status);
    bb.realtime.publish("status", {});
  };
  const queue = await createQueueKeeper(bb);
  let queueCheckedAt = 0;
  bb.rpc.register(rpcContract, {
    status: () => status, queueStatus: queue.status, repairQueue: queue.repair,
  });
  bb.background.service("preserve-voice-mode", {
    async start(signal) {
      while (!signal.aborted) {
        if (!WINDOWS && Date.now() - queueCheckedAt >= KEPT_RECHECK_MS) {
          queueCheckedAt = Date.now();
          try {
            const options = await settings.get();
            const cli = resolveCli(options.cliPath);
            const python = options.pythonPath.trim() || (WINDOWS ? "python" : "python3");
            if (cli) await queue.check(cli, python, signal);
          } catch (error) {
            if (!signal.aborted) bb.log.warn(`Не удалось записать статус патча очереди: ${String(error)}`);
          }
        }
        try {
          const { plugins } = await bb.sdk.plugins.list();
          const plugin = plugins.find((p) => p.id === "voice-mode");
          if (!plugin || !plugin.enabled) {
            observed = "";
            await publish({ state: "idle", message: "Voice Mode выключен или не установлен.", version: "", kept: [] });
          } else {
            const jobs = await bb.sdk.plugins.experimental_updateJobs.list();
            const busy = jobs.some((job) => job.pluginId === "voice-mode" && (job.state === "queued" || job.state === "running"));
            if (!busy) {
              const { cliPath: configuredCli, pythonPath } = await settings.get();
              runtime.python = pythonPath.trim();
              const cliPath = resolveCli(configuredCli);
              if (!cliPath) throw new Error("BB CLI executable unavailable");
              const signature = `${plugin.rootDir}|${plugin.version}|${plugin.app?.bundle?.hash ?? ""}|${policy}|${cliPath}`;
              if (signature !== observed) {
                await publish(INITIAL);
                let result = await runWorker(script, cliPath, bb.server.loopbackBaseUrl, signal);
                if (result.state === "ready" && preferenceInstall && preferenceInstall !== plugin.rootDir && Object.keys(preferences).length) {
                  const settings = await bb.sdk.plugins.getSettings({ pluginId: "voice-mode" });
                  const supported = Object.fromEntries(Object.entries(preferences).filter(([key]) => key in settings.schema));
                  if (Object.keys(supported).length) await bb.sdk.plugins.updateSettings({ pluginId: "voice-mode", values: supported });
                }
                if (result.state === "ready") {
                  const snapshot = await runWorker(script, cliPath, bb.server.loopbackBaseUrl, signal, true);
                  if (snapshot.state === "attention") result = snapshot;
                }
                await publish(result);
                observed = signature;
              }
              if (status.state === "ready") {
                const settings = await bb.sdk.plugins.getSettings({ pluginId: "voice-mode" });
                const selected: typeof preferences = {};
                for (const key of PREFERENCE_KEYS) {
                  const value = settings.values[key];
                  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") selected[key] = value;
                }
                if (JSON.stringify(selected) !== JSON.stringify(preferences)) {
                  preferences = selected;
                  await bb.storage.kv.set("preferences", preferences);
                }
                if (preferenceInstall !== plugin.rootDir) {
                  preferenceInstall = plugin.rootDir;
                  await bb.storage.kv.set("preference-install", preferenceInstall);
                }
              }
            }
          }
          failures = 0;
        } catch (error) {
          if (!signal.aborted) {
            failures += 1;
            bb.log.warn(`Проверка Voice Mode не прошла (${failures} подряд): ${String(error)}`);
            // One failed call (BB busy, plugins being updated) is not news: the next pass retries in 30 s.
            if (failures >= FAILURES_BEFORE_NOTICE) {
              // Forget the last good check, so that the next successful pass replaces this notice.
              observed = "";
              await publish({ state: "attention", message: "Не удалось проверить обновление Voice Mode. Исходный плагин продолжает работать.", version: "", kept: [] });
            }
          }
        }
        // Needs You and Tokenomics: re-apply their small fixes after updates.
        try {
          const { plugins } = await bb.sdk.plugins.list();
          const jobs = await bb.sdk.plugins.experimental_updateJobs.list();
          const busy = jobs.some((job) => KEPT_PLUGINS.includes(job.pluginId) && (job.state === "queued" || job.state === "running"));
          const signature = plugins.filter((p) => KEPT_PLUGINS.includes(p.id))
            .map((p) => `${p.id}|${p.enabled}|${p.rootDir}|${p.version}|${p.app?.bundle?.hash ?? ""}`).join(";");
          const { cliPath: configuredCli, pythonPath, forceRules, retirementNoticeThread } = await settings.get();
          const cliPath = resolveCli(configuredCli);
          const options = JSON.stringify([forceRules, retirementNoticeThread]);
          runtime.python = pythonPath.trim();
          if (!busy && cliPath
            && (signature !== keptObserved || options !== keptOptions || Date.now() - keptCheckedAt > KEPT_RECHECK_MS)) {
            const rows = await runPatchKeeper(cliPath, bb.server.loopbackBaseUrl, forceRules, retirementNoticeThread, signal);
            keptCheckedAt = Date.now();
            if (rows.length) {
              kept = rows;
              keptOptions = options;
              // Reapplying rebuilds and reloads: take the new bundle hash next time.
              const { plugins: after } = await bb.sdk.plugins.list();
              keptObserved = after.filter((p) => KEPT_PLUGINS.includes(p.id))
                .map((p) => `${p.id}|${p.enabled}|${p.rootDir}|${p.version}|${p.app?.bundle?.hash ?? ""}`).join(";");
              await publish(status);
            }
          }
        } catch {
          // Next iteration retries.
        }
        try { await delay(30_000, undefined, { signal }); } catch { break; }
      }
    },
  });
}
