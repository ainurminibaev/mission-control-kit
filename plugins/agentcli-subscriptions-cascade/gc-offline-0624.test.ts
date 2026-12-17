// 0.6.24: gc не обращается к машине не на связи и не теряет её реплики.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configSchema } from './contract.ts';
import { formatGc, GC_OFFLINE_DEFERRED, runGc, type GcPorts, type UnitRecord } from './sync/gc.ts';
import { labelValue } from './sync/mutagen.ts';
import { syncUnitId } from './sync/service.ts';
import { feedsFailureCollector } from './sync/rpc-diagnostics.ts';

const TRU = 'host_tru';
const MAC = 'host_mac';
const UA = 'host_ua';
const WT = (t: string) => `/data/worktrees/${t}-1/proj`;
const config = configSchema.parse({ machines: [
  { hostId: TRU, label: 'Tru', anchor: true, platform: 'linux' },
  { hostId: MAC, label: 'Mac', platform: 'macos' },
  { hostId: UA, label: 'UA', platform: 'linux' },
] });
const unit = (t: string): UnitRecord => ({ unitId: syncUnitId('proj_1', WT(t), '/srv/projects/proj'), projectId: 'proj_1', workspace: WT(t) });

function ports(units: UnitRecord[], connected: (() => Promise<ReadonlySet<string> | null>) | undefined) {
  const calls: string[] = [];
  const forgot: string[] = [];
  const p: GcPorts = {
    loadConfig: async () => config,
    units: async () => units,
    threads: async () => [],
    projectDefault: async () => '/srv/projects/proj',
    unitState: async () => undefined,
    liveThreads: async () => new Set(),
    call: (async (hostId: string, method: string, input: Record<string, unknown>) => {
      calls.push(`${hostId} ${method}`);
      if (hostId === UA) throw new Error('Host is not connected');
      if (method === 'syncMutagen') {
        const list = (input.args as string[])[1] === 'list';
        return { exitCode: 0, stdout: list ? JSON.stringify(units.map(u => ({ name: `bbc-${u.unitId}-w`, labels: { 'bbc-project': labelValue(u.unitId) } }))) : '', stderr: '', seconds: 0, binary: 'mutagen' };
      }
      if (method === 'syncReplicaList') return { names: [] };
      if (method === 'syncRetireReplica') return { exists: true, files: 1, changed: 0, deleted: 0, hadSnapshot: true, quarantined: null, removed: true };
      throw new Error(method);
    }) as never,
    forgetUnit: async id => { forgot.push(id); },
    ...(connected ? { connectedHosts: connected } : {}),
  };
  return { p, calls, forgot };
}

test('gc 0.6.24: машина не на связи пропущена без вызовов, остальные собраны, запись единицы остаётся', async () => {
  const dead = unit('thr_dead');
  const fx = ports([dead], async () => new Set([TRU, MAC]));
  const report = await runGc(fx.p, { dryRun: false });
  assert.ok(fx.calls.every(c => !c.startsWith(UA)), 'к UA ни одного вызова');
  assert.ok(fx.calls.includes(`${MAC} syncRetireReplica`), 'на Mac реплика собрана');
  const rows = report.units[0]!.machines;
  assert.equal(rows.find(r => r.hostId === MAC)!.removed, true);
  assert.equal(rows.find(r => r.hostId === UA)!.error, GC_OFFLINE_DEFERRED);
  assert.deepEqual(fx.forgot, [], 'UA ещё не убрана — запись единицы остаётся для следующего gc');
  assert.deepEqual(report.errors, [], 'машина не на связи — не ошибка');
  assert.deepEqual(report.offlineHosts, [{ hostId: UA, label: 'UA' }]);
  assert.match(formatGc(report), /UA: не на связи — пропущена/u);
});

test('gc 0.6.24: машина на связи — к ней обращаются, как раньше', async () => {
  const dead = unit('thr_dead');
  const fx = ports([dead], async () => new Set([TRU, MAC, UA]));
  // UA на связи: вызов идёт (здесь он падает, как раньше — ошибка в строке машины).
  const report = await runGc(fx.p, { dryRun: false });
  assert.ok(fx.calls.includes(`${UA} syncRetireReplica`));
  assert.equal(report.offlineHosts, undefined);
});

test('gc 0.6.24: список машин неизвестен (ошибка, null или порта нет) — обращение ко всем, как раньше', async () => {
  for (const connected of [async () => { throw new Error('boom'); }, async () => null, undefined]) {
    const fx = ports([unit('thr_dead')], connected);
    const report = await runGc(fx.p, { dryRun: false });
    assert.ok(fx.calls.includes(`${UA} syncMutagen`), 'UA опрошена');
    assert.equal(report.offlineHosts, undefined);
  }
});

test('0.6.24: обрыв связи в фоновой уборке не идёт в сборщик сбоев; в ходе и другие ошибки — идут', () => {
  const offline = 'sync RPC step=syncMutagen host=host_ua method=syncMutagen requestId=x: Host is not connected';
  const other = 'sync RPC step=syncRetireReplica host=host_ua method=syncRetireReplica requestId=x: EACCES';
  assert.equal(feedsFailureCollector(offline, true), false);
  assert.equal(feedsFailureCollector(offline, false), true);
  assert.equal(feedsFailureCollector(other, true), true);
});
