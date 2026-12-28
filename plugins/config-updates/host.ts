import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { hostContract } from "./host-contract.ts";

/** Команды берутся только из настройки плагина, которую правит владелец. Служба BB может не видеть пользовательский PATH. */
const PATH = [join(homedir(), ".local", "bin"), process.env.PATH ?? "", "/opt/homebrew/bin", "/usr/local/bin"].join(delimiter);
const LIMIT = 16_384;
function run(command: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    // Своя группа процессов: по истечении срока завершается и то, что команда запустила.
    const child = spawn("sh", ["-c", command], { env: { ...process.env, PATH }, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], detached: true });
    let output = "", done = false;
    const add = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-LIMIT); };
    const finish = (code: number) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, output }); };
    const timer = setTimeout(() => { try { process.kill(-child.pid!, "SIGKILL"); } catch { /* уже завершилась */ } output += "\nне уложилась в срок"; finish(-1); }, timeoutMs);
    child.stdout.on("data", add); child.stderr.on("data", add);
    child.once("error", (error) => { output += error.message; finish(-1); });
    child.once("close", (code) => finish(code ?? -1));
  });
}
export default experimental_defineHostEntry({ contract: hostContract, handlers: { run: ({ command, timeoutMs }) => run(command, timeoutMs) } });
