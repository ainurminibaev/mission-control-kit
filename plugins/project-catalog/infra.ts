// Infrastructure map: INFRASTRUCTURE.md in each project + what BB knows about itself.
// Pure functions only (parse, secret filter, render), so tests and the dry run
// use exactly the code the background service uses.

export type SectionKey = 'deployed' | 'servers' | 'deploy' | 'access' | 'schedules' | 'tools' | 'memory' | 'updated';
export const SECTION_TITLES: Record<SectionKey, string> = {
  deployed: 'Развёрнуто', servers: 'Серверы и окружения', deploy: 'Деплой', access: 'Доступы', schedules: 'Расписания',
  tools: 'Инструменты', memory: 'Память проекта', updated: 'Обновлено',
};
const SECTION_NAMES: Record<SectionKey, string[]> = {
  deployed: ['развёрнуто', 'развернуто', 'deployed', 'deployments', 'что где работает'],
  servers: ['серверы и окружения', 'серверы', 'окружения', 'servers', 'environments', 'servers and environments'],
  deploy: ['деплой', 'выкатка', 'deploy', 'deployment'],
  access: ['доступы', 'доступ', 'access', 'accesses'],
  schedules: ['расписания', 'расписание', 'по расписанию', 'schedules', 'schedule', 'cron', 'scheduled jobs'],
  tools: ['инструменты', 'tools', 'mcp', 'mcp и инструменты'],
  memory: ['память проекта', 'память', 'memory', 'project memory'],
  updated: ['обновлено', 'updated', 'last updated'],
};

export const INFRA_FILE = 'INFRASTRUCTURE.md';
export const STALE_DAYS = 90;

export const INFRA_TEMPLATE = `# Инфраструктура: <проект>

Что где работает, откуда взято и кто куда ходит. Секретов здесь нет — только
имена ключей и учёток и где они лежат. Чего нет — пишем «нет». Подробности —
ссылками на документы проекта. Правится в том же заходе, когда меняются сервер,
деплой, доступ или MCP.

## Развёрнуто

| Что | Окружение | Где работает | Источник и версия | К чему ходит и чем | Как перенести/восстановить |
|---|---|---|---|---|---|
| <сервис> | prod | <машина/сервер> | <репозиторий>, ветка main | <сервис> — ключ <имя>, лежит в <где> | <ссылка на инструкцию или одна фраза> |

## Серверы и окружения

нет

## Деплой

нет

## Доступы

нет

## Расписания

Необязательно: что проект сам делает по расписанию на своих серверах (cron на
проде, CI по расписанию, таймеры). Имя, расписание, где работает, что запускает.

нет

## Инструменты

нет

## Память проекта

нет

## Обновлено

ГГГГ-ММ-ДД
`;

export type DeployedRow = { what: string; env: string; where: string; source: string; uses: string; restore: string };
export type Parsed = {
  sections: Partial<Record<SectionKey, string>>;
  unknown: string[];
  deployed: DeployedRow[];
  updated: string | null;
  secret: boolean;
};

const norm = (value: string) => value.toLowerCase().replace(/ё/g, 'е').replace(/[`*_:#.]/g, '').replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').trim();
const KEY_BY_NAME = new Map<string, SectionKey>();
for (const [key, names] of Object.entries(SECTION_NAMES) as [SectionKey, string[]][]) for (const name of names) KEY_BY_NAME.set(norm(name), key);

export function sectionKey(heading: string): SectionKey | null {
  const name = norm(heading);
  if (KEY_BY_NAME.has(name)) return KEY_BY_NAME.get(name)!;
  // «Серверы и окружения / Servers and environments» and similar bilingual titles.
  for (const part of name.split(/\s*[/|]\s*/)) if (KEY_BY_NAME.has(part)) return KEY_BY_NAME.get(part)!;
  return null;
}

// ---------- secrets ----------
const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\./,
  /\b\d{8,10}:AA[A-Za-z0-9_-]{30,}/, // Telegram bot token
  /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^/\s@]+@/i, // credentials inside a URL
];
const ASSIGNMENT = /(?:password|passwd|pwd|пароль|token|токен|secret|секрет|api[_-]?key|apikey|ключ api)\s*[:=]\s*[`'"]?([^\s`'"|]+)/i;
const FINGERPRINT = /(?:SHA256|SHA1|MD5):[A-Za-z0-9+/=]+/g;

/** True when a line looks like it carries a key, token or password itself (not just its name or place). */
export function looksSecret(line: string): boolean {
  if (SECRET_PATTERNS.some(re => re.test(line))) return true;
  const assigned = ASSIGNMENT.exec(line)?.[1];
  if (assigned && assigned.length >= 8 && !/^[/~$<{.]/.test(assigned) && !assigned.includes('/') && /\d/.test(assigned) && /[A-Za-z]/.test(assigned)) return true;
  // A long random-looking word; key fingerprints and git hashes are not secrets.
  for (const word of line.replace(FINGERPRINT, ' ').match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []) {
    if (/^[0-9a-f]+$/i.test(word) || word.includes('/')) continue;
    if (/[a-z]/.test(word) && /[A-Z]/.test(word) && /\d/.test(word)) return true;
  }
  return false;
}

export const EMPTY_WORDS = new Set(['нет', 'none', 'no', '—', '-', 'n/a', 'нету']);
const isEmptyBody = (body: string) => EMPTY_WORDS.has(norm(body.replace(/[«»]/g, '')));

function cells(line: string) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}
const COLUMN_HINTS: [keyof DeployedRow, RegExp][] = [
  ['env', /окружен|среда|env/i],
  ['where', /где|машин|сервер|where|host/i],
  ['source', /источник|верси|репозитор|source|version/i],
  ['uses', /ходит|доступ|ключ|учетк|учётк|uses|access|credential/i],
  ['restore', /перен|восстан|restore|recover|migrat/i],
  ['what', /что|сервис|компонент|what|service|component/i],
];
export function parseDeployed(body: string): DeployedRow[] {
  const lines = body.split('\n').filter(line => line.trim().startsWith('|'));
  if (lines.length < 2) return [];
  const header = cells(lines[0]!);
  const order: (keyof DeployedRow | null)[] = header.map(() => null);
  const taken = new Set<string>();
  header.forEach((name, index) => {
    const hit = COLUMN_HINTS.find(([key, re]) => !taken.has(key) && re.test(name));
    if (hit) { order[index] = hit[0]; taken.add(hit[0]); }
  });
  const fallback: (keyof DeployedRow)[] = ['what', 'env', 'where', 'source', 'uses', 'restore'];
  if (!taken.size) header.forEach((_, index) => { order[index] = fallback[index] ?? null; });
  const rows: DeployedRow[] = [];
  for (const line of lines.slice(1)) {
    if (/^\|?\s*:?-{2,}/.test(line.trim())) continue;
    const values = cells(line);
    const row: DeployedRow = { what: '', env: '', where: '', source: '', uses: '', restore: '' };
    values.forEach((value, index) => { const key = order[index]; if (key) row[key] = value; });
    if (Object.values(row).some(Boolean)) rows.push(row);
  }
  return rows;
}

const DATE = /(\d{4})-(\d{2})-(\d{2})|(\d{2})\.(\d{2})\.(\d{4})/;
export function parseDate(text: string): string | null {
  const match = DATE.exec(text);
  if (!match) return null;
  return match[1] ? `${match[1]}-${match[2]}-${match[3]}` : `${match[6]}-${match[5]}-${match[4]}`;
}

/** Parse INFRASTRUCTURE.md tolerantly: unknown headings are listed, lines that look secret are dropped. */
export function parseInfra(text: string): Parsed {
  const result: Parsed = { sections: {}, unknown: [], deployed: [], updated: null, secret: false };
  const clean: string[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (looksSecret(line)) { result.secret = true; clean.push('[строка скрыта: похожа на секрет]'); continue; }
    clean.push(line);
  }
  let current: SectionKey | null = null;
  let body: string[] = [];
  const flush = () => {
    if (current) {
      const value = body.join('\n').trim();
      result.sections[current] = result.sections[current] ? `${result.sections[current]}\n\n${value}` : value;
    }
    body = [];
  };
  for (const line of clean) {
    const heading = /^(#{2,4})\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      flush();
      current = sectionKey(heading[2]!);
      if (!current && heading[1] === '##') result.unknown.push(heading[2]!.trim());
      continue;
    }
    const inline = /^\s*\**(обновлено|updated)\**\s*[:—-]\s*(.+)$/i.exec(line);
    if (inline && !result.updated) result.updated = parseDate(inline[2]!);
    if (current) body.push(line);
  }
  flush();
  if (result.sections.updated) result.updated = parseDate(result.sections.updated) ?? result.updated;
  if (result.sections.deployed) result.deployed = parseDeployed(result.sections.deployed);
  return result;
}

// ---------- project data ----------
export type ProjectInfra = {
  id: string; name: string; remote: string | null;
  host: string | null; path: string | null;
  /** no-folder: no copy known to BB; offline: machine not connected; missing: no file; error: could not read. */
  state: 'ok' | 'missing' | 'offline' | 'no-folder' | 'error';
  error?: string | null;
  parsed: Parsed | null;
  /** Last commit of INFRASTRUCTURE.md and of deploy-like files (ms), when the folder is git. */
  fileTime: number | null; deployChangedAt: number | null;
  code: boolean;
  /** Set when not the main copy was read. */
  note?: string | null;
};
export type Freshness = 'fresh' | 'stale-age' | 'stale-deploy' | 'no-date';
export function freshness(item: ProjectInfra, now: number): Freshness {
  const date = item.parsed?.updated;
  if (!date) return 'no-date';
  const updatedAt = Date.parse(`${date}T23:59:59Z`);
  if (!Number.isFinite(updatedAt)) return 'no-date';
  if (now - updatedAt > STALE_DAYS * 86_400_000) return 'stale-age';
  if (item.deployChangedAt && item.deployChangedAt > Math.max(updatedAt, item.fileTime ?? 0)) return 'stale-deploy';
  return 'fresh';
}

const PROD = /prod|боев|прод/i;
const DEV = /dev|test|stag|локал|local|разраб|тест/i;
const oneLine = (value: string) => value.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim();
const uniq = (values: string[]) => [...new Set(values.map(v => v.trim()).filter(Boolean))];
export const cleanRemote = (remote: string | null) => remote ? remote.replace(/^(https?:\/\/)[^/@]+@/i, '$1').replace(/\.git$/, '') : null;

export function statusText(item: ProjectInfra, now: number): string {
  if (item.state === 'offline') return 'не прочитано: машина не на связи';
  if (item.state === 'no-folder') return 'нет папки';
  if (item.state === 'error') return `не прочитано: ${item.error ?? 'ошибка'}`;
  if (item.state === 'missing') return 'нет';
  const fresh = freshness(item, now);
  const date = item.parsed?.updated ?? 'без даты';
  const base = fresh === 'fresh' ? `есть (${date})` : fresh === 'no-date' ? 'есть, без даты' : fresh === 'stale-age' ? `устарело (${date}, старше ${STALE_DAYS} дн.)` : `устарело (${date}, деплой менялся позже)`;
  return item.parsed?.secret ? `${base}; ⚠ возможный секрет в описании` : base;
}

function summaryRow(item: ProjectInfra, now: number) {
  const rows = item.parsed?.deployed ?? [];
  const prod = uniq(rows.filter(row => PROD.test(row.env)).map(row => row.where)).join(', ');
  const dev = uniq(rows.filter(row => DEV.test(row.env) && !PROD.test(row.env)).map(row => row.where)).join(', ');
  const source = uniq(rows.map(row => row.source)).slice(0, 2).join('; ') || cleanRemote(item.remote) || '—';
  return `| ${oneLine(item.name)} | ${oneLine(prod || '—')} | ${oneLine(dev || '—')} | ${oneLine(source)} | ${statusText(item, now)} |`;
}

const MAX_SECTION_LINES = 40;
function clip(body: string) {
  const lines = body.split('\n');
  return lines.length > MAX_SECTION_LINES ? `${lines.slice(0, MAX_SECTION_LINES).join('\n')}\n\n…(дальше — в файле проекта)` : body;
}
const demote = (body: string) => body.replace(/^(#{1,4})\s/gm, (_, hashes: string) => `${'#'.repeat(Math.min(6, hashes.length + 2))} `);

export function renderProjects(list: ProjectInfra[], now: number): string {
  const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  const described = sorted.filter(item => item.state === 'ok');
  const out = ['# Проекты', '', `Собрано из файлов \`${INFRA_FILE}\` в основных копиях проектов. Править — в самих проектах, не здесь.`, '',
    `Описание есть: ${described.length}; нет: ${sorted.filter(i => i.state === 'missing').length}; не прочитано: ${sorted.filter(i => i.state === 'offline' || i.state === 'error').length}; без папки: ${sorted.filter(i => i.state === 'no-folder').length}.`, '',
    '| Проект | Prod где | Dev где | Источник | Описание |', '|---|---|---|---|---|', ...sorted.map(item => summaryRow(item, now)), ''];
  for (const item of described) {
    const parsed = item.parsed!;
    out.push(`## ${item.name}`, '', `Файл: ${item.host ?? '?'}: \`${item.path ?? '?'}/${INFRA_FILE}\` — ${statusText(item, now)}`);
    if (item.note) out.push(`Внимание: ${item.note}.`);
    if (parsed.unknown.length) out.push(`Другие разделы файла: ${parsed.unknown.join(', ')}`);
    out.push('');
    for (const key of ['deployed', 'servers', 'deploy', 'access', 'schedules', 'tools', 'memory'] as SectionKey[]) {
      const body = parsed.sections[key];
      if (body === undefined && key === 'schedules') continue; // optional section
      if (body === undefined) { out.push(`### ${SECTION_TITLES[key]}`, '', '_раздела нет в файле_', ''); continue; }
      out.push(`### ${SECTION_TITLES[key]}`, '', isEmptyBody(body) || !body ? 'нет' : demote(clip(body)), '');
    }
  }
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

// ---------- BB itself ----------
export type HostInfo = { id: string; name: string; connected: boolean; relay: string | null; manual: boolean; agents: string[] | null };
/** The BB server's own machine: the only host BB created itself (no relay, not added by hand). */
export function serverHost(hosts: Pick<HostInfo, 'name' | 'relay' | 'manual'>[]): string | null {
  const own = hosts.filter(host => !host.relay && !host.manual);
  return own.length === 1 ? own[0]!.name : null;
}
export type PluginInfo = {
  id: string; name: string; version: string | null; enabled: boolean; provenance: string; source: string;
  /** Source as BB stores it (`git:…@semver:…`, `builtin:…`, `path:…`); empty when unknown. */
  raw?: string;
  /** Machines named in the plugin's non-secret settings (host ids resolved to names). */
  machines: string[]; secretSettings: string[];
};
export type CatalogSource = { id: string; project: string; host: string; file: string; status: string; tools: number };
export type BbInfo = {
  hosts: HostInfo[]; plugins: PluginInfo[]; catalog: CatalogSource[] | null;
  manualFile: string | null; manualText: string | null; bundleMap: string | null;
};

const HOST_KEY = /host|machine|worker|executor|mac\b|^mac|device|runner|node/i;
/** Machines a plugin works on, read tolerantly from settings: host ids anywhere, host names under host-like keys. */
/** Settings that list machines to leave alone (quiet, hide, ignore…), not machines the plugin works on. */
const EXCLUDING = /quiet|hide|hidden|mute|ignore|exclude|skip|silen|blocklist|deny|не предупрежд|скры|игнор|исключ|не показ|без предупрежд/i;
export function excludingSettings(schema: Record<string, { label?: string; description?: string } | undefined>): string[] {
  return Object.entries(schema).filter(([key, field]) => EXCLUDING.test(key) || EXCLUDING.test(field?.label ?? '')).map(([key]) => key);
}

export function machinesFromSettings(values: Record<string, unknown>, secret: Set<string>, hosts: { id: string; name: string }[]): string[] {
  const byId = new Map(hosts.map(host => [host.id, host.name]));
  const byName = new Map(hosts.map(host => [host.name.toLowerCase(), host.name]));
  const found = new Set<string>();
  const visit = (value: unknown, hostish: boolean, depth: number) => {
    if (depth > 6 || value === null || value === undefined) return;
    if (typeof value === 'string') {
      for (const part of value.split(/[,;\s]+/).filter(Boolean)) {
        if (byId.has(part)) found.add(byId.get(part)!);
        else if (hostish && byName.has(part.toLowerCase())) found.add(byName.get(part.toLowerCase())!);
      }
      if (hostish && byName.has(value.trim().toLowerCase())) found.add(byName.get(value.trim().toLowerCase())!);
      // JSON kept in a string setting
      if (/^[[{]/.test(value.trim())) { try { visit(JSON.parse(value), hostish, depth + 1); } catch { /* not JSON */ } }
      return;
    }
    if (Array.isArray(value)) { for (const item of value) visit(item, hostish, depth + 1); return; }
    if (typeof value === 'object') for (const [key, item] of Object.entries(value as Record<string, unknown>)) visit(item, hostish || HOST_KEY.test(key), depth + 1);
  };
  for (const [key, value] of Object.entries(values)) if (!secret.has(key)) visit(value, HOST_KEY.test(key), 0);
  return [...found].sort();
}

const isBuiltin = (plugin: PluginInfo) => plugin.provenance === 'builtin' || /^builtin[:\s]/.test(plugin.raw || plugin.source);
const fromPath = (plugin: PluginInfo) => /^path[:\s]/.test(plugin.raw || plugin.source);
function pluginEnv(plugin: PluginInfo) {
  if (isBuiltin(plugin)) return 'встроен';
  return fromPath(plugin) ? 'dev (из папки)' : 'prod';
}
function pluginRestore(plugin: PluginInfo) {
  if (isBuiltin(plugin)) return 'входит в BB';
  if (plugin.provenance === 'catalog') return `каталог BB: \`bb plugin install ${plugin.id}\``;
  const raw = plugin.raw ?? '';
  if (/^(git|npm):/.test(raw)) return `\`bb plugin install '${raw}'\``;
  const git = /git · (\S+)/.exec(plugin.source)?.[1];
  if (git) return `\`bb plugin install ${git}\``;
  const path = /^path:(.+)$/.exec(raw)?.[1] ?? /path · (\S+)/.exec(plugin.source)?.[1];
  return path ? `из папки ${path} (сначала перенести папку)` : '—';
}
const sourceText = (plugin: PluginInfo) => (plugin.source || plugin.raw || plugin.provenance).replace(/\s*·\s*tracks compatible/, '');
const mentioned = (text: string, plugin: PluginInfo) => {
  const lower = text.toLowerCase();
  return lower.includes(plugin.id.toLowerCase()) || (plugin.name.length > 3 && lower.includes(plugin.name.toLowerCase()));
};
/** Plugins that work on several machines while the manual access file says nothing about them. */
export function accessGaps(info: BbInfo): PluginInfo[] {
  const server = serverHost(info.hosts);
  return info.plugins.filter(plugin => plugin.enabled && plugin.machines.some(name => name !== server) && !(info.manualText && mentioned(info.manualText, plugin)));
}

export function renderBb(info: BbInfo): string {
  const enabled = info.plugins.filter(plugin => plugin.enabled);
  const shown = enabled.filter(plugin => !isBuiltin(plugin) || plugin.machines.length || plugin.secretSettings.length);
  const quietBuiltins = enabled.filter(plugin => !shown.includes(plugin));
  const gaps = accessGaps(info);
  const server = serverHost(info.hosts);
  const out = ['# BB', '', 'Собрано из того, что BB знает сам: машины, установленные плагины и их настройки (значения секретных настроек не читаются), каталог инструментов.', ''];
  out.push('## Машины', '', '| Машина | На связи | Подключение | Агенты (CLI) | Плагины, работающие на ней |', '|---|---|---|---|---|');
  for (const host of [...info.hosts].sort((a, b) => a.name.localeCompare(b.name))) {
    const plugins = enabled.filter(plugin => plugin.machines.includes(host.name)).map(plugin => plugin.id);
    const link = host.name === server ? 'сервер BB' : host.relay ? `через ${host.relay}` : host.manual ? 'подключена вручную' : 'напрямую';
    const agents = host.agents === null ? (host.connected ? '?' : 'не на связи') : host.agents.join(', ') || '—';
    out.push(`| ${oneLine(host.name)} | ${host.connected ? 'да' : 'нет'} | ${link} | ${oneLine(agents)} | ${plugins.join(', ') || '—'} |`);
  }
  out.push('', `Сервер BB${server ? ` (${server})` : ''} — машина, где работает сам BB; все включённые плагины работают на нём.`, '');
  out.push('## Развёрнуто: плагины', '', `Включено: ${enabled.length} из ${info.plugins.length}.`, '',
    '| Что | Окружение | Где работает | Источник и версия | К чему ходит и чем | Как перенести/восстановить |', '|---|---|---|---|---|---|');
  for (const plugin of [...shown].sort((a, b) => a.id.localeCompare(b.id))) {
    const where = ['сервер BB', ...plugin.machines.filter(name => name !== server)].join(', ');
    const source = `${sourceText(plugin)}${plugin.version ? ` · v${plugin.version}` : ''}`;
    const uses = plugin.secretSettings.length ? `секретные настройки: ${plugin.secretSettings.join(', ')} (в настройках плагина)` : '—';
    out.push(`| ${oneLine(`${plugin.name} (${plugin.id})`)} | ${pluginEnv(plugin)} | ${oneLine(where)} | ${oneLine(source)} | ${oneLine(uses)} | ${oneLine(pluginRestore(plugin))} |`);
  }
  if (quietBuiltins.length) out.push('', `Встроенные без своих машин и секретов: ${quietBuiltins.map(plugin => plugin.id).sort().join(', ')}.`);
  out.push('');
  if (info.catalog) {
    out.push('## Каталог инструментов', '', 'Источники MCP и CLI, которые собрал каталог инструментов (`bb tools sources`). Список инструментов — там же.', '',
      '| Источник | Проект | Машина | Файл | Состояние | Инструментов |', '|---|---|---|---|---|---|');
    for (const source of [...info.catalog].sort((a, b) => a.id.localeCompare(b.id))) out.push(`| ${oneLine(source.id)} | ${oneLine(source.project)} | ${oneLine(source.host)} | ${oneLine(source.file)} | ${oneLine(source.status)} | ${source.tools} |`);
    out.push('');
  }
  out.push('## Доступы между машинами', '');
  out.push(info.manualFile ? (info.manualText !== null ? `Ведутся вручную: [${info.manualFile}](<../${info.manualFile}>).` : `Ручной файл \`${info.manualFile}\` не найден.`) : 'Ручной файл доступов не задан.');
  out.push('');
  if (gaps.length) {
    out.push('Проверить и дописать — плагин работает на нескольких машинах (по его настройкам), а в ручном файле о нём ничего нет:', '');
    for (const plugin of gaps) out.push(`- ${plugin.name} (${plugin.id}): сервер BB → ${plugin.machines.filter(name => name !== server).join(', ')}`);
    out.push('');
  }
  out.push('## Блоки инструкций и навыки', '', info.bundleMap ? `Что добавляется агентам и откуда — [docs/map.md](${info.bundleMap}) набора bb-config.` : 'Что добавляется агентам и откуда — `docs/map.md` набора bb-config.');
  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function renderReadme(at: number, counts: { projects: number; described: number }): string {
  const time = new Date(at).toISOString().slice(0, 16).replace('T', ' ');
  return ['# Карта инфраструктуры', '', `Собрана автоматически плагином «Каталог проектов» (Project Catalog): ${time} UTC. Руками эти файлы не правят — следующая сборка их перепишет.`, '',
    `- [BB](bb.md) — машины, плагины и где они работают, каталог инструментов, что дописать в доступы.`,
    `- [Проекты](projects.md) — что где развёрнуто по описаниям \`${INFRA_FILE}\` (описано ${counts.described} из ${counts.projects}).`,
    `- [Сверка доступов](audit.md) — ssh-ключи и входы на машинах против ручного файла (если включена: \`bb catalog infrastructure audit\`).`, '',
    'Источник правды — описания в самих проектах и ручной файл доступов между машинами. Пересобрать: `bb catalog infrastructure --refresh`.', ''].join('\n');
}

/** First-message line for a project without INFRASTRUCTURE.md. */
export const ASK_INFRA = `Project Catalog: у этого проекта нет ${INFRA_FILE} (описание инфраструктуры: что где развёрнуто, деплой, доступы, инструменты). Один раз, не задерживая задачу пользователя, составь его по навыку infrastructure-map (шаблон — \`bb catalog infrastructure --template\`) только из того, что уже есть в проекте (деплой-доки, .mcp.json, .codex/config.toml, ssh-конфиги проекта), ничего не выдумывая и без секретов; чего нет — «нет». Добавь в AGENTS.md (или в файл правил проекта) одну строку: «${INFRA_FILE} — что где развёрнуто и кто куда ходит; правь его в том же заходе, когда меняешь сервер, деплой, доступ или MCP». Закоммить по правилам проекта; без push, если правила не велят иначе.`;
