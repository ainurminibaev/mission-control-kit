// 0.4.1: карточка лимитов для Antigravity — подпись «Gemini · <логин>» без полной почты,
// отдельная строка «Недоступно» для аккаунта, который Google не пускает по стране,
// и скрытие аккаунтов выключенного провайдера (Gemini AntiG).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { accountShort, accountTitle, antigravityLabel, dedupeAccounts, withoutDisabledProviders } from './logic.ts';
import type { Account } from './contract.ts';

const account = (over: Partial<Account>): Account => ({ key: 'k', providerId: 'acp-antigravity-acp', providerName: 'Gemini',
  hostIds: ['h1'], hostNames: ['Tru'], email: 'person.name@example.com', plan: null, status: 'ok', message: null,
  fetchedAt: '2026-12-06T10:00:00Z', windows: [], resetCount: null, ...over });

test('подпись Antigravity: «Gemini · <логин>», машина отдельно, полной почты нет', () => {
  assert.equal(antigravityLabel('acp-antigravity-acp', 'Google Antigravity', 'person.name@example.com'), 'Gemini · person.name');
  assert.equal(antigravityLabel('acp-antigravity-acp', 'Gemini', null), 'Gemini');
  assert.equal(antigravityLabel('acp-gemini-antig', 'Gemini AntiG', 'pool7@example.com'), 'Gemini AntiG · pool7');
  const a = account({ label: antigravityLabel('acp-antigravity-acp', 'Gemini', 'person.name@example.com') });
  assert.equal(accountShort(a, true), 'Gemini · person.name', 'строка списка');
  assert.equal(accountShort(a), 'Gemini · person.name', 'шапка треда');
  assert.equal(accountTitle(a), 'Gemini · person.name', 'подсказка, aria-label, заголовок подробностей');
  // Claude/Codex без подписи — как раньше.
  const codex = account({ providerId: 'codex', providerName: 'Codex', label: undefined });
  assert.equal(accountShort(codex), 'person.name');
  assert.equal(accountShort(codex, true), 'Codex · person.name');
  assert.equal(accountTitle(codex), 'person.name@example.com');
});

test('интерфейс карточки не выводит почту аккаунта: все подписи идут через accountShort/accountTitle', async () => {
  const app = await readFile(new URL('./app.tsx', import.meta.url), 'utf8');
  assert.deepEqual(app.match(/\.email\b/g) ?? [], [], 'app.tsx не обращается к .email напрямую');
  const page = await readFile(new URL('./accounts-page.tsx', import.meta.url), 'utf8');
  assert.match(page, /a\.label\?\.trim\(\) \|\|/, 'страница аккаунтов берёт подпись первой');
});

test('отказ по стране: своя строка «Недоступно», не сливается с рабочим входом того же аккаунта на другой машине', () => {
  const tru = account({ key: 'acp-antigravity-acp:tru', windows: [{ label: 'Gemini · 5 ч', kind: 'five-hour', usedPercent: 10, resetsAt: null }] });
  const ua = account({ key: 'acp-antigravity-acp:ua', hostIds: ['h2'], hostNames: ['UA'], status: 'unavailable', blocked: 'location',
    message: 'Недоступно: Google не пускает аккаунт в этой стране', fetchedAt: null });
  const rows = dedupeAccounts([tru, ua]);
  assert.equal(rows.length, 2);
  const blocked = rows.find(r => r.blocked === 'location')!;
  assert.deepEqual(blocked.hostNames, ['UA']);
  assert.deepEqual(blocked.windows, [], 'без окон — не 0%');
  assert.equal(blocked.message, 'Недоступно: Google не пускает аккаунт в этой стране');
  assert.deepEqual(rows.find(r => !r.blocked)!.hostNames, ['Tru']);
  // Две заблокированные машины одного аккаунта — одна строка.
  assert.equal(dedupeAccounts([ua, { ...ua, key: 'x', hostIds: ['h3'], hostNames: ['iTAB'] }]).length, 1);
  // Признак есть в схемах карточки и хоста (contract.ts загружается только сборкой BB).
});

test('выключенный провайдер (Gemini AntiG): его аккаунты скрыты; состояние неизвестно — показываем как раньше', () => {
  const google = account({ key: 'g' });
  const antig = account({ key: 'a', providerId: 'acp-gemini-antig', providerName: 'Gemini AntiG' });
  assert.deepEqual(withoutDisabledProviders([google, antig], new Set(['acp-gemini-antig'])).map(a => a.key), ['g']);
  assert.deepEqual(withoutDisabledProviders([google, antig], new Set()).map(a => a.key), ['g', 'a'], 'включён — виден');
  assert.deepEqual(withoutDisabledProviders([google, antig], null).map(a => a.key), ['g', 'a'], 'каталог не прочитан — виден');
});

test('схемы: blocked необязателен — старый хост без поля и старая карточка не ломаются', async () => {
  for (const file of ['./contract.ts', './host-contract.ts'])
    assert.match(await readFile(new URL(file, import.meta.url), 'utf8'), /blocked: z\.enum\(\['location'\]\)\.nullable\(\)\.optional\(\)/, file);
});

test('сервер: подпись Antigravity, скрытие по каталогу провайдеров BB (enabled=false)', async () => {
  const server = await readFile(new URL('./server.ts', import.meta.url), 'utf8');
  assert.match(server, /label: antigravityLabel\(provider\.id, providerName, value\.email\)/);
  assert.match(server, /bb\.sdk\.providers\.catalog\(\)/);
  assert.match(server, /p\.enabled === false/);
  assert.match(server, /withoutDisabledProviders\(accounts, disabled\)/);
  assert.match(server, /blocked: google\.blocked \?\? null/, 'RPC для каскада передаёт отказ по стране');
});
