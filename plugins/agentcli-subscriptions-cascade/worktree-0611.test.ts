// 0.6.11: тред в git worktree на опоре (Tru), закреплена ступень другой машины (Claude UA). Ступени
// других машин worktree не видят — каскад отказывал текстом «Все ступени недоступны, срок сброса
// неизвестен — нужен ваш выбор», хотя квота у ступени есть. Теперь — тот же отказ, что в 0.6.8 для
// отдельной папки на машине моста: worktree на Tru, ступень её не видит, --environment <папка проекта>.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACCOUNTS, NOW, TRU, TRU_MAX, UA_PRO, config, exhausted, ok } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import type { StepHealth } from './limits.ts';

const PROJECT_ON_TRU = '/srv/projects/cascade-tree-test';
const WORKTREE = '/root/.bb/worktrees/thr_w-1/cascade-tree-test';

function world(opts: { gitWorktree?: boolean; health?: (stepId: string) => StepHealth } = {}) {
  const store = new Map<string, StoredThreadState>();
  const folderAsked: [string, string][] = [];
  const outcome = { ok: true as const, cwd: '/opt/bbfs/cascade-tree-test', env: {}, timings: [], notices: [] };
  const deps: RouteDeps = {
    loadConfig: async () => config(), accounts: () => ACCOUNTS, health: () => stepId => opts.health?.(stepId) ?? ok, refreshLimits: async () => {}, observeLimit: () => {}, now: () => NOW,
    threadInfo: async () => ({
      projectId: 'proj_1', hostId: TRU, parentThreadId: null, providerId: 'subscriptions-cascade',
      gitWorktree: opts.gitWorktree ?? true, workspacePath: opts.gitWorktree === false ? PROJECT_ON_TRU : WORKTREE,
    }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async () => outcome, finishTurn: async () => outcome,
      projectFolderOn: async (projectId, hostId) => { folderAsked.push([projectId, hostId]); return PROJECT_ON_TRU; },
    },
  };
  return { routes: createRouteService(deps), folderAsked };
}

const turn = (requestedModel: string, cwd = WORKTREE) => ({ threadId: 'thr_w', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel, cwd, turnKey: 'k1' });

test('worktree на опоре, закреплена ступень UA: отказ называет worktree и папку проекта, а не «все ступени недоступны»', async () => {
  const w = world();
  const route = await w.routes.routeTurn(turn(`pin:${UA_PRO}`));
  assert.equal(route.action, 'refuse', JSON.stringify(route).slice(0, 400));
  const message = route.action === 'refuse' ? route.message : '';
  assert.ok(message.startsWith('Каскад подписок: тред работает в отдельной папке (worktree) на Tru'), message);
  assert.match(message, /ступень Claude · UA её не видит/u);
  assert.ok(message.includes(`--environment ${PROJECT_ON_TRU}`), message);
  assert.ok(!message.includes('Все ступени недоступны'), message);
  assert.equal(route.action === 'refuse' && route.retryable, false);
  assert.deepEqual(w.folderAsked, [['proj_1', TRU]]);
});

test('без изменений: общая папка — ход на UA; worktree со ступенью на опоре — ход на опоре; ожидание сброса опоры не подменяется', async () => {
  const shared = await world({ gitWorktree: false }).routes.routeTurn(turn(`pin:${UA_PRO}`, PROJECT_ON_TRU));
  assert.ok(shared.action !== 'refuse' || !shared.message.includes('worktree'), JSON.stringify(shared).slice(0, 300));
  const onAnchor = await world().routes.routeTurn(turn(`pin:${TRU_MAX}`));
  assert.ok(onAnchor.action === 'run' && onAnchor.hostId === TRU, JSON.stringify(onAnchor).slice(0, 300));
  const waiting = await world({ health: stepId => stepId === TRU_MAX ? exhausted(NOW + 3_600_000) : ok }).routes.routeTurn(turn(`pin:${TRU_MAX}`));
  assert.ok(waiting.action === 'refuse' && !waiting.message.includes('worktree'), JSON.stringify(waiting).slice(0, 300));
});
