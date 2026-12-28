// Сервер на фейковом хосте SDK: регистрация провайдера, обнаружение, сохранение,
// мастер в режиме предпросмотра. Реальные машины и аккаунты не трогаются.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_CHAIN_IDS } from './chain.ts';
import { createFakePluginHost, makeHostResponse } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { seedConfig } from './config.ts';
import { providerModels } from './profiles.ts';
import plugin, { CATALOG_KEY } from './server.ts';

const NOW_ISO = new Date().toISOString();
const inHour = new Date(Date.now() + 3_600_000).toISOString();

const hostsFound = () => [makeHostResponse({ id: 'host_tru', name: 'Tru', status: 'connected' }), makeHostResponse({ id: 'host_mac', name: 'MacBook', status: 'connected' }), makeHostResponse({ id: 'host_ua', name: 'UA', status: 'connected' })];

function setup(pluginsList: () => Promise<unknown> = async () => ({ plugins: [] }), options: {
  hostsList?: () => Promise<ReturnType<typeof hostsFound>>;
  truUsed?: () => number;
  seed?: (bb: BbPluginApi) => Promise<void>;
  hostRpc?: (call: { hostId: string; method: string; input: unknown }) => unknown;
} = {}) {
  const fake = createFakePluginHost({
    pluginId: 'agentcli-subscriptions-cascade',
    experimental_callHostRpc: call => options.hostRpc?.(call as never) ?? ({ platform: call.hostId === 'host_mac' ? 'macos' : 'linux', isRoot: call.hostId !== 'host_mac', user: 'u', sharedPathExists: false, sharedPathWritable: false, mutagenVersion: null }),
    sdk: {
      hosts: {
        list: options.hostsList ?? (async () => hostsFound()),
        providerCliStatus: async () => ({ 'claude-code': { installed: true }, codex: { installed: true } }) as never,
      },
      system: {
        usageLimits: (async ({ hostId }: { hostId: string }) => hostId === 'host_tru'
          ? { 'claude-code': { status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: options.truUsed?.() ?? 20, resetsAt: inHour }] }, codex: { status: 'unauthenticated' } }
          : hostId === 'host_ua'
          ? { 'claude-code': { status: 'ok', windows: [{ kind: 'five_hour', label: '5h', usedPercent: 40, resetsAt: inHour }, { kind: 'weekly', label: 'Weekly', usedPercent: 56, resetsAt: inHour }] }, codex: { status: 'ok', windows: [{ kind: 'weekly', label: 'Weekly', usedPercent: 99, resetsAt: inHour }] } }
          : { 'claude-code': { status: 'unauthenticated' }, codex: { status: 'ok', windows: [{ kind: 'five_hour', label: '5h', usedPercent: 10, resetsAt: inHour }] } }) as never,
      },
      providers: {
        models: (async ({ hostId, providerId }: { hostId: string; providerId: string }) => ({
          modelLoadError: null,
          models: providerId === 'codex' ? [{ id: 'gpt-6.2-sol', displayName: 'GPT-6.2 Sol' }]
            : hostId === 'host_tru' ? [{ id: 'claude-opus-5-5', displayName: 'Opus 5.5' }, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' }]
            : hostId === 'host_ua' ? [{ id: 'claude-opus-5-5', displayName: 'Opus 5.5' }, { id: 'claude-sonnet-5-5', displayName: 'Sonnet 5.5' }]
            : [{ id: 'fable52', displayName: 'fable52' }],
        })) as never,
      },
      plugins: {
        list: pluginsList as never,
        callRpc: (async () => ({ usage: { fetchedAt: NOW_ISO, limitUnits: 405_000_000, remainingUnits: 380_730_000, endsAt: '2026-12-27T00:00:00Z' }, error: null })) as never,
      },
      projects: { list: async () => [] },
    },
  });
  const registrationEvents: string[] = [];
  let live = false;
  const bb = { ...fake.bb, providers: { ...fake.bb.providers, register(declaration: Parameters<BbPluginApi['providers']['register']>[0]) {
    assert.equal(live, false, 'BB 0.50.1 отклоняет повторный живой ID');
    const registration = fake.bb.providers.register(declaration);
    registrationEvents.push('register');
    live = true;
    return { dispose() { live = false; registrationEvents.push('dispose'); registration.dispose(); } };
  } } };
  const started = options.seed ? options.seed(bb).then(() => plugin(bb)) : plugin(bb);
  return { ...fake, registrationEvents, started };
}

test('сервер: состояние, провайдер с каталогом, лимиты ступеней', async () => {
  const { harness } = setup();
  const state = await harness.callRpc('state', { refresh: true }) as {
    config: { steps: { id: string; authority: string }[] }; cells: Record<string, Record<string, { status: string; modelId: string | null }>>;
    stepLimits: Record<string, { state: string; text: string }>; issues: string[];
  };
  assert.deepEqual(state.config.steps.map(s => [s.id, s.authority]), [
    ['host_tru:claude-code:*', 'subscription'], ['host_mac:claude-code:*', 'gateway'], ['host_ua:claude-code:*', 'subscription'],
    ['host_mac:codex:*', 'subscription'], ['host_ua:codex:*', 'subscription'],
  ], 'UA обнаружена и встала в каскад третьей');
  assert.equal(state.cells['opus-5.5']!['host_ua']!.modelId, 'claude-opus-5-5');
  assert.equal(state.stepLimits['host_ua:claude-code:*']!.state, 'available');
  assert.equal(state.cells['fable-5.2']!['host_mac']!.modelId, 'fable52');
  assert.equal(state.cells['opus-5.5']!['host_mac']!.status, 'unmatched');
  assert.equal(state.stepLimits['host_tru:claude-code:*']!.state, 'available');
  assert.match(state.stepLimits['host_mac:claude-code:*']!.text, /^осталось 380,73 млн из 405 млн ед\./);
  const provider = harness.registrations.providerRegistrations.find(p => p.id === 'subscriptions-cascade');
  assert.ok(provider, 'провайдер зарегистрирован');
  const ids = (provider!.models?.fallback ?? []).map(m => m.id);
  assert.deepEqual(ids.filter(id => !id.startsWith('pin:')), [...BUILTIN_CHAIN_IDS], 'список моделей = профили №1–12');
  assert.deepEqual(ids.slice(0, 12), ids.filter(id => !id.startsWith('pin:')), 'профили — первыми, закреплённые ступени — за ними');
  assert.ok(ids.includes('pin:host_mac:claude-code:*:fable-5.2'), 'закреплённая ступень с моделью из таблицы');
  assert.ok(!ids.includes('pin:host_mac:claude-code:*:opus-5.5'), 'модели без ID на машине нет в меню');
  assert.match(provider!.models!.fallback![0]!.description ?? '', /Старт: Opus · Tru/);
});

test('сервер: «Добавить найденное», сохранение и предпросмотр мастера', async () => {
  const { harness } = setup();
  const adopted = await harness.callRpc('adoptDiscovered', null) as { config: { steps: { id: string }[]; models: { key: string }[] } };
  assert.equal(adopted.config.steps.at(-1)!.id, 'host_tru:codex:*', 'Codex на Tru добавлен в конец');
  assert.ok(adopted.config.models.some(m => m.key === 'gpt-6.2-sol'));
  const run = await harness.callRpc('wizardRun', { dryRun: true }) as { wizard: { hostId: string; steps: Record<string, { status: string }> }[] };
  assert.equal(run.wizard.length, 3);
  assert.ok(run.wizard.every(w => w.steps.folder!.status === 'pending'));
  assert.equal(harness.sdk.callsTo('terminals.create').length, 0, 'предпросмотр не запускает команд');
  const plan = await harness.callRpc('wizardPlan', { hostId: 'host_mac' }) as { steps: { id: string; privilege: string }[] };
  assert.equal(plan.steps.find(s => s.id === 'folder')!.privilege, 'macos-dialog');
});

test('пустые настройки → model/list отдаёт профили (до обнаружения и до первого треда)', async () => {
  // Сервер не открывали, обнаружение не звали: регистрация при запуске.
  const { harness } = setup();
  let provider = harness.registrations.providerRegistrations.find(p => p.id === 'subscriptions-cascade');
  for (let i = 0; i < 50 && !provider; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10));
    provider = harness.registrations.providerRegistrations.find(p => p.id === 'subscriptions-cascade');
  }
  assert.ok(provider, 'провайдер зарегистрирован при запуске');
  const catalog = (provider!.experimental_bridgeOptions as { catalog: { id: string }[] }).catalog;
  assert.deepEqual(catalog.map(m => m.id).filter(id => !id.startsWith('pin:')), [...BUILTIN_CHAIN_IDS]);
  assert.deepEqual((provider!.models?.fallback ?? []).map(m => m.id), catalog.map(m => m.id));
});

test('нет ни одной машины → каталог всё равно из профилей; режим исполнения по умолчанию — provider', async () => {
  const { providerModels } = await import('./profiles.ts');
  const { seedConfig } = await import('./config.ts');
  const empty = seedConfig([]);
  assert.equal(empty.policies.executionMode, 'provider', 'пустые настройки — каскад готов к работе');
  const models = providerModels(empty, []);
  assert.deepEqual(models.map(m => m.id), [...BUILTIN_CHAIN_IDS]);
  assert.equal(models[0]!.isDefault, true);
  assert.match(models[0]!.description, /ещё не найдены/u);
});

test('обновление квоты, тарифа и описаний не пересоздаёт регистрацию', async t => {
  let used = 20;
  const fake = setup(undefined, { truUsed: () => used });
  await fake.started;
  t.after(() => fake.harness.dispose());
  const state = async () => fake.harness.callRpc('state', { refresh: true }) as Promise<{
    stepLimits: Record<string, { state: string }>; cells: Record<string, Record<string, { status: string }>>;
  }>;
  assert.equal((await state()).stepLimits['host_tru:claude-code:*']!.state, 'available');
  const before = fake.registrationEvents.slice();
  const advertised = fake.harness.registrations.providerRegistrations.find(p => p.id === 'subscriptions-cascade')!;
  const options = advertised.experimental_bridgeOptions as { catalog: { id: string }[]; selectedOnlyModels: { id: string }[] };
  assert.ok(!options.catalog.some(m => m.id === 'gpt-6.2-sol'));
  assert.ok(options.selectedOnlyModels.some(m => m.id === 'gpt-6.2-sol'));
  await fake.bb.storage.kv.set('exec:thread:thr_catalog', {});
  await fake.harness.callRpc('turnModelUnavailable', {
    threadId: 'thr_catalog', stepId: 'host_tru:claude-code:*', modelId: 'claude-opus-5-5', reason: 'requires usage credits',
  });
  used = 100;
  const changed = await state();
  assert.equal(changed.stepLimits['host_tru:claude-code:*']!.state, 'exhausted');
  assert.equal(changed.cells['opus-5.5']!['host_tru']!.status, 'blocked');
  assert.deepEqual(fake.registrationEvents, before);
  assert.ok(options.catalog.some(m => m.id === 'pin:host_tru:claude-code:*:opus-5.5'));
});

test('запуск с сохранённым каталогом регистрирует профили до завершения обнаружения', async t => {
  let unblock!: () => void;
  const gate = new Promise<void>(resolve => { unblock = resolve; });
  const config = seedConfig([]);
  config.profiles[0] = { ...config.profiles[0]!, id: 'saved-profile', name: 'Сохранённый профиль' };
  const catalog = { models: providerModels(config, []), selectedOnly: [] };
  const fake = setup(undefined, {
    hostsList: async () => { await gate; return hostsFound(); },
    seed: async bb => {
      await bb.storage.kv.set(CATALOG_KEY, catalog);
      await bb.storage.kv.set('config:last', JSON.stringify(config));
    },
  });
  t.after(async () => { unblock(); await fake.harness.dispose(); });
  await fake.started;
  assert.deepEqual(fake.registrationEvents, ['register']);
  const provider = fake.harness.registrations.providerRegistrations[0]!;
  assert.equal(provider.models?.fallback?.[0]?.id, 'saved-profile');
  assert.equal(provider.models?.fallback?.[0]?.displayName, 'Сохранённый профиль');
  unblock();
  await fake.harness.callRpc('state', { refresh: true });
  assert.ok(fake.harness.registrations.providerRegistrations[0]?.models?.fallback?.some(m => m.id === 'saved-profile'));
});

test('перезагрузка плагина: таймер прежнего экземпляра снят, устаревший handle не используется', async () => {
  // Живые интервалы считаются напрямую: вызовы через отравленный handle прежнего
  // экземпляра не записываются, по ним утечку не увидеть.
  const live = new Set<unknown>();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number) => { const t = realSet(fn, ms); live.add(t); return t; }) as typeof setInterval;
  globalThis.clearInterval = ((t: Parameters<typeof clearInterval>[0]) => { live.delete(t); realClear(t); }) as typeof clearInterval;
  try {
    const fake = setup();
    assert.equal(live.size, 2, 'проверка штатных мостов и суточная сборка реплик');
    const next = await fake.harness.reload(plugin);
    assert.equal(live.size, 2, 'после перезагрузки таймеры прежнего экземпляра сняты');
    await next.harness.dispose();
    assert.equal(live.size, 0, 'после выключения таймеров нет');
  } finally {
    for (const t of live) realClear(t as Parameters<typeof clearInterval>[0]);
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test('0.3.7: экземпляр, чей handle отозван («stale API handle»), сам останавливает таймеры и снимает регистрацию провайдера', async () => {
  const live = new Set<unknown>();
  const realSet = globalThis.setInterval;
  const realClear = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms?: number) => { const t = realSet(fn, ms); live.add(t); return t; }) as typeof setInterval;
  globalThis.clearInterval = ((t: Parameters<typeof clearInterval>[0]) => { live.delete(t); realClear(t); }) as typeof clearInterval;
  try {
    // Хост не вызвал onDispose (живой случай после переустановки), а handle уже отравлен:
    // список плагинов отвечает «stale API handle».
    const fake = setup(async () => { throw new Error('plugin used a stale API handle — it was reloaded or disabled'); });
    await new Promise(r => setTimeout(r, 30));
    void fake;
    assert.equal(live.size, 0, 'таймеры отозванного экземпляра остановлены');
  } finally {
    for (const t of live) realClear(t as Parameters<typeof clearInterval>[0]);
    globalThis.setInterval = realSet;
    globalThis.clearInterval = realClear;
  }
});

test('0.6.27: машина подключилась после снятия списка — ход её перепроверяет, а не отказывает', async t => {
  let online = false; let lists = 0;
  const fake = setup(undefined, { hostsList: async () => { lists += 1; return hostsFound().map(h => ({ ...h, status: online ? 'connected' : 'disconnected' }) as typeof h); } });
  t.after(() => fake.harness.dispose());
  await fake.started;
  await fake.harness.callRpc('state', { refresh: true });
  const turn = (threadId: string) => fake.harness.callRpc('routeTurn', { threadId, projectId: 'proj_1', provider: 'claude-code', requestedModel: 'pin:host_tru:claude-code:*', cwd: '/srv/p' }) as Promise<{ action: string; hostId?: string; reason?: string; message?: string }>;
  const offline = await turn('thr_a');
  assert.match(JSON.stringify(offline), /не на связи/, 'машина правда не на связи — ход не идёт');
  online = true;
  await new Promise(resolve => setTimeout(resolve, 3_100));
  const back = await turn('thr_b');
  // Дальше выбора ступени тестовый стенд не идёт: у треда нет окружения с рабочей папкой.
  assert.doesNotMatch(JSON.stringify(back), /не на связи/);
  assert.match(JSON.stringify(back), /"machine":"Tru"/);
  const before = lists;
  await turn('thr_b');
  assert.ok(lists - before <= 1, 'все машины хода на связи — лишних запросов списка нет');
});

test('0.6.29: каскад скрывается только на машине вне сохранённого списка', async t => {
  type Resolve = Parameters<BbPluginApi['providers']['experimental_contributeEnv']>[1];
  const make = async (saved: boolean) => {
    let resolve: Resolve | undefined;
    const fake = setup(undefined, { seed: async bb => {
      (bb.providers as { experimental_contributeEnv: unknown }).experimental_contributeEnv = (id: string, fn: Resolve) => { if (id === 'subscriptions-cascade') resolve = fn; };
    } });
    await fake.started;
    t.after(() => fake.harness.dispose());
    if (saved) {
      const state = await fake.harness.callRpc('state', { refresh: true }) as { config: unknown };
      await fake.harness.callRpc('saveConfig', { config: state.config });
    }
    return async (hostId: string, threadId: string | null = null) => (await resolve!({ hostId, threadId, projectId: null } as never)).map(e => e.name);
  };
  const names = await make(true);
  assert.deepEqual(await names('host_other'), ['BB_CASCADE_FOREIGN_MACHINE']);
  assert.deepEqual(await names('host_tru'), []);
  assert.deepEqual(await names('host_mac'), []);
  assert.deepEqual(await names('host_other', 'thr_1'), [], 'в ход треда признак не попадает');
  assert.deepEqual(await (await make(false))('host_other'), [], 'настроек ещё нет — не скрываем');
});

test('0.7.1: доставка навыков подключена в server.ts — RPC запускателя доходят до машины ступени', async t => {
  const hash = 'a'.repeat(64);
  const calls: string[] = [];
  const replies: Record<string, unknown> = {
    syncSkillHas: { present: [hash], cacheRoot: '/c' },
    syncSkillPut: { done: true, bytes: 1 },
    syncSkillAssemble: { rootPath: '/c/roots/r' },
    syncBundleFile: { path: '/c/files/f' },
    syncInstructionHashes: { claude: hash, codex: null, gemini: {} },
  };
  const fake = setup(undefined, {
    seed: async bb => { await bb.storage.kv.set('exec:thread:thr_a', { v: 1 }); },
    hostRpc: call => {
      if (!(call.method in replies)) return undefined;
      calls.push(`${call.hostId}:${call.method}`);
      return replies[call.method];
    },
  });
  t.after(() => fake.harness.dispose());
  await fake.started;
  await fake.harness.callRpc('state', { refresh: true });
  const to = { threadId: 'thr_a', hostId: 'host_mac' };
  assert.deepEqual((await fake.harness.callRpc('stageSkillHas', { ...to, hashes: [hash] }) as { present: string[] }).present, [hash]);
  await fake.harness.callRpc('stageSkillPut', { ...to, hash, uploadId: 'b'.repeat(32), offset: 0, total: 1, data: 'AA==' });
  assert.equal((await fake.harness.callRpc('stageSkillAssemble', { ...to, rootHash: hash, layout: 'flat', entries: [{ name: 's', hash }], meta: [] }) as { rootPath: string }).rootPath, '/c/roots/r');
  assert.equal((await fake.harness.callRpc('stageBundleFile', { ...to, hash, name: 'f.md', data: 'AA==' }) as { path: string }).path, '/c/files/f');
  assert.equal((await fake.harness.callRpc('stageInstructionHashes', to) as { claude: string | null }).claude, hash);
  assert.deepEqual(calls, ['syncSkillHas', 'syncSkillPut', 'syncSkillAssemble', 'syncBundleFile', 'syncInstructionHashes'].map(m => `host_mac:${m}`));
  await assert.rejects(fake.harness.callRpc('stageSkillPut', { threadId: 'thr_unknown', hostId: 'host_mac', hash, uploadId: 'b'.repeat(32), offset: 0, total: 1, data: 'AA==' }), /unavailable/);
});
