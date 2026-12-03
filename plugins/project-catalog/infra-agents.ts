// Machine layer of the infrastructure map: schedules (BB automations, plugin
// intervals, cron/systemd/launchd on machines) and what agents get on each
// machine (global instruction files, skills, Claude Code plugins and hooks,
// user-level MCP names, shared project rules), plus agent roles.
// Pure functions only: parse what the host side read, render markdown.
import { looksSecret } from './infra';

// ---------- facts from a machine ----------
export type MachineSchedule = {
  kind: 'cron' | 'systemd' | 'launchd';
  /** Stable identity on the machine (for «new since last time»). */
  id: string;
  name: string;
  schedule: string;
  command: string;
  where: string;
};
export type InstructionFile = { path: string; exists: boolean; size: number | null; mtime: number | null; blocks: string[] };
export type SkillEntry = { name: string; link: string | null };
export type AgentLayer = {
  claude: { instructions: InstructionFile; skills: SkillEntry[]; plugins: string[]; hooks: string[]; mcp: string[] } | null;
  codex: { instructions: InstructionFile; skills: SkillEntry[]; mcp: string[] } | null;
  projectRules: InstructionFile[];
};
export type MachineLayer = { schedules: MachineSchedule[]; agents: AgentLayer; errors: string[] };

const ENV_ASSIGN = /^[A-Z_][A-Z0-9_]*=/;
/** Program and a few harmless arguments; anything that looks like a secret, an assignment or a long token is dropped. */
export function safeCommand(command: string, max = 90): string {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  while (tokens.length && ENV_ASSIGN.test(tokens[0])) tokens.shift();
  const out: string[] = [];
  let hidden = 0;
  for (const [index, token] of tokens.entries()) {
    if (index === 0) { out.push(token); continue; }
    if (/^[>|&;]|^\d?>/.test(token)) break;
    const value = token.replace(/^['"]|['"]$/g, '');
    if (ENV_ASSIGN.test(value) || /[=:]\S{6,}/.test(value) && !value.startsWith('/') || looksSecret(value) || (value.length > 32 && !/^[/~.]/.test(value))) { hidden++; continue; }
    out.push(value);
    if (out.length >= 4) { if (index < tokens.length - 1) hidden++; break; }
  }
  const text = out.join(' ') + (hidden ? ' …' : '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const CRON_MACROS = /^@(reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)$/;
/** User crontab (`min h dom mon dow cmd`) or /etc/cron.d (`… user cmd`). Comments, env lines and blanks skipped. */
export function parseCrontab(text: string, where: string, systemFormat: boolean): MachineSchedule[] {
  const out: MachineSchedule[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(line)) continue;
    const parts = line.split(/\s+/);
    const macro = CRON_MACROS.test(parts[0]);
    const timeParts = macro ? 1 : 5;
    if (parts.length < timeParts + (systemFormat ? 2 : 1)) continue;
    const schedule = parts.slice(0, timeParts).join(' ');
    const command = parts.slice(timeParts + (systemFormat ? 1 : 0)).join(' ');
    const shown = safeCommand(command);
    out.push({ kind: 'cron', id: `cron:${where}:${schedule}:${shown}`, name: shown.split(' ')[0].split('/').pop() ?? shown, schedule, command: shown, where });
  }
  return out;
}

/** `Key=Value` lines of a systemd unit (all sections; repeated keys joined). */
export function unitValues(text: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const raw of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z]+)\s*=\s*(.*)$/.exec(raw);
    if (!match) continue;
    values[match[1]] = values[match[1]] ? `${values[match[1]]}; ${match[2].trim()}` : match[2].trim();
  }
  return values;
}
export function timerSchedule(timer: Record<string, string>): string {
  const parts: string[] = [];
  if (timer.OnCalendar) parts.push(timer.OnCalendar);
  if (timer.OnUnitActiveSec) parts.push(`каждые ${timer.OnUnitActiveSec}`);
  if (timer.OnUnitInactiveSec) parts.push(`через ${timer.OnUnitInactiveSec} после конца`);
  if (timer.OnBootSec && !parts.length) parts.push(`после загрузки +${timer.OnBootSec}`);
  return parts.join('; ') || '?';
}
export function serviceCommand(service: Record<string, string>): string {
  const exec = (service.ExecStart ?? '').split(';')[0].replace(/^[-@:+!]+/, '').trim();
  return exec ? safeCommand(exec) : '?';
}

/** Names of the system's own timers and cron files (packages), hidden from the map. */
export const SYSTEM_TIMERS = /^(apt-daily|apt-daily-upgrade|logrotate|man-db|motd-news|fstrim|e2scrub_all|fwupd-refresh|systemd-tmpfiles-clean|dpkg-db-backup|update-notifier-.*|apport-autoreport|ua-timer|sysstat-.*|certbot|snapd\..*|phpsessionclean|anacron|plocate-updatedb|mlocate|unattended-upgrades|ua-messaging|esm-cache|launchpadlib-cache-clean|zfs-.*|lvm2-.*|mdcheck_.*|mdmonitor-oneshot|btrfs-.*|google-.*|docker-.*|containerd.*)$/;
export const SYSTEM_CRON = /^(e2scrub_all|sysstat|certbot|php|popularity-contest|anacron|\.placeholder|mdadm|zfsutils-linux|ntp|raid2)$/;

/** Plist XML (not binary): label, program, interval. Unknown layout → partial values. */
export function parseLaunchd(xml: string): { label: string | null; program: string | null; schedule: string } {
  const value = (key: string) => new RegExp(`<key>${key}</key>\\s*<(string|integer)>([^<]*)</\\1>`).exec(xml)?.[2] ?? null;
  const args = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml)?.[1];
  const argv = args ? [...args.matchAll(/<string>([^<]*)<\/string>/g)].map(m => m[1]) : [];
  const program = value('Program') ?? (argv.length ? argv.join(' ') : null);
  const interval = value('StartInterval');
  const calendar = /<key>StartCalendarInterval<\/key>/.test(xml);
  const keepAlive = /<key>KeepAlive<\/key>\s*<true\/>/.test(xml);
  const atLoad = /<key>RunAtLoad<\/key>\s*<true\/>/.test(xml);
  const schedule = interval ? `каждые ${interval} с` : calendar ? 'по календарю (StartCalendarInterval)' : keepAlive ? 'постоянно (KeepAlive)' : atLoad ? 'при входе' : '?';
  return { label: value('Label'), program: program ? safeCommand(program) : null, schedule };
}

/** Names of managed blocks: `<!-- BEGIN name … -->` and `[name] … [/name]` pairs. */
export function managedBlocks(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(/<!--\s*BEGIN\s+([^:>\n]+?)(?::|\s*-->|\s+\()/g)) names.add(match[1].trim());
  for (const match of text.matchAll(/^\[([a-z][\w .-]{1,60})\]\s*$/gim)) if (new RegExp(`^\\[/${match[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]\\s*$`, 'im').test(text)) names.add(match[1].trim());
  return [...names];
}

/** `[mcp_servers.<name>]` tables of a Codex config.toml (sub-tables like `.env` are not servers). */
export function codexMcpNames(toml: string): string[] {
  const names = new Set<string>();
  for (const match of toml.matchAll(/^\s*\[mcp_servers\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) names.add(match[1].replace(/"/g, ''));
  return [...names];
}

// ---------- BB-side facts ----------
export type AutomationInfo = {
  id: string; name: string; project: string | null; projectId: string | null; enabled: boolean;
  schedule: string; mode: string; script: string | null;
  lastRunAt: number | null; lastStatus: string | null;
};
export type PluginInterval = { plugin: string; setting: string; value: string };
export type RoleInfo = { id: string; name: string; kind: string; responsibility: string; reportsTo: string | null; projectId: string | null; project: string | null; thread: string | null; url: string | null; primary: boolean };

/** Automation rows from the automations plugin overview, read tolerantly. */
export function automationsFrom(raw: unknown): AutomationInfo[] {
  const rows = Array.isArray((raw as { automations?: unknown })?.automations) ? (raw as { automations: unknown[] }).automations : [];
  const out: AutomationInfo[] = [];
  for (const row of rows) {
    const item = (row as { automation?: Record<string, unknown> })?.automation ?? (row as Record<string, unknown>);
    const project = (row as { project?: { id?: string; name?: string } })?.project;
    if (!item || typeof item.id !== 'string') continue;
    const trigger = (item.trigger ?? {}) as Record<string, unknown>;
    const execution = (item.execution ?? {}) as Record<string, unknown>;
    const schedule = trigger.triggerType === 'schedule' ? `${String(trigger.cron ?? '?')}${trigger.timezone ? ` (${String(trigger.timezone)})` : ''}`
      : trigger.triggerType === 'once' ? `один раз${typeof trigger.runAt === 'number' ? ` ${iso(trigger.runAt)}` : ''}` : String(trigger.triggerType ?? '?');
    out.push({
      id: item.id, name: String(item.name ?? item.id), project: project?.name ?? null, projectId: (item.projectId as string) ?? project?.id ?? null, enabled: item.enabled === true,
      schedule, mode: String(execution.mode ?? '?'), script: typeof execution.scriptFile === 'string' ? execution.scriptFile : null,
      lastRunAt: typeof item.lastRunAt === 'number' ? item.lastRunAt : null, lastStatus: typeof item.lastRunStatus === 'string' ? item.lastRunStatus : null,
    });
  }
  return out;
}

const INTERVAL_KEY = /interval|minutes|hours|days|cron|schedule|every|period|frequency|poll|refresh|раз в|каждые|минут|часов|дней/i;
/** Settings that look like a background interval: by key or label; only plain numbers and short strings. */
export function intervalsFromSettings(plugin: string, schema: Record<string, { secret?: boolean; label?: string } | undefined>, values: Record<string, unknown>): PluginInterval[] {
  const out: PluginInterval[] = [];
  for (const [key, field] of Object.entries(schema)) {
    if (field?.secret || !(INTERVAL_KEY.test(key) || INTERVAL_KEY.test(field?.label ?? ''))) continue;
    const value = values[key];
    if (typeof value === 'number' || (typeof value === 'string' && value.trim() && value.length <= 40 && !looksSecret(value))) {
      out.push({ plugin, setting: field?.label ? `${field.label} (\`${key}\`)` : `\`${key}\``, value: String(value) });
    }
  }
  return out;
}

export function rolesFrom(raw: unknown, projectNames: Map<string, string>): RoleInfo[] {
  const rows = Array.isArray((raw as { roles?: unknown })?.roles) ? (raw as { roles: unknown[] }).roles : Array.isArray(raw) ? raw as unknown[] : [];
  const out: RoleInfo[] = [];
  for (const row of rows) {
    const r = row as Record<string, unknown>;
    if (!r || typeof r.id !== 'string') continue;
    const active = r.active as { kind?: string; threadId?: string; url?: string } | null | undefined;
    const projectId = typeof r.projectId === 'string' ? r.projectId : null;
    out.push({
      id: r.id, name: String(r.name ?? r.id), kind: String(r.kind ?? 'agent'), responsibility: String(r.responsibility ?? ''),
      reportsTo: typeof r.parentName === 'string' ? r.parentName : typeof r.reportsToName === 'string' ? r.reportsToName : null,
      projectId, project: projectId ? projectNames.get(projectId) ?? projectId : null,
      thread: typeof r.activeThreadId === 'string' ? r.activeThreadId : active?.threadId ?? null,
      url: typeof r.url === 'string' ? r.url : active?.url ?? null, primary: r.primary === true,
    });
  }
  return out;
}

// ---------- render ----------
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const cell = (value: string) => value.replace(/\s*\n\s*/g, ' ').replace(/\|/g, '\\|').trim() || '—';
const KIND_NAMES: Record<string, string> = { agent: 'агент', orchestrator: 'оркестратор', external: 'внешний сотрудник' };
const STATUS: Record<string, string> = { succeeded: 'успешно', failed: 'ошибка', skipped: 'без вывода', running: 'идёт', cancelled: 'отменён' };

export type HostLayer = { name: string; connected: boolean; layer: MachineLayer | null; error: string | null };

export function renderSchedules(automations: AutomationInfo[] | null, intervals: PluginInterval[], hosts: HostLayer[]): string[] {
  const out = ['## Расписания и фоновые службы', ''];
  if (automations === null) out.push('Автоматизации BB: не прочитаны (плагина automations нет или он не ответил).', '');
  else {
    const active = automations.filter(item => item.enabled);
    const pausedRecurring = automations.filter(item => !item.enabled && !item.schedule.startsWith('один раз')).length;
    out.push('### Автоматизации BB', '', `Включено: ${active.length} из ${automations.length}${pausedRecurring ? `; на паузе повторяющихся: ${pausedRecurring}` : ''}. Отработавшие разовые не показаны.`, '');
    if (active.length) {
      out.push('| Название | Расписание | Проект | Что запускает | Последний запуск |', '|---|---|---|---|---|');
      for (const item of [...active].sort((a, b) => (a.project ?? '').localeCompare(b.project ?? '', 'ru') || a.name.localeCompare(b.name, 'ru'))) {
        const what = item.mode === 'script' ? `скрипт${item.script ? ` \`${item.script}\`` : ''}` : item.mode === 'agent' ? 'агент' : item.mode;
        const last = item.lastRunAt ? `${iso(item.lastRunAt)} UTC — ${STATUS[item.lastStatus ?? ''] ?? item.lastStatus ?? '?'}` : 'ещё не было';
        out.push(`| ${cell(item.name)} | \`${cell(item.schedule)}\` | ${cell(item.project ?? '—')} | ${what} | ${last} |`);
      }
      out.push('');
    }
  }
  out.push('### Фоновые службы плагинов', '');
  if (intervals.length) {
    out.push('Видно только по несекретным настройкам интервалов; у плагинов без такой настройки расписание внутреннее.', '', '| Плагин | Настройка | Значение |', '|---|---|---|');
    for (const item of intervals) out.push(`| ${item.plugin} | ${cell(item.setting)} | ${cell(item.value)} |`);
  } else out.push('Настроек с интервалами не найдено.');
  out.push('', '### На машинах', '', 'Пользовательский crontab, `/etc/cron.d` и таймеры systemd, созданные не пакетами системы; на Mac — свои агенты launchd (не `com.apple.*`). Команда — без аргументов, похожих на секреты.', '');
  for (const host of hosts) {
    if (!host.connected || !host.layer) { out.push(`- **${host.name}**: ${host.connected ? `не ответила${host.error ? ` (${host.error})` : ''}` : 'не на связи'}`); continue; }
    const list = host.layer.schedules;
    if (!list.length) { out.push(`- **${host.name}**: нет`); continue; }
    out.push(`- **${host.name}**:`);
    for (const item of list) out.push(`  - ${item.kind} \`${cell(item.name)}\` — \`${cell(item.schedule)}\` → \`${cell(item.command)}\` (${item.where})`);
  }
  out.push('');
  return out;
}

export type SkillSource = { name: string; source: string };
function fileLine(file: InstructionFile, origin: (file: InstructionFile) => string): string {
  if (!file.exists) return `\`${file.path}\` — нет`;
  const blocks = file.blocks.length ? `; управляемые блоки: ${file.blocks.map(b => `«${b}»`).join(', ')}` : '';
  return `\`${file.path}\` — ${file.size ?? '?'} байт, ${file.mtime ? new Date(file.mtime).toISOString().slice(0, 10) : '?'}${blocks}; ${origin(file)}`;
}

/** `origin(kind, name, link)` tells where a skill or file comes from; unknown → «руками / источник не найден». */
export function renderAgentLayers(hosts: HostLayer[], origin: { skill(agent: 'claude' | 'codex', host: string, entry: SkillEntry): string; file(host: string, file: InstructionFile): string }): string[] {
  const out = ['## Инструкции и навыки агентов по машинам', '', 'Что лежит у агентов на самих машинах, вне BB: глобальные инструкции Claude Code и Codex, глобальные навыки, плагины и хуки Claude Code, MCP уровня пользователя (только имена), общий файл правил папки проектов. Источник — если известен; «руками» — нигде не хранится, кроме копии в `private/agents/` репозитория карты (если сохранена).', ''];
  for (const host of hosts) {
    out.push(`### ${host.name}`, '');
    if (!host.connected || !host.layer) { out.push(host.connected ? `Не ответила${host.error ? `: ${host.error}` : ''}.` : 'Не на связи — не проверена.', ''); continue; }
    const { claude, codex, projectRules } = host.layer.agents;
    const fileOrigin = (file: InstructionFile) => origin.file(host.name, file);
    if (claude) {
      out.push(`- Claude Code: ${fileLine(claude.instructions, fileOrigin)}`);
      out.push(`  - навыки (${claude.skills.length}): ${claude.skills.map(s => `\`${s.name}\` (${origin.skill('claude', host.name, s)})`).join(', ') || 'нет'}`);
      out.push(`  - плагины: ${claude.plugins.map(p => `\`${p}\``).join(', ') || 'нет'}; хуки: ${claude.hooks.map(h => `\`${h}\``).join(', ') || 'нет'}; MCP: ${claude.mcp.map(m => `\`${m}\``).join(', ') || 'нет'}`);
    } else out.push('- Claude Code: папки `~/.claude` нет');
    if (codex) {
      out.push(`- Codex: ${fileLine(codex.instructions, fileOrigin)}`);
      out.push(`  - навыки (${codex.skills.length}): ${codex.skills.map(s => `\`${s.name}\` (${origin.skill('codex', host.name, s)})`).join(', ') || 'нет'}`);
      out.push(`  - MCP: ${codex.mcp.map(m => `\`${m}\``).join(', ') || 'нет'}`);
    } else out.push('- Codex: папки `~/.codex` нет');
    for (const file of projectRules.filter(f => f.exists)) out.push(`- Общие правила папки проектов: ${fileLine(file, fileOrigin)}`);
    out.push('');
  }
  return out;
}

export function renderRoles(roles: RoleInfo[] | null): string[] {
  if (!roles) return [];
  const out = ['## Агенты', '', 'Роли из плагина «Агенты» (agent-roster): кто за что отвечает и где его тред. Список хранится в хранилище плагина; выгрузка — `private/agent-roster/roster.json` репозитория карты.', ''];
  if (!roles.length) return [...out, 'Ролей нет.', ''];
  out.push('| Имя | Вид | За что отвечает | Кому подчиняется | Проект | Активный тред |', '|---|---|---|---|---|---|');
  for (const role of roles) {
    const where = role.thread ? `@thread:${role.thread}` : role.url ? role.url : '—';
    out.push(`| ${cell(role.name)}${role.primary ? ' (главный)' : ''} | ${KIND_NAMES[role.kind] ?? role.kind} | ${cell(role.responsibility)} | ${cell(role.reportsTo ?? '—')} | ${cell(role.project ?? '—')} | ${where} |`);
  }
  out.push('');
  return out;
}

/** Per-project block for projects.md: automations and agent roles bound to the project. */
export function renderProjectExtras(projects: { id: string; name: string }[], automations: AutomationInfo[] | null, roles: RoleInfo[] | null): string[] {
  const rows: string[] = [];
  for (const project of [...projects].sort((a, b) => a.name.localeCompare(b.name, 'ru'))) {
    const auto = (automations ?? []).filter(item => item.projectId === project.id && item.enabled);
    const own = (roles ?? []).filter(role => role.projectId === project.id);
    if (!auto.length && !own.length) continue;
    const autoText = auto.map(item => `${item.name} (\`${item.schedule}\`, ${item.mode === 'script' ? 'скрипт' : 'агент'})`).join('; ') || '—';
    const roleText = own.map(role => `${KIND_NAMES[role.kind] ?? role.kind} проекта: ${role.name}`).join('; ') || '—';
    rows.push(`| ${cell(project.name)} | ${cell(autoText)} | ${cell(roleText)} |`);
  }
  if (!rows.length) return [];
  return ['## Расписания и агенты проектов', '', 'Включённые автоматизации BB проекта и роли из «Агентов», привязанные к проекту. Что проект сам делает по расписанию на своих серверах — раздел «Расписания» его описания.', '',
    '| Проект | Автоматизации BB | Оркестратор / агент проекта |', '|---|---|---|', ...rows, ''];
}

// ---------- audit: schedules that appeared since the last pass ----------
export function newSchedules(previous: Record<string, string[]> | null, hosts: { id: string; name: string; layer: MachineLayer | null }[]): { host: string; item: MachineSchedule }[] {
  if (!previous) return [];
  const out: { host: string; item: MachineSchedule }[] = [];
  for (const host of hosts) {
    if (!host.layer || !previous[host.id]) continue;
    const known = new Set(previous[host.id]);
    for (const item of host.layer.schedules) if (!known.has(item.id)) out.push({ host: host.name, item });
  }
  return out;
}
export function scheduleIds(hosts: { id: string; layer: MachineLayer | null }[], previous: Record<string, string[]> | null): Record<string, string[]> {
  const next: Record<string, string[]> = { ...(previous ?? {}) };
  for (const host of hosts) if (host.layer) next[host.id] = host.layer.schedules.map(item => item.id);
  return next;
}
