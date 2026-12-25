import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGY_RULES } from './agy-rules.ts';
import { MCP_AGENT_ID, RULES_MARKER, bbAgentsFrom, homeFromWrapper, isAgyCommand, parseSetupList, planAgent, rulesPlan } from './agents.ts';
import { ensureAgyRules, probeMcp } from './mcp-targets.ts';

const here = dirname(fileURLToPath(import.meta.url));

// Providers BB lists on Tru (acp-gemini-antig is disabled there) and provider-acp settings.
const PROVIDERS = ['codex', 'claude-code', 'pi', 'acp-grok', 'acp-antigravity', 'acp-antigravity-acp', 'subscriptions-cascade'].map(id => ({ id, displayName: id }));
const ACP = { values: { customAgents: JSON.stringify([
  { id: 'antigravity-acp', command: '/root/.local/bin/agy', args: ['acp', '--dangerously-skip-permissions'] },
  { id: 'gemini-antig', displayName: 'Gemini Antig', command: '/root/.local/bin/agy-antig', args: ['acp'], env: { SECRET: 'x' } },
]) } };
// `context-mode setup --list --json`, 2.2.7.
const LIST = '{"agents":[{"id":"claude-code","detected":true},{"id":"codex","detected":true},{"id":"gemini","detected":true},{"id":"qwen"},{"id":"copilot-cli"},{"id":"vscode"},{"id":"kiro"},{"id":"zcode"},{"id":"pi"},{"id":"opencode"},{"id":"omp"}]}';

test('agents BB sees: providers of the host plus every provider-acp custom agent, commands without env', () => {
  const agents = bbAgentsFrom(PROVIDERS, ACP);
  assert.deepEqual(agents.map(a => a.providerId), [...PROVIDERS.map(p => p.id), 'acp-gemini-antig']);
  const byId = Object.fromEntries(agents.map(a => [a.providerId, a]));
  assert.equal(byId['acp-antigravity']!.command, 'agy', 'built-in ACP provider — its command');
  assert.equal(byId['acp-antigravity-acp']!.command, '/root/.local/bin/agy');
  assert.deepEqual(byId['acp-gemini-antig'], { providerId: 'acp-gemini-antig', label: 'Gemini Antig', command: '/root/.local/bin/agy-antig', args: ['acp'] });
  assert.equal(byId.codex!.command, null);
  assert.ok(!JSON.stringify(agents).includes('SECRET'), 'env of custom agents is not read');
  assert.deepEqual(bbAgentsFrom(null, null), []);
});

test('plan per agent: setup by context-mode, agy homes, unsupported and routers', () => {
  const supported = parseSetupList(LIST)!;
  assert.deepEqual(supported, ['claude-code', 'codex', 'gemini', 'qwen', 'copilot-cli', 'vscode', 'kiro', 'zcode', 'pi', 'opencode', 'omp']);
  const plan = (providerId: string, command: string | null = null) => planAgent({ providerId, label: providerId, command, args: [] }, supported);
  assert.deepEqual(plan('codex'), { kind: 'setup', setupId: 'codex' });
  assert.deepEqual(plan('claude-code'), { kind: 'setup', setupId: 'claude-code' });
  assert.deepEqual(plan('pi'), { kind: 'setup', setupId: 'pi' });
  assert.deepEqual(plan('acp-opencode', 'opencode'), { kind: 'setup', setupId: 'opencode' });
  assert.deepEqual(plan('acp-antigravity', 'agy'), { kind: 'agy', command: 'agy' });
  assert.deepEqual(plan('acp-gemini-antig', '/root/.local/bin/agy-antig'), { kind: 'agy', command: '/root/.local/bin/agy-antig' });
  assert.deepEqual(plan('acp-grok', 'grok'), { kind: 'unsupported' });
  assert.deepEqual(plan('acp-hermes-agent', 'hermes'), { kind: 'unsupported' });
  assert.deepEqual(plan('subscriptions-cascade'), { kind: 'router' });
  assert.deepEqual(planAgent({ providerId: 'acp-omp', label: '', command: 'omp', args: [] }, ['codex']), { kind: 'unsupported' }, 'not in this context-mode release');
  assert.ok(isAgyCommand('agy.exe') && isAgyCommand('/x/agy-antig') && !isAgyCommand('/x/agyle') && !isAgyCommand('magy'));
  assert.equal(parseSetupList('npm warn\nnot json'), null);
});

test('home of an agy wrapper: plain HOME assignments only', () => {
  const wrapper = '#!/usr/bin/env sh\n# Gemini Antig\nREAL_HOME=/root\nAH=/root/.antig-home\nmkdir -p "$AH/.gemini"\nexport HOME="$AH"\nexport CLOUD_CODE_URL="https://example.invalid"\nexec /root/.antig-agy/bin/agy.real "$@"\n';
  assert.equal(homeFromWrapper(wrapper), '/root/.antig-home');
  assert.equal(homeFromWrapper('#!/bin/sh\nexport HOME=${AH:-/x}\n'), null, 'unknown variable or default expression — not followed');
  assert.equal(homeFromWrapper('#!/bin/sh\nexport HOME=$(mktemp -d)\n'), null);
  assert.equal(homeFromWrapper('\u007fELF binary'), null);
  assert.equal(homeFromWrapper('#!/bin/sh\nexec agy "$@"\n'), null, 'no HOME — the user home');
});

test('rules file: shipped text = rules/agy-context-mode.md, agy trigger, only context-mode 2.x tools', () => {
  assert.equal(AGY_RULES, readFileSync(join(here, 'rules', 'agy-context-mode.md'), 'utf8'), 'regenerate agy-rules.ts from rules/agy-context-mode.md');
  assert.match(AGY_RULES, /^---\ntrigger: always_on\n/u, 'agy applies a rule only with a valid trigger');
  assert.ok(AGY_RULES.includes(RULES_MARKER));
  assert.ok(AGY_RULES.includes('context-mode 1.0.169'), 'source is named');
  const tools = new Set(AGY_RULES.match(/ctx_[a-z_]+/gu));
  assert.deepEqual([...tools].sort(), ['ctx_batch', 'ctx_execute', 'ctx_index', 'ctx_search'], 'no 1.x-only tools (ctx_execute_file, ctx_batch_execute, ctx_fetch_and_index)');
  assert.equal(rulesPlan(null, AGY_RULES), 'write');
  assert.equal(rulesPlan(AGY_RULES, AGY_RULES), 'ok');
  assert.equal(rulesPlan(`old ${RULES_MARKER}`, AGY_RULES), 'write', 'our older version is updated');
  assert.equal(rulesPlan('# my own rules', AGY_RULES), 'foreign');
});

test('rules per agy home: written once, kept, user file untouched, shared config seen as one folder', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cmr-rules-')));
  try {
    const a = join(root, 'a');
    const dry = await ensureAgyRules(a, AGY_RULES, false);
    assert.equal(dry.state, 'planned');
    assert.ok(!existsSync(dry.path), 'dry run writes nothing');
    const first = await ensureAgyRules(a, AGY_RULES, true);
    assert.equal(first.state, 'written');
    assert.equal(readFileSync(first.path, 'utf8'), AGY_RULES);
    assert.equal((await ensureAgyRules(a, AGY_RULES, true)).state, 'ok');
    // Second home whose .gemini/config is a link to the first one (as ~/.antig-home on Tru).
    const b = join(root, 'b');
    mkdirSync(join(b, '.gemini'), { recursive: true });
    symlinkSync(join(a, '.gemini', 'config'), join(b, '.gemini', 'config'));
    const linked = await ensureAgyRules(b, AGY_RULES, true);
    assert.deepEqual([linked.state, linked.dir], ['ok', first.dir]);
    // A file the user wrote is left alone.
    const c = join(root, 'c');
    mkdirSync(join(c, '.gemini', 'config', 'rules'), { recursive: true });
    writeFileSync(join(c, '.gemini', 'config', 'rules', 'context-mode.md'), '# mine\n');
    assert.equal((await ensureAgyRules(c, AGY_RULES, true)).state, 'foreign');
    assert.equal(readFileSync(join(c, '.gemini', 'config', 'rules', 'context-mode.md'), 'utf8'), '# mine\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// Real context-mode (skipped where it is not installed): a listed tool is not enough, the probe calls one.
const server = (() => {
  try {
    const bin = execFileSync('sh', ['-c', 'command -v context-mode'], { encoding: 'utf8' }).trim();
    const file = join(dirname(realpathSync(bin)), 'server.mjs');
    return existsSync(file) ? file : null;
  } catch { return null; }
})();

test('MCP probe calls ctx_execute: with --agent the call works; without it — an answer or a clear refusal', { skip: server ? false : 'context-mode не установлен' }, async () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'cmr-probe-')));
  // Clean env as agy gives the server: an agent session's CLAUDE_PROJECT_DIR would stand in for --agent.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  try {
    assert.ok(await probeMcp({ command: process.execPath, args: [server!, '--agent', MCP_AGENT_ID] }, 'agy', env, cwd) > 0);
    // 2.2.x up to 2.2.7 refused a call without --agent, 2.2.24 answers it: either is fine, a hang or another error is not.
    await probeMcp({ command: process.execPath, args: [server!] }, 'agy', env, cwd).catch(error => assert.match(String(error), /ctx_execute: .*--agent/u));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
