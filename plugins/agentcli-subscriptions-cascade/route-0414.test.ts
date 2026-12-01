// 0.4.14: обрыв связи с машиной ступени (повторы, временный пропуск, переход), строка
// пропущенных ступеней, причина ошибки хода первой строкой, свежие лимиты выбранной ступени,
// живой таймер повторов в ленте и в состоянии треда.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNTS, MAC, MAC_CODEX, MAC_GW, NOW, TRU, TRU_MAX, UA, UA_CODEX, UA_PRO, config as baseConfig, exhausted, ok, offline, unknown } from './fixtures.ts';
import type { CascadeConfig } from './contract.ts';
import { skippedStepsLine } from './engine.ts';
import { PollGate, readingStale } from './limits.ts';
import { createRouteService, isConnectivityFailure, UNREACHABLE_RETRY_PAUSES_MS, waitedText, type RouteDeps, type SyncOutcome } from './bridge/route-service.ts';
import { cascadeErrorText } from './bridge/wrapper.ts';
import { createTimelineFeed } from './bridge/feed.ts';
import { prepMessage, prepNote, beginPrep, withReconnect } from './bridge/prep-progress.ts';
import { reconnectLine } from './timeline/format.ts';
import { resolveRoute } from './launcher/confirm.ts';
import { answerOf } from './bridge/feed.ts';
import { confirmRequestSchema } from './timeline/contract.ts';
import { decide } from './timeline/emitter.ts';

function cfg(): CascadeConfig {
  const c = baseConfig();
  return { ...c, policies: { ...c.policies, executionMode: 'provider' } };
}

const turn = (threadId = 'thr_1') => ({ threadId, projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/proj' });
const okAt = (hostId: string): SyncOutcome => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [{ step: 'flush', hostId, from: TRU, to: hostId, seconds: 1, ok: true }], notices: [] });
const lost = (): SyncOutcome => ({ ok: false, reason: 'error', message: 'ошибка вызова машины, подробности в журнале каскада · probe: Host is not connected', conflicts: [], timings: [], notices: [] });

function service(prepare: (hostId: string) => SyncOutcome, extra: Partial<RouteDeps> & { health?: RouteDeps['health'] } = {}) {
  let clock = Date.parse('2026-11-27T12:00:00Z');
  const saved = new Map<string, unknown>();
  const calls: string[] = [];
  const sleeps: number[] = [];
  let svc: ReturnType<typeof createRouteService>;
  const progress: unknown[] = [];
  svc = createRouteService({
    loadConfig: async () => cfg(), accounts: () => ACCOUNTS,
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => saved.get(id) as never, save: async (id, s) => { saved.set(id, s); },
    sync: { prepareTurn: async (_t, s) => { calls.push(s.hostId); return prepare(s.hostId); }, finishTurn: async () => ({ ok: true, cwd: '/x', env: {}, timings: [], notices: [] }) },
    now: () => clock,
    sleep: async ms => { sleeps.push(ms); progress.push(svc.turnProgress('thr_1')); clock += ms; },
    ...extra,
  });
  return { svc, calls, sleeps, progress, advance: (ms: number) => { clock += ms; } };
}

test('0.4.14 а/б: нет связи с Mac — 3 повтора 10/30/60 с, Mac пропущен 5 мин, ход на UA со строкой причины', async () => {
  const { svc, calls, sleeps, progress } = service(hostId => (hostId === MAC ? lost() : okAt(hostId)));
  const out = await svc.routeTurn(turn());
  assert.equal(out.action, 'run');
  assert.equal(out.action === 'run' && out.stepId, UA_PRO);
  assert.deepEqual(sleeps, [...UNREACHABLE_RETRY_PAUSES_MS], 'паузы 10, 30, 60 с');
  assert.deepEqual(calls, [MAC, MAC, MAC, MAC, UA], 'первая попытка + 3 повтора, мастер не запускался, затем UA');
  const line = out.notes.find(n => n.kind === 'problem' && /нет связи с машиной/u.test(n.message));
  assert.ok(line && line.kind === 'problem');
  assert.match(line.message, /^Mac: нет связи с машиной — ждал 1 мин 40 с \(3 повт\.\); ступени Mac пропускаю 5 мин$/u);
  // Пока шли повторы — заметка prep с живым таймером (машина, попытка, срок следующего повтора).
  const first = progress[0] as { reconnect?: { machine: string; attempt: number; of: number; nextAt: number; startedAt: number } };
  assert.equal(first.reconnect?.machine, 'Mac');
  assert.deepEqual([first.reconnect?.attempt, first.reconnect?.of], [1, 3]);
  assert.equal(first.reconnect!.nextAt - first.reconnect!.startedAt, 10_000);
  // В текст сессии агента ничего не уходит: только строки ленты (notes).
  assert.ok(out.action === 'run' && !JSON.stringify(out.env ?? {}).includes('нет связи'));

  // Другой тред в эти 5 минут Mac не пробует вовсе.
  calls.length = 0;
  const second = await svc.routeTurn(turn('thr_2'));
  assert.equal(second.action === 'run' && second.stepId, UA_PRO);
  assert.ok(!calls.includes(MAC), 'Mac вне выбора');
  assert.ok(second.action === 'run' && second.notes.some(n => n.kind === 'notice' && /Пропущены: .*Mac · Claude \(vclaude\) — недоступна \(нет связи с машиной/u.test(n.message)));
});

test('0.4.14 а: машина вернулась на втором повторе — ход на ней же, без перехода', async () => {
  let n = 0;
  const { svc, sleeps } = service(hostId => (hostId === MAC && ++n <= 2 ? lost() : okAt(hostId)));
  const out = await svc.routeTurn(turn());
  assert.equal(out.action === 'run' && out.stepId, MAC_GW);
  assert.deepEqual(sleeps, [10_000, 30_000], 'два повтора, третий не понадобился');
});

test('0.4.14 а: BB говорит «не на связи» — подготовку не дёргаем между повторами', async () => {
  const { svc, calls } = service(hostId => (hostId === MAC ? lost() : okAt(hostId)), { hostConnected: async () => false });
  await svc.routeTurn(turn());
  assert.deepEqual(calls.filter(h => h === MAC).length, 1, 'одна попытка подготовки, потом только проверка связи');
});

test('0.4.14 б: следующая ступень требует подтверждения — карточка, а не падение', async () => {
  const { svc } = service(hostId => (hostId === MAC ? lost() : okAt(hostId)), {
    health: () => stepId => (stepId === TRU_MAX || stepId === UA_PRO ? exhausted(null) : ok),
  });
  const out = await svc.routeTurn(turn());
  assert.equal(out.action, 'confirm');
  // Codex на Mac тоже вне выбора (машина без связи) — карточка на Codex UA.
  assert.equal(out.action === 'confirm' && out.prompt.stepId, UA_CODEX);
  assert.notEqual(out.action === 'confirm' && out.prompt.stepId, MAC_CODEX);
  assert.ok(out.notes.some(n => n.kind === 'problem' && /Mac: нет связи с машиной — ждал/u.test(n.message)));
});

test('0.4.14: что считается обрывом связи', () => {
  assert.equal(isConnectivityFailure(lost()), true);
  assert.equal(isConnectivityFailure({ ...lost(), message: 'ssh: Connection reset' } as SyncOutcome), false, 'сбой SSH — обычный повтор шага');
  assert.equal(isConnectivityFailure({ ...lost(), reason: 'conflict' } as SyncOutcome), false);
  assert.equal(waitedText(100_000), '1 мин 40 с');
  assert.equal(waitedText(45_000), '45 с');
});

test('0.4.14 е: строка пропущенных ступеней с причинами', () => {
  const config = cfg();
  const label = (id: string) => ({ [TRU_MAX]: 'Tru · Claude', [MAC_GW]: 'Mac · Claude', [UA_PRO]: 'UA · Claude' }[id] ?? id);
  const health = (stepId: string) => (stepId === TRU_MAX ? { ...exhausted(null), reason: 'Weekly limit' } : stepId === MAC_GW ? offline : ok);
  const thread = { threadId: 'thr_1', projectId: 'proj_1', currentStepId: null, currentModelId: undefined, switchedAt: null, waitingSince: null, consents: [], skippedStepIds: [], turnId: 't', isSubthread: false, homeHostId: TRU, lastRunAt: null } as never;
  const line = skippedStepsLine({ config, requestedModel: 'auto', accounts: ACCOUNTS, thread, health, now: NOW }, { stepId: UA_PRO, hostId: UA, providerId: 'claude-code', modelId: 'claude-opus-5-5' } as never, label);
  assert.equal(line, 'Пропущены: Tru · Claude — исчерпан (Weekly limit); Mac · Claude — недоступна (машина не на связи) → UA · Claude');
  assert.equal(skippedStepsLine({ config, requestedModel: 'auto', accounts: ACCOUNTS, thread, health: () => ok, now: NOW }, { stepId: TRU_MAX, hostId: TRU, providerId: 'claude-code', modelId: 'claude-opus-5-5' } as never, label), null);
});

test('0.4.14 г: причина каскада — первой строкой, предупреждение песочницы убрано', () => {
  const raw = 'Claude Code process exited with code 1\n\nClaude Code stderr:\n⚠ Sandbox disabled: sandbox is enabled but dependencies are missing: socat not installed · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing\n  Commands will run WITHOUT sandboxing. Network and filesystem restrictions will NOT be enforced.\n\nХод отменён в карточке подтверждения.';
  assert.equal(cascadeErrorText(raw), 'Ход отменён в карточке подтверждения.\n\n(Claude Code process exited with code 1)');
  assert.equal(cascadeErrorText('Claude Code process exited with code 1\n\nClaude Code stderr:\n⚠ Sandbox disabled: x\n'), 'Claude Code process exited with code 1');
  assert.equal(cascadeErrorText('API Error: 529 overloaded'), 'API Error: 529 overloaded', 'чужой текст не трогаем');
});

test('0.4.14 г: обёртка переписывает provider.error и provider.warning штатного моста', async () => {
  const { createCascadeBridge } = await import('./bridge/wrapper.ts');
  const out: Record<string, unknown>[] = [];
  const bridge = createCascadeBridge({
    providerId: 'subscriptions-cascade', ownArtifactUrl: 'file:///x/a/b/host.mjs',
    loadDeps: { cacheRoot: '/nope', importModule: async () => { throw new Error('нет'); } },
    feed: createTimelineFeed({ now: () => 1_000 }), server: { call: async () => { throw new Error('нет'); } },
    write: line => { out.push(JSON.parse(line) as Record<string, unknown>); },
  });
  const detail = 'Claude Code process exited with code 1\n\nClaude Code stderr:\n⚠ Sandbox disabled: socat not installed\n\nХод не запущен: Каскад подписок → лимиты: всё исчерпано';
  bridge.ingestInnerOutput(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'p1', deltas: [{ kind: 'provider.error', message: 'Provider error', detail }, { kind: 'provider.warning', summary: detail }] } })}\n`);
  await bridge.close();
  const deltas = (out.find(m => m.method === 'thread/delta') as { params: { deltas: { detail?: string; summary?: string }[] } }).params.deltas;
  assert.match(deltas[0]!.detail!, /^Ход не запущен: Каскад подписок → лимиты/u);
  assert.match(deltas[1]!.summary!, /^Ход не запущен/u);
  assert.ok(!deltas[0]!.detail!.includes('Sandbox'));
});

test('0.4.14 д(2): устаревшее показание выбранной ступени перечитывается один раз, решение — заново', async () => {
  let fresh = false;
  const asked: string[] = [];
  const { svc } = service(okAt, {
    // До перечитывания Mac — «квота неизвестна» (после — есть), Tru исчерпан.
    health: () => stepId => (stepId === TRU_MAX ? exhausted(null) : stepId === MAC_GW && !fresh ? { ...ok, available: true, unknown: true } : ok),
    freshenLimits: async (_c, candidates) => { asked.push(...candidates.map(c => c.stepId)); fresh = true; },
  });
  const out = await svc.routeTurn(turn());
  assert.equal(out.action, 'run');
  assert.deepEqual(asked, [TRU_MAX, MAC_GW, UA_PRO], 'один запрос для выбранной ступени и тех, что выше');
});

test('0.4.17: параллельный опрос выше первой готовой ступени возвращает UA до карточки Codex', async () => {
  let fresh = false;
  const batches: string[][] = [];
  const { svc, calls } = service(okAt, {
    loadConfig: async () => {
      const config = cfg();
      return { ...config, models: [], profiles: config.profiles.map(p => p.id === 'auto' ? { ...p, policy: 'any' } : p) };
    },
    health: () => stepId => stepId === TRU_MAX ? exhausted(null) :
      stepId === MAC_GW || stepId === UA_PRO && !fresh ? unknown : ok,
    freshenLimits: async (_c, candidates, force) => {
      assert.equal(force, false);
      batches.push(candidates.map(c => c.stepId));
      assert.ok(candidates.some(c => c.stepId === MAC_GW && c.unknown));
      assert.ok(candidates.some(c => c.stepId === UA_PRO && c.unknown));
      fresh = true;
    },
  });
  const result = await svc.routeTurn(turn());
  assert.ok(result.action === 'run' && result.stepId === UA_PRO, JSON.stringify(result));
  assert.equal(batches.length, 1);
  assert.deepEqual(calls, [UA]);
});

test('0.4.17: refresh карточки перечитывает профиль и выбирает заново в том же ходе без согласия на Codex', async () => {
  let fresh = false;
  const batches: string[][] = [];
  const turnKeys: string[] = [];
  const { svc, calls } = service(okAt, {
    health: () => stepId => stepId === UA_PRO && fresh ? ok :
      [TRU_MAX, MAC_GW, UA_PRO].includes(stepId) ? exhausted(null) : ok,
    freshenLimits: async (config, candidates, force) => {
      if (!force) return;
      batches.push(candidates.map(c => c.stepId));
      assert.deepEqual(new Set(batches[0]), new Set(config.steps.filter(s => s.enabled).map(s => s.id)));
      fresh = true;
    },
  });
  let cardCount = 0;
  const result = await resolveRoute({
    routeTurn: (turnKey, refreshQuota) => {
      turnKeys.push(turnKey);
      return svc.routeTurn({ ...turn(), turnKey, refreshQuota });
    },
    ask: async prompt => {
      cardCount += 1;
      assert.equal(prompt.stepId, MAC_CODEX);
      const request = confirmRequestSchema.parse({ ...prompt, proposalId: 'p-refresh', revision: 1 });
      const answer = answerOf(decide({ action: 'refresh', proposalId: request.proposalId, revision: request.revision }, request));
      assert.deepEqual(answer, { action: 'refresh' });
      return answer;
    },
    answer: answer => svc.answerConfirmation({ ...answer, threadId: 'thr_1' }),
    feed: async () => {},
    log: () => {},
  }, 'same-turn');
  assert.ok(result.action === 'run' && result.stepId === UA_PRO);
  assert.deepEqual(turnKeys, ['same-turn', 'same-turn']);
  assert.equal(cardCount, 1);
  assert.equal(batches.length, 1);
  assert.deepEqual(calls, [UA]);
});

test('0.4.14 д(2): readingStale и PollGate — пакет vclaude не чаще раза в 5 мин', () => {
  assert.equal(readingStale(undefined, NOW, 60), true);
  assert.equal(readingStale({ kind: 'unknown', reason: 'timeout', checkedAt: NOW - 30_000 }, NOW, 60), false);
  assert.equal(readingStale({ kind: 'unknown', reason: 'timeout', checkedAt: NOW - 61_000 }, NOW, 60), true);
  const gate = new PollGate();
  const pkg = { id: MAC_GW, quotaSource: 'vclaude' };
  assert.equal(gate.allowed(pkg, NOW), true);
  gate.mark(pkg, NOW);
  assert.equal(gate.allowed(pkg, NOW + 4 * 60_000), false);
  assert.equal(gate.allowed(pkg, NOW + 5 * 60_000), true);
  const sub = { id: TRU_MAX, quotaSource: null };
  gate.mark(sub, NOW);
  assert.equal(gate.allowed(sub, NOW + 1), true, 'usageLimits BB — без ограничения');
});

test('0.4.14 (1): живой таймер — строка, состояние reconnecting, заметка не меняется между попытками', () => {
  const startedAt = 1_000_000;
  const r = { machine: 'iTAB BI', attempt: 2, of: 3, startedAt, nextAt: startedAt + 70_000 };
  assert.equal(reconnectLine(r, startedAt + 47_000), 'iTAB BI: нет связи · повтор 2/3 через 23 с · ждём 47 с');
  assert.equal(reconnectLine(r, startedAt + 48_000), 'iTAB BI: нет связи · повтор 2/3 через 22 с · ждём 48 с');
  assert.equal(reconnectLine(r, startedAt + 71_000), 'iTAB BI: нет связи · повтор 2/3… · ждём 71 с');
  // Заметка prep во время повторов одинакова в разные моменты: запускатель не шлёт её каждую секунду.
  const state = withReconnect(beginPrep({ reason: 'start', from: null, to: { machine: 'iTAB BI' }, stepId: MAC_GW }, startedAt - 2_000), r);
  assert.deepEqual(prepNote(state, startedAt + 47_000), prepNote(state, startedAt + 52_000));
  assert.match(prepMessage(prepNote(state, startedAt + 47_000)), /^iTAB BI: нет связи — повтор 2\/3 в \d\d:\d\d:\d\d UTC$/u);
  // Лента: строка перехода несёт reconnect, состояние треда — фаза reconnecting; потом — обратно.
  const feed = createTimelineFeed({ now: () => startedAt });
  const note = prepNote(state, startedAt + 47_000);
  const deltas = feed.render('thr_1', [note], 'pt-1') as { kind: string; extensionKind?: string; payload?: { phase?: string; reconnect?: unknown } }[];
  const st = deltas.filter(d => d.kind === 'extension.state').at(-1)!;
  assert.equal(st.payload!.phase, 'reconnecting');
  assert.deepEqual(st.payload!.reconnect, r);
  const after = feed.render('thr_1', [prepNote(withReconnect(state, null), startedAt + 80_000)], 'pt-1') as { kind: string; payload?: { phase?: string; reconnect?: unknown } }[];
  const st2 = after.filter(d => d.kind === 'extension.state').at(-1)!;
  assert.equal(st2.payload!.phase, 'preparing');
  assert.equal(st2.payload!.reconnect, undefined);
});
