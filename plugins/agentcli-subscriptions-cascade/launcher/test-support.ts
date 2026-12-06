// Тестовые заготовки (не тест): терминал BB с настоящим агентом каскада на «чужой» машине.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { AGENT_SOURCE } from './agent-source.ts';
import type { TerminalApi, TerminalOutput } from './terminal-api.ts';

/** Терминал BB: каждый терминал — node-процесс с AGENT_SOURCE в окружении «машины ступени». */
export function fakeTerminalApi(env: NodeJS.ProcessEnv): TerminalApi {
  const terminals = new Map<string, { child: ChildProcess; chunks: Buffer[]; exited: boolean; exitCode: number | null }>();
  return {
    async create({ id, cwd }) {
      const child = spawn(process.execPath, ['-e', AGENT_SOURCE], { cwd: existsSync(cwd) ? cwd : undefined, env, stdio: ['pipe', 'pipe', 'inherit'] });
      const t = { child, chunks: [] as Buffer[], exited: false, exitCode: null as number | null };
      child.stdout!.on('data', (d: Buffer) => t.chunks.push(d));
      child.stdin!.on('error', () => {});
      child.on('exit', code => { t.exited = true; t.exitCode = code; });
      terminals.set(id, t);
      return { id };
    },
    async input(id, data) { terminals.get(id)!.child.stdin!.write(data); },
    async output(id, sinceSeq): Promise<TerminalOutput> {
      const t = terminals.get(id)!;
      const chunks = t.chunks.slice(sinceSeq).map((d, i) => ({ seq: sinceSeq + i, dataBase64: d.toString('base64') }));
      return { chunks, nextSeq: t.chunks.length, truncated: false, status: t.exited ? 'exited' : 'running', exitCode: t.exitCode };
    },
    async close(id) { const t = terminals.get(id); if (t && !t.exited) t.child.kill(); },
  };
}

/** REST терминалов BB (`/api/v1/terminals…`) поверх fakeTerminalApi; не терминал — null. */
export async function terminalRest(api: TerminalApi, url: URL, body: Record<string, unknown>): Promise<unknown | null> {
  const m = /^\/api\/v1\/terminals(?:\/([^/]+)\/(input|output|close))?$/u.exec(url.pathname);
  if (!m) return null;
  if (!m[1]) { const target = body.target as { hostId: string; cwd: string }; return api.create({ id: String(body.id), hostId: target.hostId, cwd: target.cwd, argv: [], title: '' }); }
  if (m[2] === 'input') { await api.input(m[1], Buffer.from(String(body.dataBase64), 'base64')); return {}; }
  if (m[2] === 'output') return api.output(m[1], Number(url.searchParams.get('sinceSeq')));
  await api.close(m[1]);
  return {};
}
