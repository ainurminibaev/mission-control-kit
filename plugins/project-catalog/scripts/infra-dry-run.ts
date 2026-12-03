// Dry run of the infrastructure map on real data without the installed plugin:
// the same build/publish code, fed by read-only `bb … --json` calls.
//
//   node --import ./tests/register.mjs scripts/infra-dry-run.ts --local-host <имя машины, где запущен> \
//     [--map <абсолютная папка проекта карты>] [--dir map] [--manual машины-и-доступы.md] [--commit] [--push]
//
// Without --map it only prints the summary. Projects on the local machine are
// read from disk (with git dates); on other connected machines through
// `bb project content` (no git dates). Manual runs only: it starts many `bb` processes.
import { execFileSync } from 'node:child_process';
import { build, publish, summaryText, type InfraDeps, type InfraRead, type MapTarget } from '../infra-collect';
import { gitRunner, mapRead, mapWrite, readInfra } from '../infra-host';

const args = process.argv.slice(2);
const opt = (name: string) => { const at = args.indexOf(`--${name}`); return at >= 0 ? args[at + 1] : undefined; };
const localHost = opt('local-host');
if (!localHost) { console.error('нужен --local-host <имя машины>'); process.exit(2); }
const mapRoot = opt('map');
const bbJson = <T,>(...cmd: string[]): T => JSON.parse(execFileSync('bb', [...cmd, '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 120_000, stdio: ['ignore', 'pipe', 'ignore'] })) as T;
const list = <T,>(value: unknown, key: string) => (Array.isArray(value) ? value : ((value as Record<string, unknown>)[key] ?? [])) as T[];
const git = gitRunner();
let calls = 0;
const bb = <T,>(...cmd: string[]) => { calls++; return bbJson<T>(...cmd); };

const hostRows = list<Record<string, unknown>>(bb('host', 'list'), 'hosts');
const local = hostRows.find(row => row.name === localHost || row.id === localHost);
if (!local) { console.error(`машина ${localHost} не найдена`); process.exit(2); }

const deps: InfraDeps = {
  now: () => Date.now(),
  async projects() {
    return list<Record<string, any>>(bb('project', 'list'), 'projects').filter(p => p.kind === 'standard').map(p => ({
      id: p.id, name: p.name, remote: p.gitRemoteUrl ?? null,
      sources: (p.sources ?? []).filter((s: any) => s.type === 'local_path' && s.hostId && s.path).map((s: any) => ({ hostId: s.hostId, path: s.path, isDefault: Boolean(s.isDefault) })),
    }));
  },
  async hosts() {
    return hostRows.map(row => ({ id: String(row.id), name: String(row.name), connected: row.status === 'connected', relay: (row.route as { displayName?: string } | null)?.displayName ?? null, manual: row.machineProviderId === 'manual' }));
  },
  async readInfra(hostId, targets) {
    if (hostId === local.id) return Promise.all(targets.map(target => readInfra(target, git)));
    const results: InfraRead[] = [];
    for (const target of targets) {
      try {
        const out = bb<Record<string, unknown>>('project', 'content', target.id, 'INFRASTRUCTURE.md', '--machine', hostId);
        const text = typeof out.content === 'string' ? out.content : null;
        results.push({ id: target.id, exists: text !== null, folder: true, text, fileTime: null, deployChangedAt: null, code: false, error: null });
      } catch (error) {
        const out = String((error as { stdout?: string }).stdout ?? '');
        let message = String(error);
        try { message = String((JSON.parse(out) as { error?: { message?: string; code?: string } }).error?.message ?? message); } catch { /* not JSON */ }
        if (/not connected|disconnected|offline|не на связи|unavailable/i.test(message)) { results.push({ id: target.id, exists: false, folder: true, text: null, fileTime: null, deployChangedAt: null, code: false, error: 'машина не ответила' }); continue; }
        const missing = /not.?found|ENOENT|no such|does not exist|HTTP 404|не найден/i.test(message);
        results.push({ id: target.id, exists: false, folder: true, text: null, fileTime: null, deployChangedAt: null, code: false, error: missing ? null : message.slice(0, 120) });
      }
    }
    return results;
  },
  async agents(hostId) { return list<{ id: string; available?: boolean }>(bb('provider', 'list', '--machine', hostId), 'providers').filter(p => p.available !== false).map(p => p.id).sort(); },
  async plugins() {
    return list<Record<string, any>>(bb('plugin', 'list'), 'plugins').map(p => ({ id: p.id, name: p.name ?? p.id, version: p.version ?? null, enabled: p.enabled === true, provenance: p.provenance ?? '', source: p.sourceDisplay ?? p.source ?? '', raw: typeof p.source === 'string' ? p.source : '', hasSettings: p.hasSettings === true }));
  },
  async pluginSettings(id) { const out = bb<{ schema?: Record<string, { secret?: boolean }>; values?: Record<string, unknown> }>('plugin', 'config', id); return { schema: out.schema ?? {}, values: out.values ?? {} }; },
  async catalog() {
    try {
      const out = bb<{ sources?: Record<string, unknown>[] }>('plugin', 'rpc', 'call', 'tool-catalog', 'registry');
      const rows = list<Record<string, unknown>>(out, 'sources').length ? list<Record<string, unknown>>(out, 'sources') : list<Record<string, unknown>>((out as any).result ?? {}, 'sources');
      return rows.filter(row => row.kind !== 'bbplugin').map(row => ({ id: String(row.id ?? ''), project: String(row.project ?? '—'), host: String(row.host ?? '—'), file: String(row.file ?? '—'), status: String(row.status ?? '—'), tools: Number(row.toolCount ?? 0) || 0 }));
    } catch { return null; }
  },
  async bundleMap() {
    const self = list<Record<string, any>>(bb('plugin', 'list'), 'plugins').find(p => p.id === 'project-catalog');
    const repo = /git · (https:\/\/github\.com\/[^\s]+?)(?:\.git)?(?:\s|$)/.exec(String(self?.sourceDisplay ?? ''))?.[1];
    return repo ? `${repo}/blob/main/docs/map.md` : null;
  },
  async mapTarget(): Promise<MapTarget | null> {
    return mapRoot ? { hostId: String(local.id), root: mapRoot, dir: opt('dir') ?? 'map', manualFile: opt('manual') ?? 'машины-и-доступы.md', autoCommit: args.includes('--commit'), autoPush: args.includes('--push') } : null;
  },
  async mapRead(target, files) { return mapRead({ root: target.root, dir: target.dir, files, manualFile: target.manualFile }, git); },
  async mapWrite(target, files, message) { return mapWrite({ root: target.root, dir: target.dir, files, commit: target.autoCommit, push: Boolean(target.autoPush), message }, gitRunner(undefined, 30_000)); },
  warn: message => console.error(`warn: ${message}`),
};

const started = process.cpuUsage();
const t0 = Date.now();
const result = await build(deps);
const published = await publish(deps, result);
const cpu = process.cpuUsage(started);
console.log(summaryText(result, published));
console.log(`bb-вызовов: ${calls}; время: ${((Date.now() - t0) / 1000).toFixed(1)} с; CPU этого процесса: ${((cpu.user + cpu.system) / 1e6).toFixed(2)} с`);
