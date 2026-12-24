import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from 'zod';
import { hostContract, rpcContract } from './contract';
import { buildMachines, withExtraRoots, type Identity } from './directory';
import { ALIAS, parseChoices, withChoice } from './ssh-choice';
import { CASCADE_PLUGIN_ID, CASCADE_STATUS_METHOD, cascadeFolder, readPassport } from './cascade-passport';
export type { rpcContract } from './contract';

export default function projectOpen(bb: BbPluginApi) {
  const settings = bb.settings.define({
    finderHelper: { type: 'boolean', label: 'Локальный обработчик Finder установлен', default: false },
    finderSelect: { type: 'boolean', label: 'Выделять файл в Finder', default: false,
      description: 'Нужен обработчик 0.3.0 или новее на каждом Mac, с которого открываете. Выключено: открывается папка файла.' },
    placement: { type: 'select', label: 'Где показывать папку и терминал треда', default: 'row', options: ['row', 'menu'],
      experimental_optionLabels: { row: 'Кнопки в строке треда при наведении', menu: 'В меню «…» треда' },
      description: 'В меню «…» кнопки из строк убираются; отдельные действия можно вернуть в строку через Customize actions. В заголовке открытого треда кнопки есть всегда.' },
    sshEntries: { type: 'string', label: 'SSH-записи, выбранные вручную', default: '', experimental_multiline: true,
      experimental_schema: z.string().refine(text => parseChoices(text) !== null, 'Нужен JSON вида {"<ID Mac>": {"<ID машины>": "<SSH-запись>"}} или пустое поле'),
      description: 'Пусто — всё определяется само. Удобнее менять списком «SSH-записи для Finder» на этой странице.' },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });
  let running: ReturnType<typeof prepare> | null = null;
  const choices = async () => parseChoices((await settings.get()).sshEntries) ?? {};
  async function prepare() {
    const hosts = (await bb.sdk.hosts.list()) as { id: string; name?: string | null; status?: string }[];
    const online = hosts.filter(h => h.status === 'connected');
    const [projects, environments, answers] = await Promise.all([
      bb.sdk.projects.list(), allEnvironments(),
      Promise.all(online.map(async h => [h.id, await host.call('identity', null, { hostId: h.id }).catch(() => null)] as const)),
    ]);
    const known = answers.filter((a): a is readonly [string, Identity & { handler: boolean }] => a[1] !== null);
    const machines = buildMachines(hosts, projects as never, withExtraRoots(environments, await cascadeRoots()), new Map(known));
    const macs = known.filter(([, identity]) => identity.handler).map(([self]) => self);
    const chosen = await choices();
    const results = await Promise.all(macs.map(self =>
      host.call('save', { version: 1 as const, self, machines, bindings: chosen[self] ?? {} }, { hostId: self }).then(r => r.saved, () => false)));
    return { saved: results.filter(Boolean).length, macs, machines };
  }
  async function allEnvironments() {
    const all: { hostId?: string | null; path?: string | null }[] = [];
    for (let offset = 0; offset < 5000; offset += 200) {
      const page = (await bb.sdk.environments.list({ limit: 200, offset })) as unknown as typeof all;
      all.push(...page);
      if (page.length < 200) break;
    }
    return all;
  }
  // Папки тредов каскада, которые уже открывали: обработчик Finder должен их знать.
  const ROOTS_KEY = 'cascade-roots';
  const cascadeRoots = async () => {
    const raw = await bb.storage.kv.get<Record<string, string[]>>(ROOTS_KEY).catch(() => null);
    return raw && typeof raw === 'object' ? raw : {};
  };
  async function threadFolder(threadId: string) {
    const thread = await bb.sdk.threads.get({ threadId }).catch(() => null);
    if (!thread) return null;
    const folder = cascadeFolder(await readPassport((id, signal) => bb.sdk.plugins.callRpc({
      pluginId: CASCADE_PLUGIN_ID, method: CASCADE_STATUS_METHOD, input: { threadId: id }, outputSchema: z.unknown(), signal }), { id: threadId, providerId: thread.providerId }));
    if (!folder) return null;
    const roots = await cascadeRoots();
    if (!(roots[folder.hostId] ?? []).includes(folder.path)) {
      await bb.storage.kv.set(ROOTS_KEY, { ...roots, [folder.hostId]: [...(roots[folder.hostId] ?? []), folder.path].slice(-50) });
      await prepareOnce().catch(() => undefined);
    }
    return folder;
  }
  // One pass at a time: several clicks share it.
  const prepareOnce = () => running ??= prepare().finally(() => { running = null; });
  // A pass that began before the change would hand out the previous choice: wait for it, then make another.
  const prepareAgain = async () => { await running?.catch(() => undefined); return prepareOnce(); };
  settings.onChange((next, previous) => {
    if (next.sshEntries !== previous.sshEntries) prepareAgain().catch(error => bb.log.warn(`SSH entries were not sent to the Mac: ${String(error)}`));
  });
  async function sshEntries() {
    const [{ macs, machines }, chosen] = [await prepareOnce(), await choices()];
    return { macs: await Promise.all(macs.map(async id => {
      const ways = await host.call('ways', null, { hostId: id }).catch(() => null);
      return { id, name: machines[id]?.name ?? id, supported: ways !== null,
        machines: Object.entries(ways ?? {}).filter(([machine]) => machine !== id && machines[machine])
          .map(([machine, way]) => ({ id: machine, name: machines[machine]!.name, chosen: chosen[id]?.[machine] ?? null, ...way }))
          .filter(machine => machine.entries.length > 0 || machine.chosen) };
    })) };
  }
  async function setSshEntry({ mac, machine, alias }: { mac: string; machine: string; alias: string | null }) {
    if (alias !== null && !ALIAS.test(alias)) throw new Error('Некорректное имя SSH-записи.');
    await settings.experimental_set({ sshEntries: withChoice(await choices(), mac, machine, alias) || null });
    await prepareAgain();
    return { saved: true };
  }
  bb.rpc.register(rpcContract, { prepare: async () => ({ saved: (await prepareOnce()).saved }),
    threadFolder: ({ threadId }) => threadFolder(threadId), sshEntries, setSshEntry });
}
