import { experimental_defineHostEntry } from '@get-bb/plugin-sdk/host';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { hostContract } from './host-contract';
import { createAntigravityReader } from './antigravity';
import { createCodexVolumeReader } from './codex-volume';
import { claudeBaseHost } from './logic';
import { claudeCachedReading, claudeEventWindows, CLAUDE_PROBE_GAP_MS, type ClaudeReading } from './claude-fallback';
import { claudeBoost, claudeResets, type ClaudeBoost, type ClaudeResets } from './claude-perks';
import { freehandEmail } from './freehand';
import { vclaudeKeyId } from './vclaude-accounts';
const readCodexVolume = createCodexVolumeReader();

const readAntigravity = createAntigravityReader();

// Read-only protocol: never includes the credit consumption method.
function readCodexResets(): Promise<{ email: string | null; count: number | null; rateLimits?: unknown }> {
  return new Promise(resolve => {
    const child = spawn(process.env.CODEX_BIN || 'codex', ['app-server', '--stdio'], { stdio: ['pipe','pipe','pipe'] });
    const lines = createInterface({ input: child.stdout });
    let done = false, email: string | null = null, count: number | null = null, rateLimits: unknown = undefined;
    let received = 0;
    const finish = () => {
      if (done) return; done = true; clearTimeout(timer); lines.close();
      child.kill('SIGTERM');
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 250); kill.unref();
      resolve({ email, count, ...(rateLimits !== undefined ? { rateLimits } : {}) });
    };
    const timer = setTimeout(finish, 12_000); timer.unref();
    const send = (message: object) => { if (!done) child.stdin.write(JSON.stringify(message)+'\n', error => { if(error) finish(); }); };
    child.stderr.resume(); child.once('error',finish); child.once('close',finish);
    child.stdin.on('error',finish);
    lines.on('line', line => {
      if (done || line.length > 1_000_000) return;
      try {
        const message = JSON.parse(line);
        if (message.id === 1) {
          if (message.error) return finish();
          send({method:'initialized'});
          send({id:2,method:'account/read',params:{refreshToken:false}});
          send({id:3,method:'account/rateLimits/read'});
        } else if (message.id === 2) {
          const value = message.result?.account?.email;
          email = typeof value === 'string' ? value : null;
          if (++received === 2) finish();
        } else if (message.id === 3) {
          const value = message.result?.rateLimitResetCredits?.availableCount;
          const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
          count = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
          rateLimits = message.result?.rateLimits ?? undefined;
          if (++received === 2) finish();
        }
      } catch { /* Ignore non-JSON CLI log lines. */ }
    });
    send({id:1,method:'initialize',params:{clientInfo:{name:'bb-thread-account-usage',version:'0.1.1'},capabilities:{experimentalApi:true,requestAttestation:false}}});
  });
}
// Plan fields of the profile Claude Code refreshes in .claude.json (same path BB uses).
async function readClaudeProfile(): Promise<{ email: string | null; organizationType: string | null; rateLimitTier: string | null;
  boost?: ClaudeBoost | null; resets?: ClaudeResets | null }> {
  const empty = { email: null, organizationType: null, rateLimitTier: null };
  try {
    const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
    const root = JSON.parse(await readFile(file, 'utf8'));
    const account = root?.oauthAccount;
    const text = (v: unknown) => typeof v === 'string' && v.length > 0 && v.length < 200 ? v : null;
    if (!account || typeof account !== 'object') return empty;
    return { email: text(account.emailAddress), organizationType: text(account.organizationType),
      rateLimitTier: text(account.organizationRateLimitTier) ?? text(account.userRateLimitTier),
      boost: claudeBoost(root, Date.now()), resets: claudeResets(root) };
  } catch { return empty; }
}
// Where Claude Code on this machine sends requests (user settings.json → env). Host name and
// a short hash of the gateway key (which VClaude account), never the key itself.
async function readClaudeRoute(): Promise<{ baseHost: string | null; keyId: string | null }> {
  const file = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  const settings: unknown = await readFile(file, 'utf8').then(text => JSON.parse(text) as unknown).catch(() => null);
  const baseHost = claudeBaseHost(settings, process.env.ANTHROPIC_BASE_URL);
  return { baseHost, keyId: baseHost ? vclaudeKeyId(settings, process.env) : null };
}
// 0.4.2: проценты из обычного ответа модели. Настройки пользователя остаются (маршрут тот же);
// без инструментов, MCP, хуков и записи сессии. Процесс завершается сразу после события лимита.
let probe: { at: number; job: Promise<ClaudeReading | null> } | null = null;
function probeClaude(): Promise<ClaudeReading | null> {
  if (probe && Date.now() - probe.at < CLAUDE_PROBE_GAP_MS) return probe.job;
  const job = new Promise<ClaudeReading | null>(resolve => {
    const child = spawn('claude', ['-p', 'ok', '--model', 'haiku', '--output-format', 'stream-json', '--verbose',
      '--system-prompt', 'Reply with: ok', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
      '--no-session-persistence', '--settings', '{"disableAllHooks":true}'], { cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    let done = false;
    const finish = (value: ClaudeReading | null) => {
      if (done) return; done = true; clearTimeout(timer); lines.close();
      child.kill('SIGTERM');
      const kill = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2_000); kill.unref();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 30_000); timer.unref();
    child.once('error', () => finish(null));
    lines.on('line', line => {
      const windows = claudeEventWindows(line);
      if (windows.length) finish({ fetchedAt: new Date().toISOString(), windows });
    });
    lines.once('close', () => finish(null));
  });
  probe = { at: Date.now(), job };
  return job;
}
async function readClaudeFallback(live: boolean): Promise<{ cached: ClaudeReading | null; live: ClaudeReading | null }> {
  const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
  const cached = await readFile(file, 'utf8').then(text => claudeCachedReading(JSON.parse(text))).catch(() => null);
  // Шлюз (VClaude и другие) — другой счёт: его ответ не говорит о квоте подписки.
  const { baseHost } = await readClaudeRoute();
  const direct = baseHost === null || baseHost === 'api.anthropic.com';
  return { cached, live: live && direct ? await probeClaude() : null };
}
export default experimental_defineHostEntry({ contract: hostContract, handlers: {
  codexResets: readCodexResets, claudeProfile: readClaudeProfile, claudeRoute: readClaudeRoute,
  claudeFallback: ({ probe: live }) => readClaudeFallback(live),
  antigravity: ({ refresh }) => readAntigravity(refresh),
  freehandLogin: async () => ({ email: await readFile(join(process.env.FREEHAND_HOME || join(homedir(), '.freehand'), 'auth.json'), 'utf8')
    .then(text => freehandEmail(JSON.parse(text))).catch(() => null) }),
  codexVolume: () => readCodexVolume().catch(() => []),
} });
