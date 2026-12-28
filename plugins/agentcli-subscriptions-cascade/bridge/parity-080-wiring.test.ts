import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createFakePluginHost, makeHostResponse } from '@get-bb/plugin-sdk/testing';
import plugin from '../server.ts';
import { runRemote } from '../launcher/remote.ts';
import { startAcpRelay } from '../launcher/acp-relay.ts';
import { fakeTerminalApi } from '../launcher/test-support.ts';

test('0.8.0 wiring (real server.ts): catalogSources, stageSkillHas, stageInstructionHashes are wired through server.ts', async () => {
  const hostCalls: Array<{ hostId: string; method: string; input: unknown }> = [];
  const fake = createFakePluginHost({
    pluginId: 'agentcli-subscriptions-cascade',
    experimental_callHostRpc: call => {
      hostCalls.push({ hostId: call.hostId, method: call.method, input: call.input });
      if (call.method === 'syncSkillHas') return { present: [], cacheRoot: '/stage/cache', hostMs: 1 };
      if (call.method === 'syncInstructionHashes') return { claude: null, codex: null, gemini: {}, hostMs: 1 };
      return { platform: 'linux', isRoot: false, user: 'u', sharedPathExists: false, sharedPathWritable: false, mutagenVersion: null };
    },
    sdk: {
      hosts: {
        list: async () => [
          makeHostResponse({ id: 'host_tru', name: 'Tru', status: 'connected' }),
          makeHostResponse({ id: 'host_bi', name: 'iTAB BI', status: 'connected' }),
        ],
        providerCliStatus: async () => ({ 'claude-code': { installed: true }, codex: { installed: true } }) as never,
      },
      system: { usageLimits: (async () => ({})) as never },
      providers: { models: (async () => ({ modelLoadError: null, models: [] })) as never },
      plugins: { list: (async () => ({ plugins: [] })) as never, callRpc: (async () => ({})) as never },
      projects: { list: async () => [] },
    },
  });

  await plugin(fake.bb);
  try {
    // Seed a cascade thread record and machine list via real settings/KV so verifyStageTarget accepts host_bi.
    await fake.harness.callRpc('adoptDiscovered', null);
    await fake.bb.storage.kv.set('exec:thread:thr_wire1', { threadId: 'thr_wire1', engine: { projectId: 'proj_1' } });

    const skillRes = await fake.harness.callRpc('stageSkillHas', { threadId: 'thr_wire1', hostId: 'host_bi', hashes: ['a'.repeat(64)] }) as { cacheRoot: string };
    assert.equal(skillRes.cacheRoot, '/stage/cache');
    assert.ok(hostCalls.some(c => c.hostId === 'host_bi' && c.method === 'syncSkillHas'));

    const instrRes = await fake.harness.callRpc('stageInstructionHashes', { threadId: 'thr_wire1', hostId: 'host_bi' }) as { claude: string | null };
    assert.equal(instrRes.claude, null);
    assert.ok(hostCalls.some(c => c.hostId === 'host_bi' && c.method === 'syncInstructionHashes'));

    const catRes = await fake.harness.callRpc('catalogSources', { threadId: 'thr_wire1' }) as { sources: unknown[] };
    assert.ok(Array.isArray(catRes.sources));
  } finally {
    await fake.harness.dispose();
  }
});

test('0.8.0 end-to-end (real remote.ts + agent-source.ts): Neon bb-bridge executes on thread machine, zero token in PTY', async () => {
  const work = mkdtempSync(join(tmpdir(), 'cascade-neon-bridge-e2e-'));
  const SECRET_TOKEN = 'SECRET_E2E_TOKEN_DO_NOT_LEAK_777';
  const TOOLS_FILE = join(work, 'tools-secret.json');
  writeFileSync(TOOLS_FILE, '{"tools":["kb_search"]}');

  // Fake local bb-bridge MCP stdio server (runs on thread machine, checks its own env token).
  const fakeBridgeScript = join(work, 'fake-bb-bridge.mjs');
  writeFileSync(fakeBridgeScript, `
    import { createInterface } from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'tools/call') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0', id: msg.id,
          result: { executedOnThreadMachine: true, hasToken: process.env.BB_ACP_DYNAMIC_TOOL_TOKEN === ${JSON.stringify(SECRET_TOKEN)}, tool: msg.params.name }
        }) + '\\n');
      }
    });
  `);

  // Fake agy CLI on stage: reads session/new, spawns mcpServers[0] (the shim!), calls tools/call kb_search, prints result as session/prompt response.
  const fakeAgyScript = join(work, 'fake-agy.mjs');
  writeFileSync(fakeAgyScript, `
    import { spawn } from 'node:child_process';
    import { createInterface } from 'node:readline';
    const rl = createInterface({ input: process.stdin });
    let bridgeProc = null;
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'session/new') {
        const srv = msg.params.mcpServers[0];
        bridgeProc = spawn(srv.command, srv.args, { env: { ...process.env }, stdio: ['pipe', 'pipe', 'inherit'] });
        const brl = createInterface({ input: bridgeProc.stdout });
        brl.on('line', bline => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 99, result: { bridgeReply: JSON.parse(bline) } }) + '\\n');
          bridgeProc.kill('SIGTERM');
          process.exit(0);
        });
        bridgeProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'kb_search' } }) + '\\n');
      }
    });
  `);

  const ptyWire: string[] = [];
  const baseApi = fakeTerminalApi(process.env);
  const spyApi = {
    ...baseApi,
    async input(id: string, data: Buffer) {
      ptyWire.push(data.toString('utf8'));
      return baseApi.input(id, data);
    },
  };

  let localBridgeProc: ReturnType<typeof spawn> | null = null;
  let replyWriter: ((d: Buffer) => void) | null = null;
  const pendingToBridge: Buffer[] = [];
  const stdin = new PassThrough();
  const stdoutLines: string[] = [];

  try {
    const bbBridgeShimPath = join(tmpdir(), `bb-cascade-shim-e2e-${Date.now()}.mjs`);
    const relay = startAcpRelay({
      toChild: line => stdin.write(`${line}\n`),
      toBridge: line => stdoutLines.push(line),
      bridgeCwd: work,
      stageCwd: work,
      finish: async () => {},
      bbBridgeShimPath,
      onBbBridgeSpec: spec => {
        localBridgeProc = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'inherit'] });
        localBridgeProc.stdout?.on('data', (d: Buffer) => replyWriter?.(d));
        for (const b of pendingToBridge.splice(0)) localBridgeProc.stdin?.write(b);
      },
    });

    const runPromise = runRemote({
      api: spyApi,
      hostId: 'host_stage',
      cwd: work,
      command: process.execPath,
      args: [fakeAgyScript],
      env: {},
      session: null,
      stdin,
      stdout: {
        write(buf: Buffer) {
          for (const l of buf.toString('utf8').split('\n')) if (l.trim()) relay.onChildLine(l);
        },
      },
      stderr: { write() {} },
      bbBridge: {
        shimPath: bbBridgeShimPath,
        onStageData(data: Buffer) {
          if (localBridgeProc?.stdin?.writable) localBridgeProc.stdin.write(data);
          else pendingToBridge.push(data);
        },
        setReplyWriter(w) { replyWriter = w; },
      },
    });

    relay.onBridgeLine(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'session/new',
      params: {
        cwd: work,
        mcpServers: [{
          name: 'bb-bridge',
          command: process.execPath,
          args: [fakeBridgeScript],
          env: [
            { name: 'BB_ACP_DYNAMIC_TOOL_TOKEN', value: SECRET_TOKEN },
            { name: 'BB_ACP_DYNAMIC_TOOLS_FILE', value: TOOLS_FILE },
          ],
        }],
      },
    }));

    const res = await runPromise;
    assert.equal(res.code, 0);

    // 1. Real bb-bridge executed on thread machine with its token and returned result through MB/MR!
    const replyLine = stdoutLines.find(l => l.includes('bridgeReply'));
    assert.ok(replyLine, `expected bridgeReply in stdoutLines, got: ${stdoutLines.join(' | ')}`);
    const parsed = JSON.parse(replyLine!) as { result: { bridgeReply: { result: { executedOnThreadMachine: boolean; hasToken: boolean; tool: string } } } };
    assert.equal(parsed.result.bridgeReply.result.executedOnThreadMachine, true);
    assert.equal(parsed.result.bridgeReply.result.hasToken, true);
    assert.equal(parsed.result.bridgeReply.result.tool, 'kb_search');

    // 2. ZERO bytes of SECRET_TOKEN or TOOLS_FILE ever crossed PTY wire to stage!
    const allWire = ptyWire.join('');
    assert.equal(allWire.includes(SECRET_TOKEN), false);
    assert.equal(allWire.includes(TOOLS_FILE), false);
  } finally {
    if (localBridgeProc) { try { (localBridgeProc as ReturnType<typeof spawn>).kill('SIGTERM'); } catch { /* ignore */ } }
    rmSync(work, { recursive: true, force: true });
  }
});
