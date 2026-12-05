import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { cliCommand, defineCli } from '@get-bb/plugin-sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { hostContract } from './contract.ts';

const SCAN_MS = 5 * 60_000;
const HOST_INTERVAL_MS = 60 * 60_000;

type Report = { at: number; applied: boolean; code: number; output: string };

export function due(previous: Report | undefined, apply: boolean, now: number): boolean {
  return previous === undefined || (apply && !previous.applied) || now >= previous.at + HOST_INTERVAL_MS;
}

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    autoApply: { type: 'boolean', label: 'Автоматически закреплять отключение памяти в настройках CLI', default: false },
  });
  const client = bb.hosts.experimental_client({ contract: hostContract });
  const kv = bb.storage.kv;
  const key = (hostId: string) => 'report:' + hostId;
  const get = async (hostId: string) => (await kv.get(key(hostId))) as Report | undefined;

  bb.background.service('rollout', {
    async start(signal) {
      while (!signal.aborted) {
        try {
          const hosts = await bb.sdk.hosts.list();
          for (const host of hosts) {
            if (signal.aborted) break;
            if (host.status !== 'connected') continue;
            const previous = await get(host.id);
            const { autoApply } = await settings.get();
            const apply = autoApply === true;
            const at = Date.now();
            if (!due(previous, apply, at)) continue;
            // Record attempts before RPC so reconnects and restarts also respect the limit.
            let report: Report = { at, applied: apply, code: 2, output: 'Проверка начата' };
            await kv.set(key(host.id), report);
            try {
              report = { ...report, ...await client.call('run', { apply }, { hostId: host.id, timeoutMs: 50_000 }) };
            } catch {
              report.output = 'Вызов машины завершился ошибкой';
            }
            await kv.set(key(host.id), report);
          }
        } catch {
          bb.log.warn('Не удалось получить или сохранить состояние проверки памяти');
        }
        await delay(SCAN_MS, undefined, { signal }).catch(() => undefined);
      }
    },
  });

  bb.cli.register(defineCli({
    name: 'agent-memory-rollout',
    summary: 'Проверка пользовательских настроек памяти CLI на машинах BB',
    commands: {
      status: cliCommand({
        summary: 'Показать последний результат по машинам и разрешение записи',
        options: {},
        async run() {
          const { autoApply } = await settings.get();
          const hosts = await bb.sdk.hosts.list();
          const lines = [autoApply === true ? 'Запись включена' : 'Запись выключена'];
          for (const host of hosts) {
            const report = await get(host.id);
            lines.push(report
              ? `${host.name} (${host.status}) · ${new Date(report.at).toISOString()} · код ${report.code}\n${report.output}`
              : `${host.name} (${host.status}) · проверка ещё не выполнялась`);
          }
          return { exitCode: 0, stdout: lines.join('\n') };
        },
      }),
    },
  }));
}
