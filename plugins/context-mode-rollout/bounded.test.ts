import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { STOPPED_CODE, TooBigError, readHead, readTextCapped, runBounded } from './bounded.ts';
import { agyTarget, ensureAgyRules, probeMcp } from './mcp-targets.ts';

const node = process.execPath;
const env = process.env;
// A child that never stops writing (as a binary decoded into a 480 MB string did to the worker).
const FLOOD = 'const b = Buffer.alloc(1 << 16, 120); const w = () => { while (process.stdout.write(b)); process.stdout.once("drain", w); }; w();';

test('run: normal output and exit code pass through', async () => {
  const r = await runBounded(node, ['-e', 'process.stdout.write("hi"); process.stderr.write("err"); process.exit(3)'], { env, timeoutMs: 10_000 });
  assert.deepEqual([r.code, r.stdout, r.stderr, r.stopped], [3, 'hi', 'err', undefined]);
  const missing = await runBounded('/nonexistent/cmr-cmd', [], { env, timeoutMs: 5_000 });
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /ENOENT/u);
});

test('run: endless stdout is cut at the limit, the child is stopped with a reason', async () => {
  const before = process.memoryUsage().heapUsed;
  const started = Date.now();
  const r = await runBounded(node, ['-e', FLOOD], { env, timeoutMs: 60_000, maxBytes: 1024 * 1024 });
  assert.equal(r.code, STOPPED_CODE);
  assert.match(r.stopped!, /stdout больше 1 МБ — процесс остановлен/u);
  assert.ok(r.stderr.endsWith(r.stopped!), 'reason is the stderr tail callers print');
  assert.ok(r.stdout.length <= 1024 * 1024);
  assert.ok(Date.now() - started < 20_000, 'stopped long before the deadline');
  assert.ok(process.memoryUsage().heapUsed - before < 64 * 1024 * 1024);
});

test('run: deadline stops a hung child; abort too', async () => {
  const r = await runBounded(node, ['-e', 'setInterval(() => {}, 1000)'], { env, timeoutMs: 500 });
  assert.equal(r.code, STOPPED_CODE);
  assert.match(r.stopped!, /не завершился за 1 с/u);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const a = await runBounded(node, ['-e', 'setInterval(() => {}, 1000)'], { env, timeoutMs: 60_000, signal: ac.signal });
  assert.match(a.stopped!, /прервана/u);
});

test('agy mcp list that floods: read() throws the reason instead of growing the heap', async () => {
  const ctx = { home: tmpdir(), which: async () => null, run: (cmd: string, args: string[]) => runBounded(node, ['-e', FLOOD, cmd, ...args], { env, timeoutMs: 30_000, maxBytes: 512 * 1024 }) };
  await assert.rejects(agyTarget('antigravity-cli', 'agy').read(ctx), /agy mcp list: .*больше 0\.5 МБ/u);
});

test('MCP probe: a server that floods without a newline or keeps printing is stopped with FAIL reason', async () => {
  const cwd = tmpdir();
  await assert.rejects(probeMcp({ command: node, args: ['-e', FLOOD] }, 'agy', env, cwd, 30_000, 1024 * 1024), /MCP-сервер выдал больше 1 МБ/u);
  const lines = 'const w = () => { while (process.stdout.write("{\\"jsonrpc\\":\\"2.0\\"}\\n")); process.stdout.once("drain", w); }; w();';
  await assert.rejects(probeMcp({ command: node, args: ['-e', lines] }, 'agy', env, cwd, 30_000, 1024 * 1024), /MCP-сервер выдал больше 1 МБ/u);
  // Server that exits at once: no unhandled EPIPE, a plain FAIL.
  await assert.rejects(probeMcp({ command: node, args: ['-e', 'process.exit(5)'] }, 'agy', env, cwd, 10_000), /завершился \(5\)/u);
});

test('files: wrapper head only, big config and rules files are not read whole', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cmr-bounded-'));
  try {
    // A sparse 300 MB "binary" (agy on UA is a 318 MB ELF): only the head is read.
    const bin = join(dir, 'agy');
    const h = await open(bin, 'w');
    await h.write(Buffer.from('\u007fELF'), 0, 4, 0);
    await h.truncate(300 * 1024 * 1024);
    await h.close();
    const before = process.memoryUsage().heapUsed;
    assert.equal((await readHead(bin, 64 * 1024)).length <= 64 * 1024, true);
    assert.ok(process.memoryUsage().heapUsed - before < 32 * 1024 * 1024);
    await assert.rejects(readTextCapped(bin), TooBigError);
    const small = join(dir, 'c.json');
    writeFileSync(small, '{"a":1}');
    assert.equal(await readTextCapped(small), '{"a":1}');
    // An oversized rules file is treated as the user's own and left alone.
    const rulesDir = join(dir, 'home', '.gemini', 'config', 'rules');
    const rules = join(rulesDir, 'context-mode.md');
    await (await import('node:fs/promises')).mkdir(rulesDir, { recursive: true });
    const r = await open(rules, 'w'); await r.truncate(5 * 1024 * 1024); await r.close();
    assert.equal((await ensureAgyRules(join(dir, 'home'), '---\ntrigger: always_on\n---\n', true)).state, 'foreign');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
