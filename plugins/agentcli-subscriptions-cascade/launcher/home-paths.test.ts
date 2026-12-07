// 0.6.13: пути проекта ступени в выводе агента → копия проекта на машине треда.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { pathMapper, relayPairs } from './path-map.ts';
import { startAcpRelay } from './acp-relay.ts';
import { startCodexRelay } from './codex-relay.ts';
import { homeProjectPaths } from '../sync/service.ts';

// Живой случай: тред на iTAB в /home/bb, опора Tru (/srv/projects/x, подключена в /opt/bbfs/x),
// копия проекта на iTAB — /opt/bbfs/x. Агент Neon на Tru писал ссылки /srv/projects/x/….
const BRIDGE = '/home/bb';
const STAGE = '/opt/bbfs/x';
const REAL = '/srv/projects/x';
const HOME = '/opt/bbfs/x';
const ctx = {
  anchor: { hostId: 'tru', label: 'Tru', sharedPath: '/opt/bbfs' },
  anchorRealPath: REAL,
  executors: [{ hostId: 'itab', label: 'iTAB', sharedPath: '/opt/bbfs/', pathTranslation: false }],
  retired: [],
  slug: 'x',
} as never;

test('0.6.13: homeProjectPaths — точка подключения и настоящая папка опоры → копия на машине треда', () => {
  // Копия на iTAB совпадает с точкой подключения на Tru — пара только для настоящей папки.
  assert.deepEqual(homeProjectPaths(ctx, 'itab', 'tru'), [{ from: REAL, to: HOME }]);
  const other = { ...(ctx as object), executors: [{ hostId: 'mac', label: 'Mac', sharedPath: '/Users/example/bbfs', pathTranslation: false }] } as never;
  assert.deepEqual(homeProjectPaths(other, 'mac', 'tru'), [{ from: REAL, to: '/Users/example/bbfs/x' }, { from: STAGE, to: '/Users/example/bbfs/x' }]);
  // Ступень — исполнитель, тред на опоре: реплика исполнителя → настоящая папка.
  assert.deepEqual(homeProjectPaths(other, 'tru', 'mac'), [{ from: '/Users/example/bbfs/x', to: REAL }]);
  assert.equal(homeProjectPaths(ctx, 'tru', 'tru'), null);
  assert.equal(homeProjectPaths(ctx, 'unknown', 'tru'), null);
});

test('0.6.13: relayPairs — путь внутри проекта → копия, сама папка ступени → папка моста, хранилище не задето', () => {
  const pairs = [{ from: '/home/bb/.bb-machines/s/thread-storage/thr_1', to: '/root/.bb-machines/s/thread-storage/thr_1' }, { from: BRIDGE, to: STAGE }];
  const both = relayPairs(pairs, [{ from: REAL, to: HOME }]);
  const back = pathMapper(both.back);
  const text = `[1440](file://${REAL}/docs/a.png) и ${STAGE}/src/b.ts`;
  assert.equal(back.value(text), `[1440](file://${HOME}/docs/a.png) и ${BRIDGE}/src/b.ts`, 'точка подключения без пары — как раньше, в папку моста');
  assert.equal(back.value(REAL), HOME);
  assert.equal(back.value(STAGE), BRIDGE, 'cwd ответа — папка моста');
  assert.equal(back.value('/root/.bb-machines/s/thread-storage/thr_1/n.md'), '/home/bb/.bb-machines/s/thread-storage/thr_1/n.md');
  // С парой точки подключения (Mac как машина треда): пути внутри → копия, сама папка → мост.
  const mac = pathMapper(relayPairs([{ from: BRIDGE, to: STAGE }], [{ from: STAGE, to: '/Users/example/bbfs/x' }]).back);
  assert.equal(mac.value(`${STAGE}/docs/a.png`), '/Users/example/bbfs/x/docs/a.png');
  assert.equal(mac.value(STAGE), BRIDGE);
  // Вперёд: путь копии на машине треда → папка ступени.
  assert.equal(pathMapper(relayPairs([{ from: BRIDGE, to: STAGE }], [{ from: REAL, to: '/Users/example/bbfs/x' }]).forward).value('/Users/example/bbfs/x/a.md'), `${REAL}/a.md`);
});

test('0.6.13: реле ACP — ссылка агента на файл проекта в session/update ведёт в копию на машине треда', async () => {
  const out: string[] = [];
  const relay = startAcpRelay({ toChild: () => {}, toBridge: l => out.push(l), bridgeCwd: BRIDGE, stageCwd: STAGE, homePaths: [{ from: REAL, to: HOME }], finish: async () => {} });
  relay.onChildLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[1440×900](file://${REAL}/docs/o.png)` } } } }));
  await relay.drained();
  assert.equal(JSON.parse(out[0]!).params.update.content.text, `[1440×900](file://${HOME}/docs/o.png)`);
});

test('0.6.13: реле Codex — agentMessage со ссылкой в проект → копия; cwd — папка моста', async () => {
  const stdin = new PassThrough();
  const out: string[] = [];
  const relay = startCodexRelay({ stdin, toChild: () => {}, endChild: () => {}, toBridge: l => out.push(l), bridgeCwd: BRIDGE, stageCwd: STAGE, homePaths: [{ from: REAL, to: '/Users/example/bbfs/x' }, { from: STAGE, to: '/Users/example/bbfs/x' }], prepare: async () => ({ ok: true, message: '' }), finish: async () => {}, log() {} });
  relay.onChildLine(JSON.stringify({ method: 'item/completed', params: { item: { type: 'agentMessage', text: `см. ${STAGE}/docs/a.png и ${REAL}/b.md` } } }));
  relay.onChildLine(JSON.stringify({ id: 1, result: { cwd: STAGE } }));
  await new Promise(r => setTimeout(r, 15));
  stdin.end(); await relay.pump;
  assert.equal(JSON.parse(out[0]!).params.item.text, 'см. /Users/example/bbfs/x/docs/a.png и /Users/example/bbfs/x/b.md');
  assert.equal(JSON.parse(out[1]!).result.cwd, BRIDGE);
});

test('0.6.13: реле ACP — путь, разрезанный между кусками ответа, всё равно переводится; хвост уходит перед концом хода', async () => {
  const out: string[] = [];
  const relay = startAcpRelay({ toChild: () => {}, toBridge: l => out.push(l), bridgeCwd: BRIDGE, stageCwd: STAGE, homePaths: [{ from: REAL, to: HOME }], finish: async () => {} });
  relay.onBridgeLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/prompt', params: { sessionId: 's', prompt: [] } }));
  const piece = (text: string) => relay.onChildLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }));
  piece('см. [a](file:///srv/proj'); piece('ects/x/docs/a.png) и ещё'); piece(' текст /sr');
  relay.onChildLine(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn' } }));
  await relay.drained();
  const texts = out.map(l => JSON.parse(l)).filter(m => m.method).map(m => m.params.update.content.text as string);
  assert.equal(texts.join(''), `см. [a](file://${HOME}/docs/a.png) и ещё текст /sr`);
  assert.equal(JSON.parse(out.at(-1)!).id, 7, 'ответ на prompt — последним, после хвоста');
});
