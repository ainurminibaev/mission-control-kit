// 0.6.19 (живой случай 07.12.2026): родитель на iTAB с правилом подтредов Neon → Codex запускал
// подтреды без --machine. BB создавал им worktree на iTAB, правило 0.6.8 оставляло только ступени
// iTAB — подтреды молча уходили на Codex. Теперь: (1) `resolve` без просьбы даёт аргументы spawn
// с машиной первой ступени подтреда и папкой проекта там; (2) если подтред всё же создан в папке
// на машине родителя — в ленте один раз строка «Neon пропущен: папка подтреда только на …».
// В фикстуре Mac играет роль iTAB BI, Tru — опора со ступенью Neon.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CascadeConfig } from './contract.ts';
import { NEON_PROVIDER_ID } from './chain.ts';
import { offerNeonStep } from './neon.ts';
import { ACCOUNTS, MAC, MAC_CODEX, NOW, TRU, account, config, ok, thread } from './fixtures.ts';
import { createRouteService, separateFolderSkipLine, type RouteDeps, type StoredThreadState } from './bridge/route-service.ts';
import type { RouteTurnOutput } from './bridge/route-contract.ts';
import { formatResolve, parentSpawn } from './resolve.ts';

const PARENT_PROFILE = 'ch-opus.sub-neon-codex';
const PROJECT_ON = { [TRU]: '/srv/projects/p', [MAC]: '/home/bb/p' } as Record<string, string>;
const WORKTREE = '/home/bb/.bb/worktrees/thr_child/p';

function world(parentHost: string) {
  const c: CascadeConfig = offerNeonStep(config(), { command: '/usr/local/bin/agy', args: ['acp'] });
  const accounts = [...ACCOUNTS, account(TRU, NEON_PROVIDER_ID, [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }])];
  const store = new Map<string, StoredThreadState>();
  store.set('thr_root', { engine: thread({ threadId: 'thr_root' }), profileId: PARENT_PROFILE, lastRun: null, pendingFlushHostId: null });
  const outcome = { ok: true as const, cwd: '/srv/replica', env: {}, timings: [], notices: [] };
  const deps: RouteDeps = {
    loadConfig: async () => c, accounts: () => accounts, health: () => () => ok, refreshLimits: async () => {}, observeLimit: () => {}, now: () => NOW,
    threadInfo: async id => id === 'thr_root'
      ? { projectId: 'proj_1', hostId: parentHost, parentThreadId: null, providerId: 'subscriptions-cascade', isolatedWorkspace: false }
      : { projectId: 'proj_1', hostId: parentHost, parentThreadId: 'thr_root', providerId: 'subscriptions-cascade', gitWorktree: true, isolatedWorkspace: true, workspacePath: WORKTREE },
    load: async id => store.get(id), save: async (id, s) => { store.set(id, s); },
    sync: {
      prepareTurn: async () => outcome, finishTurn: async () => outcome,
      worktreeOnAnchor: async () => false,
      projectFolderOn: async (_projectId, hostId) => PROJECT_ON[hostId] ?? null,
    },
  };
  const routes = createRouteService(deps);
  let n = 0;
  const turn = async () => {
    const peek = await routes.peekProvider({ threadId: 'thr_child', requestedModel: PARENT_PROFILE });
    return routes.routeTurn({ threadId: 'thr_child', projectId: 'proj_1', provider: peek.providerId ?? 'codex', requestedModel: PARENT_PROFILE, cwd: WORKTREE, turnKey: `k${n++}` });
  };
  return { routes, store, turn };
}

const notices = (r: RouteTurnOutput) => ('notes' in r ? r.notes : []).filter(x => x.kind === 'notice').map(x => (x as { message: string }).message);

test('resolve без просьбы: родитель на iTAB, подтреды Neon → Codex — --machine Tru и папка проекта на опоре', async () => {
  const w = world(MAC);
  const own = await w.routes.subthreadHome('thr_root');
  assert.equal(own.profileId, PARENT_PROFILE, 'подтред запускается с профилем родителя (BB_CASCADE_PROFILE)');
  assert.ok(own.home, JSON.stringify(own));
  assert.equal(own.home!.hostId, TRU);
  assert.equal(own.home!.environment, PROJECT_ON[TRU], 'папка проекта на опоре, не worktree');
  const out = parentSpawn({ profileId: own.profileId!, label: 'x', effort: 'medium', home: own.home });
  assert.deepEqual(out.match.spawn, ['--provider', 'subscriptions-cascade', '--model', PARENT_PROFILE, '--machine', TRU, '--environment', PROJECT_ON[TRU], '--reasoning-level', 'medium']);
  assert.match(formatResolve(out), /подтред создаётся на Tru в \/srv\/projects\/p, а не в папке на Mac/u);
});

test('resolve без просьбы: родитель на Tru — аргументы прежние, без --machine и --environment', async () => {
  const w = world(TRU);
  const own = await w.routes.subthreadHome('thr_root');
  assert.deepEqual(own, { profileId: PARENT_PROFILE, home: null });
  const out = parentSpawn({ profileId: PARENT_PROFILE, label: 'x', effort: 'high', home: null });
  assert.deepEqual(out.match.spawn, ['--provider', 'subscriptions-cascade', '--model', PARENT_PROFILE, '--reasoning-level', 'high']);
  assert.ok(!('home' in out.match));
});

test('тред не на каскаде — профиль неизвестен, без добавок', async () => {
  const w = world(MAC);
  assert.deepEqual(await w.routes.subthreadHome('thr_unknown'), { profileId: null, home: null });
});

test('подтред в папке на iTAB: Neon пропущен — строка с подсказкой запуска один раз на тред', async () => {
  const w = world(MAC);
  const first = await w.turn();
  assert.ok(first.action === 'run' && first.stepId === MAC_CODEX, JSON.stringify(first).slice(0, 500));
  const line = notices(first).find(m => m.includes('пропущен: папка подтреда'));
  assert.ok(line, JSON.stringify(notices(first)));
  assert.match(line!, /^.+ · Tru пропущен: папка подтреда только на Mac; чтобы шёл .+ — запускай с `--machine Tru --environment \/srv\/projects\/p`$/u);
  assert.ok(!notices(first).some(m => / недоступен: /u.test(m)), 'обезличенное «… недоступен: Tru недоступна» не дублирует строку');
  assert.equal(w.store.get('thr_child')?.folderNoted, true);
  const second = await w.turn();
  assert.ok(second.action === 'run', JSON.stringify(second).slice(0, 300));
  assert.ok(!notices(second).some(m => m.includes('пропущен: папка')), 'второй ход — без строки');
});

test('строка: машина с пробелом в кавычках, папки нет — подсказка', () => {
  const s = separateFolderSkipLine({ hostId: 'h', label: 'iTAB BI' }, { provider: 'Neon', machine: 'UA box' }, false, null);
  assert.equal(s, 'Neon · UA box пропущен: папка треда только на iTAB BI; чтобы шёл Neon — запускай с `--machine "UA box" --environment <папка проекта там>`');
});
