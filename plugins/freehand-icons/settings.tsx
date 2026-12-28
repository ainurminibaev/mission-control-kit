import { useCallback, useEffect, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { Machine, rpcContract } from './contract';
import { compare } from './logic';

type Overview = { pinned: string; latest: string | null; machines: Machine[] };
const button = { padding: '4px 10px', borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer' } as const;
const muted = { color: 'var(--muted-foreground)', fontSize: 13 } as const;

export function FreehandSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { setError(false); rpc.call('overview', null).then(setData, () => setError(true)); }, [rpc]);
  useEffect(load, [load]);
  const update = async (hostId: string) => {
    setBusy(hostId);
    const next = await rpc.call('update', { hostId }).catch(() => null);
    setData(d => d && ({ ...d, machines: d.machines.map(m => m.hostId !== hostId ? m : next ?? { ...m, error: 'Не удалось обновить' }) }));
    setBusy(null);
  };
  if (error) return <p>Не удалось прочитать версии. <button style={button} onClick={load}>Повторить</button></p>;
  if (!data) return <p style={muted}>Проверяю машины…</p>;
  const newer = data.latest !== null && compare(data.latest, data.pinned) > 0;
  return <div style={{ display: 'grid', gap: 10 }}>
    <p style={muted}>Проверенная версия — {data.pinned}.{newer && ` Вышла ${data.latest}: придёт с обновлением этого плагина, после проверки.`}</p>
    {data.machines.filter(m => m.installed || m.error).map(m => <div key={m.hostId} style={{ display: 'flex', gap: 12, alignItems: 'center', justifyContent: 'space-between' }}>
      <div><strong>{m.name}</strong> <span style={muted}>{m.version ?? '—'}{m.ok ? ' · актуально' : ''}</span>{m.error && <div role="alert" style={{ fontSize: 13 }}>{m.error}</div>}</div>
      {m.installed && !m.ok && <button style={button} disabled={busy !== null} onClick={() => void update(m.hostId)}>
        {busy === m.hostId ? 'Обновляю…' : m.version === data.pinned ? 'Обновить настройки' : `Обновить до ${data.pinned}`}</button>}
    </div>)}
  </div>;
}
