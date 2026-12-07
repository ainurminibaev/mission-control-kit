import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { imageDir, remoteImages } from './remote-images.ts';
import { stageImageRead, STAGE_IMAGE_MAX_BYTES } from '../sync/stage-image.ts';

const same = (p: string) => p;

test('0.6.12: Codex imageView с машины ступени — путь копии в папке треда, файл докачивается один раз', () => {
  const fetched: [string, string][] = [];
  const images = remoteImages('/store/cascade-images', async (path, local) => { fetched.push([path, local]); }, () => false);
  const item = (method: string) => JSON.stringify({ method, params: { threadId: 't', turnId: 'u', item: { type: 'imageView', id: 'call_1', path: '/tmp/shot.png' } } });
  const a = JSON.parse(images.codexLine(item('item/started'), same));
  const b = JSON.parse(images.codexLine(item('item/completed'), same));
  assert.match(a.params.item.path, /^\/store\/cascade-images\/[0-9a-f]{12}-shot\.png$/u);
  assert.equal(b.params.item.path, a.params.item.path, 'started и completed — один путь');
  assert.deepEqual(fetched, [['/tmp/shot.png', a.params.item.path]]);
  const other = JSON.stringify({ method: 'item/completed', params: { item: { type: 'commandExecution', id: 'x' } } });
  assert.equal(images.codexLine(other, same), other);
});

test('0.6.12: файл уже есть на машине треда (по переведённому пути) — строка Codex как есть', () => {
  const images = remoteImages('/s', async () => { throw new Error('не должен качать'); }, p => p === '/home/bb/proj/a.png');
  const line = JSON.stringify({ method: 'item/completed', params: { item: { type: 'imageView', id: 'c', path: '/srv/proj/a.png' } } });
  assert.equal(images.codexLine(line, p => p.replace('/srv/proj', '/home/bb/proj')), line);
});

test('0.6.12: Neon (ACP) read картинки — locations и rawInput на копию; не read — как есть', () => {
  const fetched: string[] = [];
  const images = remoteImages('/s', async path => { fetched.push(path); }, () => false);
  const call = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', title: 'Read', locations: [{ path: '/tmp/a.png' }], rawInput: { absolute_path: '/tmp/a.png' } } } });
  const out = JSON.parse(images.acpLine(call, same));
  assert.ok(out.params.update.locations[0].path.startsWith('/s/'));
  assert.equal(out.params.update.rawInput.absolute_path, out.params.update.locations[0].path);
  const done = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'r1', status: 'completed', locations: [{ path: '/tmp/a.png' }] } } });
  assert.equal(JSON.parse(images.acpLine(done, same)).params.update.locations[0].path, out.params.update.locations[0].path);
  assert.deepEqual(fetched, ['/tmp/a.png']);
  const edit = JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'edit', locations: [{ path: '/tmp/b.png' }] } } });
  assert.equal(images.acpLine(edit, same), edit);
});

test('0.6.12: папка копий — хранилище треда, без него временная папка', () => {
  assert.equal(imageDir('/st/thr_1', 'thr_1'), '/st/thr_1/cascade-images');
  assert.ok(imageDir(undefined, 'thr_1').endsWith(join('bb-cascade-images', 'thr_1')));
});

test('0.6.12: хост отдаёт только картинки по абсолютному пути, кусками', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-img-'));
  writeFileSync(join(dir, 'a.png'), Buffer.from('PNGDATA'));
  writeFileSync(join(dir, 'secret.txt'), 'x');
  const out = await stageImageRead(join(dir, 'a.png'), 3, 1024);
  assert.equal(out.size, 7);
  assert.equal(Buffer.from(out.data!, 'base64').toString(), 'DATA');
  assert.deepEqual(await stageImageRead(join(dir, 'secret.txt'), 0, 10), { size: null, data: null });
  assert.deepEqual(await stageImageRead('a.png', 0, 10), { size: null, data: null });
  assert.deepEqual(await stageImageRead(join(dir, 'nope.png'), 0, 10), { size: null, data: null });
  assert.ok(STAGE_IMAGE_MAX_BYTES >= 1024 * 1024);
});
