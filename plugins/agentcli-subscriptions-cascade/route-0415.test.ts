// 0.4.15: обрыв посреди одиночного хода — отказ с автоповтором, не падение;
// прерванный ход на чужой машине — строка при переходе; отметки «нет связи» в kv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ACCOUNTS, MAC, MAC_GW, TRU, TRU_MAX, UA, UA_PRO, config as baseConfig, exhausted, ok } from './fixtures.ts';
import type { CascadeConfig } from './contract.ts';
import { createRouteService, interruptedNote, parseUnreachable, unreachableSnapshot, UNREACHABLE_HOLD_MS, type RouteDeps, type SyncOutcome } from './bridge/route-service.ts';
import { runLauncher } from './launcher/main.ts';

function cfg(): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' } };
}
const T0 = Date.parse('2026-11-27T12:00:00Z');
const turn = (threadId = 'thr_1') => ({ threadId, projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/proj' });
const okAt = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [{ step: 'flush', hostId, from: TRU, to: hostId, seconds: 1, ok: true }], notices: [] });
const lost = (): SyncOutcome => ({ ok: false, reason: 'error', message: 'ошибка вызова машины · probe: Host is not connected', conflicts: [], timings: [], notices: [] });

function service(prepare: (hostId: string) => SyncOutcome, extra: Partial<RouteDeps> = {}, start = T0) {
  let clock = start;
  const saved = new Map<string, unknown>();
  const calls: string[] = [];
  const svc = createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS,
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => saved.get(id) as never, save: async (id, s) => { saved.set(id, s); },
    sync: { prepareTurn: async (_t, s) => { calls.push(s.hostId); return prepare(s.hostId); }, finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }) },
    now: () => clock,
    sleep: async ms => { clock += ms; },
    ...extra,
  });
  return { svc, calls, saved, advance: (ms: number) => { clock += ms; } };
}

test('0.4.15 (2): отметка «нет связи» пишется в kv и восстанавливается новым экземпляром сервера', async () => {
  let stored: unknown = undefined;
  const kv = { loadUnreachable: async () => stored, saveUnreachable: async (v: unknown) => { stored = v; } };
  const first = service(hostId => (hostId === MAC ? lost() : okAt(hostId)), kv);
  const out = await first.svc.routeTurn(turn());
  assert.equal(out.action === 'run' && out.stepId, UA_PRO);
  await new Promise(r => setImmediate(r));
  const saved = stored as Record<string, { until: number }>;
  assert.ok(saved && saved[MAC], 'отметка Mac сохранена');

  // «Перезапуск плагина»: новый сервис с тем же хранилищем — Mac сразу вне выбора, подготовки на Mac нет.
  const second = service(okAt, kv, T0 + 2 * 60_000);
  const next = await second.svc.routeTurn(turn('thr_2'));
  assert.equal(next.action === 'run' && next.stepId, UA_PRO);
  assert.ok(!second.calls.includes(MAC), 'Mac не пробуется после перезапуска');

  // Срок вышел — отметка игнорируется, Mac снова первый.
  const third = service(okAt, kv, T0 + UNREACHABLE_HOLD_MS + 5 * 60_000);
  const later = await third.svc.routeTurn(turn('thr_3'));
  assert.equal(later.action === 'run' && later.stepId, MAC_GW);
});

test('0.4.15 (2): терпимое чтение отметок — битое, истёкшее и слишком долгое', () => {
  const now = T0;
  assert.equal(parseUnreachable(null, now).size, 0);
  assert.equal(parseUnreachable('мусор', now).size, 0);
  assert.equal(parseUnreachable([1, 2], now).size, 0);
  const marks = parseUnreachable({
    a: { until: now + 60_000, since: now - 1000, waitedMs: 100_000 },
    old: { until: now - 1 },
    bad: { until: 'завтра' },
    nul: null,
    far: { until: now + 24 * 3600_000 },
  }, now);
  assert.deepEqual([...marks.keys()].sort(), ['a', 'far']);
  assert.equal(marks.get('far')!.until, now + UNREACHABLE_HOLD_MS, 'не дольше 5 мин от сейчас');
  assert.equal(marks.get('far')!.waitedMs, 0);
  assert.deepEqual(Object.keys(unreachableSnapshot(new Map([['x', { until: now - 1, since: 0, waitedMs: 0 }], ['y', { until: now + 1, since: 0, waitedMs: 0 }]]), now)), ['y']);
});

test('0.4.15 (2): хранилище не читается — ход идёт как раньше (только память)', async () => {
  const warns: string[] = [];
  const s = service(okAt, { loadUnreachable: async () => { throw new Error('kv недоступен'); }, warn: m => { warns.push(m); } });
  const out = await s.svc.routeTurn(turn());
  assert.equal(out.action === 'run' && out.stepId, MAC_GW);
  assert.ok(warns.some(w => /kv недоступен/u.test(w)));
});

test('0.4.15 (1): прерванный ход на Mac — строка при ходе на другой машине, на той же — без строки', async () => {
  const s = service(okAt);
  const first = await s.svc.routeTurn(turn());
  assert.equal(first.action === 'run' && first.stepId, MAC_GW);
  await s.svc.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: MAC_GW, hostId: MAC, exitCode: null, transportError: 'поток с машины ступени прервался', sessionOnStage: true });
  assert.deepEqual((s.saved.get('thr_1') as { interrupted?: { hostId: string } }).interrupted?.hostId, MAC);

  // Тот же Mac — продолжение копии на ступени, строки нет; отметка снята.
  const same = await s.svc.routeTurn(turn());
  assert.equal(same.action === 'run' && same.stepId, MAC_GW);
  assert.ok(same.action === 'run' && !same.notes.some(n => n.kind === 'problem' && /Прошлый ход прервался/u.test(n.message)));
  assert.equal((s.saved.get('thr_1') as { interrupted?: unknown }).interrupted, null);

  const cfgNow = cfg();
  const line = interruptedNote(cfgNow, { hostId: MAC, stepId: MAC_GW, at: T0 }, UA, T0 + 60_000);
  assert.match(line ?? '', /^Прошлый ход прервался на Mac \(обрыв связи\) — его незаконченная часть осталась на Mac/u);
  assert.equal(interruptedNote(cfgNow, { hostId: MAC, stepId: MAC_GW, at: T0 }, MAC, T0 + 60_000), null);
  assert.equal(interruptedNote(cfgNow, { hostId: MAC, stepId: MAC_GW, at: T0 }, UA, T0 + 2 * 3600_000), null, 'старый обрыв не вспоминается');
});

test('0.4.15 (1): ход переходит на другую машину после обрыва — строка в ленте', async () => {
  const s = service(okAt);
  await s.svc.routeTurn(turn());
  await s.svc.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: MAC_GW, hostId: MAC, exitCode: null, transportError: 'поток с машины ступени прервался', sessionOnStage: true });
  // Mac пропал: подготовка на Mac рвётся, ход уходит на UA — с объяснением про незаконченную часть.
  const s2prepare = (hostId: string) => (hostId === MAC ? lost() : okAt(hostId));
  const again = createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS,
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => s.saved.get(id) as never, save: async (id, st) => { s.saved.set(id, st); },
    sync: { prepareTurn: async (_t, st) => s2prepare(st.hostId), finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }) },
    now: () => T0 + 60_000, sleep: async () => {},
  });
  const out = await again.routeTurn(turn());
  assert.equal(out.action === 'run' && out.stepId, UA_PRO);
  assert.ok(out.action === 'run' && out.notes.some(n => n.kind === 'problem' && /Прошлый ход прервался на Mac/u.test(n.message)));
});

// ---- Запускатель: обрыв канала посреди одиночного хода ----

test('0.4.15 (1): одиночный ход — обрыв потока с машины ступени даёт отказ с автоповтором, код 0', async () => {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const route = { action: 'run', stepId: 's-mac', hostId: 'host_mac', providerId: 'claude-code', modelId: 'claude-opus-5-5', local: false, cwd: '/opt/bbfs/proj', env: {}, stage: { machine: 'Mac' }, notes: [] };
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const u = String(url);
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    if (u.includes('/rpc/')) {
      const method = u.split('/rpc/')[1]!;
      const input = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ method, input });
      return json(200, { ok: true, result: method === 'routeTurn' ? route : { notes: [] } });
    }
    if (u.endsWith('/api/v1/terminals')) return json(200, { id: (JSON.parse(String(init.body)) as { id: string }).id });
    // Опрос вывода: машина пропала — постоянная ошибка (не временная), сразу обрыв.
    if (u.includes('/output')) return json(404, { error: { code: 'host_not_connected', message: 'Host is not connected' } });
    return json(200, {});
  }) as unknown as typeof fetch;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-0415-')));
  const code = await runLauncher({
    env: { BB_THREAD_ID: 'thr_x', BB_PROJECT_ID: 'proj_1', BB_SERVER_URL: 'http://bb.test', CASCADE_LAUNCHER_PROVIDER: 'claude-code', PATH: '/usr/bin:/bin', HOME: cwd },
    argv: ['-p', '--model', 'auto', '--output-format', 'stream-json', '--session-id', '11111111-2222-3333-4444-555555555555'], cwd, fetch: fetchImpl,
    stdin: new PassThrough(), stdout: { write: (d: Buffer | string) => { stdout.push(String(d)); return true; } }, stderr: { write: (d: Buffer | string) => { stderr.push(String(d)); return true; } }, now: Date.now,
  } as never);
  assert.equal(code, 0, 'не падение: мост видит отказ и provider-retry повторяет ход');
  const lines = stdout.join('').trim().split('\n').filter(Boolean).map(l => JSON.parse(l) as { type?: string; is_error?: boolean; api_error_status?: number; result?: string });
  const result = lines.find(l => l.type === 'result');
  assert.ok(result && result.is_error === true && result.api_error_status === 529, 'result с 529 — автоповтор');
  assert.match(String(result.result ?? JSON.stringify(result)), /Ход прерван: Каскад подписок → Mac: связь с машиной ступени/u);
  const finish = calls.find(c => c.method === 'finishTurn');
  assert.equal(finish?.input.sessionOnStage, true);
  assert.match(String(finish?.input.transportError), /поток с машины ступени прервался/u);
});
