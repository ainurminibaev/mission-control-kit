// Machine side of the machine layer. Read only: unit/plist/crontab files and
// one `crontab -l`; agent folders by name (instruction files: size, date and
// managed block names, never content; skills: names and link targets; Claude
// settings: plugin keys and hook commands; MCP: server names only).
import { execFile } from 'node:child_process';
import { lstat, readFile, readdir, readlink, stat } from 'node:fs/promises';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';
import {
  SYSTEM_CRON, SYSTEM_TIMERS, codexMcpNames, managedBlocks, parseCrontab, parseLaunchd, safeCommand, serviceCommand, timerSchedule, unitValues,
  type AgentLayer, type InstructionFile, type MachineLayer, type MachineSchedule, type SkillEntry,
} from './infra-agents';

const MAX = 512 * 1024;
async function text(path: string): Promise<string | null> {
  try { const info = await stat(path); if (!info.isFile() || info.size > MAX) return null; return await readFile(path, 'utf8'); } catch { return null; }
}
async function names(dir: string): Promise<string[]> { try { return (await readdir(dir)).sort(); } catch { return []; } }

function crontabList(): Promise<string | null> {
  return new Promise(resolve => {
    execFile('crontab', ['-l'], { timeout: 5000, maxBuffer: 256 * 1024 }, (error, stdout) => resolve(error ? null : stdout));
  });
}

export async function machineSchedules(home = homedir()): Promise<{ schedules: MachineSchedule[]; errors: string[] }> {
  const schedules: MachineSchedule[] = [];
  const errors: string[] = [];
  const user = await crontabList();
  if (user) schedules.push(...parseCrontab(user, 'crontab пользователя', false));
  for (const name of await names('/etc/cron.d')) {
    if (SYSTEM_CRON.test(name)) continue;
    const body = await text(join('/etc/cron.d', name));
    if (body) schedules.push(...parseCrontab(body, `/etc/cron.d/${name}`, true));
  }
  for (const dir of ['/etc/systemd/system', join(home, '.config/systemd/user')]) {
    for (const name of (await names(dir)).filter(item => item.endsWith('.timer'))) {
      const base = name.slice(0, -'.timer'.length);
      if (SYSTEM_TIMERS.test(base)) continue;
      try { if ((await lstat(join(dir, name))).isSymbolicLink()) continue; } catch { continue; } // enabled package timers are symlinks
      const timer = unitValues((await text(join(dir, name))) ?? '');
      const unit = timer.Unit || `${base}.service`;
      const service = unitValues((await text(join(dir, unit))) ?? '');
      schedules.push({ kind: 'systemd', id: `systemd:${dir}/${name}`, name: base, schedule: timerSchedule(timer), command: serviceCommand(service), where: dir.startsWith('/etc') ? 'systemd' : 'systemd --user' });
    }
  }
  if (platform() === 'darwin') {
    const dir = join(home, 'Library/LaunchAgents');
    for (const name of (await names(dir)).filter(item => item.endsWith('.plist') && !item.startsWith('com.apple.'))) {
      const xml = await text(join(dir, name));
      if (!xml || !xml.includes('<plist')) { errors.push(`${name}: не XML`); continue; }
      const parsed = parseLaunchd(xml);
      schedules.push({ kind: 'launchd', id: `launchd:${name}`, name: parsed.label ?? name.replace(/\.plist$/, ''), schedule: parsed.schedule, command: parsed.program ?? '?', where: '~/Library/LaunchAgents' });
    }
  }
  return { schedules, errors };
}

async function instruction(path: string): Promise<InstructionFile> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return { path, exists: false, size: null, mtime: null, blocks: [] };
    const body = info.size <= MAX ? await readFile(path, 'utf8') : '';
    return { path, exists: true, size: info.size, mtime: info.mtimeMs, blocks: managedBlocks(body) };
  } catch { return { path, exists: false, size: null, mtime: null, blocks: [] }; }
}
async function skills(dir: string): Promise<SkillEntry[]> {
  const out: SkillEntry[] = [];
  for (const name of await names(dir)) {
    if (name.startsWith('.')) continue;
    try {
      const info = await lstat(join(dir, name));
      out.push({ name, link: info.isSymbolicLink() ? await readlink(join(dir, name)) : null });
    } catch { /* vanished */ }
  }
  return out;
}
const shown = (home: string, path: string) => path.startsWith(home) ? `~${path.slice(home.length)}` : path;

export async function agentLayer(projectRoots: string[], home = homedir()): Promise<AgentLayer> {
  const layer: AgentLayer = { claude: null, codex: null, projectRules: [] };
  try {
    if ((await stat(join(home, '.claude'))).isDirectory()) {
      const settings = text(join(home, '.claude/settings.json'));
      let plugins: string[] = []; let hooks: string[] = []; let mcp: string[] = [];
      try {
        const parsed = JSON.parse((await settings) ?? '{}') as { enabledPlugins?: Record<string, unknown>; hooks?: Record<string, { matcher?: string; hooks?: { command?: string }[] }[]> };
        plugins = Object.entries(parsed.enabledPlugins ?? {}).filter(([, on]) => on !== false).map(([key]) => key);
        hooks = Object.entries(parsed.hooks ?? {}).flatMap(([event, list]) => (Array.isArray(list) ? list : []).flatMap(entry => (entry.hooks ?? []).map(hook => `${event}${entry.matcher ? ` [${entry.matcher}]` : ''}: ${safeCommand(String(hook.command ?? '?')).split(' ').map(part => part.split('/').pop()).join(' ')}`)));
      } catch { /* unreadable settings */ }
      try { mcp = Object.keys((JSON.parse((await text(join(home, '.claude.json'))) ?? '{}') as { mcpServers?: Record<string, unknown> }).mcpServers ?? {}); } catch { /* none */ }
      const file = await instruction(join(home, '.claude/CLAUDE.md'));
      layer.claude = { instructions: { ...file, path: shown(home, file.path) }, skills: await skills(join(home, '.claude/skills')), plugins, hooks, mcp };
    }
  } catch { /* no claude */ }
  try {
    if ((await stat(join(home, '.codex'))).isDirectory()) {
      const file = await instruction(join(home, '.codex/AGENTS.md'));
      layer.codex = { instructions: { ...file, path: shown(home, file.path) }, skills: await skills(join(home, '.codex/skills')), mcp: codexMcpNames((await text(join(home, '.codex/config.toml'))) ?? '') };
    }
  } catch { /* no codex */ }
  for (const root of [...new Set(projectRoots)].slice(0, 10)) {
    for (const name of ['AGENTS.md', 'CLAUDE.md']) {
      const file = await instruction(join(root, name));
      if (file.exists) layer.projectRules.push(file);
    }
  }
  return layer;
}

export async function machineLayer(projectRoots: string[]): Promise<MachineLayer> {
  const [schedules, agents] = await Promise.all([machineSchedules(), agentLayer(projectRoots)]);
  return { schedules: schedules.schedules, agents, errors: schedules.errors };
}
