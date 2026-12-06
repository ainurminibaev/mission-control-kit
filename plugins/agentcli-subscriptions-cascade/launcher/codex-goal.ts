// 0.5.0: цель Codex из первой строки задания `/goal …`.
//
// Ни штатный мост Codex, ни app-server не превращают текст `/goal <цель>` в цель треда:
// штатный мост разбирает только `/goal pause|resume|clear`, а цель создаёт сама модель,
// если решит вызвать `create_goal` (по сессиям на Tru — не всегда). Реле каскада ставит
// цель само: `thread/goal/set { threadId, objective }` в app-server до `turn/start`.
//
// Первая строка ищется в первом текстовом элементе ввода после служебных блоков каскада
// (`<cascade-handoff>…</cascade-handoff>`, `<current-request …>…</current-request>`) и
// заголовка `bb thread tell` — так же, как защита задания (brief.ts) находит `/goal`.

const LEADING_BLOCK = /^\s*<([a-z][\w-]*)\b[^>]*>[\s\S]*?<\/\1>\s*/u;
const TELL_HEADER = /^\s*\[bb message from [^\]]*\]\s*$/iu;
const GOAL_LINE = /^\s*\/goal[ \t]+(\S.*)$/u;
const CONTROL = /^(clear|pause|resume)$/iu;
/** Длиннее — обрезается: цель — одна фраза с критерием готовности, не всё задание. */
export const CODEX_GOAL_MAX = 4000;

const rec = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};

/** Текст цели из ввода `turn/start` или null (нет `/goal`, команда управления целью, пусто). */
export function codexGoalObjective(input: unknown): string | null {
  if (!Array.isArray(input)) return null;
  const first = input.map(rec).find(item => item.type === 'text' && typeof item.text === 'string');
  if (!first) return null;
  let text = String(first.text);
  for (let i = 0; i < 4; i += 1) {
    const block = LEADING_BLOCK.exec(text);
    if (!block) break;
    text = text.slice(block[0].length);
  }
  const line = text.split(/\r?\n/u).find(l => l.trim() !== '' && !TELL_HEADER.test(l));
  const goal = line === undefined ? null : GOAL_LINE.exec(line);
  if (!goal) return null;
  const objective = goal[1]!.trim();
  if (!objective || CONTROL.test(objective)) return null;
  return objective.length > CODEX_GOAL_MAX ? objective.slice(0, CODEX_GOAL_MAX) : objective;
}
