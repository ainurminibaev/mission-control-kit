// 0.4.4: every read of a child process or of a user file has a byte limit and a deadline.
// Before, the host read the agy command whole as text to look for a wrapper's HOME: on a machine
// where agy is the 300 MB binary itself the worker ran out of heap (SIGABRT) and the check
// returned a call error. Overflow now stops the child and reports a reason; the worker lives.
import { spawn } from 'node:child_process';
import { open, stat } from 'node:fs/promises';

/** Bytes kept from one stream of a child process (stdout or stderr). */
export const OUTPUT_LIMIT = 8 * 1024 * 1024;
/** Exit code reported when the child was stopped by us (overflow, deadline, abort). */
export const STOPPED_CODE = 124;
/** Grace before SIGKILL and before giving up on a child whose pipes stay open. */
const KILL_GRACE_MS = 3_000;

export interface Run { code: number; stdout: string; stderr: string; /** Why the child was stopped by us. */ stopped?: string }

export const mb = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} МБ`;

export interface RunOptions {
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Limit for each of stdout and stderr. */
  maxBytes?: number;
  shell?: boolean;
  cwd?: string;
}

/**
 * Runs a command and collects its output up to `maxBytes` per stream. Past the limit or the
 * deadline the child is stopped and the result carries `code: STOPPED_CODE` and `stopped` with
 * the reason (also the last line of stderr, so callers that print the stderr tail show it).
 * Never rejects.
 */
export function runBounded(cmd: string, args: string[], opts: RunOptions): Promise<Run> {
  const maxBytes = opts.maxBytes ?? OUTPUT_LIMIT;
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, { env: opts.env, cwd: opts.cwd, shell: opts.shell ?? false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const streams = { stdout: { chunks: [] as Buffer[], bytes: 0 }, stderr: { chunks: [] as Buffer[], bytes: 0 } };
    let stopped: string | undefined;
    let spawnError: string | undefined;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    const text = (s: { chunks: Buffer[] }) => Buffer.concat(s.chunks).toString('utf8');
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline); clearTimeout(killTimer); clearTimeout(giveUpTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      const stderr = text(streams.stderr);
      if (stopped) resolve({ code: STOPPED_CODE, stdout: text(streams.stdout), stderr: `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}${stopped}`, stopped });
      else if (spawnError !== undefined) resolve({ code: 1, stdout: text(streams.stdout), stderr: stderr || spawnError });
      else resolve({ code: code ?? 1, stdout: text(streams.stdout), stderr });
    };
    const stop = (reason: string) => {
      if (stopped || settled) return;
      stopped = reason;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      // A grandchild may hold the pipes open after the child died: do not wait for it forever.
      giveUpTimer = setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); finish(null); }, 2 * KILL_GRACE_MS);
    };
    for (const name of ['stdout', 'stderr'] as const) {
      const s = streams[name];
      child[name]!.on('data', (chunk: Buffer) => {
        if (stopped) return;
        s.bytes += chunk.length;
        if (s.bytes > maxBytes) {
          s.chunks.push(chunk.subarray(0, Math.max(0, chunk.length - (s.bytes - maxBytes))));
          stop(`${baseOf(cmd)}: ${name} больше ${mb(maxBytes)} — процесс остановлен`);
          return;
        }
        s.chunks.push(chunk);
      });
      child[name]!.on('error', () => undefined);
    }
    const deadline = setTimeout(() => stop(`${baseOf(cmd)}: не завершился за ${Math.round(opts.timeoutMs / 1000)} с — процесс остановлен`), opts.timeoutMs);
    const onAbort = () => stop(`${baseOf(cmd)}: проверка прервана`);
    if (opts.signal?.aborted) onAbort(); else opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', error => { spawnError = error.message; if (child.pid === undefined) finish(1); });
    child.on('close', code => finish(code));
  });
}

const baseOf = (cmd: string) => cmd.split(/[\\/]/u).pop() || cmd;

/** First `maxBytes` of a file as text (a wrapper script's head); never reads a big binary whole. */
export async function readHead(path: string, maxBytes = 64 * 1024): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const buf = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

/** Limit for config and rules files read whole. */
export const FILE_LIMIT = 4 * 1024 * 1024;

export class TooBigError extends Error {
  constructor(path: string, size: number, limit: number) { super(`${path}: ${mb(size)}, больше ${mb(limit)} — не читаю`); }
}

/** Reads a text file only when it is not bigger than `limit`; otherwise TooBigError. */
export async function readTextCapped(path: string, limit = FILE_LIMIT): Promise<string> {
  const handle = await open(path, 'r');
  try {
    const { size } = await handle.stat();
    if (size > limit) throw new TooBigError(path, size, limit);
    // Read in chunks up to EOF: a file that grows after stat is still bounded.
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const buf = Buffer.alloc(64 * 1024);
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (!bytesRead) break;
      total += bytesRead;
      if (total > limit) throw new TooBigError(path, (await stat(path).catch(() => ({ size: total }))).size, limit);
      chunks.push(buf.subarray(0, bytesRead));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    await handle.close();
  }
}
