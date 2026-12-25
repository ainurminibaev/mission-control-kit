import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GRACE_MS, REMIND_MS, alertText, describe, dueAlerts, explain, quietList, type StoredHost } from './report.ts';
import { shouldRun } from './logic.ts';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const result = (extra: object = {}) => ({ platform: 'linux', state: 'ok', message: '', pinned: '2.2.24', offered: '2.2.24', nodeVersion: 'v24.22.3', failedVersion: null, versionBefore: '2.2.24', versionAfter: '2.2.24', clis: ['codex'], actions: [], agents: [], ...extra }) as StoredHost['result'];
const host = (extra: Partial<StoredHost> = {}): StoredHost => ({ hostName: 'A', lastRunAt: NOW - HOUR, ok: true, result: result(), error: null, ...extra });
const at = (s: StoredHost | undefined, connected = true, now = NOW) => describe('h', s, { name: 'A', connected }, '2.2.24', now);

test('исправная машина — без замечаний; не проверенная и отключённая со старой версией — не проблема', () => {
  assert.deepEqual([at(host()).state, at(host()).problems], ['ok', []]);
  assert.equal(at(undefined).state, 'unknown');
  const away = at(host({ ok: false, error: 'Host is not connected', result: result({ versionAfter: '2.2.20' }) }), false);
  assert.deepEqual([away.problems, away.version], [[], '2.2.20']);
});

test('ошибка установки: после двух часов повторов, причина простыми словами, и у отключённой машины', () => {
  const failed = (since?: number) => host({ ok: false, failingSince: since, result: result({ state: 'error', versionAfter: null, message: 'npm install не удался: npm error nospc ENOSPC: no space left on device' }) });
  assert.deepEqual(at(failed(NOW - HOUR)).problems, []);
  assert.equal(at(failed(NOW - GRACE_MS), false).problems[0]!.text, 'не обновляется: на диске закончилось место');
  assert.equal(at({ ...failed(), lastRunAt: NOW - 9 * HOUR }).problems.length, 1, 'запись версии 0.4.4 без отметки начала');
  assert.equal(explain('node не найден в PATH: context-mode нужен Node.js'), 'не найден Node.js');
});

test('старый Node держит старую версию; ждущие хуки — сразу', () => {
  assert.equal(at(host({ result: result({ versionAfter: '2.1.0' }) })).problems[0]!.kind, 'outdated');
  assert.equal(at(host({ result: result({ versionAfter: '2.1.0', offered: '2.2.23' }) })).problems.length, 0, 'новая версия только вышла и ещё не раскатана');
  assert.equal(at(host({ result: result({ codexHooks: { status: 'waiting', waiting: ['stop'], detail: null } }) })).problems[0]!.kind, 'hooks');
  assert.equal(at(host({ result: result({ codexHooks: { status: 'unknown', waiting: [], detail: 'x' } }) })).problems.length, 0);
});

test('одно сообщение на проблему, напоминание через неделю, решённая забывается', () => {
  const m = at(host({ result: result({ codexHooks: { status: 'waiting', waiting: ['stop'], detail: null } }) }));
  const first = dueAlerts([m], {}, NOW);
  assert.equal(first.due.length, 1);
  assert.deepEqual(first.keep, {}, 'не отправилось — отметки нет, попробуем снова');
  assert.match(alertText(first.due, '2.2.24'), /A: хуки Codex ждут.*\n.*Codex hooks/u);
  assert.equal(dueAlerts([m], first.next, NOW + HOUR).due.length, 0);
  assert.equal(dueAlerts([m], first.next, NOW + REMIND_MS).due.length, 1);
  assert.deepEqual(dueAlerts([at(host())], first.next, NOW).next, {});
});

test('машины, о которых не сообщать: имя без учёта регистра или ID, остальные не затронуты', () => {
  const quiet = quietList(' windows, h_ua\n');
  assert.deepEqual([{ hostId: 'h_w', name: 'Windows' }, { hostId: 'h_ua', name: 'UA' }, { hostId: 'h_t', name: 'Tru' }].map(quiet), [true, true, false]);
  assert.equal(quietList(undefined)({ hostId: '', name: '' }), false);
});

test('пока хуки ждут, машина перепроверяется раз в час', () => {
  const record = { lastRunAt: NOW - HOUR, ok: true };
  assert.equal(shouldRun(record, false, NOW), false);
  assert.equal(shouldRun({ ...record, hooksWaiting: true }, false, NOW), true);
});
