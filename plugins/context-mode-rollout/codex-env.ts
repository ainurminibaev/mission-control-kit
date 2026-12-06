// Thread identity for the context-mode MCP server in Codex (0.4.2).
//
// Codex starts MCP servers with a cleared environment: only HOME, LANG, PATH, SHELL, TERM, USER
// and the table `env` reach them. `bb` run from `ctx_execute` then has no BB_THREAD_ID, and
// `bb thread tell` arrives as a message from the owner (initiator=user, senderThreadId=null).
// `env_vars` in `[mcp_servers.context-mode]` makes Codex pass the named variables from its own
// environment (BB sets them for the app-server of each thread); unset names are skipped.
//
// The edit is plain text and minimal: one `env_vars` line in that table. Other keys, comments,
// tables and formatting stay as they are. Forms we do not understand are left untouched.
import { constants, copyFile, mkdtemp, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { readTextCapped } from './bounded.ts';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

/** What `bb` needs to know its thread, project and machine-local server. */
export const BB_ENV_VARS = ['BB_THREAD_ID', 'BB_PROJECT_ID', 'BB_ENVIRONMENT_ID', 'BB_THREAD_STORAGE', 'BB_SERVER_URL', 'BB_CLI', 'BB_HOST_DAEMON_PORT'] as const;

export type CodexEnvState =
  /** env_vars already lists every name. */
  | 'ok'
  /** env_vars was added or extended; `text` is the new file. */
  | 'changed'
  /** No `[mcp_servers.context-mode]` table: context-mode is not set up for Codex here. */
  | 'absent'
  /** The entry has a form we do not edit (inline table, dotted keys, multi-line env_vars, duplicates). */
  | 'unsupported';

export interface CodexEnvPlan { state: CodexEnvState; text: string; missing: string[]; detail?: string }

const HEADER = /^\s*\[\s*mcp_servers\s*\.\s*(?:context-mode|"context-mode"|'context-mode')\s*\]\s*(?:#.*)?$/u;
const NAME = `(?:context-mode|"context-mode"|'context-mode')`;
/** The entry written another way: only sub-tables, dotted keys, or an inline table. */
const OTHER_FORMS = [
  new RegExp(`^\\s*\\[\\s*mcp_servers\\s*\\.\\s*${NAME}\\s*\\.`, 'u'),
  new RegExp(`^\\s*(?:mcp_servers\\s*\\.\\s*)?${NAME}\\s*[.=]`, 'u'),
  /^\s*mcp_servers\s*=.*context-mode/u,
];
const ENV_VARS_KEY = /^\s*(?:env_vars|"env_vars"|'env_vars')\s*=/u;
const ENV_VARS_LINE = /^(\s*)(?:env_vars|"env_vars"|'env_vars')\s*=\s*\[(.*)\]\s*(#.*)?$/u;
const STRING = /^\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*$/u;

/**
 * Bracket depth change of one TOML line, ignoring brackets inside strings and comments.
 * Enough to tell a table header from a line inside a multi-line array value.
 */
function bracketDelta(line: string): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') depth += 1;
    else if (ch === ']' || ch === '}') depth -= 1;
  }
  return depth;
}

/** Items of a single-line string array body (`"A", 'B'`); null if anything else is there. */
function parseStrings(body: string): string[] | null {
  const trimmed = body.trim();
  if (!trimmed) return [];
  const out: string[] = [];
  // Split on commas outside quotes.
  let cur = '';
  let quote: string | null = null;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      cur += ch;
      if (quote === '"' && ch === '\\') { cur += trimmed[i + 1] ?? ''; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ',') { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (quote) return null;
  if (cur.trim()) out.push(cur);
  const items: string[] = [];
  for (const part of out) {
    const m = STRING.exec(part);
    if (!m) return null;
    items.push(m[1] ?? m[2] ?? '');
  }
  return items;
}

const renderList = (names: readonly string[]) => `[${names.map(n => JSON.stringify(n)).join(', ')}]`;

/**
 * Plan the `env_vars` line of `[mcp_servers.context-mode]` in a Codex config.toml.
 * Never duplicates the key: an existing single-line list gets only the missing names appended.
 */
export function planCodexEnvVars(text: string, names: readonly string[] = BB_ENV_VARS): CodexEnvPlan {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/u);
  // Table headers at depth 0 (not lines inside a multi-line array).
  const headers: number[] = [];
  let depth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    if (depth === 0 && /^\s*\[/u.test(lines[i]!)) headers.push(i);
    else depth = Math.max(0, depth + bracketDelta(lines[i]!));
  }
  const own = headers.filter(i => HEADER.test(lines[i]!));
  if (own.length > 1) return { state: 'unsupported', text, missing: [...names], detail: 'таблица [mcp_servers.context-mode] повторяется' };
  if (own.length === 0) {
    const other = lines.some(l => OTHER_FORMS.some(re => re.test(l)));
    return other
      ? { state: 'unsupported', text, missing: [...names], detail: 'context-mode задан не отдельной таблицей' }
      : { state: 'absent', text, missing: [...names] };
  }
  const start = own[0]!;
  const end = headers.find(i => i > start) ?? lines.length;
  // Last line of the table that carries content (keys, multi-line values); blank lines and
  // comments before the next table stay below the insertion point.
  let last = start;
  for (let i = start + 1; i < end; i += 1) if (lines[i]!.trim() && !/^\s*#/u.test(lines[i]!)) last = i;
  const keyLines: number[] = [];
  depth = 0;
  for (let i = start + 1; i < end; i += 1) {
    if (depth === 0 && ENV_VARS_KEY.test(lines[i]!)) keyLines.push(i);
    depth = Math.max(0, depth + bracketDelta(lines[i]!));
  }
  if (keyLines.length > 1) return { state: 'unsupported', text, missing: [...names], detail: 'env_vars повторяется' };
  if (keyLines.length === 0) {
    const out = [...lines.slice(0, last + 1), `env_vars = ${renderList(names)}`, ...lines.slice(last + 1)];
    return { state: 'changed', text: out.join(eol), missing: [...names] };
  }
  const at = keyLines[0]!;
  const m = ENV_VARS_LINE.exec(lines[at]!);
  const current = m ? parseStrings(m[2]!) : null;
  if (!m || current === null) return { state: 'unsupported', text, missing: [...names], detail: 'env_vars записан не одной строкой из строк' };
  const missing = names.filter(n => !current.includes(n));
  if (!missing.length) return { state: 'ok', text, missing: [] };
  const comment = m[3] ? ` ${m[3]}` : '';
  const out = [...lines];
  out[at] = `${m[1]}env_vars = ${renderList([...current, ...missing])}${comment}`;
  return { state: 'changed', text: out.join(eol), missing };
}

/**
 * `codex mcp get context-mode --json` → its `env_vars` (Codex's own reading of the config).
 * null — not JSON or no stdio transport.
 */
export function envVarsFromCodexJson(stdout: string): string[] | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    const data = JSON.parse(stdout.slice(start)) as { transport?: { env_vars?: unknown } };
    const list = data.transport?.env_vars;
    if (list === undefined || list === null) return [];
    return Array.isArray(list) ? list.filter((v): v is string => typeof v === 'string') : null;
  } catch { return null; }
}

export interface CodexEnvStep { status: 'PASS' | 'WARN' | 'FAIL'; changed: boolean; action: string | null; message: string }

/**
 * 0.4.2: `env_vars` with the BB thread variables in Codex's `[mcp_servers.context-mode]`, so `bb`
 * inside `ctx_execute` knows its thread (codex-env.ts). Only that one line changes. Before writing:
 * Codex itself must read the edited file (`codex mcp get` on a temporary copy), then a backup
 * `config.toml.bak-context-mode-env-<time>` is made and the file is replaced atomically.
 */
export interface CodexEnvDeps {
  which(name: string): Promise<string | null>;
  run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }>;
}

export async function codexEnv(env: NodeJS.ProcessEnv, apply: boolean, deps: CodexEnvDeps): Promise<CodexEnvStep> {
  const file = join(env.CODEX_HOME?.trim() || join(homedir(), '.codex'), 'config.toml');
  let real: string;
  let text: string;
  try {
    real = await realpath(file);
    text = await readTextCapped(real);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'WARN', changed: false, action: null, message: `нет ${file}` };
    return { status: 'FAIL', changed: false, action: null, message: `не читается ${file}: ${(error as Error).message}` };
  }
  const plan = planCodexEnvVars(text);
  if (plan.state === 'ok') return { status: 'PASS', changed: false, action: null, message: 'env_vars на месте' };
  if (plan.state === 'absent') return { status: 'WARN', changed: false, action: null, message: 'в config.toml нет [mcp_servers.context-mode]' };
  if (plan.state === 'unsupported') return { status: 'WARN', changed: false, action: null, message: `${plan.detail ?? 'необычная запись'} — env_vars не трогаю` };
  const action = `Codex: env_vars context-mode += ${plan.missing.join(',')}`;
  if (!apply) return { status: 'PASS', changed: true, action, message: 'будет добавлен env_vars' };

  const codex = await deps.which('codex');
  if (!codex) return { status: 'FAIL', changed: false, action, message: 'codex не найден в PATH — проверить правку нечем' };
  const codexReads = async (content: string): Promise<string[] | null> => {
    const dir = await mkdtemp(join(tmpdir(), 'cmr-codex-'));
    try {
      await writeFile(join(dir, 'config.toml'), content, { mode: 0o600 });
      const r = await deps.run(codex, ['mcp', 'get', 'context-mode', '--json'], { ...env, CODEX_HOME: dir });
      return r.code === 0 ? envVarsFromCodexJson(r.stdout) : null;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  if (await codexReads(text) === null) return { status: 'WARN', changed: false, action, message: 'Codex не читает копию текущего config.toml — env_vars не трогаю' };
  const after = await codexReads(plan.text);
  if (!after || !BB_ENV_VARS.every(n => after.includes(n))) return { status: 'FAIL', changed: false, action, message: 'Codex не принял правку env_vars — config.toml не тронут' };

  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..*$/u, '');
  const tmp = `${real}.tmp-context-mode-env-${process.pid}`;
  try {
    const mode = (await stat(real)).mode & 0o777;
    await copyFile(real, `${real}.bak-context-mode-env-${stamp}`, constants.COPYFILE_EXCL);
    await writeFile(tmp, plan.text, { mode });
    if (await readTextCapped(real) !== text) {
      await rm(tmp, { force: true });
      return { status: 'FAIL', changed: false, action, message: 'config.toml изменился во время правки — повторю при следующей проверке' };
    }
    await rename(tmp, real);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    return { status: 'FAIL', changed: false, action, message: `запись config.toml: ${(error as Error).message}` };
  }
  const reread = await readTextCapped(real).catch((error: unknown) => error as Error);
  if (reread instanceof Error) return { status: 'FAIL', changed: true, action, message: `после записи не читается config.toml: ${reread.message}` };
  const check = planCodexEnvVars(reread);
  return check.state === 'ok'
    ? { status: 'PASS', changed: true, action, message: 'env_vars добавлен' }
    : { status: 'FAIL', changed: true, action, message: `после записи env_vars: ${check.state}` };
}
