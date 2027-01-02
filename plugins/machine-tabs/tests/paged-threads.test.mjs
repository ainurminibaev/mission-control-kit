import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSidebarIndex, indexRow } from '../lib/sidebar-index.ts';
import { RECENT_GROUP, afterIndexFailure, canPage, groupTrees, mergeOnce, mergeThreads, missingRows, planChunks } from '../lib/paged-threads.ts';

const raw = (id, projectId, at, more = {}) => ({
  id, projectId, title: id, parentThreadId: null, environmentHostId: 'h1', status: 'idle', runtime: { displayStatus: 'idle' },
  latestAttentionAt: at, updatedAt: at, createdAt: at, lastReadAt: at, archivedAt: null, pinnedAt: null, visibility: 'visible', ...more,
});
const view = { machineId: null, topic: 'all', project: 'all', needles: null, days: null };
const names = { projects: new Map([['A', 'Alpha'], ['B', 'Маруся']]), hosts: new Map([['h1', 'Tru'], ['h2', 'Mac']]) };
const index = (threads, over = {}) => buildSidebarIndex(threads.map(indexRow).filter(Boolean), { ...view, ...over }, names);
const many = (project, count, from) => Array.from({ length: count }, (_, i) => raw(`${project}${i}`, project, from - i));

test('the index counts every live thread and leaves out archived, hidden and deleted ones', () => {
  const result = index([...many('A', 3, 100), raw('x', 'A', 5, { archivedAt: 1 }), raw('y', 'A', 5, { visibility: 'hidden' }),
    raw('z', 'A', 5, { deletedAt: 1 }), raw('m', 'B', 7, { environmentHostId: 'h2' })]);
  assert.equal(result.live, 4);
  assert.deepEqual(result.hosts, { h1: 3, h2: 1 });
  assert.deepEqual(result.projects.map((p) => [p.id, p.count, p.latest]), [['A', 3, 100], ['B', 1, 7]]);
});

test('running threads come first, then the latest; subthreads stay with their parent', () => {
  const result = index([raw('old', 'A', 1, { status: 'active' }), raw('new', 'A', 50), raw('kid', 'A', 60, { parentThreadId: 'new' }),
    raw('grandkid', 'A', 70, { parentThreadId: 'kid' })]);
  assert.deepEqual(result.projects[0].trees.map((t) => t.ids), [['old'], ['new', 'kid', 'grandkid']]);
});

test('a subthread in another project heads a row there but not in Last 5', () => {
  const result = index([raw('p', 'A', 10), raw('k', 'B', 20, { parentThreadId: 'p' })]);
  assert.deepEqual(groupTrees(result, 'B').map(({ tree }) => tree.ids), [['k']]);
  assert.deepEqual(groupTrees(result, RECENT_GROUP).map(({ tree }) => tree.ids[0]), ['p']);
  assert.deepEqual(result.foreign, { k: 'B' });
  const chunks = planChunks({ index: result, limits: new Map([['A', 5]]), has: () => false });
  assert.deepEqual(chunks.map((c) => [c.projectId, c.ids]), [['A', ['p']], ['B', ['k']]]);
});

test('a parent cycle neither hangs nor repeats ids', () => {
  const result = index([raw('a', 'A', 1, { parentThreadId: 'b' }), raw('b', 'B', 2, { parentThreadId: 'a' })]);
  assert.deepEqual(result.projects.flatMap((p) => p.trees.map((t) => t.ids.length)), [2, 2]);
});

test('machine, topic, project and search narrow the view and keep the path to a match', () => {
  const threads = [raw('root', 'A', 1), raw('kid', 'A', 2, { parentThreadId: 'root', title: 'Дизайн меню' }), raw('mac', 'B', 3, { environmentHostId: 'h2' })];
  assert.equal(index(threads, { machineId: 'h2' }).shown, 1);
  const design = index(threads, { topic: 'design' });
  assert.deepEqual(design.projects[0].trees[0].ids, ['root', 'kid']);
  assert.equal(design.facets.forProjects, 1);
  assert.equal(index(threads, { project: 'B' }).shown, 1);
  assert.equal(index(threads, { needles: ['меню'] }).shown, 2);
  assert.equal(index(threads, { needles: ['marusya'] }).projects[0].id, 'B');
  assert.equal(index(threads, { needles: ['zzz'], days: { todayStart: 0, field: 'updatedAt', buckets: [0] } }).shown, 3);
});

test('states for the project menu follow bb: unread only on top-level threads', () => {
  const unread = { lastReadAt: 0 };
  assert.equal(indexRow(raw('a', 'A', 5, unread)).indicator, 'unread-success');
  assert.equal(indexRow(raw('a', 'A', 5, { ...unread, parentThreadId: 'p' })).indicator, 'none');
  assert.equal(indexRow(raw('a', 'A', 5, { ...unread, status: 'error' })).indicator, 'unread-error');
  assert.equal(indexRow(raw('a', 'A', 5, { hasPendingInteraction: true })).indicator, 'waiting-for-input');
  assert.equal(indexRow(raw('a', 'A', 5, { runtime: { displayStatus: 'active' } })).indicator, 'runtime');
  assert.equal(indexRow(null), null);
  assert.equal(indexRow({ id: 'a' }), null);
});

test('only what the group still needs is asked for, once', () => {
  const result = index(many('A', 12, 100));
  const page = new Set(['A0', 'A1']);
  const first = planChunks({ index: result, limits: new Map([['A', 5]]), has: (id) => page.has(id) });
  assert.deepEqual(first.map((c) => c.ids), [['A2', 'A3', 'A4']]);
  const asked = new Set([...page, ...first[0].ids]);
  assert.deepEqual(planChunks({ index: result, limits: new Map([['A', 5]]), has: (id) => asked.has(id) }), []);
  assert.deepEqual(planChunks({ index: result, limits: new Map([['A', 10]]), has: (id) => asked.has(id) })[0].ids, ['A5', 'A6', 'A7', 'A8', 'A9']);
  assert.equal(missingRows(result, 'A', (id) => asked.has(id)), 7);
});

test('two groups never ask for the same thread twice, and long lists are split', () => {
  const result = index(many('A', 250, 1000));
  const chunks = planChunks({ index: result, limits: new Map([[RECENT_GROUP, 5], ['A', 250]]), has: () => false });
  assert.deepEqual(chunks.map((c) => c.ids.length), [5, 100, 100, 45]);
  assert.equal(new Set(chunks.flatMap((c) => c.ids)).size, 250);
});

test('opening every group to the end loses no thread', () => {
  const threads = [...many('A', 23, 500), ...many('B', 9, 90), raw('k', 'B', 3, { parentThreadId: 'A20' }), raw('pin', 'A', 2, { pinnedAt: 1 })];
  const result = index(threads);
  const have = new Set(['pin']); // bb's first page always has pinned threads
  for (let limit = 5; limit <= 30; limit += 5) {
    for (const chunk of planChunks({ index: result, limits: new Map([['A', limit], ['B', limit]]), has: (id) => have.has(id) })) chunk.ids.forEach((id) => have.add(id));
  }
  assert.deepEqual([...have].sort(), threads.map((t) => t.id).sort());
});

test('role threads are part of a project\'s first rows', () => {
  const result = index(many('A', 12, 100));
  const [chunk] = planChunks({ index: result, limits: new Map([['A', 2]]), has: () => false, ranks: { A9: 0 } });
  assert.deepEqual(chunk.ids, ['A9', 'A0']);
});

test('merging keeps the page copy, drops repeats and archived rows', () => {
  const page = [{ id: 'a', v: 'page' }];
  const merged = mergeThreads(page, [[{ id: 'a', v: 'old' }, { id: 'b' }], [{ id: 'b' }, { id: 'c', isArchived: true }, { id: 'd' }]]);
  assert.deepEqual(merged.map((t) => t.id), ['a', 'b', 'd']);
  assert.equal(merged[0].v, 'page');
  assert.equal(mergeThreads(page, [[{ id: 'a' }]]), page);
  const loaded = [[{ id: 'b' }]];
  assert.equal(mergeOnce(page, loaded), mergeOnce(page, loaded));
});

test('pages are used only for the plain project grouping', () => {
  const plain = { outer: 'none', byDay: false };
  const prefs = { organizationMode: 'project', chronologicalSort: 'updated', sortDirection: 'default', threadLifecycles: ['active'] };
  assert.equal(canPage(prefs, plain), true);
  assert.equal(canPage({ organizationMode: 'project' }, plain), true);
  for (const change of [{ organizationMode: 'machine' }, { chronologicalSort: 'alpha' }, { sortDirection: 'ascending' }, { groupByReadStatus: true }, { threadLifecycles: ['active', 'archived'] }]) {
    assert.equal(canPage({ ...prefs, ...change }, plain), false);
  }
  assert.equal(canPage(prefs, { outer: 'machine', byDay: false }), false);
  assert.equal(canPage(prefs, { outer: 'none', byDay: true }), false);
});

test('one lost index request does not bring the whole list back', () => {
  assert.deepEqual(afterIndexFailure(1, false), { retryIn: 1_000 });
  assert.deepEqual(afterIndexFailure(2, false), { retryIn: 4_000 });
  // Still nothing: a view with an index keeps it until the next refresh, one without loads everything.
  assert.equal(afterIndexFailure(3, true), 'keep');
  assert.equal(afterIndexFailure(3, false), 'give-up');
});
