import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BB_ENV_VARS, codexEnv, envVarsFromCodexJson, planCodexEnvVars, type CodexEnvDeps } from './codex-env.ts';

const ALL = `env_vars = [${BB_ENV_VARS.map(n => JSON.stringify(n)).join(', ')}]`;

// The entry context-mode 2.2.x writes, with other keys around it.
const CONFIG = `model = "gpt-6.2"
# keep me

[mcp_servers.context-mode]
omit_tools_from = ["deferred"]
default_tools_approval_mode = "approve"
command = "/usr/bin/node"
args = ["/usr/lib/node_modules/context-mode/server.mjs", "--agent", "codex"]

[mcp_servers.context-mode.env]
HOME = "/root"


[hooks.state."/root/.codex/hooks.json:session_start:0:0"]
trusted_hash = "sha256:1c34"
`;

test('adds one env_vars line to the context-mode table, nothing else changes', () => {
  const plan = planCodexEnvVars(CONFIG);
  assert.equal(plan.state, 'changed');
  assert.deepEqual(plan.missing, [...BB_ENV_VARS]);
  const expected = CONFIG.replace('"--agent", "codex"]\n', `"--agent", "codex"]\n${ALL}\n`);
  assert.equal(plan.text, expected);
  // Inserted inside [mcp_servers.context-mode], before its .env sub-table.
  assert.ok(plan.text.indexOf('env_vars') < plan.text.indexOf('[mcp_servers.context-mode.env]'));
});

test('second run is a no-op: the line is never duplicated', () => {
  const once = planCodexEnvVars(CONFIG).text;
  const again = planCodexEnvVars(once);
  assert.equal(again.state, 'ok');
  assert.equal(again.text, once);
  assert.equal(once.split('env_vars').length - 1, 1);
});

test('an existing list keeps its names and order, only missing names are appended', () => {
  const text = CONFIG.replace('command = "/usr/bin/node"\n', `command = "/usr/bin/node"\nenv_vars = ['MY_VAR', "BB_THREAD_ID"] # mine\n`);
  const plan = planCodexEnvVars(text);
  assert.equal(plan.state, 'changed');
  assert.deepEqual(plan.missing, BB_ENV_VARS.filter(n => n !== 'BB_THREAD_ID'));
  const line = plan.text.split('\n').find(l => l.startsWith('env_vars'))!;
  assert.equal(line, `env_vars = ${JSON.stringify(['MY_VAR', 'BB_THREAD_ID', ...plan.missing]).replace(/,/gu, ', ')} # mine`);
  assert.equal(planCodexEnvVars(plan.text).state, 'ok');
});

test('CRLF files keep CRLF', () => {
  const crlf = CONFIG.replace(/\n/gu, '\r\n');
  const plan = planCodexEnvVars(crlf);
  assert.equal(plan.state, 'changed');
  assert.ok(!/[^\r]\n/u.test(plan.text));
  assert.ok(plan.text.includes(`${ALL}\r\n`));
});

test('quoted table name and an empty table body', () => {
  const plan = planCodexEnvVars('[mcp_servers."context-mode"]\n[other]\nx = 1\n');
  assert.equal(plan.state, 'changed');
  assert.equal(plan.text, `[mcp_servers."context-mode"]\n${ALL}\n[other]\nx = 1\n`);
});

test('multi-line arrays: a line starting with [ inside a value is not a table header', () => {
  const text = `[mcp_servers.context-mode]\ncommand = "node"\nargs = [\n  "server.mjs",\n  ["nested"],\n]\n\n[other]\n`;
  const plan = planCodexEnvVars(text);
  assert.equal(plan.state, 'changed');
  assert.equal(plan.text, `[mcp_servers.context-mode]\ncommand = "node"\nargs = [\n  "server.mjs",\n  ["nested"],\n]\n${ALL}\n\n[other]\n`);
});

test('no context-mode entry: nothing to do', () => {
  const plan = planCodexEnvVars('model = "x"\n[mcp_servers.other]\ncommand = "y"\n');
  assert.equal(plan.state, 'absent');
  assert.equal(plan.text, 'model = "x"\n[mcp_servers.other]\ncommand = "y"\n');
});

test('forms we do not edit are left untouched', () => {
  const cases = [
    '[mcp_servers]\ncontext-mode = { command = "node" }\n',
    'mcp_servers.context-mode.command = "node"\n',
    '[mcp_servers.context-mode.env]\nHOME = "/root"\n',
    '[mcp_servers.context-mode]\ncommand = "a"\n[mcp_servers.context-mode]\ncommand = "b"\n',
    '[mcp_servers.context-mode]\nenv_vars = [\n  "A",\n]\n',
    '[mcp_servers.context-mode]\nenv_vars = ["A", B]\n',
  ];
  for (const text of cases) {
    const plan = planCodexEnvVars(text);
    assert.equal(plan.state, 'unsupported', text);
    assert.equal(plan.text, text);
  }
});

test('a commented-out env_vars or table does not count', () => {
  const text = '# [mcp_servers.context-mode]\n[mcp_servers.context-mode]\n# env_vars = ["X"]\ncommand = "node"\n';
  const plan = planCodexEnvVars(text);
  assert.equal(plan.state, 'changed');
  assert.equal(plan.text, `# [mcp_servers.context-mode]\n[mcp_servers.context-mode]\n# env_vars = ["X"]\ncommand = "node"\n${ALL}\n`);
});

test('codex mcp get --json: env_vars as Codex reads them', () => {
  const out = 'WARNING: proceeding, even though we could not create PATH aliases\n{"name":"context-mode","transport":{"type":"stdio","command":"/usr/bin/node","env_vars":["BB_THREAD_ID","BB_CLI"]}}';
  assert.deepEqual(envVarsFromCodexJson(out), ['BB_THREAD_ID', 'BB_CLI']);
  assert.deepEqual(envVarsFromCodexJson('{"transport":{"type":"stdio"}}'), []);
  assert.equal(envVarsFromCodexJson('Error: failed to load bootstrap configuration'), null);
});

// Real codex reads the edited file before it is written (skipped where codex is not installed).
const codexBin = (() => { try { return execFileSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).trim() || null; } catch { return null; } })();
const deps: CodexEnvDeps = {
  which: async name => (name === 'codex' ? codexBin : null),
  run: (cmd, args, env) => new Promise(resolve => execFile(cmd, args, { env, timeout: 60_000 }, (error, stdout, stderr) =>
    resolve({ code: error ? 1 : 0, stdout: String(stdout), stderr: String(stderr) }))),
};

test('apply: backup, one env_vars line, mode kept, second run changes nothing', { skip: codexBin ? false : 'codex не установлен' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'cmr-test-'));
  try {
    const file = join(home, 'config.toml');
    writeFileSync(file, CONFIG, { mode: 0o640 });
    const env = { ...process.env, CODEX_HOME: home };
    const dry = await codexEnv(env, false, deps);
    assert.equal(dry.changed, true);
    assert.equal(readFileSync(file, 'utf8'), CONFIG, 'dry run must not write');
    const first = await codexEnv(env, true, deps);
    assert.deepEqual([first.status, first.changed], ['PASS', true], first.message);
    assert.equal(readFileSync(file, 'utf8'), planCodexEnvVars(CONFIG).text);
    assert.equal(statSync(file).mode & 0o777, 0o640);
    const backups = readdirSync(home).filter(n => n.startsWith('config.toml.bak-context-mode-env-'));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(home, backups[0]!), 'utf8'), CONFIG);
    const second = await codexEnv(env, true, deps);
    assert.deepEqual([second.status, second.changed, second.action], ['PASS', false, null]);
    assert.equal(readdirSync(home).filter(n => n.startsWith('config.toml.')).length, 1, 'no new backup or temp file');
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('apply: a file Codex cannot read is not touched', { skip: codexBin ? false : 'codex не установлен' }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'cmr-test-'));
  try {
    const broken = `${CONFIG}x = [\n`;
    writeFileSync(join(home, 'config.toml'), broken);
    const step = await codexEnv({ ...process.env, CODEX_HOME: home }, true, deps);
    assert.equal(step.status, 'WARN');
    assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), broken);
    assert.deepEqual(readdirSync(home), ['config.toml']);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('apply: no config.toml is a warning, not an error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'cmr-test-'));
  try {
    const step = await codexEnv({ ...process.env, CODEX_HOME: home }, true, deps);
    assert.equal(step.status, 'WARN');
    assert.deepEqual(readdirSync(home), []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
