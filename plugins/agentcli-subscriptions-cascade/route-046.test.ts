// 0.4.6: Д6 (ступень app-server исчерпана посреди жизни), Д10 (ожидание сброса — как лимит),
// Д15 (ответ маршрута всегда проходит схему).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CascadeConfig } from './contract.ts';
import type { StepHealth } from './engine.ts';
import { ACCOUNTS, MAC, MAC_CODEX, MAC_GW, TRU, TRU_MAX, UA_CODEX, UA_PRO, config as baseConfig, exhausted, ok } from './fixtures.ts';
import { fitRouteOutput, routeTurnOutputSchema } from './bridge/route-contract.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';

const NOW = Date.parse('2026-11-27T12:00:00Z');
const cfg = (patch: (c: CascadeConfig) => CascadeConfig = c => c): CascadeConfig => { const c = baseConfig(); return patch({ ...c, policies: { ...c.policies, executionMode: 'provider' } }); };

function fixture(c: CascadeConfig, health: Record<string, StepHealth>, finishNotices: string[] = []) {
  const store = new Map<string, StoredThreadState>();
  const deps: RouteDeps = {
    loadConfig: async () => c,
    accounts: () => ACCOUNTS,
    health: () => stepId => health[stepId] ?? ok,
    refreshLimits: async () => {},
    observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade' }),
    load: async id => store.get(id),
    save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async () => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [], notices: [] }),
      finishTurn: async () => ({ ok: true, cwd: '/opt/bbfs/proj', env: {}, timings: [], notices: finishNotices }),
      modeOf: () => 'lazy',
    },
    now: () => NOW,
  };
  return { routes: createRouteService(deps), store };
}

const turn = { threadId: 'thr_1', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel: 'auto', cwd: '/srv/projects/proj' };

test('Д10: все ступени исчерпаны — отказ ожидания отдаётся как лимит (автоповтор BB), а не код 75', async () => {
  const all = Object.fromEntries([TRU_MAX, MAC_GW, UA_PRO, MAC_CODEX, UA_CODEX].map(id => [id, exhausted(NOW + 3_600_000)]));
  const fx = fixture(cfg(), all);
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'refuse');
  if (r.action !== 'refuse') return;
  assert.equal(r.retryAs, 'limit');
  assert.equal(r.retryable, true);
  assert.match(r.message, /жду сброса/u);
});

test('Д6: app-server на ступени Codex, её лимит исчерпан посреди работы — syncTurn(prepare) отказывает как лимит; ступень в порядке — ход идёт', async () => {
  const health: Record<string, StepHealth> = {};
  const fx = fixture(cfg(), health);
  // Состояние треда каскада (ход уже был); app-server Codex поднят на Mac · Codex.
  assert.equal((await fx.routes.routeTurn(turn)).action, 'run');
  const fine = await fx.routes.syncTurn({ threadId: 'thr_1', stepId: MAC_CODEX, hostId: MAC, phase: 'prepare' });
  assert.equal(fine.ok, true);
  // Лимит Mac · Codex исчерпан (лимит из хода или тестовая квота) — app-server ещё на Mac.
  health[MAC_CODEX] = exhausted(NOW + 2 * 3_600_000);
  const refused = await fx.routes.syncTurn({ threadId: 'thr_1', stepId: MAC_CODEX, hostId: MAC, phase: 'prepare' });
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAs, 'limit');
  assert.match(refused.message, /лимит исчерпан до 14:00 UTC — ход повторится автоматически/u);
  // Неизвестная квота — не повод перезапускать app-server.
  health[MAC_CODEX] = { available: true, exhausted: false, unknown: true, resetsAt: null, reason: 'квота неизвестна' };
  assert.equal((await fx.routes.syncTurn({ threadId: 'thr_1', stepId: MAC_CODEX, hostId: MAC, phase: 'prepare' })).ok, true);
  // Ступень убрана из каскада.
  const gone = fixture(cfg(c => ({ ...c, steps: c.steps.filter(s => s.id !== MAC_CODEX) })), {});
  await gone.routes.routeTurn(turn);
  const removed = await gone.routes.syncTurn({ threadId: 'thr_1', stepId: MAC_CODEX, hostId: MAC, phase: 'prepare' });
  assert.equal(removed.retryAs, 'limit');
  assert.match(removed.message, /убрана из каскада/u);
});

test('Д15: длинная подпись машины не роняет ответ маршрута схемой — обрезается', async () => {
  const long = `Очень длинное имя машины ${'x'.repeat(200)}`;
  const fx = fixture(cfg(c => ({ ...c, machines: c.machines.map(m => (m.hostId === TRU ? { ...m, label: long } : m)) })), {});
  const r = await fx.routes.routeTurn(turn);
  assert.equal(r.action, 'run');
  assert.equal(routeTurnOutputSchema.safeParse(r).success, true, 'ответ проходит схему RPC');
  if (r.action === 'run') assert.ok(r.stage.machine.length <= 80 && r.stage.machine.startsWith('Очень длинное'));
  // Непригодная заметка (неизвестный вид) — долой, ответ остаётся.
  const fitted = fitRouteOutput({ action: 'refuse', retryable: true, message: 'm', notes: [{ kind: 'problem', message: 'y'.repeat(900) }, { kind: 'нет-такого' } as never] });
  assert.equal(routeTurnOutputSchema.safeParse(fitted).success, true);
  assert.equal(fitted.notes.length, 1);
  assert.equal((fitted.notes[0] as { message: string }).message.length, 300);
});

test('Д12: строка о конфликте конца хода (лента её уже не показала) — первой строкой следующего хода, один раз', async () => {
  const conflict = 'Конфликт файла conflict.txt: оставлена версия Tru, версия Mac — в карантине ~/bbfs-quarantine/proj/x-conflict на Mac';
  const fx = fixture(cfg(), { [TRU_MAX]: exhausted(NOW + 3_600_000) }, [conflict]);
  const first = await fx.routes.routeTurn(turn);
  assert.equal(first.action, 'run');
  if (first.action !== 'run') return;
  assert.equal(first.hostId, MAC);
  await fx.routes.finishTurn({ threadId: 'thr_1', projectId: 'proj_1', stepId: first.stepId, hostId: MAC, exitCode: 0, limits: [] });
  const next = await fx.routes.routeTurn(turn);
  const line = next.notes.find(n => n.kind === 'problem');
  assert.ok(line && /^После прошлого хода: Конфликт файла conflict\.txt/u.test((line as { message: string }).message), JSON.stringify(next.notes));
  assert.equal(next.notes.indexOf(line!), 0, 'первой строкой');
  const third = await fx.routes.routeTurn(turn);
  assert.equal(third.notes.some(n => n.kind === 'problem' && /После прошлого хода/u.test(n.message)), false, 'один раз');
});

test('Д8: тред в git worktree — ход на ступени опоры, исполнители недоступны с причиной; копия/клон — как раньше', async () => {
  const { threadInfoFrom } = await import('./bridge/server-register.ts');
  const { GIT_WORKTREE_REASON, worktreeGuard } = await import('./bridge/route-service.ts');
  assert.equal(threadInfoFrom({ thread: { id: 't', projectId: 'p' }, environment: { workspaceProvisionType: 'git-worktree' } })!.gitWorktree, true);
  assert.equal(threadInfoFrom({ thread: { id: 't', projectId: 'p' }, environment: { workspaceProvisionType: 'copy' } })!.gitWorktree, false);
  const c = cfg();
  const guard = worktreeGuard(() => ok, c, { projectId: 'p', hostId: TRU, parentThreadId: null, providerId: 'x', gitWorktree: true });
  assert.equal(guard(MAC_GW, null).available, false);
  assert.equal(guard(MAC_GW, null).reason, GIT_WORKTREE_REASON);
  assert.equal(guard(TRU_MAX, null).available, true);
  // Маршрут: Tru исчерпан — ход не уходит на Mac (там git worktree не работает), а ждёт сброса опоры.
  const store = new Map<string, StoredThreadState>();
  const routes = createRouteService({
    loadConfig: async () => c, accounts: () => ACCOUNTS, health: () => stepId => (stepId === TRU_MAX ? exhausted(NOW + 3_600_000) : ok),
    refreshLimits: async () => {}, observeLimit: () => {},
    threadInfo: async () => ({ projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: true, gitWorktree: true }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); }, sync: null, now: () => NOW,
  });
  const r = await routes.routeTurn(turn);
  assert.notEqual(r.action === 'run' ? r.hostId : null, MAC, JSON.stringify(r));
  assert.equal(r.action, 'refuse');
  // Без worktree тот же маршрут уходит на Mac.
  const plain = fixture(c, { [TRU_MAX]: exhausted(NOW + 3_600_000) });
  const p = await plain.routes.routeTurn(turn);
  assert.equal(p.action === 'run' && p.hostId, MAC);
});
