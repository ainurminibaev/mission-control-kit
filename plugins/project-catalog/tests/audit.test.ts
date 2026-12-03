import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { audit, fingerprint, parseAuthorizedKeys, parseManual, parseSshConfigHosts, renderAudit, type AuditHost, type KeyFact, type SshFacts } from '../infra-audit';
import { sshFacts } from '../infra-audit-host';
import { runAudit, type AuditDeps } from '../infra-audit-run';
import type { MapTarget } from '../infra-collect';

const blob = () => randomBytes(51).toString('base64');
const key = (comment: string, b = blob()) => ({ line: `ssh-ed25519 ${b} ${comment}`, fp: fingerprint(b)! });
const fact = (fp: string, comment: string, kind: KeyFact['kind'] = 'authorized'): KeyFact =>
  ({ kind, user: 'root', file: kind === 'pub' ? '~root/.ssh/id.pub' : '~root/.ssh/authorized_keys', fp, type: 'ssh-ed25519', comment, restricted: false });
const facts = (keys: KeyFact[], hosts: string[] = []): SshFacts => ({ keys, hosts: hosts.map(name => ({ user: 'root', name })), unreadable: [] });

const laptop = key('me@laptop');
const cascade = key('bb-cascade-ua');
const revoked = key('deploy@old');
const manualText = (extra = '') => `# Машины и доступы

## Машины

| Машина | BB host | ssh-имя |
|---|---|---|
| Сервер | \`host_srv\` | \`srv\` |
| Ноутбук | \`host_lap\` | — |

## Кто куда ходит

| Откуда | Куда | Чем |
|---|---|---|
| Ноутбук | Сервер \`srv\` | \`~/.ssh/id\`, \`${laptop.fp}\` |
| UA | Сервер | \`${cascade.fp}\` |

## Отозвано

| Когда | Что |
|---|---|
| 03.12.2026 | \`deploy@old\`, \`${revoked.fp}\` |
${extra}`;

test('fingerprint matches OpenSSH format and key lines with options parse', () => {
  const b = blob();
  assert.match(fingerprint(b)!, /^SHA256:[A-Za-z0-9+/]{43}$/);
  const rows = parseAuthorizedKeys(`# comment\n\nfrom="1.2.3.4",command="/bin/false x" ssh-ed25519 ${b} tunnel key\nssh-rsa ${b}\ngarbage line\n`, 'root', '~root/.ssh/authorized_keys');
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].comment, rows[0].restricted, rows[1].comment, rows[1].restricted], ['tunnel key', true, '', false]);
  assert.deepEqual(parseSshConfigHosts('Host a b\n  HostName x\nHost *\nhost c !d\n'), ['a', 'b', 'c']);
});

test('manual file: known keys with machines, revoked, skip list, unknown headings tolerated', () => {
  const skip = key('x');
  const manual = parseManual(manualText(`\n## Не ведём в карте\n\n- \`${skip.fp}\`\n- пометки \`*@work-*\`, хост \`client-*\`\n\n## Что-то новое\n\nтекст\n`));
  assert.deepEqual(manual.known.get(laptop.fp)?.sort(), ['host_lap', 'host_srv']);
  assert.deepEqual(manual.known.get(cascade.fp), ['host_srv']);
  assert.ok(manual.revoked.has(revoked.fp) && !manual.known.has(revoked.fp));
  assert.ok(manual.skipFp.has(skip.fp));
  assert.deepEqual(manual.skipPatterns, ['*@work-*', 'client-*']);
  assert.equal(parseManual('совсем другой формат без таблиц').known.size, 0);
  // Prose of the section may quote `*` or commands: not patterns. A bare `*` in a list is not a pattern either.
  const prose = parseManual(`## Не ведём в карте\n\nОтпечаток или шаблон в обратных кавычках (\`*\` — любые символы), \`bb catalog infrastructure audit\`.\n\n- \`*\`\n- \`*@mac-*\` — работа вне BB\n`);
  assert.deepEqual(prose.skipPatterns, ['*@mac-*']);
});

test('audit: new key, gone key, returned revoked key, offline machine', () => {
  const stranger = key('someone@else');
  const manual = parseManual(manualText(`\n## Не ведём в карте\n\n- \`*@work-*\`\n`));
  const hosts: AuditHost[] = [
    { id: 'host_srv', name: 'Сервер', connected: true, error: null, facts: facts([fact(cascade.fp, 'bb-cascade-ua'), fact(stranger.fp, 'someone@else'), fact(revoked.fp, 'deploy@old'), fact(key('a').fp, 'me@work-pc')], ['srv', 'client-x']) },
    { id: 'host_lap', name: 'Ноутбук', connected: true, error: null, facts: facts([]) },
    { id: 'host_win', name: 'Windows', connected: false, error: null, facts: null },
  ];
  const result = audit(hosts, manual, Date.UTC(2026, 11, 3));
  assert.deepEqual(result.counts, { 'revoked-back': 1, 'not-in-map': 2, gone: 1, 'new-schedule': 0, unchecked: 1 });
  const byKind = (kind: string) => result.findings.filter(item => item.kind === kind);
  assert.match(byKind('not-in-map').map(item => item.what).join('\n'), /someone@else[\s\S]*client-x|client-x[\s\S]*someone@else/);
  assert.equal((byKind('gone')[0] as { fp: string }).fp, laptop.fp);
  assert.equal(byKind('unchecked')[0].host, 'Windows');
  const text = renderAudit(result, 'машины-и-доступы.md');
  assert.match(text, /Вернулся отозванный ключ/);
  assert.doesNotMatch(text, /me@work-pc/);
});

test('audit: a key is not «gone» while one of its machines is offline', () => {
  const manual = parseManual(manualText());
  const result = audit([
    { id: 'host_srv', name: 'Сервер', connected: true, error: null, facts: facts([fact(cascade.fp, 'bb-cascade-ua')]) },
    { id: 'host_lap', name: 'Ноутбук', connected: false, error: null, facts: null },
  ], manual, 0);
  assert.equal(result.counts.gone, 0);
  assert.equal(result.counts.unchecked, 1);
  const clean = audit([{ id: 'host_srv', name: 'Сервер', connected: true, error: null, facts: facts([fact(cascade.fp, ''), fact(laptop.fp, '')], ['srv']) }, { id: 'host_lap', name: 'Ноутбук', connected: true, error: null, facts: facts([]) }], manual, 0);
  assert.equal(clean.findings.length, 0);
  assert.match(renderAudit(clean, null), /Расхождений нет\./);
});

test('host side reads only .pub, authorized_keys and config; never private keys', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pc-audit-'));
  mkdirSync(join(home, '.ssh'));
  const pub = key('me@host');
  writeFileSync(join(home, '.ssh', 'id_ed25519'), `ssh-ed25519 ${blob()} PRIVATE-SHOULD-NOT-BE-READ`);
  writeFileSync(join(home, '.ssh', 'id_ed25519.pub'), `${pub.line}\n`);
  writeFileSync(join(home, '.ssh', 'authorized_keys'), `${laptop.line}\n`);
  writeFileSync(join(home, '.ssh', 'config'), 'Host srv\n  HostName 10.0.0.1\nHost *\n');
  const got = await sshFacts([{ user: 'u', home }]);
  assert.deepEqual(got.keys.map(item => [item.kind, item.fp, item.file]), [['pub', pub.fp, '~u/.ssh/id_ed25519.pub'], ['authorized', laptop.fp, '~u/.ssh/authorized_keys']]);
  assert.deepEqual(got.hosts, [{ user: 'u', name: 'srv' }]);
  assert.ok(!JSON.stringify(got).includes('PRIVATE'));
});

function deps(state: { facts: SshFacts; sent: string[]; sig: string | null; connected?: boolean; thread?: string | null }): AuditDeps {
  const target: MapTarget = { hostId: 'host_srv', root: '/map', dir: 'map', manualFile: 'машины-и-доступы.md', autoCommit: true, autoPush: false };
  return {
    now: () => Date.UTC(2026, 11, 3),
    hosts: async () => [{ id: 'host_srv', name: 'Сервер', connected: state.connected !== false }, { id: 'host_lap', name: 'Ноутбук', connected: true }],
    sshFacts: async hostId => hostId === 'host_srv' ? state.facts : facts([fact(laptop.fp, '', 'pub')]),
    mapTarget: async () => target,
    mapRead: async () => ({ exists: true, git: true, manualText: manualText(), current: {} }),
    mapWrite: async (_t, files) => ({ written: files.map(file => file.name), committed: true, error: null }),
    link: async () => 'https://example.test/map/audit.md',
    lastSignature: async () => state.sig,
    saveSignature: async value => { state.sig = value; },
    notifyThread: async () => state.thread === undefined ? 'thr_owner' : state.thread,
    send: async (_thread, text) => { state.sent.push(text); },
    warn: () => undefined,
  };
}

test('notification: only when findings appear or change; silent when clean or repeated', async () => {
  const stranger = key('someone@else');
  const state = { facts: facts([fact(cascade.fp, ''), fact(stranger.fp, 'someone@else')], ['srv']), sent: [] as string[], sig: null as string | null };
  const first = await runAudit(deps(state), { notify: true });
  assert.equal(first.notified, 'sent');
  assert.equal(state.sent.length, 1);
  const lines = state.sent[0].split('\n');
  assert.equal(lines[0], 'Владельцу в Telegram от BB Infrastructure');
  assert.ok(lines.length <= 7);
  assert.match(state.sent[0], /https:\/\/example\.test\/map\/audit\.md/);
  const again = await runAudit(deps(state), { notify: true });
  assert.equal(again.notified, 'unchanged');
  assert.equal(state.sent.length, 1);
  state.facts = facts([fact(cascade.fp, '')], ['srv']);
  const clean = await runAudit(deps(state), { notify: true });
  assert.equal(clean.notified, 'clean');
  assert.equal(clean.result.findings.length, 0);
  assert.equal(state.sent.length, 1);
  state.facts = facts([fact(cascade.fp, ''), fact(revoked.fp, 'deploy@old')], ['srv']);
  const back = await runAudit(deps(state), { notify: true });
  assert.equal(back.notified, 'sent');
  assert.match(state.sent[1], /вернулся отозванный ключ/);
  const quiet = await runAudit(deps({ ...state, sig: null, sent: [] }), { notify: false });
  assert.equal(quiet.notified, 'suppressed');
});

test('offline machine is reported and does not break the run', async () => {
  const state = { facts: facts([]), sent: [] as string[], sig: null as string | null, connected: false };
  const run = await runAudit(deps(state), { notify: true });
  assert.equal(run.result.counts.unchecked, 1);
  assert.equal(run.result.counts.gone, 0);
  assert.equal(run.notified, 'sent');
  assert.equal(run.written.path, 'map/audit.md');
});
