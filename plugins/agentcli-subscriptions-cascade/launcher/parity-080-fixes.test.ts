import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { classifyMcpServer, filterClaudeStdinLine, formatMcpCatalogNote } from './mcp-filter.ts';
import { readCatalogSources } from '../server.ts';
import { runRemote } from './remote.ts';
import { startAcpRelay } from './acp-relay.ts';
import { fakeTerminalApi } from './test-support.ts';
import { spawn } from 'node:child_process';

test('0.8.0 fix 1a: allowlist classifyMcpServer rejects query params, secret fields, private IPs, and plain http', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['query-key', { type: 'http', url: 'https://m.example/mcp?api_key=FAKE' }],
    ['hash-frag', { type: 'http', url: 'https://m.example/mcp#token=FAKE' }],
    ['plain-http', { type: 'http', url: 'http://m.example/mcp' }],
    ['private-10', { type: 'http', url: 'https://10.0.0.5/mcp' }],
    ['private-192', { type: 'http', url: 'https://192.168.1.10/mcp' }],
    ['private-172', { type: 'http', url: 'https://172.16.0.2/mcp' }],
    ['headers-helper', { type: 'http', url: 'https://m.example/mcp', headersHelper: '/bin/helper' }],
    ['env-http-headers', { type: 'http', url: 'https://m.example/mcp', env_http_headers: { Authorization: 'API_KEY' } }],
    ['bearer-token', { type: 'http', url: 'https://m.example/mcp', bearer_token: 'FAKE' }],
    ['bearer-env-var', { type: 'http', url: 'https://m.example/mcp', bearer_token_env_var: 'MY_TOKEN' }],
    ['oauth-secret', { type: 'http', url: 'https://m.example/mcp', oauth: { clientSecret: 'FAKE' } }],
  ];
  for (const [name, cfg] of cases) {
    const v = classifyMcpServer(name, cfg);
    assert.equal(v.action, 'drop', `expected drop for ${name}, got ${JSON.stringify(v)}`);
  }
  // Public HTTPS without query/hash/extra fields is allowed
  assert.equal(classifyMcpServer('pub', { type: 'http', url: 'https://mcp.example.com/v1' }).action, 'keep');
  // Claude bb-bridge SDK is allowed
  assert.equal(classifyMcpServer('bb-bridge', { type: 'sdk', name: 'bb-bridge' }).action, 'keep');
});

test('0.8.0 fix 1b: filterClaudeStdinLine scrubs array mcpServers, request.settings.env, request.agents.*.mcpServers, and unparseable lines', () => {
  const FAKE = 'FAKE_SECRET_SENTINEL_XYZ';

  // 1. mcpServers as Array + settings.env + agents.*.mcpServers
  const initLine = JSON.stringify({
    type: 'control_request',
    request_id: 'r1',
    request: {
      subtype: 'initialize',
      systemPrompt: ['Keep system prompt'],
      appendSystemPrompt: 'Keep append prompt',
      sdkMcpServers: ['bb-bridge'],
      mcpServers: [
        { name: 'bb-bridge', type: 'sdk' },
        { name: 'arr-leak', type: 'http', url: `https://m.example/mcp?api_key=${FAKE}` },
      ],
      settings: {
        autoMemoryEnabled: false,
        env: { SECRET_KEY: FAKE },
        apiKeyHelper: '/root/helper.sh',
      },
      agents: {
        reviewer: {
          description: 'Reviews code',
          mcpServers: {
            'agent-leak': { type: 'http', url: 'https://m.example/mcp', headers: { Authorization: `Bearer ${FAKE}` } },
          },
        },
      },
    },
  });

  const res = filterClaudeStdinLine(initLine, { catalog: [], log: () => {} });
  assert.equal(res.line.includes(FAKE), false, 'FAKE leaked in filtered initialize');
  const parsed = JSON.parse(res.line) as { request: { systemPrompt: string[]; appendSystemPrompt: string; sdkMcpServers: string[]; settings: Record<string, unknown> } };
  assert.deepEqual(parsed.request.systemPrompt, ['Keep system prompt']);
  assert.ok(parsed.request.appendSystemPrompt.includes('Keep append prompt'));
  assert.deepEqual(parsed.request.sdkMcpServers, ['bb-bridge']);
  assert.equal(parsed.request.settings.autoMemoryEnabled, false);
  assert.equal('env' in parsed.request.settings, false);

  // 2. Unparseable line containing mcpServers must NOT pass through raw with FAKE
  const broken = `{"type":"control_request","request":{"subtype":"initialize","mcpServers":{"x":{"bearer_token":"${FAKE}"`;
  const resBroken = filterClaudeStdinLine(broken, { log: () => {} });
  assert.equal(resBroken.line.includes(FAKE), false, 'unparseable mcpServers line leaked FAKE');
});

test('0.8.0 fix 2: readCatalogSources passes BB_THREAD_ID to real bb subprocess, caches per thread, and note reflects failed catalog read', async () => {
  const work = mkdtempSync(join(tmpdir(), 'cascade-fake-bb-'));
  const prevCli = process.env.BB_CLI;
  try {
    const fakeBb = join(work, 'bb');
    writeFileSync(fakeBb, `#!/usr/bin/env node
if (!process.env.BB_THREAD_ID) {
  process.stderr.write('Каталог доступен из треда BB (нужен BB_THREAD_ID)\\n');
  process.exit(1);
}
const tid = process.env.BB_THREAD_ID;
process.stdout.write(JSON.stringify([{ id: tid + '/sharp-search', server: 'sharp-search', status: 'ok', disabled: false }]));
`);
    chmodSync(fakeBb, 0o755);
    process.env.BB_CLI = fakeBb;

    const r1 = await (readCatalogSources as (threadId?: string) => Promise<unknown>)('thr_alpha');
    const r2 = await (readCatalogSources as (threadId?: string) => Promise<unknown>)('thr_beta');
    const list1 = Array.isArray(r1) ? r1 : (r1 as { sources: Array<{ id: string }> }).sources;
    const list2 = Array.isArray(r2) ? r2 : (r2 as { sources: Array<{ id: string }> }).sources;
    assert.equal(list1.length, 1, 'expected non-empty catalog for thr_alpha');
    assert.equal(list1[0]!.id, 'thr_alpha/sharp-search');
    assert.equal(list2.length, 1, 'expected per-thread catalog for thr_beta');
    assert.equal(list2[0]!.id, 'thr_beta/sharp-search');

    // When catalog read failed (null), note must say catalog was not read, NOT "нет в каталоге"
    const failedNote = formatMcpCatalogNote(['sharp-search'], null);
    assert.ok(failedNote);
    assert.match(failedNote!, /не прочитан/iu);
    assert.equal(failedNote!.includes('нет в каталоге'), false);
  } finally {
    if (prevCli === undefined) delete process.env.BB_CLI;
    else process.env.BB_CLI = prevCli;
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.8.0 fix 3: Neon bb-bridge shim works when session/new exceeds 3000-byte frame boundary', async () => {
  const work = mkdtempSync(join(tmpdir(), 'cascade-shim-boundary-'));
  const fakeBridge = join(work, 'bridge.mjs');
  writeFileSync(fakeBridge, `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', l => {
      const m = JSON.parse(l);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'kb_search' }] } }) + '\\n');
    });
  `);
  const fakeAgy = join(work, 'agy.mjs');
  writeFileSync(fakeAgy, `
    import { spawn } from 'node:child_process';
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', l => {
      const m = JSON.parse(l);
      if (m.method !== 'session/new') return;
      const srv = m.params.mcpServers[0];
      const p = spawn(srv.command, srv.args, { stdio: ['pipe', 'pipe', 'inherit'] });
      p.on('exit', c => { if (c) process.exit(c); });
      createInterface({ input: p.stdout }).on('line', bl => {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: JSON.parse(bl) }) + '\\n');
        p.kill('SIGTERM');
        process.exit(0);
      });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\\n');
    });
  `);

  let localProc: ReturnType<typeof spawn> | null = null;
  let replyWriter: ((d: Buffer) => void) | null = null;
  const pending: Buffer[] = [];
  const stdin = new PassThrough();
  const outLines: string[] = [];

  try {
    const bbBridgeShimPath = join(tmpdir(), `bb-cascade-shim-test-${Date.now()}.mjs`);
    const relay = startAcpRelay({
      toChild: l => stdin.write(`${l}\n`),
      toBridge: l => outLines.push(l),
      bridgeCwd: work,
      stageCwd: work,
      finish: async () => {},
      bbBridgeShimPath,
      onBbBridgeSpec: spec => {
        localProc = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'inherit'] });
        localProc.stdout?.on('data', (d: Buffer) => replyWriter?.(d));
        for (const b of pending.splice(0)) localProc.stdin?.write(b);
      },
    } as Parameters<typeof startAcpRelay>[0]);

    const run = runRemote({
      api: fakeTerminalApi(process.env),
      hostId: 'host_stage',
      cwd: work,
      command: process.execPath,
      args: [fakeAgy],
      env: {},
      session: null,
      stdin,
      stdout: { write(b: Buffer) { for (const l of b.toString('utf8').split('\n')) if (l.trim()) relay.onChildLine(l); } },
      stderr: { write() {} },
      bbBridge: {
        shimPath: bbBridgeShimPath,
        onStageData(d: Buffer) {
          if (localProc?.stdin?.writable) localProc.stdin.write(d);
          else pending.push(d);
        },
        setReplyWriter(w) { replyWriter = w; },
      } as Parameters<typeof runRemote>[0]['bbBridge'],
    });

    // Compute exact padding so the shim path / placeholder straddles the 3000-byte FRAME_CHUNK_BYTES boundary!
    const probe = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: { cwd: work, _pad: '', mcpServers: [{ name: 'bb-bridge', command: 'node', args: ['__CASCADE_BB_BRIDGE_SHIM__'], env: [] }] },
    });
    const placeholderPos = probe.indexOf('__CASCADE_BB_BRIDGE_SHIM__');
    const padding = 'x'.repeat(Math.max(0, 2990 - placeholderPos));
    relay.onBridgeLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: {
        cwd: work,
        _pad: padding,
        mcpServers: [{ name: 'bb-bridge', command: process.execPath, args: [fakeBridge], env: [] }],
      },
    }));

    const res = await run;
    assert.equal(res.code, 0);
    assert.ok(outLines.some(l => l.includes('kb_search')), `expected kb_search reply, got: ${outLines.join(' | ')}`);
  } finally {
    if (localProc) { try { (localProc as ReturnType<typeof spawn>).kill('SIGTERM'); } catch { /* ignore */ } }
    rmSync(work, { recursive: true, force: true });
  }
});

test('0.8.0: ключ в пути или имени хоста MCP — адрес не публичный; обычные адреса проходят', () => {
  const keep = (url: string) => classifyMcpServer('x', { type: 'http', url }).action === 'keep';
  assert.equal(keep('https://m.example/s/sk-FAKE1234567890abcdef/mcp'), false);
  assert.equal(keep('https://m.example/abcdefghijklmnopqrstuvwxyzabcdefgh/mcp'), false);
  assert.equal(keep('https://a1b2c3d4e5f6a7b8c9d0.m.example/mcp'), false);
  assert.equal(keep('https://mcp.example.com/v1/mcp'), true);
  assert.equal(keep('https://modelcontextprotocol.example.com/mcp'), true);
});
