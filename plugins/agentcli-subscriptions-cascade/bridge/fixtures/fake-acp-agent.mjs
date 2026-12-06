// Тестовый ACP-агент (stdio, JSON-RPC построчно): отвечает как agy acp на initialize,
// session/new (модель и уровень рассуждения — опциями сессии, как в каталоге agy:
// `gemini-4-neon`, low/medium/high/xhigh), session/set_config_option, session/prompt. Каждое входящее
// сообщение пишет в журнал (argv[2]) — тест сверяет, что прислал штатный ACP-мост BB.
// Ответ на prompt с текстом QUOTA — ошибка квоты Google (RESOURCE_EXHAUSTED); с текстом WRITE —
// файл neon.txt в папке сессии и tool_call с его путём (0.6.2: реле на другую машину). С текстом
// SLOW — ответ через 1,5 с (0.6.10: сообщение в идущий ход, turn/steer).
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const journal = process.argv[2];
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const config = {
  model: { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
  thought_level: { id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra']].map(([value, name]) => ({ value, name })) },
};
const configOptions = () => Object.values(config).map(o => ({ ...o }));
let sessions = 0;
let sessionCwd = null;

// Мост закрыл stdin — агент выходит (как agy acp).
const input = createInterface({ input: process.stdin });
input.on('close', () => process.exit(0));
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (journal) appendFileSync(journal, `${JSON.stringify({ method: message.method ?? null, params: message.params ?? null, pwd: process.cwd() })}\n`);
  const { id, method, params = {} } = message;
  if (method === undefined) return;
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } }, authMethods: [] } });
    case 'session/new':
      sessionCwd = params.cwd ?? null;
      return send({ id, result: { sessionId: `fake-session-${sessions += 1}`, configOptions: configOptions() } });
    case 'session/load':
      return send({ id, result: { configOptions: configOptions() } });
    case 'session/set_config_option': {
      const option = config[params.configId];
      if (!option || !option.options.some(o => o.value === params.value)) return send({ id, error: { code: -32602, message: `bad option ${params.configId}=${params.value}` } });
      option.currentValue = params.value;
      return send({ id, result: { configOptions: configOptions() } });
    }
    case 'session/prompt': {
      const text = (params.prompt ?? []).map(p => p.text ?? '').join(' ');
      if (text.includes('WRITE') && sessionCwd) {
        const file = join(sessionCwd, 'neon.txt');
        writeFileSync(file, 'правка Neon');
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'w1', title: `Write ${file}`, kind: 'edit', status: 'completed', locations: [{ path: file }] } } });
      }
      if (text.includes('QUOTA')) return send({ id, error: { code: 429, message: 'RESOURCE_EXHAUSTED: Gemini quota exceeded for this window' } });
      const answer = () => {
        send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Neon (${config.model.currentValue}, ${config.thought_level.currentValue}) ответил` } } } });
        send({ id, result: { stopReason: 'end_turn' } });
      };
      if (text.includes('SLOW')) { setTimeout(answer, 1_500); return; }
      return answer();
    }
    case 'session/cancel':
      return;
    default:
      return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});
