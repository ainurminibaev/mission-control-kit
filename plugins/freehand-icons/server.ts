import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { hostContract, rpcContract } from './contract';
import { compare, newest } from './logic';
import { PINNED_VERSION } from './pin';

const RELEASES = 'https://api.github.com/repos/microsoft/FreeHand/releases?per_page=20';
/** Версии и обновление показывает config-updates («Инструменты на машинах»); здесь — как это делается для Freehand. */
export default function freehand(bb: BbPluginApi) {
  const client = bb.hosts.experimental_client({ contract: hostContract });
  let release: { at: number; version: string } | null = null;
  async function latest(): Promise<string | null> {
    if (release && Date.now() - release.at < 6 * 3_600_000) return release.version;
    const version = await fetch(RELEASES, { headers: { 'user-agent': 'bb-plugin-freehand' }, signal: AbortSignal.timeout(8_000) })
      .then(async r => r.ok ? newest(await r.json()) : null).catch(() => null);
    if (version) release = { at: Date.now(), version };
    return version ?? release?.version ?? null;
  }
  const failed = (error: unknown) => ({ installed: false, version: null, ok: false, error: error instanceof Error ? error.message.slice(0, 300) : 'Машина не ответила' });
  async function summary() {
    const [version, hosts] = await Promise.all([latest(), bb.sdk.hosts.list()]);
    const machines = await Promise.all(hosts.filter(h => h.status === 'connected').map(async h => {
      const s = await client.call('status', null, { hostId: h.id, signal: AbortSignal.timeout(40_000) }).catch(failed);
      if (!s.installed && !s.error) return [];
      return [{ hostId: h.id, name: h.name, connected: true, version: s.version, checkedAt: Date.now(), state: s.error ? 'problem' : 'ok', hooks: null,
        problems: s.error ? [{ text: s.error }] : [], canUpdate: s.installed && !s.ok }];
    }));
    return { target: PINNED_VERSION, latest: version && compare(version, PINNED_VERSION) > 0 ? version : null, machines: machines.flat() };
  }
  bb.rpc.register(rpcContract, { summary,
    update: ({ hostId }) => client.call('update', null, { hostId, signal: AbortSignal.timeout(300_000) }).catch(failed) });
}
