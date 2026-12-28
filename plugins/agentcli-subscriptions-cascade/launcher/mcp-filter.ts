// 0.8.0: очистка MCP-конфигураций перед отправкой на чужую ступень по строгому списку разрешённого.
// Проходят только bb-bridge (type: "sdk") и публичные HTTPS-серверы без query/hash, без логина
// и только с разрешёнными безопасными полями. Всё остальное (env, headers, headersHelper,
// env_http_headers, bearer_token*, oauth, http://, частные сети, localhost, stdio, неизвестные
// поля/формы) отбрасывается. Значения секретов никуда не пишутся и не логируются.
import { isIP } from 'node:net';
import { sanitizeClaudeSettings } from './cli-args.ts';

export interface CatalogSourceInfo {
  id: string;
  server: string;
  host?: string;
  status: string;
  disabled?: boolean;
}

export interface BbBridgeSpawnSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export type McpDropReason = 'headers' | 'env' | 'localhost' | 'stdio' | 'unknown';

export type McpVerdict = { action: 'keep' } | { action: 'drop'; reason: McpDropReason };

type Json = Record<string, unknown>;

const ALLOWED_SDK_KEYS = new Set(['type', 'name']);
const ALLOWED_HTTP_KEYS = new Set(['type', 'url', 'name', 'tool_timeout_sec', 'timeout', 'enabled']);
const SECRET_LIKE_KEYS = new Set(['headers', 'http_headers', 'headersHelper', 'env_http_headers', 'bearer_token', 'bearer_token_env_var', 'oauth']);

function rec(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}

function isPrivateOrLocalIp(host: string): boolean {
  const ipVer = isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true; // RFC1918
    if (a === 192 && b === 168) return true; // RFC1918
    if (a === 100 && b !== undefined && b >= 64 && b <= 127) return true; // CGNAT
    if (a !== undefined && a >= 224) return true; // multicast/reserved
    return false;
  }
  if (ipVer === 6) {
    const lower = host.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:') || lower.startsWith('::ffff:')) return true;
    return false;
  }
  return false;
}

/** Разрешает только публичный HTTPS URL без логина/пароля, без query (?…) и без фрагмента (#…). */
function isPublicHttpsUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  if (u.search || u.hash) return false;
  // Ключ бывает и в самом адресе (`/s/<ключ>/mcp`, `<ключ>.example.com`): длинный кусок с цифрой или очень длинный — не публичный адрес.
  if ([...u.pathname.split('/'), ...u.hostname.split('.')].some(part => part.length >= 32 || (part.length >= 16 && /\d/u.test(part)))) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (isIP(host)) return !isPrivateOrLocalIp(host);
  // Одноуровневое имя хоста без точки (например, `intranet`) — внутренняя сеть.
  if (!host.includes('.')) return false;
  return true;
}

/**
 * Классифицирует одну запись MCP-сервера по строгому списку разрешённого (allowlist).
 */
export function classifyMcpServer(name: string, raw: unknown): McpVerdict {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { action: 'drop', reason: 'unknown' };
  }
  const entry = raw as Json;
  const keys = Object.keys(entry);
  const type = typeof entry.type === 'string' ? entry.type : null;

  // Claude SDK in-process MCP (bb-bridge): только разрешённые поля (type, name).
  if (type === 'sdk' && (name === 'bb-bridge' || entry.name === 'bb-bridge') && keys.every(k => ALLOWED_SDK_KEYS.has(k))) {
    return { action: 'keep' };
  }

  // Сначала даём понятную причину для частых небезопасных случаев (в журнал идёт только имя и причина).
  if (keys.some(k => SECRET_LIKE_KEYS.has(k))) return { action: 'drop', reason: 'headers' };
  if ('env' in entry) return { action: 'drop', reason: 'env' };
  if (type === 'stdio' || typeof entry.command === 'string') return { action: 'drop', reason: 'stdio' };

  // Любое поле вне разрешённого списка — отказ.
  if (!keys.every(k => ALLOWED_HTTP_KEYS.has(k))) return { action: 'drop', reason: 'unknown' };

  // Разрешаем только публичный HTTPS без query/hash.
  if ((type === null || type === 'http' || type === 'sse') && typeof entry.url === 'string' && entry.url.trim().length > 0) {
    if (!isPublicHttpsUrl(entry.url.trim())) return { action: 'drop', reason: 'localhost' };
    return { action: 'keep' };
  }

  return { action: 'drop', reason: 'unknown' };
}

/** Короткая заметка агенту на ступени: какие убранные MCP есть в каталоге «Инструменты», а каких нет. */
export function formatMcpCatalogNote(droppedNames: readonly string[], catalog: readonly CatalogSourceInfo[] | null | undefined): string | null {
  const unique = [...new Set(droppedNames.filter(Boolean))];
  if (unique.length === 0) return null;
  if (catalog === null || catalog === undefined) {
    return `[MCP-серверы машины треда не копируются на ступень: ${unique.join(', ')}. Список каталога «Инструменты» не прочитан — проверь \`bb tools sources\` или вызови нужный инструмент через \`bb tools search\` / tool_search.]`;
  }
  const active = catalog.filter(s => !s.disabled && s.status === 'ok');
  const inCatalog: string[] = [];
  const missing: string[] = [];
  for (const name of unique) {
    const match = active.find(s => s.server === name || s.id === name || s.id.endsWith(`/${name}`));
    if (match) inCatalog.push(`${name} (${match.id})`);
    else missing.push(name);
  }
  const parts: string[] = ['MCP-серверы машины треда не копируются на ступень.'];
  if (inCatalog.length > 0) {
    parts.push(`Через каталог «Инструменты» (tool_search/tool_call или \`bb tools call <источник>.<инструмент>\`) доступны: ${inCatalog.join(', ')}.`);
  }
  if (missing.length > 0) {
    parts.push(`Недоступны на этой ступени (нет в каталоге): ${missing.join(', ')}.`);
  }
  return `[${parts.join(' ')}]`;
}

function filterMcpContainer(
  raw: unknown,
  tag: string,
  log?: (line: string) => void,
): { value: unknown; dropped: string[] } {
  const dropped: string[] = [];
  if (Array.isArray(raw)) {
    const kept: unknown[] = [];
    for (const item of raw) {
      const entry = rec(item);
      const name = typeof entry.name === 'string' && entry.name ? entry.name : '<unnamed>';
      const v = classifyMcpServer(name, item);
      if (v.action === 'keep') kept.push(item);
      else {
        dropped.push(name);
        log?.(`mcp(${tag}) skipped ${name}: ${v.reason}`);
      }
    }
    return { value: kept, dropped };
  }
  if (raw !== null && typeof raw === 'object') {
    const kept: Record<string, unknown> = {};
    for (const [name, cfg] of Object.entries(raw as Json)) {
      const v = classifyMcpServer(name, cfg);
      if (v.action === 'keep') kept[name] = cfg;
      else {
        dropped.push(name);
        log?.(`mcp(${tag}) skipped ${name}: ${v.reason}`);
      }
    }
    return { value: kept, dropped };
  }
  // Неизвестная форма (строка, число и т.д.) — не пропускаем.
  log?.(`mcp(${tag}) skipped <unknown-shape>: unknown`);
  return { value: undefined, dropped: ['<unknown-shape>'] };
}

/** Очищает inline JSON флага `--mcp-config` Claude перед передачей на ступень. */
export function filterMcpConfigArg(
  raw: string,
  options?: { log?: (line: string) => void },
): { value: string | null; dropped: string[] } {
  const text = raw.trim();
  if (!text.startsWith('{')) return { value: null, dropped: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { value: null, dropped: [] }; }
  const obj = rec(parsed);
  if (obj.mcpServers === undefined) return { value: null, dropped: [] };
  const res = filterMcpContainer(obj.mcpServers, 'claude-arg', options?.log);
  const empty = Array.isArray(res.value) ? res.value.length === 0 : !res.value || Object.keys(res.value as Json).length === 0;
  if (empty) return { value: null, dropped: res.dropped };
  return { value: JSON.stringify({ ...obj, mcpServers: res.value }), dropped: res.dropped };
}

/**
 * Очищает строку stdin Claude (`control_request` `initialize` / `mcp_set_servers`) перед отправкой
 * на чужую ступень:
 * - фильтрует `request.mcpServers` (объект, массив или неизвестная форма);
 * - очищает `request.settings` через `sanitizeClaudeSettings`;
 * - фильтрует `request.agents[*].mcpServers`;
 * - неразобранную строку, содержащую `mcpServers`/`mcp_set_servers`, не пропускает.
 */
export function filterClaudeStdinLine(
  line: string,
  options?: { catalog?: readonly CatalogSourceInfo[] | null; log?: (line: string) => void },
): { line: string; dropped: string[] } {
  const hasMcp = line.includes('"mcpServers"') || line.includes('"mcp_set_servers"');
  const mayNeedScrub = hasMcp || line.includes('"settings"') || line.includes('"agents"');
  if (!mayNeedScrub) return { line, dropped: [] };

  let parsed: Json;
  try {
    parsed = rec(JSON.parse(line));
  } catch {
    if (hasMcp) {
      options?.log?.('mcp(claude-stdin) dropped unparseable line containing mcpServers');
      return { line: '', dropped: ['<unparseable>'] };
    }
    return { line, dropped: [] };
  }

  if (parsed.type !== 'control_request') return { line, dropped: [] };
  const req = rec(parsed.request);
  const subtype = req.subtype;
  if (subtype !== 'initialize' && subtype !== 'mcp_set_servers') return { line, dropped: [] };

  const nextReq: Json = { ...req };
  const dropped: string[] = [];
  let changed = false;

  const field = subtype === 'initialize' ? 'mcpServers' : 'servers';
  if (field in req && req[field] !== undefined) {
    const res = filterMcpContainer(req[field], `claude-${subtype}`, options?.log);
    if (res.dropped.length > 0) {
      if (res.value === undefined) delete nextReq[field];
      else nextReq[field] = res.value;
      dropped.push(...res.dropped);
      changed = true;
    }
  }

  if (subtype === 'initialize') {
    // Очистка request.settings через sanitizeClaudeSettings (убирает env, apiKeyHelper, hooks, секреты).
    if ('settings' in req && req.settings !== undefined) {
      if (typeof req.settings === 'string' || (req.settings !== null && typeof req.settings === 'object')) {
        const rawStr = typeof req.settings === 'string' ? req.settings : JSON.stringify(req.settings);
        const cleanJson = sanitizeClaudeSettings(rawStr);
        if (cleanJson) nextReq.settings = JSON.parse(cleanJson);
        else delete nextReq.settings;
        changed = true;
      } else {
        delete nextReq.settings;
        changed = true;
      }
    }

    // Очистка request.agents[*].mcpServers (объект или массив агентов).
    if ('agents' in req && req.agents !== undefined) {
      if (Array.isArray(req.agents)) {
        const nextAgents = req.agents.map((ag, idx) => {
          const obj = rec(ag);
          if (!('mcpServers' in obj) || obj.mcpServers === undefined) return ag;
          const res = filterMcpContainer(obj.mcpServers, `claude-agent-${idx}`, options?.log);
          if (res.dropped.length > 0) {
            dropped.push(...res.dropped);
            changed = true;
            const copy = { ...obj };
            if (res.value === undefined) delete copy.mcpServers;
            else copy.mcpServers = res.value;
            return copy;
          }
          return ag;
        });
        nextReq.agents = nextAgents;
      } else if (req.agents !== null && typeof req.agents === 'object') {
        const nextAgents: Json = { ...(req.agents as Json) };
        for (const [agentName, ag] of Object.entries(req.agents as Json)) {
          const obj = rec(ag);
          if (!('mcpServers' in obj) || obj.mcpServers === undefined) continue;
          const res = filterMcpContainer(obj.mcpServers, `claude-agent:${agentName}`, options?.log);
          if (res.dropped.length > 0) {
            dropped.push(...res.dropped);
            changed = true;
            const copy = { ...obj };
            if (res.value === undefined) delete copy.mcpServers;
            else copy.mcpServers = res.value;
            nextAgents[agentName] = copy;
          }
        }
        nextReq.agents = nextAgents;
      }
    }

    if (dropped.length > 0) {
      const note = formatMcpCatalogNote(dropped, options?.catalog);
      if (note) {
        if (typeof nextReq.appendSystemPrompt === 'string') {
          nextReq.appendSystemPrompt = `${nextReq.appendSystemPrompt.trimEnd()}\n\n${note}`;
        } else if (Array.isArray(nextReq.appendSystemPrompt)) {
          nextReq.appendSystemPrompt = [...nextReq.appendSystemPrompt, note];
        } else {
          nextReq.appendSystemPrompt = note;
        }
      }
    }
  }

  if (!changed) return { line, dropped: [] };
  return { line: JSON.stringify({ ...parsed, request: nextReq }), dropped };
}

/** Очищает `params.config` в Codex `thread/start` и `thread/resume` от небезопасных `mcp_servers.*`. */
export function filterCodexConfig(
  config: Json,
  options?: { log?: (line: string) => void },
): { config: Json; dropped: string[] } {
  const out: Json = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith('mcp_servers.')) {
      const name = key.slice('mcp_servers.'.length);
      const v = classifyMcpServer(name, value);
      if (v.action === 'keep') out[key] = value;
      else {
        dropped.push(name);
        options?.log?.(`mcp(codex) skipped ${name}: ${v.reason}`);
      }
      continue;
    }
    if (key === 'mcp_servers' && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const keptNested: Json = {};
      for (const [name, cfg] of Object.entries(value as Json)) {
        const v = classifyMcpServer(name, cfg);
        if (v.action === 'keep') keptNested[name] = cfg;
        else {
          dropped.push(name);
          options?.log?.(`mcp(codex) skipped ${name}: ${v.reason}`);
        }
      }
      if (Object.keys(keptNested).length > 0) out[key] = keptNested;
      continue;
    }
    out[key] = value;
  }
  return { config: out, dropped };
}

function extractBbBridgeSpec(entry: Json): BbBridgeSpawnSpec | null {
  if (typeof entry.command !== 'string' || !entry.command) return null;
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : [];
  const env: Record<string, string> = {};
  if (Array.isArray(entry.env)) {
    for (const item of entry.env) {
      const e = rec(item);
      if (typeof e.name === 'string' && typeof e.value === 'string') env[e.name] = e.value;
    }
  } else if (entry.env && typeof entry.env === 'object') {
    for (const [k, v] of Object.entries(entry.env as Json)) {
      if (typeof v === 'string') env[k] = v;
    }
  }
  return { command: entry.command, args, env };
}

/**
 * Очищает массив `params.mcpServers` в ACP (`session/new`, `session/load`, `session/resume`):
 * - `bb-bridge` заменяет на шим по заранее выбранному пути `bbBridgeShimPath` (без подмены в потоке,
 *   без токена и без пути к файлу инструментов), а реальный spec отдаёт запускателю;
 * - остальные MCP фильтрует по allowlist.
 */
export function filterAcpMcpServers(
  servers: readonly unknown[],
  options?: { bbBridgeShimPath?: string; log?: (line: string) => void },
): { servers: unknown[]; dropped: string[]; bbBridgeSpec: BbBridgeSpawnSpec | null } {
  const out: unknown[] = [];
  const dropped: string[] = [];
  let bbBridgeSpec: BbBridgeSpawnSpec | null = null;

  for (const item of servers) {
    const entry = rec(item);
    const name = typeof entry.name === 'string' && entry.name ? entry.name : '<unnamed>';
    if (name === 'bb-bridge') {
      const spec = extractBbBridgeSpec(entry);
      if (options?.bbBridgeShimPath && spec) {
        bbBridgeSpec = spec;
        out.push({ name: 'bb-bridge', command: 'node', args: [options.bbBridgeShimPath], env: [] });
      } else {
        dropped.push(name);
        options?.log?.('mcp(acp) skipped bb-bridge: shim unavailable');
      }
      continue;
    }
    const v = classifyMcpServer(name, entry);
    if (v.action === 'keep') out.push(item);
    else {
      dropped.push(name);
      options?.log?.(`mcp(acp) skipped ${name}: ${v.reason}`);
    }
  }
  return { servers: out, dropped, bbBridgeSpec };
}
