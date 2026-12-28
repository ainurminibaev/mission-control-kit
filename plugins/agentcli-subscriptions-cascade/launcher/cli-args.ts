// Разбор и правка аргументов, с которыми штатный мост запускает CLI.
// Чистые функции: тестируются без процессов.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** Значение флага в форме `--flag=value` или `--flag value`. */
export function flagValue(args: readonly string[], flag: string): string | null {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === flag) return args[i + 1] ?? null;
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return null;
}

export interface ClaudeSessionInfo {
  /** ID нативной сессии: --resume или --session-id. */
  sessionId: string | null;
  /** Продолжение существующей сессии (нужен её файл на машине ступени). */
  resumes: boolean;
  /** --no-session-persistence: сессию не сохранять и не возвращать. */
  ephemeral: boolean;
}

export function claudeSessionInfo(args: readonly string[]): ClaudeSessionInfo {
  const resume = flagValue(args, '--resume');
  const session = flagValue(args, '--session-id');
  const id = [resume, session].find(v => v !== null && UUID.test(v)) ?? null;
  return { sessionId: id, resumes: resume !== null && UUID.test(resume), ephemeral: args.includes('--no-session-persistence') };
}

/**
 * `--resume <id>` только если сессия реально записана (S-P0): ход, упавший до
 * запуска CLI, сессию не создал — тогда продолжение начинается как новая
 * сессия с тем же ID (`--session-id <id>`), иначе CLI отвечает «No conversation found».
 */
export function resumeOrStart(args: readonly string[], exists: (sessionId: string) => boolean): string[] {
  const resume = flagValue(args, '--resume');
  if (resume === null || !UUID.test(resume) || exists(resume)) return [...args];
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--resume') { out.push('--session-id', resume); i += 1; continue; }
    if (arg.startsWith('--resume=')) { out.push(`--session-id=${resume}`); continue; }
    if (arg === '--session-id') { i += 1; continue; }
    if (arg.startsWith('--session-id=')) continue;
    out.push(arg);
  }
  return out;
}

/** Папка сессий Claude повторяет путь проекта: всё, кроме букв и цифр, — «-». */
export function encodeClaudeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/gu, '-');
}

export function claudeSessionPath(cwd: string, sessionId: string, env: NodeJS.ProcessEnv = process.env): string {
  const base = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude');
  return join(base, 'projects', encodeClaudeProjectDir(cwd), `${sessionId}.jsonl`);
}

/**
 * Заменить модель в аргументах (`--model x` / `--model=x`) на ID модели
 * ступени. Штатный мост передаёт ID профиля каскада («auto»), CLI его не знает.
 * null — модель CLI по умолчанию: флаг убирается.
 */
export function replaceModel(args: readonly string[], model: string | null): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--model') { i += 1; continue; }
    if (arg.startsWith('--model=')) continue;
    out.push(arg);
  }
  return model ? [...out, '--model', model] : out;
}

/**
 * Флаги с путями и адресами машины треда: на машине ступени их нет.
 * MCP моста BB (инструменты BB) и локальные настройки остаются на машине треда.
 */
const LOCAL_ONLY_WITH_VALUE = new Set(['--mcp-config', '--settings', '--plugin-dir', '--plugin-dir-no-mcp', '--debug-file', '--append-system-prompt-file', '--system-prompt-file']);
const LOCAL_ONLY_FLAGS = new Set(['--strict-mcp-config']);

/** Выключатель доставки навыков и настроек на чужую ступень (0.7.0): `CASCADE_REMOTE_BUNDLES=0`. */
export function bundlesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CASCADE_REMOTE_BUNDLES !== '0';
}

const UNSAFE_SETTINGS_KEY = /(token|secret|key|password|credential|auth|helper|statusline|filesuggestion)/iu;
const DROP_SETTINGS_KEYS = new Set(['env', 'hooks', 'statusLine', 'fileSuggestion', 'apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'otelHeadersHelper', 'mcpServers']);

/**
 * 0.7.0: из `--settings` (inline JSON или файл на машине треда) оставляет только
 * безопасные настройки поведения моста (`autoMemoryEnabled`, `sandbox`, `disableAllHooks`, …)
 * без секретов, окружения и локальных команд/хуков.
 */
export function sanitizeClaudeSettings(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;
  if (!text.startsWith('{')) {
    try { text = readFileSync(text, 'utf8').trim(); } catch { return null; }
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const clean: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (DROP_SETTINGS_KEYS.has(k) || UNSAFE_SETTINGS_KEY.test(k)) continue;
    clean[k] = v;
  }
  return Object.keys(clean).length > 0 ? JSON.stringify(clean) : null;
}

export interface RemoteArgsOverrides {
  /** Карта `--plugin-dir` / `--plugin-dir-no-mcp`: путь машины треда → путь кеша ступени. */
  pluginDirs?: Readonly<Record<string, string>>;
  /** Дополнительные `--plugin-dir` на ступени (например, личные навыки пользователя). */
  extraPluginDirs?: readonly string[];
  /** Очищенный JSON для `--settings` (сохраняет `autoMemoryEnabled`, `sandbox` и др.). */
  settings?: string | null;
  /** 0.8.0: очищенный JSON для `--mcp-config` (только bb-bridge sdk и публичные HTTP без headers). */
  mcpConfig?: string | null;
  /** Карта `--append-system-prompt-file` / `--system-prompt-file`: путь треда → путь ступени. */
  promptFiles?: Readonly<Record<string, string>>;
  /** Дополнительный файл инструкций (например, личный `~/.claude/CLAUDE.md` в кеше ступени). */
  extraAppendSystemPromptFile?: string | null;
  /** Карта `--add-dir`: путь треда (например `$BB_THREAD_STORAGE`) → путь ступени. */
  addDirs?: Readonly<Record<string, string>>;
}

export function remoteArgs(args: readonly string[], overrides?: RemoteArgsOverrides): { args: string[]; dropped: string[] } {
  const out: string[] = [];
  const dropped: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    const eq = arg.indexOf('=');
    const name = eq !== -1 ? arg.slice(0, eq) : arg;
    const inlineValue = eq !== -1 ? arg.slice(eq + 1) : null;
    const value = inlineValue ?? args[i + 1] ?? null;

    if (overrides && name === '--add-dir' && value !== null && overrides.addDirs?.[value]) {
      out.push('--add-dir', overrides.addDirs[value]!);
      if (inlineValue === null) i += 1;
      continue;
    }

    if (LOCAL_ONLY_FLAGS.has(name)) { dropped.push(name); continue; }
    if (LOCAL_ONLY_WITH_VALUE.has(name)) {
      if (overrides && (name === '--plugin-dir' || name === '--plugin-dir-no-mcp') && value !== null && overrides.pluginDirs?.[value]) {
        out.push(name, overrides.pluginDirs[value]!);
        if (inlineValue === null) i += 1;
        continue;
      }
      if (overrides && name === '--settings' && overrides.settings) {
        out.push('--settings', overrides.settings);
        if (inlineValue === null) i += 1;
        continue;
      }
      if (overrides && name === '--mcp-config' && overrides.mcpConfig) {
        out.push('--mcp-config', overrides.mcpConfig);
        if (inlineValue === null) i += 1;
        continue;
      }
      if (overrides && (name === '--append-system-prompt-file' || name === '--system-prompt-file') && value !== null && overrides.promptFiles?.[value]) {
        out.push(name, overrides.promptFiles[value]!);
        if (inlineValue === null) i += 1;
        continue;
      }
      dropped.push(name);
      if (inlineValue === null) i += 1;
      continue;
    }
    out.push(arg);
  }
  if (overrides?.extraPluginDirs?.length) {
    for (const dir of overrides.extraPluginDirs) out.push('--plugin-dir', dir);
  }
  if (overrides?.extraAppendSystemPromptFile && !out.includes('--append-system-prompt-file')) {
    out.push('--append-system-prompt-file', overrides.extraAppendSystemPromptFile);
  }
  return { args: out, dropped };
}

/**
 * Окружение CLI для машины ступени. Логин, ключи и маршрут (ANTHROPIC_*,
 * OAuth-токены) не переносятся: у машины свои. Переносятся только настройки
 * поведения CLI, которые выставил штатный мост.
 */
const REMOTE_ENV_ALLOW = /^(CLAUDE_CODE_|MAX_THINKING_TOKENS$|DISABLE_|BASH_DEFAULT_TIMEOUT_MS$|BASH_MAX_TIMEOUT_MS$|MCP_TIMEOUT$|CODEX_)/u;
const REMOTE_ENV_DENY = /(OAUTH|_TOKEN$|_KEY$|SECRET|PASSWORD|CREDENTIAL|_HOME$|CONFIG_DIR$|EXECUTABLE$|BASE_URL$)/u;

/**
 * Тред BB для CLI на машине ступени (0.3.0): без них `bb status` там пустой и
 * агент не знает свой тред. Переносятся только ID треда, проекта, окружения и
 * хранилище треда (агент заменяет путь на существующий на машине ступени).
 * Адрес сервера и путь `bb` (`BB_SERVER_URL`, `BB_CLI`, `BB_HOST_DAEMON_PORT`) —
 * свои у каждой машины: их даёт терминал BB машины ступени, отсюда не уезжают.
 * Токенов BB штатный мост CLI не ставит — `bb` на машине ступени ходит через свой демон.
 */
export const REMOTE_THREAD_ENV = ['BB_THREAD_ID', 'BB_PROJECT_ID', 'BB_ENVIRONMENT_ID', 'BB_THREAD_STORAGE'] as const;

export function remoteEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if ((REMOTE_THREAD_ENV as readonly string[]).includes(key)) { out[key] = value; continue; }
    if (!REMOTE_ENV_ALLOW.test(key) || REMOTE_ENV_DENY.test(key)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Аргументы пробы моста на машине моста: если файла сессии здесь нет (прошлые
 * ходы шли на чужой машине), проба идёт без продолжения сессии (`--resume`,
 * `--fork-session` убираются), иначе CLI ответит «No conversation found».
 */
export function probeArgs(args: readonly string[], exists: (sessionId: string) => boolean): string[] {
  const resume = flagValue(args, '--resume');
  if (resume === null || exists(resume)) return [...args];
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--resume') { i += 1; continue; }
    if (arg.startsWith('--resume=') || arg === '--fork-session') continue;
    out.push(arg);
  }
  return out;
}

/**
 * `adopt --native` (0.3.0): строки jsonl исходной сессии Claude под новым ID —
 * поле `sessionId` каждой записи меняется на ID сессии нового треда, остальное
 * как есть. Нечитаемые строки не переносятся.
 */
export function forkSessionLines(text: string, fromId: string, toId: string): string {
  const out: string[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      if (entry && typeof entry === 'object' && entry.sessionId === fromId) entry.sessionId = toId;
      out.push(JSON.stringify(entry));
    } catch { /* обрывок строки — пропускаем */ }
  }
  return out.length > 0 ? `${out.join('\n')}\n` : '';
}

/** В файле сессии уже есть разговор (сообщения пользователя или ответа) — копию поверх не кладём. */
export function hasConversation(text: string): boolean {
  return /"type"\s*:\s*"(user|assistant)"/u.test(text);
}
