// Agents that context-mode's own `setup` does not support (Antigravity, Cursor) but that load
// stdio MCP servers from a user-level config. For them the MCP server is registered with
// `--agent gemini` (context-mode 2.x refuses tool calls without --agent) and, for agy, a rules
// file tells the model when to use the tools; context-mode hooks do not exist there.
import { spawn } from 'node:child_process';
import { access, mkdir, realpath, rename, stat, writeFile, copyFile } from 'node:fs/promises';
import { rulesPlan } from './agents.ts';
import { TooBigError, mb, readTextCapped } from './bounded.ts';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface McpServer { command: string; args: string[] }

export interface McpTarget {
  id: string;
  /** MCP clientInfo name the agent sends; used for the verification handshake. */
  clientName: string;
  detect(ctx: TargetCtx): Promise<boolean>;
  read(ctx: TargetCtx): Promise<McpServer | null | 'unreadable'>;
  write(ctx: TargetCtx, server: McpServer): Promise<void>;
}

export interface TargetCtx {
  home: string;
  which(name: string): Promise<string | null>;
  /** Bounded run (0.4.4): `stopped` is set when the child overflowed its output limit or its deadline. */
  run(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string; stopped?: string }>;
}

const exists = async (path: string) => { try { await access(path); return true; } catch { return false; } };

/** A JSON file with a top-level `mcpServers` map (Antigravity IDE, Cursor). Other keys are kept. */
function jsonFileTarget(id: string, clientName: string, dirParts: string[], file: string): McpTarget {
  const dir = (ctx: TargetCtx) => join(ctx.home, ...dirParts);
  const path = (ctx: TargetCtx) => join(dir(ctx), file);
  const load = async (ctx: TargetCtx): Promise<Record<string, unknown> | 'unreadable'> => {
    let text: string;
    try { text = await readTextCapped(path(ctx)); } catch (error) { return error instanceof TooBigError ? 'unreadable' : {}; }
    if (!text.trim()) return {};
    try {
      const data = JSON.parse(text) as unknown;
      return data && typeof data === 'object' && !Array.isArray(data) ? (data as Record<string, unknown>) : 'unreadable';
    } catch { return 'unreadable'; }
  };
  return {
    id, clientName,
    detect: async ctx => exists(dir(ctx)),
    async read(ctx) {
      const data = await load(ctx);
      if (data === 'unreadable') return 'unreadable';
      const entry = (data.mcpServers as Record<string, unknown> | undefined)?.['context-mode'] as { command?: unknown; args?: unknown } | undefined;
      if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args)) return null;
      return { command: entry.command, args: entry.args.map(String) };
    },
    async write(ctx, server) {
      const data = await load(ctx);
      if (data === 'unreadable') throw new Error(`${path(ctx)} не JSON — не трогаю`);
      const servers = (data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {}) as Record<string, unknown>;
      const prev = (servers['context-mode'] ?? {}) as Record<string, unknown>;
      const next = { ...data, mcpServers: { ...servers, 'context-mode': { ...prev, command: server.command, args: server.args } } };
      const target = path(ctx);
      await mkdir(dirname(target), { recursive: true });
      // One backup of the user's file before the first change.
      if ((await exists(target)) && !(await exists(target + '.before-context-mode'))) await copyFile(target, target + '.before-context-mode');
      const mode = (await stat(target).catch(() => null))?.mode;
      const tmp = `${target}.tmp-${process.pid}`;
      await writeFile(tmp, JSON.stringify(next, null, 2) + '\n', mode ? { mode: mode & 0o777 } : undefined);
      await rename(tmp, target);
    },
  };
}

/**
 * Antigravity CLI: managed through its own `agy mcp` commands, run as the command BB launches
 * (`agy`, or a wrapper such as `agy-antig` that sets its own HOME), so the entry lands in that
 * command's profile (`<home>/.gemini/config/mcp_config.json`).
 */
export function agyTarget(id: string, command: string): McpTarget {
  return {
    id, clientName: 'agy',
    detect: async () => true,
    async read(ctx) {
      const r = await ctx.run(command, ['mcp', 'list']);
      if (r.stopped) throw new Error(`${command} mcp list: ${r.stopped}`);
      if (r.code !== 0) return 'unreadable';
      const line = r.stdout.split('\n').find(l => /^context-mode\s/.test(l));
      if (!line) return null;
      const m = /^context-mode\s+stdio\s+(\S+)\s+(.*)$/.exec(line.trim());
      if (!m || m[1] !== 'enabled') return { command: '', args: [] };
      const [cmd, ...args] = m[2]!.trim().split(/\s+/);
      return { command: cmd ?? '', args };
    },
    async write(ctx, server) {
      const r = await ctx.run(command, ['mcp', 'add', 'context-mode', '--', server.command, ...server.args]);
      if (r.code !== 0) throw new Error(`${command} mcp add: ${(r.stderr || r.stdout).trim().slice(0, 300)}`);
      const e = await ctx.run(command, ['mcp', 'enable', 'context-mode']);
      if (e.code !== 0 && !/already/i.test(e.stderr + e.stdout)) throw new Error(`${command} mcp enable: ${(e.stderr || e.stdout).trim().slice(0, 300)}`);
    },
  };
}

/** Agents BB does not list as providers; found by their user-level config folder. */
export const OUTSIDE_BB_TARGETS: McpTarget[] = [
  jsonFileTarget('antigravity-ide', 'antigravity', ['.gemini', 'antigravity'], 'mcp_config.json'),
  jsonFileTarget('cursor', 'cursor-vscode', ['.cursor'], 'mcp.json'),
];

export interface RulesOutcome { state: 'ok' | 'written' | 'planned' | 'foreign'; path: string; dir: string }

/**
 * agy rules file `<home>/.gemini/config/rules/context-mode.md` (agy reads global rules there).
 * A file without our marker is the user's own: left alone. `dir` is the real folder, so homes
 * sharing one config (a symlink) are written once.
 */
export async function ensureAgyRules(home: string, wanted: string, apply: boolean): Promise<RulesOutcome> {
  const dir = join(home, '.gemini', 'config', 'rules');
  const path = join(dir, 'context-mode.md');
  // A file too big to be ours is the user's: '' has no marker → foreign, left alone.
  const existing = await readTextCapped(path).catch((error: unknown) => (error instanceof TooBigError ? '' : null));
  const real = await realpath(dir).catch(() => dir);
  const plan = rulesPlan(existing, wanted);
  if (plan === 'ok') return { state: 'ok', path, dir: real };
  if (plan === 'foreign') return { state: 'foreign', path, dir: real };
  if (!apply) return { state: 'planned', path, dir: real };
  await mkdir(dir, { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, wanted, { mode: 0o644 });
  await rename(tmp, path);
  return { state: 'written', path, dir: await realpath(dir).catch(() => dir) };
}

export const sameServer = (a: McpServer | null | 'unreadable', b: McpServer) =>
  a !== null && a !== 'unreadable' && a.command === b.command && a.args.join('\0') === b.args.join('\0');

/** Limit on everything the MCP server may print during the probe (the answers are a few KB). */
export const PROBE_OUTPUT_LIMIT = 4 * 1024 * 1024;

/**
 * MCP initialize + tools/list + one ctx_execute call against the server as `clientName`; returns
 * the tool count or throws. 0.4.4: output past `maxBytes` (or a line that never ends) stops the
 * server with a reason instead of growing the worker's heap.
 */
export function probeMcp(server: McpServer, clientName: string, env: NodeJS.ProcessEnv, cwd: string, timeoutMs = 30_000, maxBytes = PROBE_OUTPUT_LIMIT): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(server.command, server.args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buf = '';
    let bytes = 0;
    let tools = 0;
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.removeAllListeners('data');
      child.stdout.destroy();
      child.kill();
      setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 3_000).unref();
      fn();
    };
    const timer = setTimeout(() => done(() => reject(new Error(`MCP не ответил за ${Math.round(timeoutMs / 1000)} с`))), timeoutMs);
    const send = (o: unknown) => { if (!settled && child.stdin.writable) child.stdin.write(JSON.stringify(o) + '\n'); };
    // A server that exits early closes stdin: EPIPE here must not become an unhandled 'error'.
    child.stdin.on('error', () => undefined);
    child.on('error', error => done(() => reject(error)));
    child.on('exit', code => done(() => reject(new Error(`MCP-сервер завершился (${code})`))));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > maxBytes) { done(() => reject(new Error(`MCP-сервер выдал больше ${mb(maxBytes)} без нужного ответа — остановлен`))); return; }
      buf += chunk;
      let i: number;
      while (!settled && (i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: { id?: number; result?: { tools?: unknown[]; isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } };
        try { m = JSON.parse(line); } catch { continue; }
        if (m.id === 1) { send({ jsonrpc: '2.0', method: 'notifications/initialized' }); send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); }
        if (m.id === 2) {
          tools = Array.isArray(m.result?.tools) ? m.result!.tools!.length : 0;
          if (!tools) { done(() => reject(new Error(m.error?.message ?? 'tools/list пуст'))); return; }
          // 0.4.3: a listed tool may still refuse every call (2.x without --agent) — call one.
          send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ctx_execute', arguments: { language: 'shell', code: 'echo context-mode-probe-ok' } } });
        }
        if (m.id === 3) {
          const call = m as { result?: { isError?: boolean; content?: { text?: string }[] }; error?: { message?: string } };
          const text = (call.result?.content ?? []).map(c => c.text ?? '').join(' ');
          done(() => (!call.error && !call.result?.isError && text.includes('context-mode-probe-ok')
            ? resolve(tools)
            : reject(new Error(`ctx_execute: ${(call.error?.message ?? text).trim().slice(0, 200) || 'нет ответа'}`))));
        }
      }
    });
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: clientName, version: '0' } } });
  });
}

export const defaultHome = () => homedir();
