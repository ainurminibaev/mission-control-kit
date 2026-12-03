import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAUDE_GOAL_LIMIT, claudeGoalLine, claudeGoalText } from './claude-goal.ts';

const user = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
const brief = `/goal Перенести карту в проект; готово, когда тесты зелёные\n\n## Контекст\n${'x'.repeat(8000)}\n\n## Критерии приёмки\n- тесты`;

test('0.4.25: задание с первой строкой /goal и разделами ниже — Claude получает текст «Цель: …», а не команду', () => {
  const out = claudeGoalText(brief);
  assert.equal(out.changed, true);
  assert.equal(out.command, false);
  assert.ok(out.text.startsWith('Цель: Перенести карту в проект; готово, когда тесты зелёные\n\n## Контекст\n'));
  assert.ok(out.text.endsWith('## Критерии приёмки\n- тесты'), 'задание целиком');
});

test('0.4.25: однострочная цель в пределах лимита остаётся командой /goal', () => {
  assert.deepEqual(claudeGoalText('/goal тесты зелёные'), { text: '/goal тесты зелёные', changed: false, command: true });
  const long = `/goal ${'y'.repeat(CLAUDE_GOAL_LIMIT + 1)}`;
  assert.equal(claudeGoalText(long).changed, true, 'одна строка длиннее лимита — текстом');
  assert.equal(claudeGoalText('/goal').changed, false, 'голая команда (показать цель) — как есть');
  assert.equal(claudeGoalText('/goal\nсделай X').text, 'Цель: сделай X');
  assert.equal(claudeGoalText('/goals list').changed, false, 'другая команда не трогается');
  assert.deepEqual(claudeGoalText('обычный текст про /goal'), { text: 'обычный текст про /goal', changed: false, command: false });
});

test('0.4.25: строка stream-json — строковое содержимое и массив блоков с картинкой', () => {
  const a = JSON.parse(claudeGoalLine(user(brief)).line);
  assert.ok(a.message.content.startsWith('Цель: '));
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } };
  const b = claudeGoalLine(user([{ type: 'text', text: brief }, image]));
  assert.equal(b.changed, true);
  const parsed = JSON.parse(b.line);
  assert.ok(parsed.message.content[0].text.startsWith('Цель: '));
  assert.deepEqual(parsed.message.content[1], image);
  const same = user('/goal тесты зелёные');
  assert.deepEqual(claudeGoalLine(same), { line: same, changed: false, command: true });
  assert.deepEqual(claudeGoalLine('{"type":"control_response"}'), { line: '{"type":"control_response"}', changed: false, command: false });
  assert.deepEqual(claudeGoalLine('не json'), { line: 'не json', changed: false, command: false });
});
