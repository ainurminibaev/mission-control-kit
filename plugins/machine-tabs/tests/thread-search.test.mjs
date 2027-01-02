import assert from 'node:assert/strict';
import { test } from 'node:test';
import { foundThreads, latestOnly, searchThreads, searchable, snippetParts, withoutEndings } from '../lib/thread-search-model.ts';

const hit = (id, kind = 'title', archivedAt = null) => ({ thread: { id, archivedAt }, matches: [{ sourceKind: kind, text: `…${id}…` }] });
const answer = (active = [], archived = []) => ({ active: { total: active.length, results: active }, archived: { total: archived.length, results: archived } });

test('the options filter one answer: archive and messages only when asked for', () => {
  const full = answer([hit('t'), hit('m', 'message')], [hit('z', 'title', 1)]);
  const ids = (options) => foundThreads(full, options).rows.map((row) => row.thread.id);
  assert.deepEqual(ids({ archive: false, messages: true }), ['t', 'm']);
  assert.deepEqual(ids({ archive: false, messages: false }), ['t']);
  assert.deepEqual(ids({ archive: true, messages: false }), ['t', 'z']);
  assert.deepEqual(foundThreads(full, { archive: false, messages: true }).rows.map((row) => row.snippet), [null, '…m…']);
});

test('a late answer to an old query never replaces the new one', async () => {
  const searches = latestOnly();
  const shown = [];
  let finishOld;
  const old = searches.run(() => new Promise((resolve) => { finishOld = resolve; }), (r) => shown.push(r.value));
  await searches.run(async () => 'new', (r) => shown.push(r.value));
  finishOld('old');
  await old;
  assert.deepEqual(shown, ['new']);
});

test('a new query aborts the one before it; a cancelled one reports nothing', async () => {
  const searches = latestOnly();
  let signal;
  const shown = [];
  const first = searches.run((s) => { signal = s; return new Promise((_, reject) => s.addEventListener('abort', () => reject(new Error('aborted')))); }, (r) => shown.push(r));
  searches.cancel();
  await first;
  assert.equal(signal.aborted, true);
  assert.deepEqual(shown, []);
  await searches.run(async () => { throw new Error('offline'); }, (r) => shown.push(r.ok));
  assert.deepEqual(shown, [false]);
});

test('the other keyboard layout is tried only when nothing answers', async () => {
  const asked = [];
  const ask = async (query) => { asked.push(query); return query === 'привет' ? answer([hit('p')]) : answer(); };
  assert.equal((await searchThreads(ask, 'ghbdtn', ['ghbdtn', 'привет'])).active.results.length, 1);
  assert.deepEqual(asked, ['ghbdtn', 'привет']);
  asked.length = 0;
  await searchThreads(ask, 'привет', ['привет', 'ghbdtn']);
  assert.deepEqual(asked, ['привет']);
});

test('bb needs two characters', () => {
  assert.equal(searchable(' a '), false);
  assert.equal(searchable('a b'), true);
});

test('a snippet starts near its match and marks it', () => {
  const text = '…в теме «Проекты» на твой вопрос «Заводим отдельный аккаунт»: «Обскура у нас не стоит?»';
  const start = text.indexOf('Обскура');
  const parts = snippetParts(text, [{ start, end: start + 7 }]);
  assert.equal(parts.find((part) => part.hit).text, 'Обскура');
  assert.ok(parts.map((part) => part.text).join('').indexOf('Обскура') <= 20);
  assert.ok(text.endsWith(parts.slice(1).map((part) => part.text).join('')));
  assert.deepEqual(snippetParts('докер тут', [{ start: 0, end: 5 }]), [{ text: 'докер', hit: true }, { text: ' тут', hit: false }]);
  assert.deepEqual(snippetParts('текст', undefined), [{ text: 'текст', hit: false }]);
  assert.deepEqual(snippetParts('текст', [{ start: 3, end: 99 }]), [{ text: 'текст', hit: false }]);
});

test('few results are widened by other word endings, the exact ones first', async () => {
  assert.equal(withoutEndings('пагинация'), 'пагинац');
  assert.equal(withoutEndings('тред docker кнопка'), 'тред docker кнопк');
  const row = (id) => ({ thread: { id } });
  const answers = { 'пагинация': ['a'], 'пагинац': ['b', 'a'] };
  const asked = [];
  const ask = async (query) => { asked.push(query); const results = (answers[query] ?? []).map(row); return { active: { total: results.length, results }, archived: { total: 0, results: [] } }; };
  const found = await searchThreads(ask, 'пагинация', []);
  assert.deepEqual(found.active.results.map(({ thread }) => thread.id), ['a', 'b']);
  assert.deepEqual(asked, ['пагинация', 'пагинац']);
  const failing = async (query) => { if (query === 'пагинац') throw new Error('busy'); return ask(query); };
  assert.equal((await searchThreads(failing, 'пагинация', [])).active.results.length, 1);
});
