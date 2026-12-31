import assert from 'node:assert/strict';
import test from 'node:test';
import { LandSweep } from '../land-sweep.ts';

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test('a burst of idle threads is one pass over their projects only', async () => {
  const passes: (string[] | null)[] = [];
  const sweep = new LandSweep(async projects => { passes.push(projects && [...projects].sort()); }, 10);
  for (let i = 0; i < 20; i += 1) sweep.request('тред затих', i % 2 ? 'a' : 'b');
  await wait(40);
  assert.deepEqual(passes, [['a', 'b']]);
});

test('events during a pass are not lost and never run a second pass beside it', async () => {
  const passes: (string[] | null)[] = [];
  let now = 0, most = 0;
  const sweep = new LandSweep(async projects => {
    passes.push(projects && [...projects]); now += 1; most = Math.max(most, now); await wait(30); now -= 1;
  }, 5);
  sweep.request('тред затих', 'a');
  await wait(15);
  sweep.request('тред затих', 'b');
  sweep.request('тред затих', 'b');
  await wait(100);
  assert.deepEqual(passes, [['a'], ['b']]);
  assert.equal(most, 1);
});

test('the scheduled check covers every project; a failed pass does not stop the next one', async () => {
  const passes: (string[] | null)[] = [];
  const sweep = new LandSweep(async projects => { passes.push(projects && [...projects]); throw new Error('BB is busy'); }, 5);
  sweep.request('тред затих', 'a');
  sweep.request('плановая проверка', null);
  await sweep.flush();
  sweep.request('тред затих', 'b');
  await sweep.flush();
  assert.deepEqual(passes, [null, ['b']]);
  sweep.stop();
  sweep.request('тред затих', 'c');
  await wait(15);
  assert.equal(passes.length, 2);
});
