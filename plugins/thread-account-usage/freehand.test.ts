import test from 'node:test';
import assert from 'node:assert/strict';
import { freehandEmail, freehandMatches, quotaProvider } from './freehand.ts';
test('Freehand тратит квоту Codex или Antigravity, остальные — свою', () => {
  assert.equal(quotaProvider('acp-freehand-codex'), 'codex');
  assert.equal(quotaProvider('acp-freehand-gemini'), 'acp-antigravity-acp');
  for (const id of ['codex', 'claude-code', 'acp-grok', 'toString']) assert.equal(quotaProvider(id), id);
});
test('почта — только действующего входа; незнакомая форма — null', () => {
  assert.equal(freehandEmail({ active: 'b', accounts: { a: { email: 'a@x' }, b: { email: 'b@x' } } }), 'b@x');
  for (const bad of [null, {}, { active: 'c', accounts: {} }, { active: 1, accounts: { 1: { email: 'a@x' } } }]) assert.equal(freehandEmail(bad), null);
});
test('другой вход Freehand Codex — квота машины не подтверждена', () => {
  assert.equal(freehandMatches('acp-freehand-codex', 'A@x', 'a@x'), true);
  assert.equal(freehandMatches('acp-freehand-codex', 'b@x', 'a@x'), false);
  assert.equal(freehandMatches('acp-freehand-codex', null, null), false);
  assert.equal(freehandMatches('acp-freehand-gemini', null, 'a@x'), true);
});
