import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARCHIVE_BATCH, EMPTY_ARCHIVE, archiveProject, moreArchived } from '../lib/project-archive-model.ts';

const row = (n, more = {}) => ({ id: `t${n}`, projectId: 'A', title: `t${n}`, titleFallback: null, environmentHostId: 'h1', archivedAt: 1, visibility: 'visible', ...more });
const reader = (all) => { const calls = []; return { calls, read: async (offset, limit) => { calls.push(offset); return all.slice(offset, offset + limit); } }; };

test('the archive is read in batches and ends with the last one', async () => {
  const { calls, read } = reader(Array.from({ length: 30 }, (_, n) => row(n)));
  const first = await moreArchived(EMPTY_ARCHIVE, read, null, 5);
  assert.deepEqual([first.rows.length, first.offset, first.done], [ARCHIVE_BATCH, ARCHIVE_BATCH, false]);
  const all = await moreArchived(first, read, null, 5);
  assert.deepEqual([all.rows.length, all.done], [30, true]);
  assert.equal(await moreArchived(all, read, null, 5).then((state) => state.rows.length), 30);
  assert.deepEqual(calls, [0, 25]);
});

test('a machine tab shows its own rows only and looks further for them', async () => {
  const { calls, read } = reader(Array.from({ length: 60 }, (_, n) => row(n, { environmentHostId: n < 50 ? 'h1' : 'h2' })));
  const state = await moreArchived(EMPTY_ARCHIVE, read, 'h2', 5);
  assert.equal(state.rows[0].id, 't50');
  assert.deepEqual([state.rows.length, calls.length], [10, 3]);
});

test('hidden, restored and repeated threads are left out; a failure keeps the old state', async () => {
  const { read } = reader([row(1), row(1), row(2, { visibility: 'hidden' }), row(3, { archivedAt: null }), row(4)]);
  assert.deepEqual((await moreArchived(EMPTY_ARCHIVE, read, null, 5)).rows.map(({ id }) => id), ['t1', 't4']);
  await assert.rejects(moreArchived(EMPTY_ARCHIVE, async () => { throw new Error('down'); }, null, 5));
  assert.equal(EMPTY_ARCHIVE.rows.length, 0);
});

test('only project groups have an archive', () => {
  assert.equal(archiveProject('project:A', null), 'A');
  assert.equal(archiveProject('threads', 'P'), 'P');
  for (const group of [null, 'threads', 'section:machine-tabs-recent', 'project:']) assert.equal(archiveProject(group, null), null);
});
