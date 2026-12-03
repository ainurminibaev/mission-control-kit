import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  INFRA_TEMPLATE, accessGaps, excludingSettings, freshness, looksSecret, machinesFromSettings, parseInfra, renderBb, renderProjects, sectionKey,
  type BbInfo, type ProjectInfra,
} from '../infra';
import { build, changedFiles, publish, type InfraDeps, type MapTarget } from '../infra-collect';
import { gitRunner, mapRead, mapWrite, readInfra, safeMapPath } from '../infra-host';

const SAMPLE = `# Инфраструктура: Demo

## Развёрнуто

| Что | Окружение | Где работает | Источник и версия | К чему ходит и чем | Как перенести/восстановить |
|---|---|---|---|---|---|
| api | prod | demo-prod (облако) | github.com/x/demo, main | GitHub — deploy key «prod» | deploy/README.md |
| api | dev | Box | github.com/x/demo, ветка dev | — | docker compose up |

## Servers and environments
нет

## Деплой
Руками: \`./deploy.sh\`, см. [deploy/README.md](deploy/README.md).

## Access
Таблица «Кто ходит на прод» — deploy/README.md.

## Инструменты
См. .mcp.json.

## Мониторинг
нет

## Обновлено
03.12.2026
`;

test('headings: Russian and English synonyms, unknown headings are listed, date in either form', () => {
  const parsed = parseInfra(SAMPLE);
  assert.equal(parsed.sections.servers, 'нет');
  assert.match(parsed.sections.deploy!, /deploy\.sh/);
  assert.match(parsed.sections.access!, /Кто ходит на прод/);
  assert.deepEqual(parsed.unknown, ['Мониторинг']);
  assert.equal(parsed.updated, '2026-12-03');
  assert.equal(parsed.deployed.length, 2);
  assert.deepEqual(parsed.deployed[0], { what: 'api', env: 'prod', where: 'demo-prod (облако)', source: 'github.com/x/demo, main', uses: 'GitHub — deploy key «prod»', restore: 'deploy/README.md' });
  assert.equal(sectionKey('Серверы и окружения / Servers and environments'), 'servers');
  assert.equal(sectionKey('Deployed'), 'deployed');
  assert.equal(sectionKey('Что-то своё'), null);
  assert.equal(parseInfra('Обновлено: 2026-01-05\n## Деплой\nнет').updated, '2026-01-05');
});

test('the template parses into every standard section', () => {
  const parsed = parseInfra(INFRA_TEMPLATE);
  assert.deepEqual(Object.keys(parsed.sections).sort(), ['access', 'deploy', 'deployed', 'memory', 'schedules', 'servers', 'tools', 'updated']);
  assert.equal(parsed.unknown.length, 0);
  assert.equal(readFileSync(new URL('../templates/INFRASTRUCTURE.md', import.meta.url), 'utf8'), INFRA_TEMPLATE);
});

test('secret-like lines are dropped and flag the project; names, places and fingerprints are kept', () => {
  assert.equal(looksSecret('Токен бота — в /root/.secrets/bot.env (TELEGRAM_TOKEN)'), false);
  assert.equal(looksSecret('| Box | `/root/.ssh/demo_prod` | `SHA256:Zx9fQm2LkP7wR4tN8vB3cH6jD1sG5aY0eU2iO7pK4qW` |'), false);
  assert.equal(looksSecret('commit 6d59c12f1b0a8c3e9d4b5a6f7e8d9c0b1a2f3e4d'), false);
  assert.equal(looksSecret('password: Hunter2Hunter2'), true);
  assert.equal(looksSecret(`ключ ${'gh' + 'p_'}abcdefghijklmnopqrstuvwxyz0123456789`), true);
  assert.equal(looksSecret(`https://deploy:${'s3cret'}Pass@git.example.com/repo.git`), true);
  assert.equal(looksSecret(`-----BEGIN OPENSSH ${'PRIVATE'} KEY-----`), true);
  assert.equal(looksSecret('Q2hlY2tUaGlzVmVyeUxvbmdSYW5kb21LZXk5ODc2NTQzMjE'), true);
  const parsed = parseInfra(`## Доступы\nAPI_KEY=${'sk-' + 'ant-'}abcdefghijklmnopqrstuvwx\nКлюч — в .env\n`);
  assert.equal(parsed.secret, true);
  assert.doesNotMatch(parsed.sections.access!, /sk-ant/);
  assert.match(parsed.sections.access!, /Ключ — в \.env/);
});

const item = (over: Partial<ProjectInfra>): ProjectInfra => ({ id: 'p', name: 'P', remote: null, host: 'Box', path: '/p', state: 'ok', error: null, parsed: null, fileTime: null, deployChangedAt: null, code: true, ...over });
const NOW = Date.parse('2026-12-03T12:00:00Z');

test('freshness: older than 90 days or older than the last deploy change', () => {
  assert.equal(freshness(item({ parsed: parseInfra('## Обновлено\n2026-11-30') }), NOW), 'fresh');
  assert.equal(freshness(item({ parsed: parseInfra('## Обновлено\n2026-08-01') }), NOW), 'stale-age');
  assert.equal(freshness(item({ parsed: parseInfra('## Обновлено\n2026-11-30'), fileTime: Date.parse('2026-11-30T10:00:00Z'), deployChangedAt: Date.parse('2026-12-02T10:00:00Z') }), NOW), 'stale-deploy');
  assert.equal(freshness(item({ parsed: parseInfra('## Деплой\nнет') }), NOW), 'no-date');
});

test('projects.md: summary table with prod/dev/source/status, sections only for described projects', () => {
  const text = renderProjects([
    item({ id: 'a', name: 'Demo', parsed: parseInfra(SAMPLE) }),
    item({ id: 'b', name: 'Без описания', state: 'missing' }),
    item({ id: 'c', name: 'На Маке', state: 'offline', host: 'Mac' }),
    item({ id: 'd', name: 'Секрет', parsed: parseInfra('## Доступы\npassword=abc12345xyz\n## Обновлено\n2026-12-01') }),
  ], NOW);
  assert.match(text, /\| Demo \| demo-prod \(облако\) \| Box \| github\.com\/x\/demo, main; github\.com\/x\/demo, ветка dev \| есть \(2026-12-03\) \|/);
  assert.match(text, /\| Без описания \| — \| — \| — \| нет \|/);
  assert.match(text, /\| На Маке \| .*не прочитано: машина не на связи \|/);
  assert.match(text, /возможный секрет в описании/);
  assert.doesNotMatch(text, /abc12345xyz/);
  assert.match(text, /## Demo/);
  assert.doesNotMatch(text, /## Без описания/);
  assert.match(text, /Другие разделы файла: Мониторинг/);
});

test('machines from plugin settings: host ids anywhere, names under host-like keys, secret settings never read', () => {
  const hosts = [{ id: 'host_abc', name: 'Mac' }, { id: 'host_def', name: 'UA' }, { id: 'host_ghi', name: 'Box' }];
  const secret = new Set(['token']);
  assert.deepEqual(machinesFromSettings({ workerHosts: 'Mac, UA', other: 'Box', token: 'host_ghi' }, secret, hosts), ['Mac', 'UA']);
  assert.deepEqual(machinesFromSettings({ accountGroups: JSON.stringify([{ hostId: 'host_ghi', accounts: ['a'] }]) }, secret, hosts), ['Box']);
  assert.deepEqual(machinesFromSettings({ macHostId: 'host_abc', title: 'UA' }, secret, hosts), ['Mac']);
});

test('bb.md lists plugins with where they run and flags access missing from the manual file', () => {
  const info: BbInfo = {
    hosts: [{ id: 'h1', name: 'Mac', connected: false, relay: null, manual: true, agents: null }, { id: 'h2', name: 'UA', connected: true, relay: 'bb connect', manual: true, agents: ['codex', 'claude-code'] }, { id: 'h3', name: 'Srv', connected: true, relay: null, manual: false, agents: ['codex'] }],
    plugins: [
      { id: 'local-transcribe', name: 'Local Transcribe', version: '1.0.0', enabled: true, provenance: 'direct', source: 'git · https://github.com/x/y.git · ^1.0.0', machines: ['Mac'], secretSettings: ['apiKey'] },
      { id: 'cascade', name: 'Cascade', version: '0.4.0', enabled: true, provenance: 'direct', source: 'git · https://github.com/x/z.git · ^0.4.0 · tracks compatible', raw: 'git:https://github.com/x/z.git@semver:cascade/:^0.4.0', machines: ['UA'], secretSettings: [] },
      { id: 'browser-automation', name: 'Browser Automation', version: '0.1.1', enabled: true, provenance: 'catalog', source: 'builtin · browser-automation', raw: 'builtin:browser-automation', machines: [], secretSettings: [] },
      { id: 'tool-catalog', name: 'Tool Catalog', version: '0.4.0', enabled: true, provenance: 'direct', source: 'path · /srv/x', machines: [], secretSettings: [] },
      { id: 'telegram', name: 'Telegram', version: '1', enabled: true, provenance: 'direct', source: 'git · x', machines: ['Srv'], secretSettings: [] },
      { id: 'automations', name: 'Automations', version: null, enabled: true, provenance: 'builtin', source: 'builtin · automations', machines: [], secretSettings: [] },
      { id: 'off', name: 'Off', version: null, enabled: false, provenance: 'catalog', source: 'catalog', machines: ['Mac'], secretSettings: [] },
    ],
    catalog: null, manualFile: 'машины-и-доступы.md', manualText: 'Box → UA: каскад (cascade) синхронизирует файлы', bundleMap: null,
  };
  const text = renderBb(info);
  assert.match(text, /\| Local Transcribe \(local-transcribe\) \| prod \| сервер BB, Mac \| git · https:\/\/github\.com\/x\/y\.git · \^1\.0\.0 · v1\.0\.0 \| секретные настройки: apiKey/);
  assert.match(text, /\| Tool Catalog \(tool-catalog\) \| dev \(из папки\) \|/);
  assert.match(text, /Встроенные без своих машин и секретов: automations, browser-automation\./);
  assert.match(text, /\| Cascade \(cascade\) \| prod \| сервер BB, UA \| git · https:\/\/github\.com\/x\/z\.git · \^0\.4\.0 · v0\.4\.0 \| — \| `bb plugin install 'git:https:\/\/github\.com\/x\/z\.git@semver:cascade\/:\^0\.4\.0'` \|/);
  assert.match(text, /\| UA \| да \| через bb connect \| codex, claude-code \| cascade \|/);
  assert.doesNotMatch(text, /Каталог инструментов/);
  assert.deepEqual(accessGaps(info).map(plugin => plugin.id), ['local-transcribe']); // cascade is in the manual file, the server is not «another machine»
  assert.match(text, /\| Srv \| да \| сервер BB \| codex \| telegram \|/);
  assert.match(text, /\| Telegram \(telegram\) \| prod \| сервер BB \|/);
  assert.match(text, /\[машины-и-доступы\.md\]\(<\.\.\/машины-и-доступы\.md>\)/);
  assert.match(text, /- Local Transcribe \(local-transcribe\): сервер BB → Mac/);
});

test('host side: missing file, file with git dates, and code detection', async () => {
  const root = mkdtempSync(join(tmpdir(), 'infra-'));
  const git = gitRunner();
  const none = await readInfra({ id: 'x', path: join(root, 'nope') }, git);
  assert.deepEqual([none.folder, none.exists, none.text], [false, false, null]);
  const project = join(root, 'proj');
  mkdirSync(join(project, 'app', 'deploy'), { recursive: true });
  const empty = await readInfra({ id: 'x', path: project }, git);
  assert.deepEqual([empty.folder, empty.exists, empty.code], [true, false, true]);
  writeFileSync(join(project, 'INFRASTRUCTURE.md'), SAMPLE);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q', project]);
  execFileSync('git', ['-C', project, 'add', '-A'], { env });
  execFileSync('git', ['-C', project, 'commit', '-qm', 'init'], { env });
  const found = await readInfra({ id: 'x', path: project }, git);
  assert.equal(found.exists, true);
  assert.equal(found.text, SAMPLE);
  assert.ok(found.fileTime && found.fileTime > 0);
  const docs = join(root, 'docs-only');
  mkdirSync(docs);
  writeFileSync(join(docs, 'notes.md'), 'x');
  assert.equal((await readInfra({ id: 'y', path: docs }, git)).code, false);
});

test('map writing: only changed files, commit only the map files, refuses paths outside the project', async () => {
  const root = mkdtempSync(join(tmpdir(), 'map-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.name', 't']);
  execFileSync('git', ['-C', root, 'config', 'user.email', 't@t']);
  writeFileSync(join(root, 'машины-и-доступы.md'), 'ручной файл');
  writeFileSync(join(root, 'other.md'), 'чужая правка');
  const git = gitRunner();
  const first = await mapWrite({ root, dir: 'map', files: [{ name: 'bb.md', content: 'A' }, { name: 'projects.md', content: 'B' }], commit: true, message: 'm1' }, git);
  assert.deepEqual(first, { written: ['map/bb.md', 'map/projects.md'], committed: true, pushed: false, error: null });
  const second = await mapWrite({ root, dir: 'map', files: [{ name: 'bb.md', content: 'A' }, { name: 'projects.md', content: 'C' }], commit: true, message: 'm2' }, git);
  assert.deepEqual(second.written, ['map/projects.md']);
  const status = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.match(status, /\?\? other\.md/); // someone else's file is not committed
  assert.equal(execFileSync('git', ['-C', root, 'log', '--format=%s'], { encoding: 'utf8' }).trim(), 'm2\nm1');
  const read = await mapRead({ root, dir: 'map', files: ['bb.md', 'README.md'], manualFile: 'машины-и-доступы.md' }, git);
  assert.deepEqual(read, { exists: true, git: true, manualText: 'ручной файл', current: { 'bb.md': 'A', 'README.md': null } });
  assert.throws(() => safeMapPath(root, '../x', 'a.md'));
  assert.throws(() => safeMapPath(root, 'map', '../a.md'));
  assert.throws(() => safeMapPath(root, 'map', 'a.sh'));
});

test('changedFiles: README time alone does not cause a write', () => {
  const next = { 'README.md': 'R2', 'bb.md': 'B', 'projects.md': 'P' };
  assert.deepEqual(changedFiles({ 'README.md': 'R1', 'bb.md': 'B', 'projects.md': 'P' }, next), []);
  assert.equal(changedFiles({ 'README.md': 'R1', 'bb.md': 'B', 'projects.md': 'old' }, next).length, 3);
  assert.equal(changedFiles({ 'README.md': null, 'bb.md': 'B', 'projects.md': 'P' }, next).length, 3);
});

function fakeDeps(over: Partial<InfraDeps> = {}): InfraDeps & { writes: number } {
  const store: Record<string, string | null> = {};
  const target: MapTarget = { hostId: 'h1', root: '/map', dir: 'map', manualFile: 'машины-и-доступы.md', autoCommit: false };
  const deps = {
    writes: 0,
    now: () => NOW,
    projects: async () => [
      { id: 'a', name: 'Demo', remote: `https://user:${'tok'}@github.com/x/demo.git`, sources: [{ hostId: 'h1', path: '/srv/demo', isDefault: true }] },
      { id: 'b', name: 'On Mac', remote: null, sources: [{ hostId: 'h2', path: '/mnt/mac/b', isDefault: true }] },
      { id: 'c', name: 'Empty', remote: null, sources: [] },
      { id: 'd', name: 'Undescribed', remote: null, sources: [{ hostId: 'h1', path: '/srv/d', isDefault: true }] },
      { id: 'e', name: 'Fallback', remote: null, sources: [{ hostId: 'h2', path: '/mnt/mac/e', isDefault: true }, { hostId: 'h1', path: '/srv/e', isDefault: false }] },
    ],
    hosts: async () => [{ id: 'h1', name: 'Box', connected: true, relay: null, manual: false }, { id: 'h2', name: 'Mac', connected: false, relay: null, manual: true }],
    readInfra: async (_hostId: string, targets: { id: string; path: string }[]) => targets.map(t => ({ id: t.id, folder: true, exists: t.id === 'a', text: t.id === 'a' ? SAMPLE : null, fileTime: null, deployChangedAt: null, code: true, error: null })),
    agents: async () => ['codex'],
    plugins: async () => [{ id: 'cascade', name: 'Cascade', version: '1', enabled: true, provenance: 'direct', source: 'git · x', hasSettings: true }],
    pluginSettings: async () => ({ schema: { token: { secret: true }, hosts: {} }, values: { hosts: 'h2', token: { set: true } } }),
    catalog: async () => { throw new Error('no catalog'); },
    bundleMap: async () => null,
    mapTarget: async () => target,
    mapRead: async (_t: MapTarget, files: string[]) => ({ exists: true, git: true, manualText: 'нет ничего', current: Object.fromEntries(files.map(f => [f, store[f] ?? null])) }),
    mapWrite: async (_t: MapTarget, files: { name: string; content: string }[]) => { deps.writes++; for (const f of files) store[f.name] = f.content; return { written: files.map(f => f.name), committed: false, error: null }; },
    warn: () => undefined,
    ...over,
  };
  return deps;
}

test('one pass: offline machine, missing file, no folder; second identical pass writes nothing', async () => {
  const deps = fakeDeps();
  const first = await build(deps);
  const states = Object.fromEntries(first.projects.map(p => [p.id, p.state]));
  assert.deepEqual(states, { a: 'ok', b: 'offline', c: 'no-folder', d: 'missing', e: 'missing' });
  const fallback = first.projects.find(p => p.id === 'e')!;
  assert.deepEqual([fallback.host, fallback.path], ['Box', '/srv/e']);
  assert.match(fallback.note!, /основная копия \(Mac\) не на связи/);
  assert.equal(first.projects.find(p => p.id === 'a')!.remote, 'https://github.com/x/demo');
  assert.equal(first.bb.catalog, null);
  assert.deepEqual(first.bb.plugins[0]!.machines, ['Mac']);
  assert.deepEqual(first.bb.plugins[0]!.secretSettings, ['token']);
  assert.doesNotMatch(first.files['bb.md']!, /Каталог инструментов/);
  assert.match(first.files['bb.md']!, /Cascade \(cascade\): сервер BB → Mac/);
  assert.equal((await publish(deps, first)).written.length, 3);
  const second = await build({ ...deps, now: () => NOW + 3_600_000 });
  const again = await publish(deps, second);
  assert.deepEqual([again.written.length, again.skipped], [0, 'без изменений']);
  assert.equal(deps.writes, 1);
});

test('a machine that does not answer marks its projects unread, the rest still build', async () => {
  const deps = fakeDeps({ readInfra: async () => { throw new Error('timeout'); } });
  const result = await build(deps);
  assert.equal(result.projects.find(p => p.id === 'a')!.state, 'error');
  assert.match(result.files['projects.md']!, /не прочитано: машина не ответила/);
});

test('settings that list machines to leave alone do not count as machines the plugin works on', () => {
  const schema = {
    machines: { label: 'Не предупреждать, что эти машины офлайн' },
    quietHosts: { label: 'Hosts' },
    workerHosts: { label: 'Машины-исполнители' },
  };
  assert.deepEqual(excludingSettings(schema).sort(), ['machines', 'quietHosts']);
  const hosts = [{ id: 'host_w', name: 'Win' }, { id: 'host_m', name: 'Mac' }];
  const skip = new Set(excludingSettings(schema));
  assert.deepEqual(machinesFromSettings({ machines: 'Win', quietHosts: 'host_w', workerHosts: 'Mac' }, skip, hosts), ['Mac']);
});

test('push: only after a commit, to the upstream; a failed push keeps the commit and says so', async () => {
  const base = mkdtempSync(join(tmpdir(), 'push-'));
  const remote = join(base, 'remote.git');
  const root = join(base, 'map');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t']]) execFileSync('git', ['-C', root, 'config', k!, v!]);
  writeFileSync(join(root, 'x.md'), 'x');
  execFileSync('git', ['-C', root, 'add', 'x.md']);
  execFileSync('git', ['-C', root, 'commit', '-qm', 'init']);
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remote]);
  execFileSync('git', ['-C', root, 'push', '-q', '-u', 'origin', 'main']);
  const git = gitRunner();
  const done = await mapWrite({ root, dir: 'map', files: [{ name: 'bb.md', content: 'A' }], commit: true, push: true, message: 'm' }, git);
  assert.deepEqual(done, { written: ['map/bb.md'], committed: true, pushed: true, error: null });
  assert.equal(execFileSync('git', ['--git-dir', remote, 'log', '-1', '--format=%s', 'main'], { encoding: 'utf8' }).trim(), 'm');
  execFileSync('git', ['-C', root, 'remote', 'set-url', 'origin', join(base, 'missing.git')]);
  const failed = await mapWrite({ root, dir: 'map', files: [{ name: 'bb.md', content: 'B' }], commit: true, push: true, message: 'm2' }, git);
  assert.equal(failed.committed, true);
  assert.equal(failed.pushed, false);
  assert.match(failed.error!, /git push не прошёл/);
  const noPush = await mapWrite({ root, dir: 'map', files: [{ name: 'bb.md', content: 'C' }], commit: true, message: 'm3' }, git);
  assert.equal(noPush.pushed, false);
});
