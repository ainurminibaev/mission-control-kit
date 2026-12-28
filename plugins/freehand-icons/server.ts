import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { hostContract, rpcContract, type Machine } from './contract';
import { compare, newest } from './logic';
import { PINNED_VERSION } from './pin';

const RELEASES = 'https://api.github.com/repos/microsoft/FreeHand/releases?per_page=20';
export default function freehand(bb: BbPluginApi) {
  const client = bb.hosts.experimental_client({ contract: hostContract });
  let release: { at: number; version: string | null } | null = null;
  /** Последний выпуск Freehand; сеть спрашивается не чаще раза в 6 часов и только при открытии настроек или status. */
  async function latest(): Promise<string | null> {
    if (release && Date.now() - release.at < 6 * 3_600_000) return release.version;
    const version = await fetch(RELEASES, { headers: { 'user-agent': 'bb-plugin-freehand' }, signal: AbortSignal.timeout(8_000) })
      .then(async r => r.ok ? newest(await r.json()) : null).catch(() => null);
    if (version) release = { at: Date.now(), version };
    return version;
  }
  const failed = (error: unknown) => ({ installed: false, version: null, ok: false, error: error instanceof Error ? error.message.slice(0, 300) : 'Машина не ответила' });
  async function machines(): Promise<Machine[]> {
    return Promise.all((await bb.sdk.hosts.list()).map(async h => {
      const online = h.status === 'connected';
      const state = online ? await client.call('status', null, { hostId: h.id, signal: AbortSignal.timeout(40_000) }).catch(failed)
        : { installed: false, version: null, ok: false, error: null };
      return { hostId: h.id, name: h.name, online, ...state };
    }));
  }
  async function update(hostId: string): Promise<Machine> {
    const h = (await bb.sdk.hosts.list()).find(x => x.id === hostId);
    if (!h) throw new Error('Машина не найдена');
    const state = await client.call('update', null, { hostId, signal: AbortSignal.timeout(300_000) }).catch(failed);
    return { hostId, name: h.name, online: h.status === 'connected', ...state };
  }
  const overview = async () => {
    const [version, list] = await Promise.all([latest(), machines()]);
    return { pinned: PINNED_VERSION, latest: version, machines: list };
  };
  bb.rpc.register(rpcContract, { overview, update: ({ hostId }) => update(hostId) });

  const line = (m: Machine) => `${m.name}: ${!m.online ? 'не на связи' : m.error ? `ошибка — ${m.error}` : !m.installed ? 'Freehand не установлен' : `${m.version}${m.ok ? ' — актуально' : ' — нужно обновить'}`}`;
  const json = { type: 'boolean', description: 'JSON' } as const;
  bb.cli.register(defineCli({
    name: 'freehand', summary: 'Версия Freehand на машинах BB и её обновление до закреплённой в плагине',
    commands: {
      status: cliCommand({ summary: 'Версии на машинах, закреплённая и последняя вышедшая', options: { json }, async run(input) {
        const o = await overview();
        const head = `Закреплено ${o.pinned}; последний выпуск ${o.latest ?? 'неизвестен'}${o.latest && compare(o.latest, o.pinned) > 0 ? ' — появится здесь с новой версией плагина' : ''}`;
        return { exitCode: 0, stdout: input.options.json ? JSON.stringify(o, null, 2) : [head, ...o.machines.map(line)].join('\n') };
      } }),
      update: cliCommand({ summary: 'Поставить закреплённую версию на машину', options: { machine: { type: 'string', description: 'ID или имя машины' }, json }, async run(input) {
        const wanted = input.options.machine;
        const h = wanted ? (await bb.sdk.hosts.list()).find(x => x.id === wanted || x.name === wanted) : undefined;
        if (!h) throw new PluginCliError('Укажите машину: --machine <ID или имя>', { code: 'host_not_found' });
        const m = await update(h.id);
        return { exitCode: m.ok ? 0 : 1, stdout: input.options.json ? JSON.stringify(m, null, 2) : line(m) };
      } }),
    },
  }));
}
