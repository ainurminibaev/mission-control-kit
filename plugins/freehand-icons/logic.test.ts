import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { files } from './component.generated.ts';
import { busy, compare, newest, parseCheck } from './logic.ts';
test('встроенный установщик совпадает с plugins/freehand-acp, коммит один', () => {
  execFileSync('node', ['scripts/embed.mjs', '--check'], { cwd: import.meta.dirname });
  const sha = (f: string) => /PINNED_FREEHAND_SHA = "(\w{40})"/.exec(files[f]!)![1];
  assert.equal(sha('install.py'), sha('freehand_acp_shim.py'));
});
test('ответ установщика: версия, готовность, отсутствие, мусор', () => {
  assert.deepEqual(parseCheck('{"ok":true,"freehand":{"freehandVersion":"freehand 0.2.0"}}'), { installed: true, version: '0.2.0', ok: true, error: null });
  assert.equal(parseCheck('{"ok":false,"freehand":{"freehandVersion":null}}').installed, false);
  assert.match(parseCheck('Traceback').error!, /не ответил/);
});
test('открытый тред Freehand виден, проверка и посторонние процессы — нет', () => {
  assert.ok(busy('python3 /root/.local/bin/freehand-acp-shim --family codex'));
  assert.ok(busy('/x/python /root/.local/bin/freehand --provider openai-chat --model m acp'));
  assert.ok(!busy('python3 /root/.local/bin/freehand-acp-shim --check\nvim freehand notes\n/x/.bb/freehand-icons/host.js'));
});
test('последний выпуск — по номеру, без черновиков', () => {
  assert.equal(newest([{ tag_name: 'v0.2.0' }, { tag_name: 'v0.10.0', prerelease: true }, { tag_name: 'v9.0.0', draft: true }, { tag_name: 'x' }]), '0.10.0');
  assert.equal(newest({ message: 'rate limit' }), null);
  assert.ok(compare('0.2.0', '0.10.0') < 0);
});
