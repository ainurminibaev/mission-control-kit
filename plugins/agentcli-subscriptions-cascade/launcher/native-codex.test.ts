// 0.4.6: совместимость с настоящим штатным мостом Codex (артефакт из кэша демона этой
// машины). App-server «на паузе» (runParkedCodex) вместо codex: resume принят, ход
// открыт и закрыт ошибкой, которую штатный мост относит к rate-limit — так же, как
// настоящий исчерпанный лимит Codex. Артефакта нет (CI, другая машина) — пропуск.
// После обновления BB этот тест показывает, понимает ли новый мост форму отказа.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

function newestNativeCodex(): string | null {
  const root = join(process.env.BB_DATA_DIR ?? join(homedir(), '.bb'), 'plugin-host-artifacts', 'provider-codex');
  if (!existsSync(root)) return null;
  const found = readdirSync(root).map(d => join(root, d, 'host.mjs')).filter(p => existsSync(p)).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  return found[0] ?? null;
}

const DRIVER = `
const mod = await import(process.env.NATIVE_URL);
const bridge = mod.experimental_providerBridge;
const out = [];
process.stdout.write = chunk => { out.push(String(chunk)); return true; };
bridge.start?.({ pluginId: 'provider-codex', dataDir: process.env.DATA, tempDir: process.env.DATA });
const send = m => bridge.handleLine(JSON.stringify(m));
const wait = async (pred, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred(out.join(''))) return; await new Promise(r => setTimeout(r, 50)); } };
const options = { permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'automatic', permissionEscalation: 'ask' };
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 2, client: { name: 'bb', version: '0' } } });
await wait(t => t.includes('"id":1'), 5000);
send({ jsonrpc: '2.0', id: 2, method: 'thread/resume', params: { threadId: 'thr_t', providerThreadId: 'cx-9', cwd: process.env.DATA, instructionMode: 'append', options } });
await wait(t => t.includes('"id":2'), 15000);
send({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: 'thr_t', providerThreadId: 'cx-9', clientRequestId: 'creq_abcdefghij', input: [{ type: 'text', text: 'hi' }], options } });
await wait(t => t.includes('turn.boundary'), 15000);
process.stderr.write(JSON.stringify(out.join('').split('\\n').filter(Boolean)));
process.exit(0);
`;

test('штатный мост Codex принимает ход-лимит «на паузе» как rate-limit (если артефакт есть на машине)', async t => {
  const native = newestNativeCodex();
  if (!native) { t.skip('нет артефакта штатного моста Codex на этой машине'); return; }
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cxn-')));
  mkdirSync(join(dir, 'data'));
  const relay = pathToFileURL(join(import.meta.dirname, 'codex-relay.ts')).href;
  writeFileSync(join(dir, 'parked.mjs'), `const { runParkedCodex } = await import(${JSON.stringify(relay)});\nawait runParkedCodex({ stdin: process.stdin, toBridge: l => process.stdout.write(l + '\\n'), message: 'Лимиты исчерпаны на всех ступенях — жду сброса.', log: () => {} });\n`);
  writeFileSync(join(dir, 'app-server.sh'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, 'parked.mjs'))}\n`);
  chmodSync(join(dir, 'app-server.sh'), 0o755);
  writeFileSync(join(dir, 'driver.mjs'), DRIVER);
  const child = spawn(process.execPath, [join(dir, 'driver.mjs')], {
    env: { ...process.env, NATIVE_URL: pathToFileURL(native).href, DATA: join(dir, 'data'), BB_CODEX_BRIDGE_APP_SERVER_COMMAND: join(dir, 'app-server.sh'), BB_CODEX_BRIDGE_APP_SERVER_ARGS: '[]' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let err = '';
  child.stderr!.on('data', d => { err += String(d); });
  await new Promise(resolve => child.on('close', resolve));
  const lines = (JSON.parse(err.slice(err.indexOf('['))) as string[]).map(l => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual((lines.find(m => m.id === 2) as { result?: unknown }).result, { providerThreadId: 'cx-9', sessionRestorable: true }, 'resume принят');
  const deltas = lines.filter(m => m.method === 'thread/delta').flatMap(m => (m.params as { deltas: Record<string, unknown>[] }).deltas);
  const error = deltas.find(d => d.kind === 'provider.error');
  assert.equal((error?.errorInfo as { category?: string } | undefined)?.category, 'rate-limit', JSON.stringify(deltas).slice(0, 800));
  assert.equal(error?.willRetry, false);
  assert.equal(deltas.find(d => d.kind === 'turn.boundary')?.status, 'failed');
});
