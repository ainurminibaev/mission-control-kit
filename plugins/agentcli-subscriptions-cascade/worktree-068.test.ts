// 0.6.8, пункт 3: подтред `--parent-self` без `--environment` на iTAB получает свой git worktree
// на машине моста. Реле такую папку не синхронизирует: ступень Neon на опоре Tru её не видит, и
// раньше ход падал сырым «ACP agent … exited (code 75)». Теперь: (а) ступени других машин
// недоступны, каскад идёт к ступени на машине моста и ведёт ход прямо в папке треда; (б) такой
// ступени нет — понятный отказ с папкой проекта на этой машине из источника BB.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CascadeConfig } from './contract.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { offerNeonStep } from './neon.ts';
import { ACCOUNTS, MAC, MAC_CODEX, NOW, TRU, TRU_MAX, account, config, ok } from './fixtures.ts';
import { createRouteService, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';

const TRU_NEON = `${TRU}:${NEON_PROVIDER_ID}:*`;
const PROJECT_ON_ITAB = '/home/bb/changan/changan-update';
const WORKTREE = '/home/bb/.bb/worktrees/thr_w-1/changan-update';

function world(opts: { bridge?: string; projectFolder?: string | null; onAnchor?: boolean; isolated?: boolean } = {}) {
  const c: CascadeConfig = offerNeonStep(config(), { command: '/usr/local/bin/agy', args: ['acp'] });
  const accounts = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  const store = new Map<string, StoredThreadState>();
  const prepared: string[] = [];
  const folderAsked: [string, string][] = [];
  const outcome = { ok: true as const, cwd: '/opt/bbfs/changan-update', env: {}, timings: [], notices: [] };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => accounts, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {}, now: () => NOW,
    threadInfo: async () => ({
      projectId: 'proj_1', hostId: opts.bridge ?? MAC, parentThreadId: null, providerId: 'subscriptions-cascade',
      gitWorktree: opts.isolated ? false : true, isolatedWorkspace: true, workspacePath: WORKTREE,
    }),
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async t => { prepared.push(t.workspace ?? '<project>'); return outcome; },
      finishTurn: async () => outcome,
      worktreeOnAnchor: async () => opts.onAnchor ?? false,
      projectFolderOn: async (projectId, hostId) => { folderAsked.push([projectId, hostId]); return opts.projectFolder === undefined ? PROJECT_ON_ITAB : opts.projectFolder; },
    },
  };
  return { c, routes: createRouteService(deps), prepared, folderAsked };
}

/** Ступень хода: запуск или переход на другого провайдера (повтор хода уже на нём). */
const target = (route: Awaited<ReturnType<ReturnType<typeof createRouteService>['routeTurn']>>) =>
  route.action === 'run' ? route.stepId : route.notes.find(n => n.kind === 'switch')?.stepId ?? null;

const turn = (requestedModel: string) => ({ threadId: 'thr_w', projectId: 'proj_1', provider: 'claude-code' as const, requestedModel, cwd: WORKTREE, turnKey: 'k1' });

test('(б) worktree на iTAB, закреплён Neon Tru: понятный отказ с папкой проекта на iTAB из источника BB', async () => {
  const w = world();
  const route = await w.routes.routeTurn(turn(`pin:${TRU_NEON}`));
  assert.equal(route.action, 'refuse', JSON.stringify(route).slice(0, 400));
  const message = route.action === 'refuse' ? route.message : '';
  assert.ok(message.startsWith('Каскад подписок: тред работает в отдельной папке (worktree) на Mac'), message);
  assert.match(message, /ступень Antigravity · Tru её не видит/u);
  assert.ok(message.includes(`--environment ${PROJECT_ON_ITAB}`), message);
  assert.equal(route.action === 'refuse' && route.retryable, false, 'повтор не поможет — нужен тред в общей папке');
  assert.deepEqual(w.folderAsked, [['proj_1', MAC]]);
  assert.deepEqual(w.prepared, [], 'реле не готовит реплику проекта вместо папки треда');
});

test('(б) у проекта нет источника на машине моста — подсказка добавить источник', async () => {
  const w = world({ projectFolder: null });
  const route = await w.routes.routeTurn(turn(`pin:${TRU_NEON}`));
  assert.equal(route.action, 'refuse');
  const message = route.action === 'refuse' ? route.message : '';
  assert.match(message, /У проекта нет папки на Mac: добавьте её источником проекта \(bb project source add\)/u);
  assert.ok(!message.includes('undefined') && !message.includes('null'), message);
});

test('(б) своё окружение без git worktree (isolatedWorkspace) — тот же отказ', async () => {
  const w = world({ isolated: true });
  const route = await w.routes.routeTurn(turn(`pin:${TRU_NEON}`));
  assert.ok(route.action === 'refuse' && route.message.includes(`--environment ${PROJECT_ON_ITAB}`), JSON.stringify(route).slice(0, 400));
});

test('(а) профиль со ступенью на машине моста: ступени Tru пропускаются, ход в папке треда без реле', async () => {
  const w = world();
  const route = await w.routes.routeTurn(turn('auto'));
  assert.ok(route.action === 'run' && route.hostId === MAC && route.cwd === null, JSON.stringify(route).slice(0, 400));
  assert.deepEqual(w.prepared, []);
  const codex = await w.routes.syncTurn({ threadId: 'thr_w', stepId: MAC_CODEX, hostId: MAC, phase: 'prepare' });
  assert.ok(codex.ok && codex.cwd === null, JSON.stringify(codex));
  assert.deepEqual(w.prepared, [], 'Codex на машине моста — тоже в папке треда');
});

test('мост выбирает провайдера с той же проверкой: Neon Tru недоступен, ступень Mac — да', async () => {
  const w = world();
  assert.equal((await w.routes.peekProvider({ threadId: 'thr_w', requestedModel: `pin:${TRU_NEON}` })).providerId, null);
  const auto = await w.routes.peekProvider({ threadId: 'thr_w', requestedModel: 'auto' });
  assert.ok(auto.stage?.machine === 'Mac', JSON.stringify(auto));
});

test('без изменений: worktree есть на опоре или мост на опоре — Neon Tru работает как раньше', async () => {
  for (const opts of [{ onAnchor: true }, { bridge: TRU }]) {
    const w = world(opts);
    const route = await w.routes.routeTurn(turn(`pin:${TRU_NEON}`));
    assert.equal(target(route), TRU_NEON, `${JSON.stringify(opts)}: ${JSON.stringify(route).slice(0, 400)}`);
    assert.deepEqual(w.folderAsked, []);
  }
  const anchorBridge = world({ bridge: TRU });
  const max = await anchorBridge.routes.routeTurn(turn(`pin:${TRU_MAX}`));
  assert.ok(max.action === 'run' && max.hostId === TRU, JSON.stringify(max).slice(0, 300));
});
