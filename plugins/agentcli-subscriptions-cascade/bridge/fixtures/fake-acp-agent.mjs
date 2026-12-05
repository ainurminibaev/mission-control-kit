// Тестовый ACP-агент (stdio, JSON-RPC построчно): отвечает как agy acp на initialize,
// session/new (с моделями Neon), session/set_model, session/prompt. Каждое входящее
// сообщение пишет в журнал (argv[2]) — тест сверяет, что прислал штатный ACP-мост BB.
// Ответ на prompt с текстом QUOTA — ошибка квоты Google (RESOURCE_EXHAUSTED).
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const journal = process.argv[2];
const send = message => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const models = { currentModelId: 'gemini-4-neon-high', availableModels: ['low', 'medium', 'high', 'xhigh'].map(v => ({ modelId: `gemini-4-neon-${v}`, name: `Gemini 4 Neon (${v})` })) };
let sessions = 0;

// Мост закрыл stdin — агент выходит (как agy acp).
const input = createInterface({ input: process.stdin });
input.on('close', () => process.exit(0));
input.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (journal) appendFileSync(journal, `${JSON.stringify({ method: message.method ?? null, params: message.params ?? null })}\n`);
  const { id, method, params = {} } = message;
  if (method === undefined) return;
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: true } }, authMethods: [] } });
    case 'session/new':
      return send({ id, result: { sessionId: `fake-session-${sessions += 1}`, models } });
    case 'session/load':
      return send({ id, result: { models } });
    case 'session/set_model':
      models.currentModelId = params.modelId;
      return send({ id, result: {} });
    case 'session/prompt': {
      const text = (params.prompt ?? []).map(p => p.text ?? '').join(' ');
      if (text.includes('QUOTA')) return send({ id, error: { code: 429, message: 'RESOURCE_EXHAUSTED: Gemini quota exceeded for this window' } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Neon (${models.currentModelId}) ответил` } } } });
      return send({ id, result: { stopReason: 'end_turn' } });
    }
    case 'session/cancel':
      return;
    default:
      return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});
