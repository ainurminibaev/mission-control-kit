import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stageImages } from './stage-images.ts';

const read = (id: string, path: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: path } }] } });
const result = (id: string, data: string | null) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id,
  content: data === null ? 'File does not exist.' : [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] } });
const pass = (images: ReturnType<typeof stageImages>, message: object) => images!.line(JSON.stringify(message), message as Record<string, unknown>);

test('0.6.12: картинка с чужой ступени — мост получает путь в папке треда, байты записаны туда', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cascade-img-'));
  const images = stageImages(dir, () => false);
  const shown = JSON.parse(pass(images, read('toolu_1', '/tmp/cu-agents/06-repeat-on.png')));
  const local = shown.message.content[0].input.file_path as string;
  assert.ok(local.startsWith(dir) && local.endsWith('-06-repeat-on.png'), local);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const line = JSON.stringify(result('toolu_1', bytes.toString('base64')));
  assert.equal(pass(images, result('toolu_1', bytes.toString('base64'))), line, 'ответ инструмента не меняется');
  assert.deepEqual(readFileSync(local), bytes);
});

test('0.6.12: файл есть на машине треда, не картинка или нет папки треда — строка как есть', () => {
  const here = stageImages('/x', () => true);
  const message = read('toolu_2', '/srv/p/a.png');
  assert.equal(pass(here, message), JSON.stringify(message));
  const text = read('toolu_3', '/tmp/notes.md');
  assert.equal(pass(stageImages('/x', () => false), text), JSON.stringify(text));
  assert.equal(stageImages(undefined), null);
});

test('0.6.12: Read картинки завершился ошибкой — файл не пишется, ничего не падает', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cascade-img-'));
  const images = stageImages(dir, () => false);
  const local = JSON.parse(pass(images, read('toolu_4', '/tmp/missing.png'))).message.content[0].input.file_path as string;
  pass(images, result('toolu_4', null));
  assert.throws(() => readFileSync(local));
});
