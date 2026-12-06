// 0.6.0: «Model 'ch-opus-neon-codex' not found» (iTAB, 06.12.2026). Штатный мост Claude при смене
// модели треда в живой сессии шлёт CLI `control_request set_model` с ID профиля каскада, и CLI
// отвечает ошибкой. Запускатель перехватывает set_model: в CLI профиль не уходит, мост получает
// успех, следующий ход решает routeTurn с новым профилем.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runSessionRelay, setModelRequest, setModelResponse } from './session-relay.ts';

const SID = '11111111-2222-3333-4444-555555555555';
type Route = { action: 'run'; stepId: string; hostId: string; providerId: string; modelId: string | null; local: boolean; cwd: string | null; env: Record<string, string>; stage: { machine: string }; notes: never[] };
const route = (stepId: string, modelId: string | null): Route => ({ action: 'run', stepId, hostId: 'host_itab', providerId: 'claude-code', modelId, local: true, cwd: null, env: {}, stage: { machine: 'iTAB' }, notes: [] });
const tick = (ms: number) => new Promise(r => setTimeout(r, ms));

function harness(routes: Record<string, Route>) {
  const cli: { args: string[]; lines: string[] }[] = [];
  const toBridge: Record<string, unknown>[] = [];
  const asked: (string | null)[] = [];
  let profile: string | null = 'auto-codex-children';
  let emit!: (o: unknown) => void;
  const stdin = new PassThrough();
  const relay = runSessionRelay(route('', null), ['--input-format', 'stream-json', '--model', 'auto-codex-children', `--session-id=${SID}`], SID, {
    start(_r, args, onLine) {
      const proc = { args, lines: [] as string[] };
      cli.push(proc);
      emit = o => onLine(JSON.stringify(o));
      let resolveDone!: (v: { code: number; transportError: null }) => void;
      const done = new Promise<{ code: number; transportError: null }>(r => { resolveDone = r; });
      return { write(line) { proc.lines.push(line); }, end() { resolveDone({ code: 0, transportError: null }); }, kill() { resolveDone({ code: 1, transportError: null }); }, done };
    },
    sessionExists: () => true,
    routeTurn: async () => { asked.push(profile); return routes[profile ?? ''] ?? route('s-default', null); },
    setModel: model => { profile = model; },
    finishTurn: async () => {}, feed: async () => {}, limitFromLine: () => null,
    stdin, stdout: { write: (d: string) => { toBridge.push(JSON.parse(d) as Record<string, unknown>); } }, stderr: { write() {} }, now: Date.now, log() {},
  }, { routeFirst: true, releaseAfterMs: 0 });
  return { relay, stdin, cli, toBridge, asked, emit: (o: unknown) => emit(o) };
}

const allCliLines = (h: ReturnType<typeof harness>) => h.cli.flatMap(p => [...p.args, ...p.lines]).join('\n');

test('set_model с профилем каскада посреди сессии в CLI не уходит; мост получает успех; следующий ход — по новому профилю', async () => {
  const h = harness({ 'auto-codex-children': route('tru-claude', 'claude-opus-5-5'), 'ch-opus-neon-codex': route('tru-claude', 'claude-opus-5-5') });
  h.stdin.write('{"type":"user","message":{"content":"ход 1"}}\n');
  await tick(10);
  h.emit({ type: 'result', subtype: 'success', is_error: false });
  await tick(5);
  // Владелец сменил профиль треда: мост перед ходом 2 шлёт set_model (provider-claude-code 0.51).
  h.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'sm-1', request: { subtype: 'set_model', model: 'ch-opus-neon-codex' } })}\n`);
  h.stdin.write('{"type":"user","message":{"content":"ход 2"}}\n');
  await tick(20);
  assert.ok(!allCliLines(h).includes('ch-opus-neon-codex'), 'ID профиля не дошёл до CLI');
  assert.ok(!allCliLines(h).includes('set_model'), 'set_model не передан CLI');
  const answer = h.toBridge.find(m => m.type === 'control_response');
  assert.deepEqual(answer, { type: 'control_response', response: { subtype: 'success', request_id: 'sm-1', response: { model: 'ch-opus-neon-codex' } } });
  assert.deepEqual(h.asked, ['auto-codex-children', 'ch-opus-neon-codex'], 'ход 2 решён по новому профилю');
  assert.ok(h.cli.at(-1)!.lines.some(l => l.includes('ход 2')), 'ход 2 ушёл CLI');
  h.stdin.end();
  await h.relay;
});

test('новый профиль ведёт на другую модель — новый процесс с --resume и моделью ступени, а не ID профиля', async () => {
  const h = harness({ 'auto-codex-children': route('tru-claude', 'claude-opus-5-5'), 'ch-fable.sub-neon': route('tru-claude', 'claude-fable-5-2') });
  h.stdin.write('{"type":"user","message":{"content":"ход 1"}}\n');
  await tick(10);
  h.emit({ type: 'result', subtype: 'success', is_error: false });
  await tick(5);
  h.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'sm-2', request: { subtype: 'set_model', model: 'ch-fable.sub-neon' } })}\n`);
  h.stdin.write('{"type":"user","message":{"content":"ход 2"}}\n');
  await tick(30);
  const last = h.cli.at(-1)!;
  assert.ok(last.args.includes(`--resume=${SID}`), 'сессия продолжена');
  assert.equal(last.args[last.args.indexOf('--model') + 1], 'claude-fable-5-2', 'модель ступени');
  assert.ok(!allCliLines(h).includes('ch-fable'), 'ID профиля в CLI нет ни в аргументах, ни в stdin');
  h.stdin.end();
  await h.relay;
});

test('обрезанный pin в set_model (как на iTAB) тоже не уходит в CLI', async () => {
  const h = harness({});
  h.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'sm-3', request: { subtype: 'set_model', model: 'pin:host_tru:claude-code:' } })}\n`);
  await tick(10);
  assert.ok(!allCliLines(h).includes('pin:host_tru'), 'начало сессии: set_model не в CLI и не в преамбуле');
  assert.equal((h.toBridge[0]?.response as Record<string, unknown>)?.subtype, 'success');
  h.stdin.end();
  await h.relay;
});

test('setModelRequest: только control_request set_model', () => {
  assert.deepEqual(setModelRequest({ type: 'control_request', request_id: 'a', request: { subtype: 'set_model', model: 'ch-codex' } }), { requestId: 'a', model: 'ch-codex' });
  assert.equal(setModelRequest({ type: 'control_request', request_id: 'b', request: { subtype: 'interrupt' } }), null);
  assert.equal(setModelRequest({ type: 'user' }), null);
  assert.equal(setModelRequest(null), null);
  assert.match(setModelResponse('x', 'm'), /"subtype":"success","request_id":"x"/);
});
