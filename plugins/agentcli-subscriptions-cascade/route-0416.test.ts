// 0.4.16: после обрыва хода на машине M хвост файла сессии Claude забирается с M,
// когда она снова на связи (до следующего хода на другой машине). Копия M не меняется;
// копии разошлись или M пропала — строка 0.4.15, ничего не затирается.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ACCOUNTS, MAC, MAC_GW, TRU, TRU_MAX, UA_PRO, config as baseConfig, exhausted, ok } from './fixtures.ts';
import type { CascadeConfig } from './contract.ts';
import { createRouteService, type RouteDeps, type SyncOutcome } from './bridge/route-service.ts';
import { AGENT_SOURCE } from './launcher/agent-source.ts';
import { claudeSessionPath } from './launcher/cli-args.ts';
import { pullInterruptedSession, type LauncherIo } from './launcher/main.ts';
import { runRemote } from './launcher/remote.ts';
import type { TerminalApi, TerminalOutput } from './launcher/terminal-api.ts';

const SID = '34dcc236-1111-4222-8333-444455556666';

// ---- Сервер: когда предлагать забор ----

function cfg(): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' } };
}
const T0 = Date.parse('2026-11-30T12:00:00Z');
const turn = () => ({ threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/proj' });
const okAt = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [{ step: 'flush', hostId, from: TRU, to: hostId, seconds: 1, ok: true }], notices: [] });
const lost = (): SyncOutcome => ({ ok: false, reason: 'error', message: 'ошибка вызова машины · probe: Host is not connected', conflicts: [], timings: [], notices: [] });

function service(saved: Map<string, unknown>, prepare: (hostId: string) => SyncOutcome, extra: Partial<RouteDeps> = {}) {
  return createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS,
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => saved.get(id) as never, save: async (id, s) => { saved.set(id, s); },
    sync: { prepareTurn: async (_t, s) => prepare(s.hostId), finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }) },
    now: () => T0 + 60_000, sleep: async () => {},
    ...extra,
  });
}

/** Ход на Mac оборвался (папка хода /opt/bbfs/proj); следующий ход — на UA (Mac для хода не готов). */
async function interruptedOnMac(extra: Partial<RouteDeps>) {
  const saved = new Map<string, unknown>();
  const first = service(saved, okAt);
  await first.routeTurn(turn());
  await first.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: MAC_GW, hostId: MAC, exitCode: null, transportError: 'поток прервался', sessionOnStage: true, stageCwd: '/opt/bbfs/proj' });
  // Mac на связи, но подготовка на нём в этом ходе не прошла (например, конфликт файлов) — ход на UA.
  const next = service(saved, hostId => (hostId === MAC ? { ...lost(), message: 'подготовка не удалась' } : okAt(hostId)), extra);
  return { saved, out: await next.routeTurn(turn()) };
}

test('0.4.16: прерванный ход на Mac, Mac на связи — ход на UA забирает оттуда сессию, строки о потере нет', async () => {
  const { saved, out } = await interruptedOnMac({ hostConnected: async () => true });
  assert.equal(out.action === 'run' && out.stepId, UA_PRO);
  assert.ok(out.action === 'run');
  assert.deepEqual(out.pullSession && { hostId: out.pullSession.hostId, cwd: out.pullSession.cwd, machine: out.pullSession.machine }, { hostId: MAC, cwd: '/opt/bbfs/proj', machine: 'Mac' });
  assert.match(out.pullSession!.fallbackNote, /^Прошлый ход прервался на Mac/u);
  assert.ok(!out.notes.some(n => n.kind === 'problem' && /Прошлый ход прервался/u.test(n.message)), 'строку покажет запускатель, только если забор не вышел');
  assert.equal((saved.get('thr_1') as { interrupted?: unknown }).interrupted, null, 'отметка снята');
});

test('0.4.16: Mac не на связи — забора нет, строка 0.4.15 сразу', async () => {
  const { out } = await interruptedOnMac({ hostConnected: async hostId => hostId !== MAC });
  assert.ok(out.action === 'run' && !out.pullSession);
  assert.ok(out.action === 'run' && out.notes.some(n => n.kind === 'problem' && /Прошлый ход прервался на Mac/u.test(n.message)));
});

test('0.4.16: старая отметка без папки хода (0.4.15) — без забора, как раньше', async () => {
  const saved = new Map<string, unknown>();
  const first = service(saved, okAt);
  await first.routeTurn(turn());
  await first.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: MAC_GW, hostId: MAC, exitCode: null, transportError: 'поток прервался', sessionOnStage: true });
  // Записано 0.4.15: папки хода в отметке нет.
  const stored = saved.get('thr_1') as { interrupted: Record<string, unknown> };
  delete stored.interrupted.cwd;
  const svc = service(saved, hostId => (hostId === MAC ? { ...lost(), message: 'подготовка не удалась' } : okAt(hostId)), { hostConnected: async () => true });
  const out = await svc.routeTurn(turn());
  assert.ok(out.action === 'run' && !out.pullSession);
  assert.ok(out.action === 'run' && out.notes.some(n => n.kind === 'problem' && /Прошлый ход прервался на Mac/u.test(n.message)));
});

// ---- Забор: настоящий агент в фальшивом терминале ----

interface FakeTerminal { child: ChildProcess; chunks: Buffer[]; exited: boolean; exitCode: number | null }

function stageFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-pull-')));
  const cwd = join(root, 'proj');
  mkdirSync(cwd);
  const stageConfig = join(root, 'stage-claude');
  const localConfig = join(root, 'local-claude');
  const stageFile = claudeSessionPath(cwd, SID, { CLAUDE_CONFIG_DIR: stageConfig });
  const localFile = claudeSessionPath(cwd, SID, { CLAUDE_CONFIG_DIR: localConfig });
  const terminals = new Map<string, FakeTerminal>();
  const api: TerminalApi = {
    async create({ id }) {
      const child = spawn(process.execPath, ['-e', AGENT_SOURCE], { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: stageConfig }, stdio: ['pipe', 'pipe', 'inherit'] });
      const t: FakeTerminal = { child, chunks: [], exited: false, exitCode: null };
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
  const write = (file: string, data: Buffer | null) => { mkdirSync(join(file, '..'), { recursive: true }); if (data) writeFileSync(file, data); else rmSync(file, { force: true }); };
  return { root, cwd, api, stageFile, localFile, localConfig, write };
}

async function pull(fx: ReturnType<typeof stageFixture>, local: Buffer | null) {
  const stdin = new PassThrough();
  stdin.end();
  let got: Buffer | null = null;
  const result = await runRemote({
    api: fx.api, hostId: MAC, cwd: fx.cwd, command: 'true', args: [], env: {}, session: { id: SID, put: local, get: true }, pullOnly: true,
    stdin, stdout: { write() {} }, stderr: { write() {} }, onSession: data => { got = data; },
    pollMs: 10, idlePollMs: 20, sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 20))),
  });
  return { pulled: result.pulled, got: got as Buffer | null };
}

const base = Buffer.from('{"turn":"1"}\n{"turn":"2"}\n');
const tail = Buffer.from('{"turn":"3 — оборвался на Mac"}\n');

test('0.4.16: на Mac продолжение нашей копии — приходит хвост, файл Mac не меняется', async () => {
  const fx = stageFixture();
  const stage = Buffer.concat([base, tail]);
  fx.write(fx.stageFile, stage);
  const r = await pull(fx, base);
  assert.equal(r.pulled, 'tail');
  assert.ok(r.got && r.got.equals(stage));
  assert.ok(readFileSync(fx.stageFile).equals(stage));
});

test('0.4.16: та же копия, копия Mac короче или разошлась, файла нет — ничего не берём и не шлём', async () => {
  const fx = stageFixture();
  fx.write(fx.stageFile, base);
  assert.deepEqual(await pull(fx, base), { pulled: 'same', got: null });
  fx.write(fx.stageFile, Buffer.from('{"turn":"1"}\n'));
  assert.deepEqual(await pull(fx, base), { pulled: 'same', got: null });
  const other = Buffer.from('{"turn":"1"}\n{"turn":"чужое"}\n{"turn":"ещё"}\n');
  fx.write(fx.stageFile, other);
  assert.deepEqual(await pull(fx, base), { pulled: 'diverged', got: null });
  assert.ok(readFileSync(fx.stageFile).equals(other), 'копия Mac не затёрта');
  fx.write(fx.stageFile, null);
  assert.equal((await pull(fx, base)).pulled, 'missing');
  assert.ok(!existsSync(fx.stageFile));
});

test('0.4.16: у нас копии нет — забираем файл Mac целиком', async () => {
  const fx = stageFixture();
  fx.write(fx.stageFile, base);
  const r = await pull(fx, null);
  assert.equal(r.pulled, 'tail');
  assert.ok(r.got && r.got.equals(base));
});

// ---- Запускатель: забор до хода, строки в ленте ----

/** REST терминалов BB поверх фальшивого терминала (как httpTerminalApi видит сервер). */
function restFetch(api: TerminalApi): typeof fetch {
  return (async (url: string, init: RequestInit) => {
    const u = new URL(String(url));
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const id = decodeURIComponent(u.pathname.split('/')[4] ?? '');
    if (u.pathname === '/api/v1/terminals') return json(await api.create({ id: String(body.id), hostId: MAC, cwd: '', argv: ['sh'], title: '' }));
    if (u.pathname.endsWith('/input')) { await api.input(id, Buffer.from(String(body.dataBase64), 'base64')); return json({}); }
    if (u.pathname.endsWith('/output')) return json(await api.output(id, Number(u.searchParams.get('sinceSeq') ?? 0)));
    if (u.pathname.endsWith('/close')) { await api.close(id); return json({}); }
    return json({});
  }) as unknown as typeof fetch;
}

function io(fx: ReturnType<typeof stageFixture>): LauncherIo {
  return {
    env: { BB_SERVER_URL: 'http://bb.test', CLAUDE_CONFIG_DIR: fx.localConfig }, argv: [], cwd: fx.cwd, fetch: restFetch(fx.api),
    stdin: new PassThrough(), stdout: { write() {} }, stderr: { write() {} }, now: () => Date.now(),
  };
}
const route = (fallbackNote = 'Прошлый ход прервался на Mac (обрыв связи) — …') => ({
  action: 'run' as const, stepId: UA_PRO, hostId: 'host_ua', providerId: 'claude-code', modelId: null, local: false, cwd: '/opt/bbfs/proj', env: {}, stage: { machine: 'UA' }, notes: [],
  pullSession: { hostId: MAC, cwd: '', machine: 'Mac', fallbackNote },
});

test('0.4.16: запускатель до хода забирает хвост с Mac в свою копию — строка «Забрал с Mac …»', async () => {
  const fx = stageFixture();
  const big = Buffer.from(`{"turn":"3","text":"${'x'.repeat(3000)}"}\n`);
  fx.write(fx.localFile, base);
  fx.write(fx.stageFile, Buffer.concat([base, big]));
  const r = route();
  r.pullSession.cwd = fx.cwd;
  const note = await pullInterruptedSession(io(fx), 'thr_1', SID, r);
  assert.ok(readFileSync(fx.localFile).equals(Buffer.concat([base, big])), 'наша копия дополнена хвостом Mac');
  assert.equal(note?.kind, 'notice');
  assert.match(note?.message ?? '', /^Забрал с Mac незаконченную часть прошлого хода \(3 КБ\)$/u);
});

test('0.4.16: копии разошлись (наш тред ушёл вперёд) — ничего не затираем, строка 0.4.15', async () => {
  const fx = stageFixture();
  const ours = Buffer.concat([base, Buffer.from('{"turn":"3 на UA"}\n')]);
  const theirs = Buffer.concat([base, tail]);
  fx.write(fx.localFile, ours);
  fx.write(fx.stageFile, theirs);
  const r = route();
  r.pullSession.cwd = fx.cwd;
  const note = await pullInterruptedSession(io(fx), 'thr_1', SID, r);
  assert.ok(readFileSync(fx.localFile).equals(ours));
  assert.ok(readFileSync(fx.stageFile).equals(theirs));
  assert.equal(note?.kind, 'problem');
  assert.match(note?.message ?? '', /^Прошлый ход прервался на Mac/u);
});

test('0.4.16: Mac пропал во время забора — строка 0.4.15, ход идёт дальше', async () => {
  const fx = stageFixture();
  fx.write(fx.localFile, base);
  const r = route();
  const down = (async () => new Response(JSON.stringify({ error: { code: 'host_not_connected', message: 'Host is not connected' } }), { status: 404 })) as unknown as typeof fetch;
  const note = await pullInterruptedSession({ ...io(fx), fetch: down }, 'thr_1', SID, r);
  assert.equal(note?.kind, 'problem');
  assert.ok(readFileSync(fx.localFile).equals(base));
});
