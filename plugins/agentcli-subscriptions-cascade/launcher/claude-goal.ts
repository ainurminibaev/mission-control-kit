/**
 * 0.4.25: команда `/goal` Claude CLI берёт в цель весь текст сообщения, а цель ограничена
 * 4000 знаками («Goal condition is limited to 4000 characters»): CLI отказывает, и ход
 * падает сразу. Задания подтредов часто начинаются строкой `/goal …` (формат для Codex), а
 * ниже идут разделы задания. Такое сообщение Claude получает обычным текстом: «Цель: …»
 * и всё задание. Однострочная цель в пределах лимита остаётся командой `/goal`.
 */
export const CLAUDE_GOAL_LIMIT = 4000;

const goalCommand = /^\s*\/goal(?:[ \t]+|(?=\r?\n)|$)/u;

/** Текст сообщения Claude без поломки `/goal`; `command` — текст остаётся слеш-командой. */
export function claudeGoalText(text: string): { text: string; changed: boolean; command: boolean } {
  const match = goalCommand.exec(text);
  if (!match) return { text, changed: false, command: /^\s*\//u.test(text) };
  const condition = text.slice(match[0].length).trimEnd();
  if (condition === '' || (!/\r?\n/u.test(condition) && condition.length <= CLAUDE_GOAL_LIMIT)) {
    return { text, changed: false, command: true };
  }
  return { text: `Цель: ${condition.replace(/^\s+/u, '')}`, changed: true, command: false };
}

/** То же для строки stream-json `{"type":"user"}`: первый текстовый блок сообщения. */
export function claudeGoalLine(line: string): { line: string; changed: boolean; command: boolean } {
  let message: Record<string, unknown>;
  try { message = JSON.parse(line) as Record<string, unknown>; } catch { return { line, changed: false, command: false }; }
  const inner = message.message as { content?: unknown } | undefined;
  if (message.type !== 'user' || !inner) return { line, changed: false, command: false };
  const content = inner.content;
  if (typeof content === 'string') {
    const goal = claudeGoalText(content);
    return { line: goal.changed ? JSON.stringify({ ...message, message: { ...inner, content: goal.text } }) : line, changed: goal.changed, command: goal.command };
  }
  if (!Array.isArray(content)) return { line, changed: false, command: false };
  const index = content.findIndex(block => (block as { type?: unknown } | null)?.type === 'text');
  const first = index === -1 ? null : content[index] as { type: 'text'; text?: unknown };
  if (!first || typeof first.text !== 'string') return { line, changed: false, command: false };
  const goal = claudeGoalText(first.text);
  if (!goal.changed) return { line, changed: false, command: goal.command };
  const next = content.map((block, i) => i === index ? { ...first, text: goal.text } : block);
  return { line: JSON.stringify({ ...message, message: { ...inner, content: next } }), changed: true, command: false };
}
