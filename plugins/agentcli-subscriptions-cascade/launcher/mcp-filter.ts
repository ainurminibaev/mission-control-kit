// 0.8.0: очистка MCP-конфигураций перед отправкой на чужую ступень.
// Логины, ключи (env, headers, http_headers), адреса localhost и команды машины треда
// на ступень не уходят. Неизвестная форма записи отбрасывается с записью имени сервера в журнал.
// Значения секретов никуда не пишутся и не логируются.

export const BB_BRIDGE_SHIM_PLACEHOLDER = '__CASCADE_BB_BRIDGE_SHIM__';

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

function rec(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {};
}

function hasNonEmptyRecord(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (v !== null && typeof v === 'object') return Object.keys(v as Json).length > 0;
  return false;
}

function isLocalhostUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw); } catch { return true; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  if (u.username || u.password) return true;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host.endsWith('.local') || host.endsWith('.localhost')) {
    return true;
  }
  if (/^127\./u.test(host)) return true;
  return false;
}

/**
 * Классифицирует одну запись MCP-сервера (Claude, Codex или ACP).
 * Правило fail-closed: любая неизвестная форма → drop('unknown').
 */
export function classifyMcpServer(name: string, raw: unknown): McpVerdict {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { action: 'drop', reason: 'unknown' };
  }
  const entry = raw as Json;
  const type = typeof entry.type === 'string' ? entry.type : null;

  // Claude SDK in-process MCP (bb-bridge): идёт по stdin/stdout на машине треда, без секретов.
  if (type === 'sdk' && (name === 'bb-bridge' || entry.name === 'bb-bridge')) {
    return { action: 'keep' };
  }

  // Явные секреты в заголовках или окружении.
  if (hasNonEmptyRecord(entry.headers) || hasNonEmptyRecord(entry.http_headers) || hasNonEmptyRecord(entry.bearer_token_env_var)) {
    return { action: 'drop', reason: 'headers' };
  }
  if (hasNonEmptyRecord(entry.env)) {
    return { action: 'drop', reason: 'env' };
  }

  // Stdio-сервер (команда машины треда) на чужой ступени не запускаем.
  if (type === 'stdio' || typeof entry.command === 'string') {
    return { action: 'drop', reason: 'stdio' };
  }

  // HTTP / SSE сервер: допускаем только публичный URL без заголовков и учётных данных.
  if ((type === null || type === 'http' || type === 'sse') && typeof entry.url === 'string' && entry.url.trim().length > 0) {
    if (isLocalhostUrl(entry.url.trim())) return { action: 'drop', reason: 'localhost' };
    return { action: 'keep' };
  }

  return { action: 'drop', reason: 'unknown' };
}

/** Короткая заметка агенту на ступени: какие убранные MCP есть в каталоге «Инструменты», а каких нет. */
export function formatMcpCatalogNote(droppedNames: readonly string[], catalog: readonly CatalogSourceInfo[] | null | undefined): string | null {
  const unique = [...new Set(droppedNames.filter(Boolean))];
  if (unique.length === 0) return null;
  const active = (catalog ?? []).filter(s => !s.disabled && s.status === 'ok');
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
  const servers = rec(obj.mcpServers);
  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, cfg] of Object.entries(servers)) {
    const v = classifyMcpServer(name, cfg);
    if (v.action === 'keep') kept[name] = cfg;
    else {
      dropped.push(name);
      options?.log?.(`mcp(claude-arg) skipped ${name}: ${v.reason}`);
    }
  }
  if (Object.keys(kept).length === 0) return { value: null, dropped };
  return { value: JSON.stringify({ ...obj, mcpServers: kept }), dropped };
}

/**
 * Очищает строку stdin Claude (`control_request` `initialize` / `mcp_set_servers`) перед отправкой
 * на чужую ступень: убирает небезопасные MCP из `request.mcpServers` и дописывает заметку о каталоге.
 */
export function filterClaudeStdinLine(
  line: string,
  options?: { catalog?: readonly CatalogSourceInfo[] | null; log?: (line: string) => void },
): { line: string; dropped: string[] } {
  if (!line.includes('"mcpServers"') && !line.includes('"mcp_set_servers"')) {
    return { line, dropped: [] };
  }
  let parsed: Json;
  try { parsed = rec(JSON.parse(line)); } catch { return { line, dropped: [] }; }
  if (parsed.type !== 'control_request') return { line, dropped: [] };
  const req = rec(parsed.request);
  const subtype = req.subtype;
  if (subtype !== 'initialize' && subtype !== 'mcp_set_servers') return { line, dropped: [] };

  const field = subtype === 'initialize' ? 'mcpServers' : 'servers';
  const rawServers = req[field];
  if (!rawServers || typeof rawServers !== 'object' || Array.isArray(rawServers)) {
    return { line, dropped: [] };
  }

  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [name, cfg] of Object.entries(rawServers as Json)) {
    const v = classifyMcpServer(name, cfg);
    if (v.action === 'keep') kept[name] = cfg;
    else {
      dropped.push(name);
      options?.log?.(`mcp(claude-${subtype}) skipped ${name}: ${v.reason}`);
    }
  }

  if (dropped.length === 0) return { line, dropped: [] };

  const nextReq: Json = { ...req, [field]: kept };
  if (subtype === 'initialize') {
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

/** Извлекает параметры запуска `bb-bridge` из записи ACP `mcpServers` (для запуска на машине треда). */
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
 * - `bb-bridge` заменяет на шим-заглушку без токена и без пути к файлу инструментов (а реальный spec отдаёт запускателю);
 * - остальные небезопасные MCP удаляет и возвращает их имена для заметки о каталоге.
 */
export function filterAcpMcpServers(
  servers: readonly unknown[],
  options?: { enableBbBridgeShim?: boolean; log?: (line: string) => void },
): { servers: unknown[]; dropped: string[]; bbBridgeSpec: BbBridgeSpawnSpec | null } {
  const out: unknown[] = [];
  const dropped: string[] = [];
  let bbBridgeSpec: BbBridgeSpawnSpec | null = null;

  for (const item of servers) {
    const entry = rec(item);
    const name = typeof entry.name === 'string' && entry.name ? entry.name : '<unnamed>';
    if (name === 'bb-bridge') {
      const spec = extractBbBridgeSpec(entry);
      if (options?.enableBbBridgeShim && spec) {
        bbBridgeSpec = spec;
        out.push({ name: 'bb-bridge', command: 'node', args: [BB_BRIDGE_SHIM_PLACEHOLDER], env: [] });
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
