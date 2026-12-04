// 0.3.5: тред или подтред на «Авто», ушедший на Codex (все Claude исчерпаны),
// возвращается на Claude, как только тот доступен: сброс лимита или новая ступень
// Claude. Каждый потомок отдельно. Правило дерева «только Codex» этому не мешает
// у деревьев без такого правила. Квота шлюза vclaude из кэша Thread Account Usage
// (до 2 мин) считается известной — иначе возврат не делался и тред застревал на Codex.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CascadeConfig } from './contract.ts';
import { ACCOUNTS, MAC, MAC_CODEX, MAC_GW, NOW, TRU, TRU_MAX, UA_PRO, config, exhausted, ok, thread } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import type { HealthLookup } from './engine.ts';
import { healthFromReading, readingFromPackageUsage, type StepHealth } from './limits.ts';
import { stageOf } from './config.ts';

function cfg(patch: (c: CascadeConfig) => CascadeConfig = c => c): CascadeConfig {
  const c = config();
  return patch({
    ...c, steps: c.steps.map(s => ({ ...s, confirm: false, onUnknown: 'skip' as const })),
    policies: { ...c.policies, returnAfterMinutes: 5, subthreadsUseOtherMachines: true },
  });
}

function world(c: { current: CascadeConfig }, health: { current: Record<string, StepHealth | ((now: number) => StepHealth)> }) {
  const store = new Map<string, StoredThreadState>();
  store.set('thr_root', { engine: thread({ threadId: 'thr_root' }), profileId: 'auto', lastRun: null, pendingFlushHostId: null });
  let now = NOW;
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  const lookup: HealthLookup = id => { const h = health.current[id]; return typeof h === 'function' ? h(now) : h ?? ok; };
  const deps: RouteDeps = {
    loadConfig: async () => c.current, accounts: () => ACCOUNTS, health: () => lookup, refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: id === 'thr_root' ? null : 'thr_root', providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome }, now: () => now,
  };
  const routes = createRouteService(deps);
  let n = 0;
  return {
    store, advance(ms: number) { now += ms; },
    async turn(threadId: string) {
      const peek = await routes.peekProvider({ threadId, requestedModel: 'auto' });
      return routes.routeTurn({ threadId, projectId: 'proj_1', provider: peek.providerId ?? 'claude-code', requestedModel: 'auto', cwd: '/srv/p', turnKey: `k${n++}` });
    },
  };
}

const allClaudeOut = { [TRU_MAX]: exhausted(NOW + 30 * 60_000), [MAC_GW]: exhausted(NOW + 30 * 60_000), [UA_PRO]: exhausted(NOW + 30 * 60_000) };

test('подтред на «Авто»: Claude кончился → Codex; Claude сбросился → следующий ход (после N минут) снова Claude, переход «возврат»', async () => {
  const health = { current: { ...allClaudeOut } as Record<string, StepHealth> };
  const w = world({ current: cfg() }, health);
  const first = await w.turn('thr_child');
  assert.ok(first.action === 'run' && first.providerId === 'codex', JSON.stringify(first));
  health.current = {};
  w.advance(6 * 60_000);
  const back = await w.turn('thr_child');
  assert.ok(back.action === 'run' && back.providerId === 'claude-code' && back.stepId === TRU_MAX, JSON.stringify(back));
  assert.ok(back.action === 'run' && back.notes.some(n => n.kind === 'switch' && n.reason === 'return'), 'строка «возврат», прежняя сессия Claude продолжается (S5)');
  // Второй потомок — отдельно: у него своя история и свой возврат.
  const other = await w.turn('thr_child2');
  assert.ok(other.action === 'run' && other.providerId === 'claude-code');
});

test('новая ступень Claude в настройках — возврат с Codex на неё', async () => {
  const c = { current: cfg(x => ({ ...x, steps: x.steps.filter(s => s.id !== UA_PRO) })) };
  const health = { current: { [TRU_MAX]: exhausted(NOW + 3 * 3_600_000), [MAC_GW]: exhausted(NOW + 3 * 3_600_000) } as Record<string, StepHealth> };
  const w = world(c, health);
  const first = await w.turn('thr_child');
  assert.ok(first.action === 'run' && first.providerId === 'codex', JSON.stringify(first));
  c.current = cfg();
  w.advance(6 * 60_000);
  const back = await w.turn('thr_child');
  assert.ok(back.action === 'run' && back.stepId === UA_PRO, JSON.stringify(back));
});

test('шлюз vclaude: остаток из кэша Thread Account Usage (2 мин) — квота известна, возврат на Claude делается', async () => {
  const c = cfg();
  const gwStage = stageOf(c.steps.find(s => s.id === MAC_GW)!);
  // Пакет прочитан кабинетом 2 минуты назад (кэш TAU), остаток 90 %.
  const vclaude = (now: number) => healthFromReading(
    readingFromPackageUsage({ usage: { fetchedAt: new Date(now - 120_000).toISOString(), limitUnits: 405_000_000, remainingUnits: 380_000_000, endsAt: null }, error: null }, gwStage, now),
    null, { connected: true, now, policies: c.policies });
  const health = { current: { ...allClaudeOut } as Record<string, StepHealth | ((now: number) => StepHealth)> };
  const w = world({ current: c }, health);
  assert.ok((await w.turn('thr_child')).action === 'run');
  health.current = { [TRU_MAX]: exhausted(NOW + 3 * 3_600_000), [UA_PRO]: exhausted(NOW + 3 * 3_600_000), [MAC_GW]: vclaude };
  w.advance(6 * 60_000);
  const back = await w.turn('thr_child');
  assert.ok(back.action === 'run' && back.stepId === MAC_GW && back.providerId === 'claude-code', JSON.stringify(back));
  assert.ok(MAC && MAC_CODEX);
});

test('0.4.24: пояс владельца из общих настроек идёт в заметку перехода; не задан — поля нет', async () => {
  for (const zone of ['Europe/Moscow', undefined]) {
    const health = { current: { ...allClaudeOut } as Record<string, StepHealth> };
    const w = world({ current: cfg(c => ({ ...c, policies: { ...c.policies, ownerTimeZone: zone } })) }, health);
    await w.turn('thr_child');
    health.current = {};
    w.advance(6 * 60_000);
    const back = await w.turn('thr_child');
    const sw = back.action === 'run' ? back.notes.find(n => n.kind === 'switch') : undefined;
    assert.ok(sw && sw.kind === 'switch', JSON.stringify(back));
    assert.equal(sw.timeZone, zone);
  }
});

const unknownQuota: StepHealth = { available: true, exhausted: false, unknown: true, resetsAt: null, reason: 'квота неизвестна: данные устарели' };

for (const readOk of [true, false]) {
  test(`0.4.24: на Codex, квота Claude устарела → ${readOk ? 'перечитана → возврат на Claude' : 'не прочитана → тред остался, причина в ленте'}`, async () => {
    const health = { current: { ...allClaudeOut } as Record<string, StepHealth> };
    const c = { current: cfg() };
    const w = world(c, health);
    const asked: { stepId: string; returnTo?: boolean }[][] = [];
    // Мост маршрута с чтением лимитов перед ходом (как server.ts): ступень возврата помечена returnTo.
    const routes = createRouteService({
      loadConfig: async () => c.current, accounts: () => ACCOUNTS, health: () => id => health.current[id] as StepHealth ?? ok, refreshLimits: async () => {}, observeLimit: () => {},
      threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: id === 'thr_root' ? null : 'thr_root', providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
      load: async id => w.store.get(id), save: async (id, s) => { w.store.set(id, s); },
      sync: { prepareTurn: async () => ({ ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] }), finishTurn: async () => ({ ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] }) },
      now: () => clock,
      freshenLimits: async (_config, steps) => {
        asked.push(steps.map(s => ({ stepId: s.stepId, returnTo: s.returnTo })));
        const back = steps.find(s => s.returnTo);
        if (!back) return { failed: [] };
        if (readOk) { health.current = { ...health.current, [back.stepId]: ok }; return { failed: [] }; }
        return { failed: [{ stepId: back.stepId, reason: 'источник квоты не ответил за 12 с' }] };
      },
    });
    let clock = NOW;
    let n = 0;
    const turn = async () => {
      const peek = await routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto' });
      return routes.routeTurn({ threadId: 'thr_child', projectId: 'proj_1', provider: peek.providerId ?? 'claude-code', requestedModel: 'auto', cwd: '/srv/p', turnKey: `r${n++}` });
    };
    const first = await turn();
    assert.ok(first.action === 'run' && first.providerId === 'codex', JSON.stringify(first));
    // Ход на Claude прошёл давно, показание устарело: квота Claude «неизвестна», не исчерпана.
    health.current = { ...allClaudeOut, [TRU_MAX]: unknownQuota };
    clock += 6 * 60_000;
    let next = await turn();
    assert.ok(asked.at(-1)!.some(s => s.stepId === TRU_MAX && s.returnTo), `ступень возврата помечена: ${JSON.stringify(asked.at(-1))}`);
    if (readOk) {
      // Провайдер меняется (Codex → Claude): маршрут отказывает с повтором, повтор идёт уже на Claude.
      assert.ok(next.action === 'refuse' && next.retryable, JSON.stringify(next));
      const line = next.notes.find(x => x.kind === 'switch');
      assert.ok(line && line.kind === 'switch' && line.reason === 'return', 'переход назван возвратом, не «лимит»');
      next = await turn();
    }
    assert.ok(next.action === 'run', JSON.stringify(next));
    if (readOk) {
      assert.equal(next.providerId, 'claude-code');
      assert.equal(next.stepId, TRU_MAX);
    } else {
      assert.equal(next.providerId, 'codex', 'тред остался на запасной ступени');
      const line = next.notes.find(x => x.kind === 'notice');
      assert.ok(line && line.kind === 'notice' && /прочитать не удалось \(источник квоты не ответил за 12 с\)/.test(line.message), JSON.stringify(next.notes));
      assert.ok(!next.notes.some(x => x.kind === 'switch'));
    }
  });
}

test('0.4.24: медленный источник квоты (ответ позже первого срока, раньше суммарного) — показание получено, возврат состоялся', async () => {
  const { LimitMonitor, readForReturn, readingFromUsageLimits: fromUsage } = await import('./limits.ts');
  const c = { current: cfg() };
  const tru = c.current.steps.find(s => s.id === TRU_MAX)!;
  const stage = stageOf(tru);
  let reads = 0;
  const monitor = new LimitMonitor(() => ({
    provider: 'claude-code', supports: () => ({ poll: true, events: true }), onNativeEvent: () => null,
    read: (s: typeof stage) => { reads++; return new Promise(resolve => setTimeout(() => resolve(fromUsage({ status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly limit', usedPercent: 30 }] }, s, Date.now(), true)), 90)); },
  }));
  const claudeOut = { current: true };
  const lookup = (id: string, modelId: string | null): StepHealth => {
    if (id === TRU_MAX) return claudeOut.current ? exhausted(NOW + 30 * 60_000) : healthFromReading(monitor.current(stage), modelId, { connected: true, now: Date.now(), policies: c.current.policies });
    return allClaudeOut[id] ?? ok;
  };
  const store = new Map<string, StoredThreadState>();
  store.set('thr_root', { engine: thread({ threadId: 'thr_root' }), profileId: 'auto', lastRun: null, pendingFlushHostId: null });
  let clock = NOW;
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  // Интервал опроса ступени (как у пакета vclaude): после отметки новый запрос не раньше чем через 5 мин.
  const marked = new Map<string, number>();
  const gate = (id: string) => ({ allowed: () => !marked.has(id) || Date.now() - marked.get(id)! >= 5 * 60_000, mark: () => { marked.set(id, Date.now()); } });
  let refreshCalls = 0;
  const routes = createRouteService({
    loadConfig: async () => c.current, accounts: () => ACCOUNTS, health: () => lookup, observeLimit: () => {},
    // Штатный предварительный опрос (как server.ts refreshLimits): отметка интервала и короткий общий бюджет.
    refreshLimits: async (config, steps) => {
      for (const st of steps.filter(x => x.id === TRU_MAX && !claudeOut.current)) {
        const g = gate(st.id);
        if (!g.allowed()) continue;
        g.mark();
        refreshCalls++;
        await monitor.refresh(stageOf(st), 10);
      }
    },
    threadInfo: async id => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: id === 'thr_root' ? null : 'thr_root', providerId: 'subscriptions-cascade', isolatedWorkspace: false }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: { prepareTurn: async () => outcome, finishTurn: async () => outcome }, now: () => clock,
    freshenLimits: async (config, steps, force) => {
      const failed: { stepId: string; reason: string }[] = [];
      for (const s of steps.filter(x => x.returnTo)) {
        const reason = await readForReturn(monitor, stageOf(config.steps.find(x => x.id === s.stepId)!), { modelId: s.modelId ?? null, connected: true, now: () => Date.now(), policies: config.policies, force, readMs: 60, retryMs: 60, gate: gate(s.stepId) });
        if (reason) failed.push({ stepId: s.stepId, reason });
      }
      return { failed };
    },
  });
  let n = 0;
  const turn = async () => {
    const peek = await routes.peekProvider({ threadId: 'thr_child', requestedModel: 'auto' });
    return routes.routeTurn({ threadId: 'thr_child', projectId: 'proj_1', provider: peek.providerId ?? 'claude-code', requestedModel: 'auto', cwd: '/srv/p', turnKey: `s${n++}` });
  };
  const first = await turn();
  assert.ok(first.action === 'run' && first.providerId === 'codex', JSON.stringify(first));
  claudeOut.current = false;   // квота Claude теперь неизвестна: показания нет
  clock += 6 * 60_000;
  let next = await turn();
  if (next.action === 'refuse' && next.retryable) next = await turn();
  assert.equal(reads, 1, 'одно чтение источника');
  assert.ok(refreshCalls >= 1, 'предварительный опрос шёл и закрыл интервал');
  assert.ok(next.action === 'run' && next.providerId === 'claude-code' && next.stepId === TRU_MAX, JSON.stringify(next));
});
