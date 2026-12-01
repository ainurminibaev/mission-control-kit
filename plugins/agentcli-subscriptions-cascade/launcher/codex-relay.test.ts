// Реле app-server Codex: пути машины треда → путь ступени и обратно, синхронизация на каждый ход.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { inputReceiptItem } from './input-receipt.ts';
import { rewriteLine, startCodexRelay } from './codex-relay.ts';

const BRIDGE = '/root/.bb-machines/x/worktrees/thr_s3-1/bb-config';
const STAGE = '/opt/bbfs/bb-config-w1a2b3c4d';

test('пути: initialize, thread/start, turn/start → путь ступени; ответы — обратно', () => {
  const start = JSON.parse(rewriteLine(JSON.stringify({ id: 1, method: 'thread/start', params: { cwd: BRIDGE, sandbox: { writableRoots: [`${BRIDGE}/.git`] } } }), BRIDGE, STAGE));
  assert.equal(start.params.cwd, STAGE);
  assert.deepEqual(start.params.sandbox.writableRoots, [`${STAGE}/.git`]);
  const back = JSON.parse(rewriteLine(JSON.stringify({ method: 'item/completed', params: { item: { command: `cat ${STAGE}/README.md`, cwd: STAGE } } }), STAGE, BRIDGE));
  assert.equal(back.params.item.cwd, BRIDGE);
  assert.equal(back.params.item.command, `cat ${BRIDGE}/README.md`);
  assert.equal(rewriteLine('{"a":1}', null, STAGE), '{"a":1}');
});

test('реле: первый ход подготовлен маршрутом; после turn/completed — возврат на опору; следующий turn/start — подготовка; отказ подготовки — ошибка мосту', async () => {
  const stdin = new PassThrough();
  const toChild: string[] = [];
  const toBridge: string[] = [];
  const order: string[] = [];
  let prepareOk = true;
  const relay = startCodexRelay({
    stdin, toChild: l => { toChild.push(l); order.push(`child:${JSON.parse(l).method ?? JSON.parse(l).id}`); }, endChild: () => {}, toBridge: l => { toBridge.push(l); },
    bridgeCwd: BRIDGE, stageCwd: STAGE,
    prepare: async () => { order.push('prepare'); return prepareOk ? { ok: true, message: '' } : { ok: false, message: 'Ход не запущен: синхронизация Mac: конфликт' }; },
    finish: async () => { order.push('finish'); },
    log() {},
  });
  const send = (m: unknown) => stdin.write(`${JSON.stringify(m)}\n`);
  const tick = () => new Promise(r => setTimeout(r, 15));
  send({ id: 1, method: 'thread/start', params: { cwd: BRIDGE } }); await tick();
  send({ id: 2, method: 'turn/start', params: { cwd: BRIDGE } }); await tick();
  assert.equal(JSON.parse(toChild[0]!).params.cwd, STAGE);
  relay.onChildLine(JSON.stringify({ method: 'turn/completed', params: { cwd: STAGE } })); await tick();
  assert.equal(JSON.parse(toBridge.at(-1)!).params.cwd, BRIDGE);
  send({ id: 3, method: 'turn/start', params: {} }); await tick();
  relay.onChildLine(JSON.stringify({ method: 'turn/completed', params: {} })); await tick();
  prepareOk = false;
  send({ id: 4, method: 'turn/start', params: {} }); await tick();
  stdin.end();
  await relay.pump;
  assert.deepEqual(order, ['child:thread/start', 'child:turn/start', 'finish', 'prepare', 'child:turn/start', 'finish', 'prepare']);
  const refused = JSON.parse(toBridge.at(-1)!);
  assert.equal(refused.id, 4);
  assert.match(refused.error.message, /конфликт/u);
});

test('песочница как у штатного Codex (0.3.0): sandbox/sandboxPolicy/сеть моста доходят до app-server без изменений, меняются только пути', async () => {
  const fromBridge = [
    { id: 1, method: 'thread/start', params: { cwd: BRIDGE, sandbox: 'danger-full-access', approvalPolicy: 'never', config: { foo: 1 } } },
    { id: 2, method: 'turn/start', params: { cwd: BRIDGE, sandboxPolicy: { type: 'workspaceWrite', writableRoots: [BRIDGE, `${BRIDGE}/.git`, '/root/.bb-machines/x/thread-storage/thr_s3'], networkAccess: true } } },
    { id: 3, method: 'turn/start', params: { sandboxPolicy: { type: 'dangerFullAccess' } } },
  ];
  const stdin = new PassThrough();
  const toChild: Record<string, any>[] = [];
  const relay = startCodexRelay({
    stdin, toChild: l => toChild.push(JSON.parse(l)), endChild: () => {}, toBridge: () => {},
    bridgeCwd: BRIDGE, stageCwd: STAGE,
    prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {},
  });
  for (const m of fromBridge) stdin.write(`${JSON.stringify(m)}\n`);
  await new Promise(r => setTimeout(r, 15));
  relay.onChildLine(JSON.stringify({ method: 'turn/completed', params: {} }));
  stdin.end();
  await relay.pump;
  assert.equal(toChild[0]!.params.sandbox, 'danger-full-access', 'режим моста не меняется');
  assert.deepEqual(toChild[0]!.params.config, { foo: 1 }, 'конфиг сессии без добавок каскада');
  assert.equal(toChild[0]!.params.approvalPolicy, 'never');
  assert.equal(toChild[1]!.params.sandboxPolicy.networkAccess, true, 'сеть — как прислал мост');
  assert.deepEqual(toChild[1]!.params.sandboxPolicy.writableRoots, [STAGE, `${STAGE}/.git`, '/root/.bb-machines/x/thread-storage/thr_s3'], 'корни записи — мостовые, пути проекта переведены на ступень');
  assert.deepEqual(toChild[2]!.params.sandboxPolicy, { type: 'dangerFullAccess' });
});


test('0.4.18: Codex получает вложения и steer без служебной метки, запись узнаёт её ID', async () => {
  const stdin = new PassThrough();
  let preparations = 0;
  const skill = { type: 'skill', name: 'example', path: '/test/skill' };
  const written: { message: { params: { input: unknown[] } }; receipt?: string }[] = [];
  const relay = startCodexRelay({
    stdin, toChild: (line, receipt) => { written.push({ message: JSON.parse(line), receipt }); },
    endChild() {}, toBridge() {}, bridgeCwd: BRIDGE, stageCwd: STAGE,
    attachmentPaths: { from: '/bridge/Attachments', to: '/stage/Attachments' },
    prepareFirstAttachments: true,
    prepare: async () => { preparations += 1; return { ok: true, message: '' }; }, finish: async () => {}, log() {},
  });
  const receipt = '1c5218aa-2071-46ac-af33-e034b140ddd1';
  const items = [{ type: 'text', text: 'просьба' }, { type: 'localImage', path: '/bridge/Attachments/image.png' }];
  const send = (method: string) => stdin.write(JSON.stringify({ method, params: { input: [...items, inputReceiptItem(receipt), skill] } }) + '\n');
  send('turn/start');
  send('turn/steer');
  stdin.end();
  await relay.pump;
  assert.equal(written.length, 2);
  assert.equal(preparations, 1);
  for (const entry of written) {
    assert.equal(entry.receipt, receipt);
    assert.deepEqual(entry.message.params.input, [items[0], { type: 'localImage', path: '/stage/Attachments/image.png' }, skill]);
  }
});
