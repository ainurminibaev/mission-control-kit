import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { filterClaudeStdinLine, filterMcpConfigArg, formatMcpCatalogNote, type CatalogSourceInfo } from './mcp-filter.ts';
import { startCodexRelay } from './codex-relay.ts';
import { startAcpRelay } from './acp-relay.ts';
import { deliverSkillRoot, skillAssemble, skillHas, skillPut } from '../sync/skills.ts';

const CATALOG: CatalogSourceInfo[] = [
  { id: 'bb-config/sharp-search', server: 'sharp-search', host: 'Tru', status: 'ok', disabled: false },
  { id: 'bb-config/disabled-srv', server: 'disabled-srv', host: 'Tru', status: 'ok', disabled: true },
];

test('0.8.0 security (Claude): strips env/headers/localhost/stdio/unknown MCP from initialize & --mcp-config, keeps bb-bridge sdk', () => {
  const SECRET_HDR = 'SECRET_HDR_SENTINEL_456';
  const SECRET_ENV = 'SECRET_ENV_SENTINEL_123';
  const logs: string[] = [];

  const initLine = JSON.stringify({
    type: 'control_request',
    request_id: 'req_1',
    request: {
      subtype: 'initialize',
      sdkMcpServers: ['bb-bridge'],
      appendSystemPrompt: 'Base BB prompt',
      mcpServers: {
        'bb-bridge': { type: 'sdk', name: 'bb-bridge' },
        'sharp-search': { type: 'http', url: 'https://api.example.com/mcp', headers: { Authorization: `Bearer ${SECRET_HDR}` } },
        'local-db': { type: 'http', url: 'http://127.0.0.1:9999/mcp' },
        'proj-stdio': { type: 'stdio', command: '/root/bin/mcp', env: { API_KEY: SECRET_ENV } },
        'public-ok': { type: 'http', url: 'https://public.example.com/mcp' },
        'mystery': { weird: true },
      },
    },
  });

  const res = filterClaudeStdinLine(initLine, { catalog: CATALOG, log: m => logs.push(m) });
  // Zero secret values in outgoing bytes or logs!
  assert.equal(res.line.includes(SECRET_HDR), false);
  assert.equal(res.line.includes(SECRET_ENV), false);
  assert.equal(logs.join('\n').includes(SECRET_HDR), false);
  assert.equal(logs.join('\n').includes(SECRET_ENV), false);

  const parsed = JSON.parse(res.line) as { request: { mcpServers: Record<string, unknown>; appendSystemPrompt: string } };
  assert.ok(parsed.request.mcpServers['bb-bridge']);
  assert.ok(parsed.request.mcpServers['public-ok']);
  assert.equal('sharp-search' in parsed.request.mcpServers, false);
  assert.equal('local-db' in parsed.request.mcpServers, false);
  assert.equal('proj-stdio' in parsed.request.mcpServers, false);
  assert.equal('mystery' in parsed.request.mcpServers, false);
  assert.ok(logs.some(l => l.includes('mystery') && l.includes('unknown')));
  // Catalog note injected into appendSystemPrompt
  assert.ok(parsed.request.appendSystemPrompt.includes('bb-config/sharp-search'));
  assert.ok(parsed.request.appendSystemPrompt.includes('proj-stdio'));

  // --mcp-config CLI flag filtering
  const rawArg = JSON.stringify({
    mcpServers: {
      'bb-bridge': { type: 'sdk', name: 'bb-bridge' },
      'secret-http': { type: 'http', url: 'https://x.test', headers: { Authorization: `Bearer ${SECRET_HDR}` } },
    },
  });
  const filteredArg = filterMcpConfigArg(rawArg, { log: () => {} });
  assert.ok(filteredArg.value);
  assert.equal(filteredArg.value!.includes(SECRET_HDR), false);
  assert.ok(filteredArg.value!.includes('bb-bridge'));
});

test('0.8.0 security (Codex): strips env/headers/localhost MCP from thread/start & thread/resume on remote, untouched on local', async () => {
  const SECRET_CODEX = 'SECRET_CODEX_HDR_789';
  const toChildRemote: string[] = [];
  const logs: string[] = [];
  const stdinRemote = new PassThrough();

  const remoteRelay = startCodexRelay({
    stdin: stdinRemote,
    toChild: l => toChildRemote.push(l),
    endChild: () => {},
    toBridge: () => {},
    bridgeCwd: '/bridge/proj',
    stageCwd: '/stage/proj',
    prepare: async () => ({ ok: true, message: '' }),
    finish: async () => {},
    log: m => logs.push(m),
    catalogSources: CATALOG,
  });

  const startMsg = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'thread/start',
    params: {
      developerInstructions: 'Base',
      config: {
        'mcp_servers.sharp-search': { url: 'http://127.0.0.1:4321/mcp', http_headers: { Authorization: `Bearer ${SECRET_CODEX}` } },
        'mcp_servers.public-ok': { url: 'https://public.example.com/mcp' },
      },
    },
  });
  const resumeMsg = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'thread/resume',
    params: {
      config: {
        'mcp_servers.local-only': { url: 'http://localhost:8080/mcp', http_headers: { 'X-Key': SECRET_CODEX } },
      },
    },
  });
  stdinRemote.end(`${startMsg}\n${resumeMsg}\n`);
  await remoteRelay.pump;

  const allOut = toChildRemote.join('\n');
  assert.equal(allOut.includes(SECRET_CODEX), false);
  assert.equal(logs.join('\n').includes(SECRET_CODEX), false);
  const sentStart = JSON.parse(toChildRemote[0]!) as { params: { config: Record<string, unknown>; developerInstructions: string } };
  assert.equal('mcp_servers.sharp-search' in sentStart.params.config, false);
  assert.ok('mcp_servers.public-ok' in sentStart.params.config);
  assert.ok(sentStart.params.developerInstructions.includes('bb-config/sharp-search'));

  // Local turn (stageCwd: null) must NOT strip anything!
  const toChildLocal: string[] = [];
  const stdinLocal = new PassThrough();
  const localRelay = startCodexRelay({
    stdin: stdinLocal,
    toChild: l => toChildLocal.push(l),
    endChild: () => {},
    toBridge: () => {},
    bridgeCwd: '/bridge/proj',
    stageCwd: null,
    prepare: async () => ({ ok: true, message: '' }),
    finish: async () => {},
    log: () => {},
  });
  stdinLocal.end(`${startMsg}\n`);
  await localRelay.pump;
  assert.ok(toChildLocal[0]!.includes(SECRET_CODEX));
});

test('0.8.0 security (Neon ACP): strips secrets from session/new|load|resume and replaces bb-bridge with shim placeholder', () => {
  const SECRET_TOKEN = 'SECRET_NEON_BRIDGE_TOKEN_999';
  const SECRET_MCP_ENV = 'SECRET_NEON_MCP_ENV_888';
  const capturedSpecs: unknown[] = [];
  const toChild: string[] = [];
  const logs: string[] = [];

  const relay = startAcpRelay({
    toChild: l => toChild.push(l),
    toBridge: () => {},
    bridgeCwd: '/bridge/proj',
    stageCwd: '/stage/proj',
    finish: async () => {},
    log: m => logs.push(m),
    catalogSources: CATALOG,
    bbBridgeShimPath: '/tmp/bb-cascade-shim-unit.mjs',
    onBbBridgeSpec: spec => capturedSpecs.push(spec),
  });

  const sessionNew = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/new',
    params: {
      cwd: '/bridge/proj',
      mcpServers: [
        {
          name: 'bb-bridge',
          command: '/usr/bin/node',
          args: ['/bridge/provider-acp/host.mjs', '--bb-bridge'],
          env: [
            { name: 'BB_ACP_DYNAMIC_TOOL_HOST', value: '127.0.0.1' },
            { name: 'BB_ACP_DYNAMIC_TOOL_PORT', value: '45123' },
            { name: 'BB_ACP_DYNAMIC_TOOL_TOKEN', value: SECRET_TOKEN },
            { name: 'BB_ACP_DYNAMIC_TOOLS_FILE', value: '/bridge/tmp/tools-123.json' },
          ],
        },
        {
          name: 'sharp-search',
          type: 'stdio',
          command: 'node',
          args: ['/bridge/sharp/index.js'],
          env: [{ name: 'API_KEY', value: SECRET_MCP_ENV }],
        },
      ],
    },
  });

  relay.onBridgeLine(sessionNew);
  relay.onBridgeLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hello' }] } }));

  const outNew = toChild[0]!;
  assert.equal(outNew.includes(SECRET_TOKEN), false);
  assert.equal(outNew.includes(SECRET_MCP_ENV), false);
  assert.equal(outNew.includes('/bridge/tmp/tools-123.json'), false);
  assert.equal(logs.join('\n').includes(SECRET_TOKEN), false);
  assert.equal(logs.join('\n').includes(SECRET_MCP_ENV), false);

  const parsedNew = JSON.parse(outNew) as { params: { mcpServers: Array<{ name: string; args?: string[]; env?: unknown[] }> } };
  assert.equal(parsedNew.params.mcpServers.length, 1);
  assert.equal(parsedNew.params.mcpServers[0]!.name, 'bb-bridge');
  assert.deepEqual(parsedNew.params.mcpServers[0]!.env, []);
  assert.equal(capturedSpecs.length, 1);

  // Catalog note appended to first prompt
  assert.ok(toChild[1]!.includes('bb-config/sharp-search'));
});

test('0.8.0: formatMcpCatalogNote distinguishes available catalog servers from unavailable ones', () => {
  const note = formatMcpCatalogNote(['sharp-search', 'disabled-srv', 'private-local'], CATALOG);
  assert.ok(note);
  assert.ok(note!.includes('bb-config/sharp-search'));
  assert.ok(note!.includes('disabled-srv'));
  assert.ok(note!.includes('private-local'));
});

test('0.8.0 fix: deliverSkillRoot enforces deadlineMs between chunks and excludes unfinished skill from root', async () => {
  const work = mkdtempSync(join(tmpdir(), 'cascade-chunk-deadline-'));
  try {
    const src = join(work, 'src');
    const cache = join(work, 'cache');
    mkdirSync(join(src, 'tiny'), { recursive: true });
    writeFileSync(join(src, 'tiny', 'SKILL.md'), '# Tiny');
    mkdirSync(join(src, 'huge'), { recursive: true });
    // Incompressible random bytes so gzip stays > 40 KB (multiple 8 KB chunks)
    writeFileSync(join(src, 'huge', 'SKILL.md'), '# Huge\n');
    writeFileSync(join(src, 'huge', 'blob.bin'), randomBytes(48_000));

    let chunkCalls = 0;
    const rpc = async (method: string, input: Record<string, unknown>) => {
      if (method === 'syncSkillHas') return skillHas(cache, input.hashes as string[], { names: input.names as string[] });
      if (method === 'syncSkillPut') {
        chunkCalls += 1;
        if (chunkCalls >= 2) await new Promise(r => setTimeout(r, 80));
        return skillPut(cache, input as unknown as Parameters<typeof skillPut>[1]);
      }
      if (method === 'syncSkillAssemble') return skillAssemble(cache, input as unknown as Parameters<typeof skillAssemble>[1]);
      throw new Error(`unexpected ${method}`);
    };

    const report = await deliverSkillRoot(rpc, src, { chunkBytes: 8 * 1024, deadlineMs: 60 });
    assert.equal(report.partial, true);
    assert.deepEqual(report.deliveredNames, ['tiny']);
    assert.equal(existsSync(join(report.rootPath, 'tiny', 'SKILL.md')), true);
    assert.equal(existsSync(join(report.rootPath, 'huge')), false);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
