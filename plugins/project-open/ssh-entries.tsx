import { useCallback, useEffect, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import { toast } from 'sonner';
import type { rpcContract } from './server';

type Mac = { id: string; name: string; supported: boolean; machines: { id: string; name: string; chosen: string | null; auto: string | null; entries: { alias: string; user: string }[] }[] };
const text = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Settings: which SSH entry each Mac uses for each machine. Automatic unless picked here. */
export function SshEntries() {
  const rpc = useRpc<typeof rpcContract>();
  const [macs, setMacs] = useState<Mac[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const load = useCallback(() => rpc.call('sshEntries', null).then(r => { setMacs(r.macs); setError(null); }, e => setError(text(e))), [rpc]);
  useEffect(() => { void load(); }, [load]);

  async function pick(mac: string, machine: string, alias: string | null) {
    setSaving(true);
    try { await rpc.call('setSshEntry', { mac, machine, alias }); await load(); }
    catch (e) { toast.error('Не удалось сохранить', { description: text(e) }); }
    finally { setSaving(false); }
  }

  if (error) return <p className="text-sm text-muted-foreground">Список не загрузился: {error} <button type="button" className="underline" onClick={() => void load()}>Повторить</button></p>;
  if (!macs) return <p className="text-sm text-muted-foreground">Читаю SSH-записи на Mac…</p>;
  if (!macs.length) return <p className="text-sm text-muted-foreground">Нет подключённого Mac с обработчиком «BB Project Folder».</p>;
  return <div className="flex flex-col gap-4">
    {macs.map(mac => <section key={mac.id} className="flex flex-col gap-2" aria-label={mac.name}>
      <h4 className="text-sm font-medium">{mac.name}</h4>
      {!mac.supported ? <p className="text-sm text-muted-foreground">Для выбора нужен обработчик 0.4.3 на этом Mac. Пока записи подбираются сами.</p>
        : !mac.machines.length ? <p className="text-sm text-muted-foreground">В ~/.ssh/config этого Mac нет записей к машинам BB.</p>
        : mac.machines.map(machine => <label key={machine.id} className="flex items-center justify-between gap-3 text-sm">
          <span className="min-w-0 truncate">{machine.name}</span>
          <select className="h-8 max-w-[60%] rounded-md border border-input bg-background px-2 text-sm" disabled={saving} value={machine.chosen ?? ''}
            onChange={event => void pick(mac.id, machine.id, event.target.value || null)}>
            <option value="">{machine.auto ? `Авто (сейчас ${machine.auto})` : 'Авто'}</option>
            {machine.entries.map(entry => <option key={entry.alias} value={entry.alias}>{entry.user ? `${entry.alias} — ${entry.user}` : entry.alias}</option>)}
            {machine.chosen && !machine.entries.some(entry => entry.alias === machine.chosen)
              && <option value={machine.chosen}>{machine.chosen} — нет на этом Mac</option>}
          </select>
        </label>)}
    </section>)}
    <p className="text-xs text-muted-foreground">Уже подключённый диск работает по-прежнему; новый выбор действует со следующего подключения.</p>
  </div>;
}
