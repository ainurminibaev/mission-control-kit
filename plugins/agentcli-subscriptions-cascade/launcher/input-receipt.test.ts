// 0.4.21 (ревью): метки ввода — несколько, в середине текста, в сообщении с картинкой.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeInputReceipt, codexInputReceipt, expandReceipt } from './input-receipt.ts';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const m = (id: string) => `[[bb-cascade-input:${id}]]`;
const user = (content: unknown) => ({ type: 'user', message: { role: 'user', content } });
const run = (content: unknown) => {
  const msg = user(content);
  const out = claudeInputReceipt(msg, JSON.stringify(msg));
  return { content: (JSON.parse(out.line) as { message: { content: unknown } }).message.content, receipts: out.receipt ? expandReceipt(out.receipt) : [] };
};

test('метка в конце через LF или пробел — вырезана и подтверждается', () => {
  assert.deepEqual(run(`привет\n${m(A)}`), { content: 'привет', receipts: [A] });
  assert.deepEqual(run(`привет ${m(A)}`), { content: 'привет', receipts: [A] });
});

test('две метки (текущее сообщение в середине и блок в конце) — обе вырезаны и подтверждаются', () => {
  const r = run(`проведи ревью\n${m(A)}\n<undelivered-user-messages>\nа это что?\n</undelivered-user-messages>\n${m(B)}`);
  assert.equal(r.content, 'проведи ревью\n<undelivered-user-messages>\nа это что?\n</undelivered-user-messages>');
  assert.deepEqual(r.receipts.sort(), [A, B]);
});

test('сообщение с картинкой (content — массив блоков) — метка вырезана, картинка на месте', () => {
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const r = run([{ type: 'text', text: 'а это что?' }, image, { type: 'text', text: m(A) }]);
  assert.deepEqual(r.content, [{ type: 'text', text: 'а это что?' }, image]);
  assert.deepEqual(r.receipts, [A]);
});

test('без метки строка не меняется', () => {
  const msg = user('просто текст');
  const line = JSON.stringify(msg);
  assert.deepEqual(claudeInputReceipt(msg, line), { line });
});

test('Codex: все элементы-метки убраны и подтверждаются', () => {
  const r = codexInputReceipt({ input: [{ type: 'text', text: 'a' }, { type: 'text', text: m(A) }, { type: 'text', text: 'b' }, { type: 'text', text: m(B) }] });
  assert.deepEqual(r?.input, [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }]);
  assert.deepEqual(expandReceipt(r!.receipt).sort(), [A, B]);
});
