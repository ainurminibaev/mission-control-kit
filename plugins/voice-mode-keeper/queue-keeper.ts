import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { queueWarning, type QueueStatus } from "./queue-status";

const execute = promisify(execFile);
const SCRIPT = "scripts/apply_core_queue_collapsed.py";
const TEMPLATE = "patches/core-queue-collapsed/repair-task.md";
const dir = dirname(fileURLToPath(import.meta.url));
const root = [resolve(dir, "../.."), resolve(dir, "../../..")]
  .find((folder) => existsSync(resolve(folder, SCRIPT)));

const outcome = z.discriminatedUnion("state", [
  z.object({ state: z.literal("patched"), version: z.string(), changed: z.boolean() }),
  z.object({ state: z.literal("attention"), version: z.string(), message: z.string() }),
]);

export async function createQueueKeeper(bb: BbPluginApi) {
  let status = (await bb.storage.kv.get<QueueStatus>("queue-status")) ?? {
    state: "checking", version: "", message: "", repairThreadId: null,
  };
  let starting: Promise<{ threadId: string }> | null = null;

  async function publish(next: QueueStatus) {
    if (JSON.stringify(next) === JSON.stringify(status)) return;
    await bb.storage.kv.set("queue-status", next);
    status = next;
    bb.realtime.publish("queue-status", {});
  }

  async function check(cliPath: string, python: string, signal: AbortSignal) {
    let checked: z.infer<typeof outcome>;
    try {
      if (!root) throw new Error("Скрипт патча отсутствует в выпуске bb-config");
      const args = [resolve(root, SCRIPT), "--apply", "--json"];
      const execution = await execute(python, args, {
        signal, timeout: 60_000, maxBuffer: 64_000,
        env: { ...process.env, BB_CLI: cliPath, BB_SERVER_URL: bb.server.loopbackBaseUrl },
      }).catch((error: { stdout?: string }) => {
        if (!error.stdout) throw error;
        return { stdout: error.stdout };
      });
      checked = outcome.parse(JSON.parse(execution.stdout));
    } catch (error) {
      if (signal.aborted) return;
      checked = { state: "attention", version: "", message: String(error).slice(0, 500) };
    }
    if (signal.aborted) return;
    if (checked.state === "patched") {
      if (checked.changed) bb.log.info(`Патч очереди применён к BB ${checked.version}`);
      await publish({
        state: "ready", version: checked.version, message: `Патч очереди работает в BB ${checked.version}`,
        repairThreadId: null,
      });
    } else {
      if (status.state !== "attention" || status.version !== checked.version || status.message !== checked.message) {
        bb.log.warn(`${queueWarning(checked.version)}. ${checked.message}`);
      }
      await publish({
        ...checked, repairThreadId: status.version === checked.version ? status.repairThreadId : null,
      });
    }
  }

  async function repairOnce() {
    if (status.state !== "attention" || !root) throw new Error("Патч очереди уже работает");
    if (status.repairThreadId) return { threadId: status.repairThreadId };
    const { version, message } = status;
    const project = (await bb.sdk.projects.list()).find((item) => item.name === "bb-config");
    const { primaryHostId } = await bb.sdk.system.config();
    const source = project?.sources.find((item) => item.hostId === primaryHostId);
    if (!project || !source?.path || !source.hostId) throw new Error("Не найден checkout проекта bb-config на сервере BB");
    const prompt = readFileSync(resolve(root, TEMPLATE), "utf8")
      .replaceAll("{{version}}", () => version || "не определена")
      .replace("{{detail}}", () => message.replace(/\s+/g, " ").slice(0, 500));
    if (status.state !== "attention" || status.version !== version) throw new Error("Состояние патча изменилось");
    const thread = await bb.sdk.threads.spawn({
      projectId: project.id,
      environment: { type: "host", hostId: source.hostId, workspace: { type: "unmanaged", path: source.path } },
      title: `Починить Queue в BB ${version}`.trim(),
      prompt,
      providerId: "subscriptions-cascade",
    });
    if (status.state === "attention" && status.version === version) {
      await publish({ ...status, repairThreadId: thread.id });
    }
    return { threadId: thread.id };
  }

  return {
    status: () => status,
    check,
    repair: () => (starting ??= repairOnce().finally(() => { starting = null; })),
  };
}
