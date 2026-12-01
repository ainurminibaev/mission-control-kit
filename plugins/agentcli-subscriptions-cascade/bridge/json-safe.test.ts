import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jsonSafe } from './server-register.ts';

test('0.4.20: ответ исполнителя без полей undefined', () => {
  const result = { action: 'run', notes: [{ kind: 'run' }, { kind: 'switch', window: undefined, resetAt: null, to: { a: 1, b: undefined } }], list: [1, undefined] };
  const safe = jsonSafe(result);
  assert.deepEqual(safe, JSON.parse(JSON.stringify(result)));
  assert.equal('window' in safe.notes[1]!, false);
  assert.equal(jsonSafe(null), null);
  assert.equal(jsonSafe('x'), 'x');
});
