import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseHooks, readCodexHooks } from './codex-hooks.ts';

const hook = (eventName: string, extra: object = {}) => ({ eventName, command: '"node" "/lib/context-mode/hook.mjs" --agent codex', enabled: true, isManaged: false, trustStatus: 'trusted', ...extra });
const answer = (...hooks: object[]) => ({ data: [{ cwd: '/root', hooks }] });

test('доверие хуков: ждущие, изменённые, чужие, выключенные и непонятный ответ', () => {
  assert.equal(parseHooks(answer(hook('preToolUse'), hook('stop'))).status, 'trusted');
  assert.deepEqual(parseHooks(answer(hook('preToolUse', { trustStatus: 'untrusted' }), hook('stop', { trustStatus: 'modified' }), hook('x'))).waiting, ['preToolUse', 'stop']);
  assert.equal(parseHooks(answer(hook('stop', { command: 'other', trustStatus: 'untrusted' }))).status, 'missing', 'чужие хуки не считаются');
  assert.equal(parseHooks(answer(hook('stop', { trustStatus: 'untrusted', enabled: false }), hook('x'))).status, 'trusted', 'выключенный — решение пользователя');
  assert.equal(parseHooks(answer(hook('stop', { trustStatus: undefined }))).status, 'unknown');
  assert.equal(parseHooks({ hooks: [] }).status, 'unknown');
});

test('codex app-server: ответ, отказ, молчание и выход — всегда результат, не «разрешены»', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-hooks-'));
  const fake = (name: string, body: string) => { const p = join(dir, name); writeFileSync(p, `#!${process.execPath}\n${body}`); chmodSync(p, 0o755); return p; };
  const server = (second: string) => `require('readline').createInterface({input:process.stdin}).on('line',l=>{const m=JSON.parse(l);const r=o=>console.log(JSON.stringify(o));if(m.id===1)r({id:1,result:{}});if(m.id===2)r(${second})})`;
  const opts = { env: process.env, cwd: dir, timeoutMs: 5_000 };
  const [ok, refused, gone, silent] = await Promise.all([
    readCodexHooks(fake('ok', server(`{id:2,result:${JSON.stringify(answer(hook('stop', { trustStatus: 'untrusted' })))}}`)), opts),
    readCodexHooks(fake('old', server(`{id:2,error:{message:'unknown method'}}`)), opts),
    readCodexHooks(fake('gone', 'process.exit(1)'), opts),
    readCodexHooks(fake('silent', 'setInterval(()=>{},1000)'), { ...opts, timeoutMs: 300 }),
  ]);
  assert.deepEqual([ok.status, ok.waiting], ['waiting', ['stop']]);
  assert.match(refused.detail!, /unknown method/u);
  assert.deepEqual([refused.status, gone.status, silent.status], ['unknown', 'unknown', 'unknown']);
  assert.equal((await readCodexHooks(join(dir, 'no-such'), opts)).status, 'unknown');
});
