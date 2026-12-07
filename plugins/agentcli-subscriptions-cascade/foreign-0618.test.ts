// 0.6.18: каскад у людей без нашей инфраструктуры — фиксер без проекта bb-config (ишью автору
// плагина) и каскад по умолчанию из своих машин и CLI.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FailureWatch, emptyFixerState, type FailureEvent, type FixerPorts, type FixerState, type IssuePorts } from './failures.ts';
import { fileIssue, issueDraft, issueNewUrl, repoFromSource, scrubForIssue, type CommandRunner } from './failures-issue.ts';
import { genericSeed, ownerSeed, seedConfig, type SeedAccount, type SeedHost } from './config.ts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 10, 0, 0);
const REPO = { owner: 'someone', repo: 'bb-config' };

const ev = (at: number, over: Partial<FailureEvent> = {}): FailureEvent => ({
  kind: 'refusal',
  text: `Ход не запущен: синхронизация HomeBox не прошла: flush thr_abc${at % 7} → host_q1w2e3 за ${at % 50} с (/home/alice/work/a.txt), ssh alice@nas.home.lan 192.168.1.${at % 9}`,
  hostId: 'host_q1w2e3', threadId: `thr_t${at % 3}`, at, ...over,
});

function issuePorts(options: { project?: boolean; filed?: 'gh' | 'link' | null } = {}) {
  const filed: { title: string; body: string; threadId: string | null }[] = [];
  const spawned: string[] = [];
  let stored: FixerState | null = null;
  const issue: IssuePorts = {
    hasProject: async () => options.project === true,
    names: async () => ['HomeBox'],
    os: () => 'linux x64',
    file: async ({ draft, threadId }) => {
      filed.push({ ...draft, threadId });
      if (options.filed === null) return null;
      return options.filed === 'link' ? { via: 'link', url: issueNewUrl(REPO, draft) } : { via: 'gh', url: `https://github.com/someone/bb-config/issues/${filed.length}` };
    },
  };
  const ports: FixerPorts = {
    enabled: async () => true,
    load: async () => stored,
    save: async state => { stored = JSON.parse(JSON.stringify(state)); },
    spawn: async ({ title }) => { spawned.push(title); return `thr_fixer${spawned.length}`; },
    log: () => undefined,
    version: async () => '0.6.18',
    issue,
  };
  return { ports, filed, spawned, stored: () => stored as FixerState | null };
}

// ---- Фиксер без проекта ----

test('источник установки → репозиторий плагина (адрес не зашит)', () => {
  assert.deepEqual(repoFromSource('git:https://github.com/someone/bb-config.git@semver:agentcli-subscriptions-cascade/:>=0.5.0 <1.0.0'), REPO);
  assert.deepEqual(repoFromSource('git:git@github.com:someone/bb-config.git'), REPO);
  assert.deepEqual(repoFromSource('github:someone/bb-config'), REPO);
  assert.equal(repoFromSource('local:/opt/plugins/cascade'), null);
  assert.equal(repoFromSource(undefined), null);
});

test('очистка для ишью не пропускает пути, thr_/host_-ID, адреса, почту, имена машин и секреты', () => {
  const raw = [
    'flush thr_9k2mfake и proj_x7fake на host_q8fake (машина HomeBox) не прошёл:',
    '/root/.bb-machines/example.getbb.app/plugins/x, ~/work, /srv, C:\\Users\\alice\\bb,',
    'ssh alice@nas.home.lan 10.0.0.12 fe80::1ff:fe23:4567:890a https://example.org/a?token=x',
    'mail bob.k@mail.example token=sk-ant-abcdefghijklmnop Bearer abcdefghijklmnopqrstuv ws_abc123 server-register.ts',
  ].join(' ');
  const out = scrubForIssue(raw, ['HomeBox']);
  for (const leak of [/thr_/u, /host_/u, /proj_/u, /ws_/u, /homebox/iu, /alice/iu, /bob/u, /mail\.example/u, /getbb/u, /someone/iu, /bb-machines/u,
    /\/root|\/srv|~\//u, /users/iu, /home\.lan/u, /\d/u, /fe80/u, /example\.org/u, /sk-ant/u, /abcdefghijklmnop/u]) {
    assert.doesNotMatch(out, leak, `утечка ${leak} в «${out}»`);
  }
  assert.match(out, /server-register\.ts/u, 'имя файла кода остаётся');
  assert.match(out, /<machine>/u);
});

test('черновик ишью: вид, обезличенный текст, версия, ОС — без выдержки журнала и ID', () => {
  const entry = { kind: 'refusal' as const, norm: 'flush <id> не прошёл: homebox', hits: [1, 2] };
  const d = issueDraft(entry, { version: '0.6.18', os: 'linux x64', reason: 'repeat', names: ['HomeBox'] });
  assert.match(d.title, /^Каскад 0\.6\.18: отказ хода/u);
  assert.match(d.body, /Версия плагина: 0\.6\.18/u);
  assert.match(d.body, /ОС сервера BB: linux x64/u);
  assert.doesNotMatch(d.body + d.title, /homebox/iu);
  const url = issueNewUrl(REPO, d);
  assert.ok(url.startsWith('https://github.com/someone/bb-config/issues/new?title='));
  assert.equal(new URL(url).searchParams.get('body'), d.body);
});

test('fileIssue: gh с входом — gh issue create; без gh или без входа — ссылка', async () => {
  const d = { title: 'T', body: 'B' };
  const calls: string[][] = [];
  const ok: CommandRunner = async (file, args) => {
    calls.push([file, ...args]);
    return args[0] === 'auth' ? { code: 0, stdout: '' } : { code: 0, stdout: 'https://github.com/someone/bb-config/issues/42\n' };
  };
  assert.deepEqual(await fileIssue(REPO, d, ok), { via: 'gh', url: 'https://github.com/someone/bb-config/issues/42' });
  assert.deepEqual(calls[1].slice(0, 5), ['gh', 'issue', 'create', '--repo', 'someone/bb-config']);
  const missing: CommandRunner = async () => { throw Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' }); };
  const noGh = await fileIssue(REPO, d, missing);
  assert.equal(noGh.via, 'link');
  assert.ok(noGh.url.startsWith('https://github.com/someone/bb-config/issues/new?'));
  const noAuth: CommandRunner = async () => ({ code: 1, stdout: '' });
  assert.equal((await fileIssue(REPO, d, noAuth)).via, 'link');
  const createFails: CommandRunner = async (_f, args) => ({ code: args[0] === 'auth' ? 0 : 1, stdout: '' });
  assert.equal((await fileIssue(REPO, d, createFails)).via, 'link');
});

test('фиксер без проекта bb-config: ишью вместо треда; повтор той же сигнатуры — без нового ишью', async () => {
  const f = issuePorts({ filed: 'gh' });
  const watch = new FailureWatch(f.ports);
  await watch.report(ev(T0));
  assert.equal((await watch.report(ev(T0 + H)))?.action, 'spawn');
  assert.equal(f.spawned.length, 0, 'тред-фиксер не запускается');
  assert.equal(f.filed.length, 1);
  assert.doesNotMatch(f.filed[0].title + f.filed[0].body, /thr_|host_|alice|homebox|nas\.home|\/home|192\.168/iu);
  assert.equal(f.filed[0].threadId, `thr_t${(T0 + H) % 3}`);
  const state = f.stored()!;
  assert.match(Object.values(state.signatures)[0].fixerThreadId ?? '', /^issue:https:\/\/github\.com\//u);
  assert.equal(Object.keys(state.reported ?? {}).length, 1);
  // После запрета повтора (сутки) та же поломка — уже сообщено, второго ишью нет.
  await watch.report(ev(T0 + 30 * H));
  await watch.report(ev(T0 + 31 * H));
  // Новый экземпляр (перезагрузка) помнит сообщённое.
  const again = new FailureWatch(f.ports);
  await again.report(ev(T0 + 60 * H));
  await again.report(ev(T0 + 61 * H));
  assert.equal(f.filed.length, 1);
  // Та же поломка на другой машине и с другими путями — тоже не новое ишью.
  await again.report(ev(T0 + 62 * H, { hostId: 'host_zz9' }));
  await again.report(ev(T0 + 63 * H, { hostId: 'host_zz9' }));
  assert.equal(f.filed.length, 1);
});

test('фиксер без проекта: без gh — ссылка (порт кладёт её в ленту); репозиторий не определён — один раз в журнал', async () => {
  const link = issuePorts({ filed: 'link' });
  const w = new FailureWatch(link.ports);
  await w.report(ev(T0)); await w.report(ev(T0 + H));
  assert.equal(link.filed.length, 1);
  assert.match(Object.values(link.stored()!.reported ?? {})[0].url ?? '', /\/issues\/new\?title=/u);
  const none = issuePorts({ filed: null });
  const w2 = new FailureWatch(none.ports);
  for (const t of [T0, T0 + H, T0 + 30 * H, T0 + 31 * H]) await w2.report(ev(t));
  assert.equal(none.filed.length, 1, 'не пытается снова');
  assert.equal(Object.values(none.stored()!.reported ?? {})[0].via, 'none');
});

test('фиксер: проект bb-config есть — прежний тред-фиксер; failureFixer выключен — ни ишью, ни треда', async () => {
  const own = issuePorts({ project: true });
  const w = new FailureWatch(own.ports);
  await w.report(ev(T0)); await w.report(ev(T0 + H));
  assert.equal(own.spawned.length, 1);
  assert.equal(own.filed.length, 0);
  const off = issuePorts();
  off.ports.enabled = async () => false;
  const w2 = new FailureWatch(off.ports);
  for (const t of [T0, T0 + H, T0 + 2 * H]) await w2.report(ev(t, { blocking: true }));
  assert.equal(off.filed.length + off.spawned.length, 0);
  assert.equal(off.stored(), null);
});

test('старое состояние фиксера (0.6.17, без reported) читается', async () => {
  const f = issuePorts({ filed: 'gh' });
  await f.ports.save({ ...emptyFixerState() });
  const w = new FailureWatch(f.ports);
  await w.report(ev(T0)); await w.report(ev(T0 + H));
  assert.equal(f.filed.length, 1);
});

// ---- Каскад по умолчанию ----

const OWNER: SeedHost[] = [{ id: 'h1', name: 'Tru', platform: 'linux' }, { id: 'h2', name: 'MacBook', platform: 'macos' }, { id: 'h3', name: 'UA', platform: 'linux' }];
const strip = (c: ReturnType<typeof seedConfig>) => ({ machines: c.machines, steps: c.steps.map(s => [s.id, s.label, s.confirm, s.authority, s.quotaSource]) });

test('каскад по умолчанию у владельца (Tru/UA/Mac) — прежний, обнаружение аккаунтов его не меняет', () => {
  const accounts: SeedAccount[] = [{ hostId: 'h1', providerId: 'codex', installed: true, loggedIn: true }, { hostId: 'h2', providerId: 'claude-code', installed: false, loggedIn: false }];
  for (const hosts of [OWNER, OWNER.slice(0, 1), [OWNER[0], OWNER[1]], [OWNER[2]], [OWNER[1], OWNER[2]]]) {
    assert.deepEqual(strip(seedConfig(hosts)), strip(ownerSeed(hosts)));
    assert.deepEqual(strip(seedConfig(hosts, accounts)), strip(ownerSeed(hosts)));
  }
  assert.deepEqual(seedConfig(OWNER).steps.map(s => `${s.hostId}:${s.providerId}:${s.label}`), ['h1:claude-code:Max 20', 'h2:claude-code:vclaude', 'h3:claude-code:Pro', 'h2:codex:Codex', 'h3:codex:Codex']);
  assert.equal(seedConfig([]).steps.length, 0);
});

test('каскад по умолчанию у «чужого» набора: свои машины и CLI со входом, Claude → Codex с подтверждением', () => {
  const hosts: SeedHost[] = [{ id: 'x1', name: 'MacBook Pro', platform: 'macos' }, { id: 'x2', name: 'homeserver', platform: 'linux' }, { id: 'x3', name: 'Gaming PC', platform: 'windows' }];
  const accounts: SeedAccount[] = [
    { hostId: 'x1', providerId: 'claude-code', installed: true, loggedIn: true },
    { hostId: 'x1', providerId: 'codex', installed: true, loggedIn: true },
    { hostId: 'x2', providerId: 'claude-code', installed: true, loggedIn: true },
    { hostId: 'x2', providerId: 'codex', installed: true, loggedIn: false },
    { hostId: 'x3', providerId: 'claude-code', installed: false, loggedIn: false },
    { hostId: 'x3', providerId: 'gemini', installed: true, loggedIn: true },
  ];
  const c = seedConfig(hosts, accounts);
  assert.deepEqual(c.steps.map(s => `${s.hostId}:${s.providerId}:${s.confirm}`), ['x2:claude-code:false', 'x1:claude-code:false', 'x1:codex:true']);
  assert.ok(c.steps.every(s => s.authority !== 'gateway' && s.quotaSource !== 'vclaude'), 'без шлюза vclaude владельца');
  assert.deepEqual(c.machines.map(m => [m.hostId, m.label, m.anchor]), [['x2', 'homeserver', true], ['x1', 'MacBook Pro', false]]);
  assert.ok(c.profiles.length > 0 && c.models.length > 0);
});

test('каскад по умолчанию у «чужого» набора до обнаружения и без входа — всё равно непустой', () => {
  const hosts: SeedHost[] = [{ id: 'y1', name: 'laptop', platform: 'macos' }, { id: 'y2', name: 'win', platform: 'windows' }];
  const before = seedConfig(hosts);
  assert.deepEqual(before.steps.map(s => `${s.hostId}:${s.providerId}`), ['y1:claude-code', 'y2:claude-code']);
  assert.equal(before.machines.filter(m => m.anchor).length, 1);
  const installedOnly = genericSeed(hosts, [{ hostId: 'y2', providerId: 'codex', installed: true, loggedIn: false }]);
  assert.deepEqual(installedOnly.steps.map(s => `${s.hostId}:${s.providerId}`), ['y2:codex']);
  assert.equal(installedOnly.machines[0].hostId, 'y2');
  assert.equal(installedOnly.machines[0].anchor, true);
});
