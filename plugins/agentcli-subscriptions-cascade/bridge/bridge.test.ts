// Мост и маршрутизатор: импорт штатного моста (digest, форма), обёртка
// (initialize, model/list, маршрут по треду, providerId в лимитах, сокет ленты),
// решение хода с синхронизацией, паспорт треда, перевод тредов в каскад.
import { providerHealthResultSchema } from '@get-bb/plugin-sdk/provider-bridge';
import assert from 'node:assert/strict';
import { BUILTIN_CHAIN_IDS } from '../chain.ts';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { ACCOUNTS, MAC, MAC_CODEX, MAC_GW, TRU, TRU_MAX, UA, UA_CODEX, UA_PRO, config as baseConfig, exhausted, ok, unknown } from '../fixtures.ts';
import type { CascadeConfig } from '../contract.ts';
import { newThreadIdFrom, parseAdoptArgs, runAdopt, type AdoptPorts, type AdoptThread } from './adopt.ts';
import { digestMap, nativeBridgeStatus } from './digests.ts';
import { createTimelineFeed } from './feed.ts';
import type { RouteDelta } from '../timeline/emitter.ts';
import { artifactCacheRoot, loadNativeBridge, NativeLoadError, nativeLoadHint } from './native.ts';
import { createRouteService, rememberMachineLabels, type RouteDeps, type StoredThreadState, type SyncOutcome } from './route-service.ts';
import { createCascadeBridge, launcherScript } from './wrapper.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
/** Тесты не ходят на настоящий сервер BB (BB_SERVER_URL в окружении треда). */
const NO_SERVER = { call: async () => { throw new Error('сервера в тесте нет'); } };

/** Фальшивый кэш артефактов демона: provider-claude-code/<digest>/host.mjs. */
function fakeCache(source: string, pluginId = 'provider-claude-code') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cascade-cache-')));
  const digest = sha(source);
  mkdirSync(join(root, pluginId, digest), { recursive: true });
  writeFileSync(join(root, pluginId, digest, 'host.mjs'), source);
  return { root, digest };
}

const GOOD_BRIDGE = `
export const experimental_providerBridge = {
  experimental_apiVersion: 1,
  start(ctx) { globalThis.__started = ctx.pluginId; },
  handleLine(line) { (globalThis.__lines ??= []).push(line); },
};
export default { contract: {} };
`;

test('импорт штатного моста: digest и форма как в Plugin Keeper', async () => {
  const { root, digest } = fakeCache(GOOD_BRIDGE);
  const loaded = await loadNativeBridge('claude-code', digest, { cacheRoot: root });
  assert.equal(loaded.digest, digest);
  assert.equal(typeof loaded.entry.handleLine, 'function');
  // Версия неизвестна (initialize) — берётся самая свежая.
  assert.equal((await loadNativeBridge('claude-code', null, { cacheRoot: root })).digest, digest);
  // Сервер ждёт другую версию: артефакта нет — понятная подсказка.
  const missing = await loadNativeBridge('claude-code', sha('другая'), { cacheRoot: root }).catch(e => e);
  assert.ok(missing instanceof NativeLoadError && missing.code === 'artifact-missing');
  assert.match(nativeLoadHint(missing), /Запустите один короткий ход штатного Claude Code/u);
  // Файл подменён: sha256 не совпал.
  const tampered = await loadNativeBridge('claude-code', digest, { cacheRoot: root, hash: () => sha('x') }).catch(e => e);
  assert.equal(tampered.code, 'digest-mismatch');
  // BB изменил форму экспорта.
  const bad = fakeCache('export const experimental_providerBridge = { experimental_apiVersion: 2, handleLine() {} };');
  const shape = await loadNativeBridge('claude-code', bad.digest, { cacheRoot: bad.root }).catch(e => e);
  assert.equal(shape.code, 'shape');
  assert.match(nativeLoadHint(shape), /Треды на штатных провайдерах работают как раньше/u);
  // Корень кэша — два уровня над каталогом своего артефакта.
  assert.equal(artifactCacheRoot(pathToFileURL('/d/plugin-host-artifacts/agentcli-subscriptions-cascade/abc/host.mjs').href), '/d/plugin-host-artifacts');
});

test('digest на сервере = sha256(<rootDir>/dist/host.js); нет плагина — причина', async () => {
  const statuses = await nativeBridgeStatus(
    async () => [{ id: 'provider-claude-code', rootDir: '/p/claude', enabled: true, version: '0.50.1' }, { id: 'provider-codex', rootDir: '/p/codex', enabled: false }],
    async path => { assert.equal(path, '/p/claude/dist/host.js'); return Buffer.from('artifact'); },
  );
  assert.equal(statuses[0]!.digest, sha('artifact'));
  assert.equal(statuses[1]!.digest, null);
  assert.match(statuses[1]!.problem!, /выключен/u);
  assert.deepEqual(digestMap(statuses), { 'claude-code': sha('artifact') });
});

/** Обёртка с фальшивым штатным мостом: его вывод идёт через ingestInnerOutput. */
function wrapperFixture(options: { missing?: boolean } = {}) {
  const out: Record<string, unknown>[] = [];
  const innerLines: string[] = [];
  const digest = sha('claude-v1');
  let bridge: ReturnType<typeof createCascadeBridge>;
  const inner = {
    experimental_apiVersion: 1 as const,
    handleLine(line: string) {
      innerLines.push(line);
      const m = JSON.parse(line) as { id?: unknown; method?: string; params?: { threadId?: string } };
      if (m.method === 'initialize') bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true, protocolVersion: 2, capabilities: { sessionRestore: true } } })}\n`);
      if (m.method === 'turn/start') {
        bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: m.params!.threadId, deltas: [{ kind: 'turn.open', providerTurnId: 'pt-1' }, { kind: 'provider.rateLimits', rateLimits: { providerId: 'claude-code', status: 'blocked' } }] } })}\n`);
        bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: 'q1', method: 'interaction/request', params: { threadId: m.params!.threadId } })}\n`);
      }
    },
  };
  const socketDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxs-')));
  bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/plugin-host-artifacts/agentcli-subscriptions-cascade/d/host.mjs').href,
    loadDeps: {
      cacheRoot: '/cache',
      hash: () => digest,
      importModule: async () => { if (options.missing) throw new Error('нет'); return { experimental_providerBridge: inner }; },
    },
    feed: createTimelineFeed({ now: () => 1_000 }),
    server: NO_SERVER,
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
    socketDir,
  });
  return { bridge, out, innerLines, digest, socketDir };
}

test('обёртка: initialize — ответ штатного моста, model/list — профили каскада, ход — мост нужной версии', async () => {
  const fx = wrapperFixture();
  // Корень кэша фальшивый, но существование файла проверяется до импорта: подменим через digest null-путь.
  // Вместо файловой системы — существование host.mjs обходим, создав кэш.
  const cache = fakeCache('claude-v1');
  (fx.bridge as unknown as { close(): Promise<void> });
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade',
    ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href,
    loadDeps: { cacheRoot: cache.root, importModule: async () => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => {
      fx.innerLines.push(l);
      const m = JSON.parse(l) as { id?: unknown; method?: string; params?: { threadId?: string } };
      if (m.method === 'initialize') bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true, capabilities: { sessionRestore: true } } })}\n`);
      if (m.method === 'turn/start') {
        bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: m.params!.threadId, deltas: [{ kind: 'turn.open', providerTurnId: 'pt-1' }, { kind: 'provider.rateLimits', rateLimits: { providerId: 'claude-code' } }, { kind: 'extension.state', extensionKind: 'bb/provider-model-catalog', payload: { models: [{ id: 'gpt-6.2-sol' }], selectedOnlyModels: [] } }] } })}\n`);
        bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: 'q1', method: 'interaction/request', params: { threadId: m.params!.threadId } })}\n`);
      }
    } } }) },
    feed: createTimelineFeed({ now: () => 1_000 }),
    server: NO_SERVER,
    write: line => { fx.out.push(JSON.parse(line) as Record<string, unknown>); },
    socketDir: fx.socketDir,
  });
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  const before = process.env.BB_CLAUDE_CODE_EXECUTABLE;
  bridge.start!({ pluginId: 'agentcli-subscriptions-cascade', dataDir, tempDir: dataDir });
  try {
    assert.equal(process.env.BB_CLAUDE_CODE_EXECUTABLE, join(dataDir, 'launcher', 'claude-code.sh'));
    assert.match(readFileSync(join(dataDir, 'launcher', 'claude-code.sh'), 'utf8'), /CASCADE_LAUNCHER_PROVIDER=claude-code/u);
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2, client: { name: 'bb', version: '1' } } }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'model/list', params: { providerOptions: { catalog: [{ id: 'auto' }] } } }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_1', options: { providerOptions: { cascade: { provider: 'claude-code', digests: { 'claude-code': cache.digest } } } } } }));
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 'q1', result: { decision: 'allow_once' } }));
    // Другая версия моста, которой на машине нет — ход отклонён с подсказкой, тред цел.
    bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'turn/start', params: { threadId: 'thr_2', options: { providerOptions: { cascade: { provider: 'claude-code', digests: { 'claude-code': sha('новая версия') } } } } } }));
    await bridge.close();
    // Сокет ленты: события запускателя → thread/delta этого треда.
    // (сокет закрыт в close — проверяем строку до закрытия отдельным тестом ниже)
    const byId = (id: unknown) => fx.out.find(m => m.id === id) as { result?: Record<string, unknown>; error?: { message: string } } | undefined;
    assert.equal((byId(1)!.result!.capabilities as { sessionRestore: boolean }).sessionRestore, true);
    assert.deepEqual(byId(2)!.result, { models: [{ id: 'auto' }], selectedOnlyModels: [] });
    assert.match(byId(4)!.error!.message, /штатного Claude Code/u);
    // model/list штатному мосту не уходил, ответ на interaction/request вернулся ему.
    assert.ok(!fx.innerLines.some(l => l.includes('model/list')));
    assert.ok(fx.innerLines.some(l => l.includes('"q1"') && l.includes('allow_once')));
    const delta = fx.out.find(m => m.method === 'thread/delta') as { params: { deltas: { rateLimits?: { providerId: string } }[] } };
    assert.equal(delta.params.deltas[1]!.rateLimits!.providerId, 'subscriptions-cascade');
    // 0.4.13: каталог моделей штатного моста не подменяет профили каскада в пикере треда.
    assert.deepEqual((delta.params.deltas[2] as { payload?: unknown }).payload, { models: [{ id: 'auto' }], selectedOnlyModels: [] });
  } finally {
    if (before === undefined) delete process.env.BB_CLAUDE_CODE_EXECUTABLE; else process.env.BB_CLAUDE_CODE_EXECUTABLE = before;
    delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND;
  }
});

test('обёртка: нет штатного моста — initialize отвечает сама, ход отклоняется с подсказкой', async () => {
  const fx = wrapperFixture({ missing: true });
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  fx.bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { threadId: 't', options: { providerOptions: { cascade: { provider: 'claude-code', digests: {} } } } } }));
  await fx.bridge.close();
  const init = fx.out.find(m => m.id === 1) as { result: { protocolVersion: number } };
  assert.equal(init.result.protocolVersion, 2);
  const start = fx.out.find(m => m.id === 2) as { error: { message: string; data: { recovery: { kind: string } } } };
  assert.equal(start.error.data.recovery.kind, 'restartRecommended');
});

/** Песочница агента запрещает unix-сокеты (EPERM) — там тест пропускается. */
async function canListenUnix(): Promise<boolean> {
  const { createServer } = await import('node:net');
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'cxp-'))), 's.sock');
  return new Promise(resolve => {
    const server = createServer();
    server.on('error', () => resolve(false));
    server.listen(path, () => server.close(() => resolve(true)));
  });
}

test('обёртка: события запускателя через сокет → строки ленты треда', async t => {
  if (!(await canListenUnix())) { t.skip('unix-сокеты недоступны в этой среде'); return; }
  const fx = wrapperFixture();
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxd-')));
  fx.bridge.start!({ pluginId: 'p', dataDir, tempDir: dataDir });
  await new Promise(r => setTimeout(r, 50));  // сокет слушает асинхронно
  const socket = process.env.BB_CLAUDE_CODE_EXECUTABLE ? readFileSync(process.env.BB_CLAUDE_CODE_EXECUTABLE, 'utf8').match(/CASCADE_FEED_SOCKET=\$\{CASCADE_FEED_SOCKET:-'([^']+)'\}/u)?.[1] : undefined;
  assert.ok(socket);
  // 0.6.9: строки ленты уходят только в идущем ходе — штатный мост открыл ход.
  fx.bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr_1', deltas: [{ kind: 'turn.open' }] } })}\n`);
  await new Promise<void>((resolve, reject) => {
    const c = connect(socket!);
    c.on('error', reject);
    c.on('connect', () => c.end(`${JSON.stringify({ threadId: 'thr_1', notes: [
      { kind: 'switch', reason: 'limit', from: { machine: 'Tru' }, to: { machine: 'Mac' }, stepId: 's' },
      { kind: 'sync', from: 'Tru', to: 'Mac', ms: 600, ok: true },
      { kind: 'run', stage: { machine: 'Mac', model: 'Opus' }, stepId: 's' },
    ] })}\n`, () => resolve()));
  });
  await new Promise(r => setTimeout(r, 50));
  await fx.bridge.close();
  delete process.env.BB_CLAUDE_CODE_EXECUTABLE;
  delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND;
  const deltas = fx.out.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { threadId: string; deltas: { kind: string }[] }).deltas);
  assert.ok(deltas.length > 0);
  assert.ok(deltas.some(d => d.kind === 'item.open'));
  assert.ok(deltas.some(d => d.kind === 'item.close'), 'строка перехода закрыта в том же ходе');
  assert.equal((fx.out.find(m => m.method === 'thread/delta')!.params as { threadId: string }).threadId, 'thr_1');
});

test('скрипт запускателя: кавычки в путях не ломают оболочку', () => {
  const script = launcherScript({ nodePath: "/n o'de", artifact: '/a/host.mjs', provider: 'codex', self: '/s.sh', feed: null, log: '/l', pluginId: 'p' });
  assert.match(script, /exec '\/n o'\\''de' '\/a\/host\.mjs' "\$@"/u);
  assert.ok(!script.includes('CASCADE_FEED_SOCKET'));
});

test('0.4.8: сокет моста из окружения важнее зашитого в общий скрипт', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'cxf-test-'));
  try {
    // Вместо node — печать сокета, который увидит запускатель.
    const fake = join(dir, 'fake.sh');
    writeFileSync(fake, '#!/bin/sh\necho "$CASCADE_FEED_SOCKET"\n', { mode: 0o755 });
    const script = launcherScript({ nodePath: '/bin/sh', artifact: fake, provider: 'codex', self: '/s.sh', feed: "/tmp/cxf-last bridge's.sock", log: '/l', pluginId: 'p' });
    const path = join(dir, 'codex.sh');
    writeFileSync(path, script, { mode: 0o755 });
    const run = (env: NodeJS.ProcessEnv) => execFileSync('/bin/sh', [path], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }).trim();
    assert.equal(run({ CASCADE_FEED_SOCKET: '/tmp/cxf-own.sock' }), '/tmp/cxf-own.sock');
    assert.equal(run({}), "/tmp/cxf-last bridge's.sock");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- Маршрутизатор ----

function cfg(mode: 'off' | 'provider' = 'provider'): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: mode } };
}

function routeFixture(options: { health?: Record<string, ReturnType<typeof exhausted> | typeof ok>; sync?: Partial<Record<'prepare' | 'finish', SyncOutcome>>; mode?: 'off' | 'provider'; threadHost?: string } = {}) {
  const store = new Map<string, StoredThreadState>();
  const syncCalls: string[] = [];
  const observed: unknown[] = [];
  const okSync = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/proj', env: { CASCADE_SYNC: '1' }, timings: [{ step: 'flush', hostId, from: TRU, to: hostId, seconds: 0.6, ok: true }], notices: [] });
  const deps: RouteDeps = {
    loadConfig: async () => cfg(options.mode),
    accounts: () => ACCOUNTS,
    health: () => stepId => options.health?.[stepId] ?? ok,
    refreshLimits: async () => {},
    observeLimit: (_c, step, o) => { observed.push([step.id, o.status]); },
    threadInfo: async () => ({ projectId: 'proj_1', hostId: options.threadHost ?? TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => store.get(id),
    save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async (_t, s) => { syncCalls.push(`prepare:${s.hostId}`); return options.sync?.prepare ?? okSync(s.hostId); },
      finishTurn: async (_t, s) => { syncCalls.push(`finish:${s.hostId}`); return options.sync?.finish ?? okSync(s.hostId); },
      modeOf: () => 'lazy',
      folderOn: async (t, hostId) => (hostId === TRU ? t.workspace ?? '/srv/projects/proj' : '/opt/bbfs/proj'),
    },
    now: () => Date.parse('2026-11-27T12:00:00Z'),
  };
  return { routes: createRouteService(deps), store, syncCalls, observed };
}

const turn = { threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'ch-opus-neon-codex', cwd: '/srv/projects/proj' };

test('маршрут: режим off — отказ с подсказкой; Tru свободен — ход здесь же без синхронизации', async () => {
  const off = routeFixture({ mode: 'off' });
  const r0 = await off.routes.routeTurn(turn);
  assert.equal(r0.action, 'refuse');
  const fx = routeFixture();
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'run');
  if (r.action !== 'run') return;
  assert.equal(r.stepId, TRU_MAX);
  assert.equal(r.local, true);
  assert.equal(r.cwd, null);
  assert.deepEqual(fx.syncCalls, []);
  assert.equal(fx.store.get('thr_1')!.lastRun!.hostId, TRU);
});

test('0.4.18: первый ход, пропуски и переход несут план, который сохраняется в строке и метке', async () => {
  const first = routeFixture();
  const local = await first.routes.routeTurn(turn);
  const localNote = local.notes.find(note => note.kind === 'run');
  assert.equal(localNote?.plan?.attempts[0]?.status, 'selected');
  // 0.4.24: после выбранной — резерв; пропущенная планом ступень (нет модели, исключена) — со своей причиной.
  assert.ok(localNote?.plan?.attempts.slice(1).every(attempt => ['reserve', 'no-model', 'excluded', 'subthread'].includes(attempt.status)));
  assert.ok(localNote?.plan?.attempts.slice(1).some(attempt => attempt.status === 'reserve'));

  const reset = Date.parse('2026-11-27T15:40:00Z');
  const health = { [TRU_MAX]: { ...exhausted(reset), window: '7 дней' }, [MAC_GW]: unknown };
  const skipped = await routeFixture({ health }).routes.routeTurn(turn);
  const note = skipped.notes.find(note => note.kind === 'switch');
  assert.ok(note?.plan?.profile);
  assert.deepEqual(note.plan.attempts.slice(0, 3).map(attempt => attempt.status), ['exhausted', 'unknown', 'selected']);
  assert.equal(note.plan.attempts[0]?.window, '7 дней');
  assert.equal(note.plan.attempts[0]?.resetsAt, reset);
  assert.match(skipped.notes.find(n => n.kind === 'notice')?.message ?? '', /исчерпан.*квота неизвестна/u);
  const feed = createTimelineFeed({ now: () => 1_000 });
  const updates = feed.render('thr_1', skipped.notes, 'turn') as RouteDelta[];
  const opened = updates.find(update => update.kind === 'item.open' && update.item.payload.type === 'switch');
  const closed = updates.find(update => update.kind === 'item.close' && update.item.payload.type === 'switch');
  for (const row of [opened, closed]) {
    assert.ok(row && (row.kind === 'item.open' || row.kind === 'item.close') && row.item.payload.type === 'switch');
    assert.deepEqual(row.item.payload.plan, note.plan);
  }
  assert.ok(updates.some(update => update.kind === 'extension.state' && update.payload.phase === 'running' &&
    update.payload.plan?.attempts.find(attempt => attempt.status === 'selected')?.stage.machine === note.to.machine));

  const liveHealth = { ...health, [TRU_MAX]: ok };
  const transition = routeFixture({ health: liveHealth });
  await transition.routes.routeTurn(turn);
  liveHealth[TRU_MAX] = health[TRU_MAX];
  const next = await transition.routes.routeTurn(turn);
  const sw = next.notes.find(n => n.kind === 'switch');
  assert.equal(sw?.reason, 'limit');
  assert.equal(sw?.window, '7 дней');
  assert.equal(sw?.resetAt, reset);
  assert.equal(sw?.from?.machine, 'Tru');
  assert.ok(sw?.plan?.attempts.some(attempt => attempt.status === 'selected'));
});

test('маршрут S1: Tru исчерпан — ход на Mac, строка перехода, синхронизация до и после хода', async () => {
  const fx = routeFixture({ health: { [TRU_MAX]: exhausted(Date.parse('2026-11-27T15:40:00Z')) } });
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'run');
  if (r.action !== 'run') return;
  assert.equal(r.hostId, MAC);
  assert.equal(r.stepId, MAC_GW);
  assert.equal(r.local, false);
  assert.equal(r.cwd, '/opt/bbfs/proj');
  const { BB_CASCADE_MACHINES: machines, ...env } = r.env;
  assert.deepEqual(env, { CASCADE_SYNC: '1', BB_CASCADE_PROFILE: 'ch-opus-neon-codex', BB_CASCADE_STEP: MAC_GW, BB_CASCADE_HOME_HOST: TRU, BB_CASCADE_HOME_LABEL: 'Tru', BB_CASCADE_EXEC_HOST: MAC });
  assert.match(machines ?? '', /Tru=host_tru/u);
  assert.match(r.whereNote ?? '', /^\[Каскад: этот ход выполняется на Mac/u, 'ход не на машине треда — строка «где я выполняюсь»');
  const kinds = r.notes.map(n => n.kind);
  // 0.4.14: первая строка — какие ступени пропущены и почему (Tru исчерпан).
  assert.deepEqual(kinds, ['notice', 'switch', 'sync', 'run', 'state']);
  assert.match(r.notes[0]!.kind === 'notice' ? r.notes[0]!.message : '', /^Пропущены: Tru · Claude \(Max 20\) — исчерпан/u);
  const sw = r.notes[1]!;
  assert.ok(sw.kind === 'switch' && sw.reason === 'start' && sw.to.machine === cfg().machines.find(m => m.hostId === MAC)!.label);
  assert.deepEqual(fx.syncCalls, [`prepare:${MAC}`]);
  const done = await fx.routes.finishTurn({ threadId: 'thr_1', stepId: MAC_GW, hostId: MAC, exitCode: 0, limits: [{ status: 'rejected', resetsAt: 5, windowType: 'five_hour' }] });
  assert.deepEqual(fx.syncCalls, [`prepare:${MAC}`, `finish:${MAC}`]);
  assert.deepEqual(fx.observed, [[MAC_GW, 'rejected']]);
  assert.ok(done.notes.some(n => n.kind === 'problem' && /Лимит ступени исчерпан/u.test(n.message)));
  assert.equal(fx.store.get('thr_1')!.pendingFlushHostId, null);
  // Паспорт треда: ступень Mac, опора Tru, свежая копия — на опоре после flush.
  const status = await fx.routes.threadStatus('thr_1');
  assert.ok(status.cascade);
  if (!status.cascade) return;
  assert.equal(status.step!.hostId, MAC);
  assert.equal(status.anchorHostId, TRU);
  assert.equal(status.freshCopyHostId, TRU);
  assert.equal(status.syncMode, 'lazy');
  // 0.3.3: папка свежей копии — папка проекта на опоре, а не общий корень реплик.
  assert.equal(status.path, '/srv/projects/proj');
  // Копия ещё на исполнителе (flush не прошёл) — его реплика.
  fx.store.set('thr_1', { ...fx.store.get('thr_1')!, pendingFlushHostId: MAC });
  const pending = await fx.routes.threadStatus('thr_1');
  assert.ok(pending.cascade && pending.freshCopyHostId === MAC && pending.path === '/opt/bbfs/proj');
});

test('маршрут S9: конфликт файлов — ход не передан, ступень не меняется', async () => {
  const fx = routeFixture({
    health: { [TRU_MAX]: exhausted(null) },
    sync: { prepare: { ok: false, reason: 'conflict', message: 'конфликт: src/a.ts', conflicts: ['src/a.ts'], timings: [], notices: [] } },
  });
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'refuse');
  if (r.action !== 'refuse') return;
  assert.match(r.message, /конфликт: src\/a\.ts/u);
  assert.ok(r.notes.some(n => n.kind === 'problem'));
  assert.equal(fx.store.get('thr_1'), undefined);
});

test('маршрут: всё исчерпано — ожидание сброса; проба моста — на машине моста, не на ступени прошлого хода', async () => {
  const all = { [TRU_MAX]: exhausted(Date.parse('2026-11-27T14:00:00Z')), [MAC_GW]: exhausted(null), [UA_PRO]: exhausted(null), [MAC_CODEX]: exhausted(null), [UA_CODEX]: exhausted(null) };
  const fx = routeFixture({ health: all });
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'refuse');
  if (r.action === 'refuse') { assert.equal(r.retryable, true); assert.equal(r.notes[0]!.kind, 'wait'); }
  const fx2 = routeFixture({ health: { [TRU_MAX]: exhausted(null), [MAC_GW]: exhausted(null) } });
  const first = await fx2.routes.routeTurn(turn);
  assert.ok(first.action === 'run' && first.hostId === UA);
  const probe = await fx2.routes.routeTurn({ ...turn, probe: true });
  // Прошлый ход на UA, мост на Tru: проба локально, без модели UA, без синхронизации.
  assert.ok(probe.action === 'run' && probe.local && probe.hostId === TRU && probe.modelId === null && probe.cwd === null && probe.notes.length === 0, JSON.stringify(probe));
  assert.deepEqual(fx2.syncCalls, [`prepare:${UA}`]);
});

// ---- Перевод в каскад ----

test('adopt: разбор аргументов, план, handoff и снятие автоповтора', async () => {
  assert.ok('error' in parseAdoptArgs([]));
  assert.ok('error' in parseAdoptArgs(['--stuck', '--thread', 't']));
  const parsed = parseAdoptArgs(['--project', 'proj_1', '--dry-run']);
  assert.ok(!('error' in parsed) && parsed.projectId === 'proj_1' && parsed.dryRun);
  assert.equal(newThreadIdFrom('Handed off thr_src → thr_newone1 (cascade)', 'thr_src'), 'thr_newone1');
  const threads: AdoptThread[] = [
    { id: 'thr_a', title: 'A', providerId: 'claude-code', projectId: 'p', archived: false, status: 'error' },
    { id: 'thr_b', title: 'B', providerId: 'subscriptions-cascade', projectId: 'p', archived: false, status: 'idle' },
    { id: 'thr_c', title: 'C', providerId: 'codex', projectId: 'p', archived: false, status: 'idle' },
    { id: 'thr_d', title: 'D', providerId: 'claude-code', projectId: 'p', archived: true, status: 'error' },
  ];
  const calls: string[][] = [];
  const ports: AdoptPorts = {
    listThreads: async () => threads,
    getThread: async id => threads.find(t => t.id === id) ?? null,
    pendingRetries: async () => ['thr_c'],
    runPluginCli: async (pluginId, argv) => { calls.push([pluginId, ...argv]); return { exitCode: 0, stdout: pluginId === 'handoff' ? `new thread thr_new${argv[0]!.slice(4)}xyz1` : '', stderr: '' }; },
  };
  const base = { stuck: true, threadId: null, projectId: null, dryRun: true, model: 'ch-opus-neon-codex', providerId: 'subscriptions-cascade' };
  const plan = await runAdopt(ports, base);
  assert.deepEqual(plan.map(i => [i.threadId, i.action]), [['thr_a', 'handoff'], ['thr_c', 'handoff'], ['thr_d', 'skip']]);
  assert.deepEqual(calls.filter(c => c[0] === 'handoff'), []);
  const done = await runAdopt(ports, { ...base, dryRun: false });
  assert.deepEqual(calls, [
    ['handoff', 'thr_a', '--to', 'subscriptions-cascade', '--model', 'ch-opus-neon-codex'], ['provider-retry', 'cancel', 'thr_a'],
    ['handoff', 'thr_c', '--to', 'subscriptions-cascade', '--model', 'ch-opus-neon-codex'], ['provider-retry', 'cancel', 'thr_c'],
  ]);
  assert.equal(done[0]!.newThreadId, 'thr_newaxyz1');
  assert.equal(done[0]!.retryCancelled, true);
});

test('сводка для другого провайдера: справка, а не указания; как дочитать тред', async () => {
  const { crossProviderBrief, historyHint } = await import('./context-brief.ts');
  const brief = crossProviderBrief({ threadId: 'thr_abc', from: 'Claude · Tru', to: 'Codex · Mac', summary: 'Цель: …', throughSeq: 42, keyMessages: [{ seq: 7, label: 'решение владельца по .env' }] });
  assert.match(brief, /^<cascade-handoff from="Claude · Tru" to="Codex · Mac" through-seq="42">/u);
  assert.match(brief, /bb thread messages thr_abc --format minimal/u);
  assert.match(brief, /bb thread messages thr_abc --message <seq> --context 2/u);
  assert.match(brief, /решение владельца по \.env — `--message 7`/u);
  assert.doesNotMatch(historyHint('t'), /Ключевые/u);
});

test('маршрут: следующая ступень другого провайдера в ходе Claude — отказ с автоповтором как лимит, ступень не меняется', async () => {
  const all = { [TRU_MAX]: exhausted(null), [MAC_GW]: exhausted(null), [UA_PRO]: exhausted(null) };
  const fx = routeFixture({ health: all });
  const c = cfg();
  // Codex без подтверждения, чтобы движок выбрал его сразу.
  const steps = c.steps.map(s => ({ ...s, confirm: false }));
  const routes = createRouteService({
    loadConfig: async () => ({ ...c, steps }), accounts: () => ACCOUNTS, health: () => id => all[id as keyof typeof all] ?? ok,
    refreshLimits: async () => {}, observeLimit: () => {}, threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async () => undefined, save: async () => {}, sync: null, now: () => Date.parse('2026-11-27T12:00:00Z'),
  });
  const r = await routes.routeTurn(turn);
  assert.equal(r.action, 'refuse');
  if (r.action === 'refuse') { assert.match(r.message, /ход повторится автоматически уже на Codex/u); assert.equal(r.retryAs, 'limit'); }
  void fx;
});

test('0.6.29: provider/health — каскад отвечает сам: чужая машина «не установлен», остальные «готов»', async () => {
  const { bridge, out } = wrapperFixture({ missing: true });
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'provider/health', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'provider/health', params: { envVars: { BB_CASCADE_FOREIGN_MACHINE: '1' } } }));
  await bridge.close();
  const health = (id: number) => providerHealthResultSchema.parse(out.find(m => m.id === id)!.result) as { health: { status: string } };
  assert.equal(health(1).health.status, 'ready', 'без Claude на машине каскад виден: ступени могут быть на других');
  assert.equal(health(2).health.status, 'not_installed');
});

test('обёртка: model/list без каталога от сервера — профили каскада по умолчанию, а не пустой список', async () => {
  const { bridge, out } = wrapperFixture({ missing: true });
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'model/list', params: { cwd: '/' } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'model/list', params: { providerOptions: { catalog: [] } } }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'model/list', params: { providerOptions: { catalog: [{ id: 'mine', displayName: 'Мой' }], selectedOnlyModels: [{ model: 'gpt-6.2-sol' }] } } }));
  await bridge.close();
  const models = (id: number) => ((out.find(m => m.id === id)!.result as { models: { id: string; isDefault?: boolean }[] }).models);
  assert.deepEqual(models(7).map(m => m.id), [...BUILTIN_CHAIN_IDS], '0.5.0: №1–12, старые ID скрыты');
  assert.equal(models(7)[0]!.isDefault, true);
  assert.deepEqual(models(8), [], 'явно пустой каталог не подменяется профилями по умолчанию');
  assert.deepEqual(models(9).map(m => m.id), ['mine'], 'каталог сервера главнее');
  assert.deepEqual(out.find(m => m.id === 9)!.result, { models: [{ id: 'mine', displayName: 'Мой' }], selectedOnlyModels: [{ model: 'gpt-6.2-sol' }] });
});

test('маршрут: чужая машина без общего пути — понятный отказ, а не запуск в несуществующей папке', async () => {
  const fx = routeFixture({ health: { [TRU_MAX]: exhausted(null) } });
  // Синхронизации нет (проект не определён): ход на Mac не запускается в папке моста.
  const noProject = await fx.routes.routeTurn({ ...turn, projectId: null, threadId: 'thr_np' });
  assert.equal(noProject.action, 'run', 'проект берётся из треда');
  const store = new Map<string, StoredThreadState>();
  const routes = createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => stepId => stepId === TRU_MAX ? exhausted(null) : ok,
    refreshLimits: async () => {}, observeLimit: () => {}, threadInfo: async () => null,
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync: null, now: () => Date.parse('2026-11-27T12:00:00Z'),
  });
  const out = await routes.routeTurn({ ...turn, projectId: null, threadId: 'thr_nosync' });
  assert.equal(out.action, 'refuse');
  assert.match(out.action === 'refuse' ? out.message : '', /не запущен/u);
});

test('S14: ошибка без лимита (529, сеть, падение CLI) не переключает ступень; повтор хода — на той же ступени', async () => {
  const fx = routeFixture();
  const first = await fx.routes.routeTurn(turn);
  assert.equal(first.action === 'run' && first.stepId, TRU_MAX);
  await fx.routes.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: TRU_MAX, hostId: TRU, exitCode: 1, limits: [] });
  await fx.routes.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: TRU_MAX, hostId: TRU, exitCode: null, limits: [], transportError: 'сеть' });
  const retry = await fx.routes.routeTurn(turn);
  assert.equal(retry.action === 'run' && retry.stepId, TRU_MAX);
  assert.ok(retry.action === 'run' && !retry.notes.some(n => n.kind === 'switch'), 'строки переключения нет');
  assert.deepEqual(fx.observed, [], 'ошибки без лимита не попадают в лимиты');
});

test('S14: provider-retry после лимита — свой тред: ready / blocked до сброса / unavailable; чужой — not-routed', async () => {
  const reset = Date.parse('2026-11-27T13:00:00Z');
  const ready = routeFixture({ health: { [TRU_MAX]: exhausted(reset) } });
  await ready.routes.routeTurn(turn);
  assert.deepEqual(await ready.routes.retryAvailability('thr_1'), { kind: 'ready' }, 'следующая ступень свободна — повтор сразу');
  const blocked = routeFixture({ health: Object.fromEntries([TRU_MAX, MAC_GW, UA_PRO, MAC_CODEX, UA_CODEX].map(id => [id, exhausted(reset)])) });
  // Свой тред узнаётся по сохранённому состоянию каскада (ход уже был).
  blocked.store.set('thr_1', ready.store.get('thr_1')!);
  assert.deepEqual(await blocked.routes.retryAvailability('thr_1'), { kind: 'blocked', retryAt: reset });
  const routes = createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'p', hostId: TRU, parentThreadId: null, providerId: 'claude-code' }),
    load: async () => undefined, save: async () => {}, sync: null, now: () => 0,
  });
  assert.deepEqual(await routes.retryAvailability('thr_native'), { kind: 'not-routed' }, 'штатный Claude — политика provider-retry не меняется');
  const off = routeFixture({ mode: 'off' });
  assert.deepEqual(await off.routes.retryAvailability('thr_1'), { kind: 'not-routed' });
});

test('0.4.23: provider-retry — машины ступеней не на связи: повтор через минуту, а не «срок сброса неизвестен»', async () => {
  const down = { available: false, exhausted: false, unknown: true, resetsAt: null, reason: 'машина не на связи' };
  const ready = routeFixture({});
  await ready.routes.routeTurn(turn);
  const fx = routeFixture({ health: Object.fromEntries([TRU_MAX, MAC_GW, UA_PRO, MAC_CODEX, UA_CODEX].map(id => [id, down])) });
  fx.store.set('thr_1', ready.store.get('thr_1')!);
  const now = Date.parse('2026-11-27T12:00:00Z');
  assert.deepEqual(await fx.routes.retryAvailability('thr_1'), { kind: 'blocked', retryAt: now + 60_000 });
  const refused = await fx.routes.routeTurn(turn);
  assert.equal(refused.action, 'refuse');
  assert.ok(refused.action === 'refuse' && refused.retryable && refused.retryAs === 'limit', 'отказ с повтором, как лимит');
  assert.match(refused.action === 'refuse' ? refused.message : '', /не на связи/u);
});

test('маршрут: рабочую папку пишет другой живой тред — ждём с таймаутом; освободилась — ход идёт; нет — понятный отказ', async () => {
  let clock = Date.parse('2026-11-27T12:00:00Z');
  const busy: SyncOutcome = { ok: false, reason: 'busy', message: 'Рабочую папку сейчас пишет другой тред (thr_x) на Mac', conflicts: [], timings: [], notices: [] };
  const make = (freeAfter: number) => {
    let calls = 0;
    const seen: unknown[] = [];
    const routes = createRouteService({
      loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => stepId => stepId === TRU_MAX ? exhausted(null) : ok,
      refreshLimits: async () => {}, observeLimit: () => {},
      threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
      load: async () => undefined, save: async () => {},
      sync: {
        prepareTurn: async thread => { seen.push(thread); calls += 1; return calls > freeAfter ? { ok: true, cwd: '/opt/bbfs/proj-w1', env: {}, timings: [], notices: [] } : busy; },
        finishTurn: async () => busy,
      },
      now: () => clock, sleep: async ms => { clock += ms; }, busyWaitMs: 60_000,
    });
    return { routes, seen };
  };
  const freed = make(3);
  const ran = await freed.routes.routeTurn({ ...turn, cwd: '/data/isolated-copy/proj' });
  assert.equal(ran.action, 'run');
  assert.ok(ran.action === 'run' && ran.notes.some(n => n.kind === 'wait' && /Ждал освобождения рабочей папки 30 с/u.test(n.note ?? '')));
  assert.deepEqual((freed.seen[0] as { workspace: string }).workspace, '/data/isolated-copy/proj', 'мост на опоре — его cwd и есть рабочая папка');
  const stuck = make(100);
  const refused = await stuck.routes.routeTurn(turn);
  assert.equal(refused.action, 'refuse');
  assert.equal(refused.action === 'refuse' && refused.retryable, true);
  assert.match(refused.action === 'refuse' ? refused.message : '', /Ход не запущен: Каскад подписок → синхронизация Mac: .* не освободилась за 1 мин/u);
});

// ---- P0 №6: ход пишет только в рабочую папку треда; S13 тестовый переключатель ----

test('окружение треда: hostId из include=environment (рядом или внутри треда), признак worktree', async () => {
  const { threadInfoFrom } = await import('./server-register.ts');
  const nested = threadInfoFrom({ id: 'thr_w', projectId: 'p', providerId: 'subscriptions-cascade', parentThreadId: null, environmentId: 'env_1',
    environment: { hostId: TRU, path: null, workspaceProvisionType: 'managed-worktree' } });
  assert.deepEqual(nested && { hostId: nested.hostId, isolated: nested.isolatedWorkspace, env: nested.environmentId }, { hostId: TRU, isolated: true, env: 'env_1' });
  const side = threadInfoFrom({ thread: { id: 'thr_w', projectId: 'p', providerId: 'x' }, environment: { environmentProviderSelection: { machine: { hostId: MAC } }, workspaceProvisionType: 'project' } });
  assert.equal(side?.hostId, MAC);
  assert.equal(side?.isolatedWorkspace, false);
  const none = threadInfoFrom({ id: 'thr_w', projectId: 'p', providerId: 'x' });
  assert.equal(none?.hostId, null, 'без окружения hostId не выдумывается');
});

test('тред в отдельной копии на опоре: единица синхронизации — его cwd; машина треда неизвестна — отказ, основная папка не трогается', async () => {
  const seen: { workspace?: string | null }[] = [];
  const make = (info: { hostId: string | null; isolatedWorkspace?: boolean | null }) => createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => stepId => stepId === TRU_MAX ? exhausted(null) : ok,
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', parentThreadId: null, providerId: 'subscriptions-cascade', ...info }),
    load: async () => undefined, save: async () => {},
    sync: { prepareTurn: async t => { seen.push(t); return { ok: true, cwd: '/opt/bbfs/proj-w1a2b3c4d', env: {}, timings: [], notices: [] }; }, finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }) },
    now: () => Date.parse('2026-11-27T12:00:00Z'),
  });
  const worktree = '/data/isolated-copy/proj';
  const out = await make({ hostId: TRU, isolatedWorkspace: true }).routeTurn({ ...turn, cwd: worktree });
  assert.equal(out.action === 'run' && out.cwd, '/opt/bbfs/proj-w1a2b3c4d');
  assert.equal(seen[0]!.workspace, worktree, 'единица — cwd треда');
  seen.length = 0;
  const unknown = await make({ hostId: null }).routeTurn({ ...turn, cwd: worktree });
  assert.equal(unknown.action, 'refuse');
  assert.match(unknown.action === 'refuse' ? unknown.message : '', /рабочая папка треда не определена — машина треда не определена/u);
  assert.equal(seen.length, 0, 'синхронизация не запускалась — основная папка проекта не тронута');
  const remoteWorktree = await make({ hostId: MAC, isolatedWorkspace: true }).routeTurn({ ...turn, cwd: '/home/user/wt/proj' });
  // 0.6.8: отдельная папка на машине моста — ход на ступени этой машины прямо в ней (cwd моста), без реле.
  assert.ok(remoteWorktree.action === 'run' && remoteWorktree.hostId === MAC && remoteWorktree.cwd === null, `worktree не на опоре не подменяется папкой проекта: ${JSON.stringify(remoteWorktree).slice(0, 300)}`);
  assert.equal(seen.length, 0);
});

test('worktree на опоре → своя папка …-w<хеш> на ступени, основная папка проекта — отдельная единица', async () => {
  const { syncUnitId, parseUnitId, buildContext } = await import('../sync/service.ts');
  const unit = syncUnitId('proj_1', '/data/worktrees/thr_1-1/proj', '/srv/projects/proj');
  const c = cfg();
  const ctx = buildContext({ config: c, projectId: 'proj_1', projectName: 'proj', anchorSource: '/data/worktrees/thr_1-1/proj', ssh: new Map(), unitId: unit, unitSuffix: parseUnitId(unit).suffix });
  assert.match(ctx.slug, /^proj-w[0-9a-f]{8}$/u);
  assert.notEqual(ctx.projectId, 'proj_1');
  const main = buildContext({ config: c, projectId: 'proj_1', projectName: 'proj', anchorSource: '/srv/projects/proj', ssh: new Map() });
  assert.equal(main.slug, 'proj');
  assert.notEqual(ctx.slug, main.slug);
});

test('S13: тестовый переключатель — мост «несовместим», ход отклонён с подсказкой, initialize цел', async () => {
  const cache = fakeCache('claude-v1');
  const out: Record<string, unknown>[] = [];
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade', ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href,
    loadDeps: { cacheRoot: cache.root, importModule: async () => ({ experimental_providerBridge: { experimental_apiVersion: 1, handleLine: (l: string) => {
      const m = JSON.parse(l) as { id?: unknown; method?: string };
      if (m.method === 'initialize') bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } })}\n`);
    } } }) },
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
  });
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'turn/start', params: { threadId: 'thr_1', options: { providerOptions: { cascade: { provider: 'claude-code', digests: { 'claude-code': cache.digest }, testBridgeIncompatible: true } } } } }));
  await bridge.close();
  assert.ok(out.find(m => m.id === 1)!.result, 'initialize отвечает');
  const err = out.find(m => m.id === 2)!.error as { message: string; data: { recovery: { kind: string } } };
  assert.match(err.message, /каскад его не распознал и выключен/u);
  assert.equal(err.data.recovery.kind, 'restartRecommended');
});

test('мост: адрес сервера BB берётся из envVars запросов runtime (у процесса моста его может не быть)', async () => {
  const seen: string[] = [];
  const saved = process.env.BB_SERVER_URL;
  delete process.env.BB_SERVER_URL;
  try {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => { seen.push(String(url)); return new Response(JSON.stringify({ ok: true, result: { sessions: null } }), { status: 200 }); }) as typeof fetch;
    try {
      const bridge = createCascadeBridge({ providerId: 'subscriptions-cascade', ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href, loadDeps: { cacheRoot: '/nowhere', importModule: async () => { throw new Error('нет'); } }, write: () => {} });
      bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'model/list', params: { envVars: { BB_SERVER_URL: 'http://127.0.0.1:4999' } } }));
      bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_x', providerThreadId: 'p1', cwd: '/' } }));
      await bridge.close();
    } finally { globalThis.fetch = realFetch; }
  } finally { if (saved !== undefined) process.env.BB_SERVER_URL = saved; }
  assert.ok(seen.some(u => u.startsWith('http://127.0.0.1:4999/api/v1/plugins/')), seen.join(', '));
});

test('мост: BB_CODEX_BRIDGE_APP_SERVER_ARGS = ["app-server"] рядом с подменённой командой', async () => {
  const saved = { cmd: process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND, args: process.env.BB_CODEX_BRIDGE_APP_SERVER_ARGS };
  delete process.env.BB_CODEX_BRIDGE_APP_SERVER_ARGS;
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'cxa-')));
  const bridge = createCascadeBridge({ providerId: 'subscriptions-cascade', ownArtifactUrl: pathToFileURL('/x/a/b/host.mjs').href, loadDeps: { cacheRoot: '/nowhere' }, write: () => {}, socketDir: dataDir });
  bridge.start!({ pluginId: 'agentcli-subscriptions-cascade', dataDir, tempDir: dataDir });
  try {
    assert.equal(process.env.BB_CODEX_BRIDGE_APP_SERVER_ARGS, '["app-server"]');
    assert.equal(process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND, join(dataDir, 'launcher', 'codex.sh'));
  } finally {
    await bridge.close();
    if (saved.cmd === undefined) delete process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND; else process.env.BB_CODEX_BRIDGE_APP_SERVER_COMMAND = saved.cmd;
    if (saved.args === undefined) delete process.env.BB_CODEX_BRIDGE_APP_SERVER_ARGS; else process.env.BB_CODEX_BRIDGE_APP_SERVER_ARGS = saved.args;
  }
});

test('0.3.3: прошлая машина убрана из каскада — «убран из каскада» с её именем, не ID и не «не на связи»', async () => {
  const fx = routeFixture();
  fx.store.set('thr_1', {
    ...(await (async () => { await fx.routes.routeTurn(turn); return fx.store.get('thr_1')!; })()),
    lastRun: { stepId: 'host_gone:claude-code:-', hostId: 'host_gone', providerId: 'claude-code', modelId: null, at: 1 },
  });
  rememberMachineLabels([{ hostId: 'host_gone', label: 'Старый Mac' }]);
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'run');
  if (r.action !== 'run') return;
  const sw = r.notes.find(n => n.kind === 'switch');
  assert.ok(sw && sw.kind === 'switch');
  assert.equal(sw.reason, 'removed');
  assert.equal(sw.from?.machine, 'Старый Mac');
});

test('0.6.12: stageImageChunk — только тред каскада и только машина каскада', async () => {
  const reads: string[] = [];
  const make = (stored: unknown) => createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'p', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async () => stored as never, save: async () => {}, now: () => 0,
    sync: { readStageImage: async (hostId: string, path: string) => { reads.push(`${hostId}:${path}`); return { size: 3, data: 'AAAA' }; } } as never,
  });
  const input = { threadId: 'thr_1', hostId: UA, path: '/tmp/a.png', offset: 0 };
  assert.deepEqual(await make({ threadId: 'thr_1' }).stageImageChunk(input), { size: 3, data: 'AAAA' });
  assert.deepEqual(await make(undefined).stageImageChunk(input), { size: null, data: null }, 'не тред каскада');
  assert.deepEqual(await make({ threadId: 'thr_1' }).stageImageChunk({ ...input, hostId: 'host_other' }), { size: null, data: null }, 'не машина каскада');
  assert.deepEqual(reads, [`${UA}:/tmp/a.png`]);
});
