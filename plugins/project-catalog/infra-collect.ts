// One pass of the infrastructure map: gather, render, write only on change.
// Everything BB-specific comes through `InfraDeps`, so the plugin service
// (SDK) and the dry run (read-only `bb … --json`) share this code.
import {
  INFRA_FILE, cleanRemote, excludingSettings, machinesFromSettings, parseInfra, renderBb, renderProjects, renderReadme,
  type BbInfo, type CatalogSource, type HostInfo, type PluginInfo, type ProjectInfra,
} from './infra';

export type InfraRead = { id: string; exists: boolean; folder: boolean; text: string | null; fileTime: number | null; deployChangedAt: number | null; code: boolean; error: string | null };
export type RawProject = { id: string; name: string; remote: string | null; sources: { hostId: string; path: string; isDefault: boolean }[] };
export type RawPlugin = { id: string; name: string; version: string | null; enabled: boolean; provenance: string; source: string; raw?: string; hasSettings: boolean };
export type MapTarget = { hostId: string; root: string; dir: string; manualFile: string | null; autoCommit: boolean; autoPush?: boolean };
export type MapState = { exists: boolean; git: boolean; manualText: string | null; current: Record<string, string | null> };

export type InfraDeps = {
  now(): number;
  projects(): Promise<RawProject[]>;
  hosts(): Promise<Omit<HostInfo, 'agents'>[]>;
  readInfra(hostId: string, targets: { id: string; path: string }[]): Promise<InfraRead[]>;
  agents(hostId: string): Promise<string[] | null>;
  plugins(): Promise<RawPlugin[]>;
  pluginSettings(id: string): Promise<{ schema: Record<string, { secret?: boolean; label?: string; description?: string }>; values: Record<string, unknown> } | null>;
  catalog(): Promise<CatalogSource[] | null>;
  bundleMap(): Promise<string | null>;
  mapTarget(): Promise<MapTarget | null>;
  mapRead(target: MapTarget, files: string[]): Promise<MapState>;
  mapWrite(target: MapTarget, files: { name: string; content: string }[], message: string): Promise<{ written: string[]; committed: boolean; pushed?: boolean; error: string | null }>;
  warn(message: string): void;
};

export const MAP_FILES = { readme: 'README.md', bb: 'bb.md', projects: 'projects.md' } as const;

export async function gatherProjects(deps: InfraDeps, hosts: Omit<HostInfo, 'agents'>[]): Promise<ProjectInfra[]> {
  const projects = await deps.projects();
  const hostById = new Map(hosts.map(host => [host.id, host]));
  const items = new Map<string, ProjectInfra>();
  const byHost = new Map<string, { id: string; path: string }[]>();
  for (const project of projects) {
    // The main copy; when its machine is offline, a copy on a connected machine (marked as such).
    const ordered = [...project.sources].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
    const main = ordered[0];
    const source = main && !hostById.get(main.hostId)?.connected ? ordered.find(item => hostById.get(item.hostId)?.connected) ?? main : main;
    const host = source ? hostById.get(source.hostId) : undefined;
    const item: ProjectInfra = {
      id: project.id, name: project.name, remote: cleanRemote(project.remote), host: host?.name ?? source?.hostId ?? null, path: source?.path ?? null,
      state: !source ? 'no-folder' : host?.connected ? 'error' : 'offline', error: null, parsed: null, fileTime: null, deployChangedAt: null, code: false,
      note: source && main && source !== main ? `основная копия (${hostById.get(main.hostId)?.name ?? main.hostId}) не на связи — прочитана копия на ${host?.name ?? source.hostId}` : null,
    };
    items.set(project.id, item);
    if (source && host?.connected) byHost.set(source.hostId, [...(byHost.get(source.hostId) ?? []), { id: project.id, path: source.path }]);
  }
  await Promise.all([...byHost].map(async ([hostId, targets]) => {
    for (let at = 0; at < targets.length; at += 100) {
      let results: InfraRead[];
      try { results = await deps.readInfra(hostId, targets.slice(at, at + 100)); }
      catch (error) {
        deps.warn(`infra read failed on ${hostById.get(hostId)?.name ?? hostId}: ${String(error)}`);
        for (const target of targets.slice(at, at + 100)) { const item = items.get(target.id)!; item.state = 'error'; item.error = 'машина не ответила'; }
        continue;
      }
      for (const result of results) {
        const item = items.get(result.id);
        if (!item) continue;
        item.code = result.code;
        item.fileTime = result.fileTime;
        item.deployChangedAt = result.deployChangedAt;
        if (result.error) { item.state = 'error'; item.error = result.error; }
        else if (!result.folder) item.state = 'no-folder';
        else if (!result.exists || result.text === null) item.state = 'missing';
        else { item.state = 'ok'; item.parsed = parseInfra(result.text); }
      }
    }
  }));
  return [...items.values()];
}

export async function gatherBb(deps: InfraDeps, hosts: Omit<HostInfo, 'agents'>[]): Promise<BbInfo> {
  const [rawPlugins, catalog, target, bundleMap] = await Promise.all([
    deps.plugins(),
    deps.catalog().catch(() => null),
    deps.mapTarget().catch(() => null),
    deps.bundleMap().catch(() => null),
  ]);
  const withAgents: HostInfo[] = await Promise.all(hosts.map(async host => ({ ...host, agents: host.connected ? await deps.agents(host.id).catch(() => null) : null })));
  const plugins: PluginInfo[] = [];
  for (const raw of rawPlugins) {
    const plugin: PluginInfo = { id: raw.id, name: raw.name, version: raw.version, enabled: raw.enabled, provenance: raw.provenance, source: raw.source, raw: raw.raw ?? '', machines: [], secretSettings: [] };
    if (raw.enabled && raw.hasSettings) {
      try {
        const settings = await deps.pluginSettings(raw.id);
        if (settings) {
          const secret = new Set(Object.entries(settings.schema).filter(([, field]) => field?.secret).map(([key]) => key));
          plugin.secretSettings = [...secret].sort();
          const skipped = new Set([...secret, ...excludingSettings(settings.schema)]);
          plugin.machines = machinesFromSettings(settings.values ?? {}, skipped, hosts);
        }
      } catch (error) { deps.warn(`settings of ${raw.id} unreadable: ${String(error)}`); }
    }
    plugins.push(plugin);
  }
  let manualText: string | null = null;
  if (target?.manualFile) {
    try { manualText = (await deps.mapRead(target, [])).manualText; } catch { manualText = null; }
  }
  return { hosts: withAgents, plugins, catalog, manualFile: target?.manualFile ?? null, manualText, bundleMap };
}

export type InfraBuild = { at: number; projects: ProjectInfra[]; bb: BbInfo; files: Record<string, string> };

export async function build(deps: InfraDeps): Promise<InfraBuild> {
  const hosts = await deps.hosts();
  const [projects, bb] = await Promise.all([gatherProjects(deps, hosts), gatherBb(deps, hosts)]);
  const at = deps.now();
  const described = projects.filter(item => item.state === 'ok').length;
  return {
    at, projects, bb,
    files: {
      [MAP_FILES.readme]: renderReadme(at, { projects: projects.length, described }),
      [MAP_FILES.bb]: renderBb(bb),
      [MAP_FILES.projects]: renderProjects(projects, at),
    },
  };
}

/** Files to write: nothing when bb.md and projects.md are unchanged (README carries only the build time). */
export function changedFiles(current: Record<string, string | null>, next: Record<string, string>): { name: string; content: string }[] {
  const content = [MAP_FILES.bb, MAP_FILES.projects].some(name => current[name] !== next[name]) || current[MAP_FILES.readme] == null;
  return content ? Object.entries(next).map(([name, text]) => ({ name, content: text })) : [];
}

export type PublishResult = { written: string[]; committed: boolean; pushed?: boolean; skipped: string | null; error: string | null };
export async function publish(deps: InfraDeps, result: InfraBuild): Promise<PublishResult> {
  const target = await deps.mapTarget();
  if (!target) return { written: [], committed: false, skipped: 'место карты не задано (настройка «Карта инфраструктуры: проект»)', error: null };
  const state = await deps.mapRead(target, Object.keys(result.files));
  if (!state.exists) return { written: [], committed: false, skipped: 'папки проекта карты нет на машине', error: null };
  const files = changedFiles(state.current, result.files);
  if (!files.length) return { written: [], committed: false, skipped: 'без изменений', error: null };
  const counts = `${result.projects.filter(item => item.state === 'ok').length}/${result.projects.length}`;
  const commit = target.autoCommit && state.git;
  const done = await deps.mapWrite({ ...target, autoCommit: commit, autoPush: commit && Boolean(target.autoPush) }, files, `Карта инфраструктуры: сборка (описано проектов ${counts})`);
  return { written: done.written, committed: done.committed, pushed: done.pushed ?? false, skipped: null, error: done.error };
}

/** Text answer of `bb catalog infrastructure`. */
export function summaryText(result: InfraBuild, published: PublishResult | null): string {
  const by = (state: ProjectInfra['state']) => result.projects.filter(item => item.state === state);
  const lines = [
    `Проектов: ${result.projects.length}; описано (${INFRA_FILE}): ${by('ok').length}; без описания: ${by('missing').length}; не прочитано (машина не на связи): ${by('offline').length}; ошибка чтения: ${by('error').length}; без папки: ${by('no-folder').length}.`,
  ];
  const secret = result.projects.filter(item => item.parsed?.secret);
  if (secret.length) lines.push(`⚠ Возможный секрет в описании: ${secret.map(item => item.name).join(', ')} — строки не перенесены в карту.`);
  if (by('offline').length) lines.push(`Не прочитано: ${by('offline').map(item => `${item.name} (${item.host})`).join(', ')}`);
  if (published) lines.push(published.error ? `Запись карты: ошибка — ${published.error}` : published.skipped ? `Запись карты: ${published.skipped}.` : `Записано: ${published.written.join(', ')}${published.committed ? '; закоммичено' : ''}${published.pushed ? '; отправлено' : ''}.`);
  return lines.join('\n');
}
