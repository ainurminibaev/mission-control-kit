import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { bundlesEnabled, remoteArgs, sanitizeClaudeSettings } from './cli-args.ts';
import { startCodexRelay } from './codex-relay.ts';
import { acpToStage, startAcpRelay } from './acp-relay.ts';

test('0.7.0 Claude: sanitizeClaudeSettings keeps autoMemoryEnabled/sandbox and strips secrets/hooks/local paths', () => {
  const input = JSON.stringify({
    autoMemoryEnabled: false,
    sandbox: { enabled: true },
    disableAllHooks: true,
    apiKeyHelper: '/usr/local/bin/get-key',
    env: { ANTHROPIC_API_KEY: 'secret-value' },
    hooks: { PreToolUse: [{ command: '/root/hook.sh' }] },
    statusLine: { command: '/root/status.sh' },
  });
  const sanitized = sanitizeClaudeSettings(input);
  assert.ok(sanitized);
  const parsed = JSON.parse(sanitized!) as Record<string, unknown>;
  assert.equal(parsed.autoMemoryEnabled, false);
  assert.deepEqual(parsed.sandbox, { enabled: true });
  assert.equal(parsed.disableAllHooks, true);
  assert.equal('apiKeyHelper' in parsed, false);
  assert.equal('env' in parsed, false);
  assert.equal('hooks' in parsed, false);
  assert.equal('statusLine' in parsed, false);
});

test('0.7.0 Claude: remoteArgs rewrites --plugin-dir, --settings, --append-system-prompt-file, --add-dir; CASCADE_REMOTE_BUNDLES=0 disables', () => {
  assert.equal(bundlesEnabled({}), true);
  assert.equal(bundlesEnabled({ CASCADE_REMOTE_BUNDLES: '0' }), false);

  const raw = [
    '--plugin-dir', '/bridge/global-skills/abc',
    '--settings', '{"autoMemoryEnabled":false,"env":{"TOKEN":"x"}}',
    '--append-system-prompt-file', '/bridge/tmp/prompt.md',
    '--add-dir', '/bridge/storage/thr_1',
    '--model', 'claude-opus-5-5',
  ];

  const mapped = remoteArgs(raw, {
    pluginDirs: { '/bridge/global-skills/abc': '/stage/cache/roots/r1' },
    extraPluginDirs: ['/stage/cache/roots/personal'],
    settings: '{"autoMemoryEnabled":false}',
    promptFiles: { '/bridge/tmp/prompt.md': '/stage/cache/files/prompt.md' },
    addDirs: { '/bridge/storage/thr_1': '/stage/storage/thr_1' },
  });

  assert.deepEqual(mapped.dropped, []);
  assert.ok(mapped.args.includes('/stage/cache/roots/r1'));
  assert.ok(mapped.args.includes('/stage/cache/roots/personal'));
  assert.ok(mapped.args.includes('{"autoMemoryEnabled":false}'));
  assert.ok(mapped.args.includes('/stage/cache/files/prompt.md'));
  assert.ok(mapped.args.includes('/stage/storage/thr_1'));

  // Without overrides (e.g. CASCADE_REMOTE_BUNDLES=0) preserves pre-0.7.0 drop behavior
  const legacy = remoteArgs(raw);
  assert.deepEqual(legacy.dropped, ['--plugin-dir', '--settings', '--append-system-prompt-file']);
});

test('0.7.0 Codex: startCodexRelay maps skills/extraRoots/set to stage paths and degrades gracefully on failure', async () => {
  // 1. Success path: extraRoots rewritten to stage cache
  const stdin1 = new PassThrough();
  const toChild1: string[] = [];
  const toBridge1: string[] = [];
  const relay1 = startCodexRelay({
    stdin: stdin1,
    toChild: line => toChild1.push(line),
    endChild: () => {},
    toBridge: line => toBridge1.push(line),
    bridgeCwd: '/bridge/proj',
    stageCwd: '/stage/proj',
    prepare: async () => ({ ok: true, message: '' }),
    finish: async () => {},
    log: () => {},
    mapSkillRoots: async roots => roots.map(r => r.replace('/bridge/skills', '/stage/cache/skills')),
  });
  stdin1.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'skills/extraRoots/set', params: { extraRoots: ['/bridge/skills/bb'] } })}\n`);
  await relay1.pump;
  assert.equal(toChild1.length, 1);
  assert.deepEqual(JSON.parse(toChild1[0]!).params.extraRoots, ['/stage/cache/skills/bb']);

  // 2. Failure path: does NOT crash, logs 1 line, replies {} to bridge
  const stdin2 = new PassThrough();
  const toChild2: string[] = [];
  const toBridge2: string[] = [];
  const logs2: string[] = [];
  const relay2 = startCodexRelay({
    stdin: stdin2,
    toChild: line => toChild2.push(line),
    endChild: () => {},
    toBridge: line => toBridge2.push(line),
    bridgeCwd: '/bridge/proj',
    stageCwd: '/stage/proj',
    prepare: async () => ({ ok: true, message: '' }),
    finish: async () => {},
    log: m => logs2.push(m),
    mapSkillRoots: async () => { throw new Error('stage unreachable'); },
  });
  stdin2.end(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'skills/extraRoots/set', params: { extraRoots: ['/bridge/skills/bb'] } })}\n`);
  await relay2.pump;
  assert.equal(toChild2.length, 0);
  assert.equal(toBridge2.length, 1);
  assert.deepEqual(JSON.parse(toBridge2[0]!), { jsonrpc: '2.0', id: 2, result: {} });
  assert.ok(logs2.some(l => l.includes('stage unreachable')));
});

test('0.7.0 Neon ACP: rewrites skill paths in Available bb skills and appends whereNote on first prompt', async () => {
  const promptLine = JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/prompt',
    params: {
      sessionId: 's1',
      prompt: [{ type: 'text', text: 'Available bb skills:\n- foo (SKILL.md: /bridge/global-skills/h1/skills/foo/SKILL.md)\n\nDo the work' }],
    },
  });

  const rewritten = acpToStage(promptLine, '/bridge/proj', '/stage/proj', [
    { from: '/bridge/global-skills/h1', to: '/stage/cache/roots/r1' },
  ]);
  assert.ok(rewritten.includes('/stage/cache/roots/r1/skills/foo/SKILL.md'));
  assert.equal(rewritten.includes('/bridge/global-skills/h1'), false);

  const toChild: string[] = [];
  const relay = startAcpRelay({
    toChild: line => toChild.push(line),
    toBridge: () => {},
    bridgeCwd: '/bridge/proj',
    stageCwd: '/stage/proj',
    paths: [{ from: '/bridge/global-skills/h1', to: '/stage/cache/roots/r1' }],
    whereNote: '[Ход идёт на iTAB BI; bb secret и bb connect действуют на Tru]',
    finish: async () => {},
    log: () => {},
  });
  relay.onBridgeLine(promptLine);
  assert.equal(toChild.length, 1);
  const sent = JSON.parse(toChild[0]!) as { params: { prompt: { type: string; text: string }[] } };
  assert.ok(sent.params.prompt.some(p => p.text.includes('/stage/cache/roots/r1/skills/foo/SKILL.md')));
  assert.ok(sent.params.prompt.some(p => p.text.includes('bb secret и bb connect действуют на Tru')));

  // Second prompt must NOT duplicate whereNote
  relay.onBridgeLine(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'Second turn' }] } }));
  const sent2 = JSON.parse(toChild[1]!) as { params: { prompt: { type: string; text: string }[] } };
  assert.equal(sent2.params.prompt.some(p => p.text.includes('bb secret и bb connect')), false);
});
