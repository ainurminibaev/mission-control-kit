import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useBbNavigate, useRpc, useRealtime } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract, KeeperStatus } from "./server";
import { queueWarning, type QueueStatus } from "./queue-status";

function useStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<KeeperStatus | null>(null);
  const refresh = useCallback(() => { rpc.call("status").then(setStatus).catch(() => {}); }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime("status", refresh);
  return status;
}

function useQueueStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<QueueStatus | null>(null);
  const refresh = useCallback(() => { rpc.call("queueStatus").then(setStatus).catch(() => {}); }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime("queue-status", refresh);
  return status;
}

function QueueDisclosure() {
  const status = useQueueStatus();
  const rpc = useRpc<typeof rpcContract>();
  const navigation = useBbNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);

  async function repair() {
    setBusy(true);
    setError(false);
    try {
      const { threadId } = await rpc.call("repairQueue");
      navigation.toThread(threadId);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  if (status?.state !== "attention") return null;
  return <section role="alert" className="space-y-2 border-b p-3 text-sm">
    <p>{queueWarning(status.version)}</p>
    <button type="button" className="rounded border px-2 py-1 font-medium" disabled={busy}
      onClick={() => void repair()}>{status.repairThreadId ? "Открыть тред ремонта" : "Починить"}</button>
    {error && <p>Не удалось открыть тред ремонта. Попробуйте ещё раз.</p>}
  </section>;
}

function Notice() {
  const status = useStatus();
  // Show each warning once per message: the service republishes the same
  // status every loop, and re-toasting it looked like a crash every 30 s.
  const shown = useRef(new Map<string, string>());
  useEffect(() => {
    const notices: [string, string, boolean][] = [
      ["voice-mode-compatibility", status?.message ?? "", status?.state === "attention"],
      ...(status?.kept ?? []).map((kept): [string, string, boolean] => [`kept-${kept.plugin}`, kept.message, kept.state === "attention"]),
    ];
    for (const [id, message, warn] of notices) {
      if (!warn) { toast.dismiss(id); shown.current.delete(id); continue; }
      if (shown.current.get(id) === message) continue;
      shown.current.set(id, message);
      toast.warning(message, { id, duration: 15_000 });
    }
  }, [status]);
  return null;
}

export default definePluginApp((app) => {
  app.slots.experimental_appOverlay({ id: "update-status", component: Notice });
  const disclosure = app.experimental_sidebarFooter.register({
    id: "queue-patch", label: "Патч очереди", icon: "Shield", kind: "disclosure", component: QueueDisclosure,
  });
  app.slots.experimental_appOverlay({ id: "queue-status", component: () => {
    const status = useQueueStatus();
    const version = status?.state === "attention" ? status.version : null;
    useEffect(() => {
      if (version === null) disclosure.close();
      else disclosure.open();
    }, [version]);
    return null;
  }});
  app.slots.settingsSection({ id: "update-status", title: "Правки плагинов после обновлений", component: () => {
    const status = useStatus();
    const queue = useQueueStatus();
    return <div role="status">
      {queue && <p>{queue.state === "attention" ? queueWarning(queue.version) : queue.message}</p>}
      <p>Voice Mode: {status?.message ?? "Проверяю…"}</p>
      {(status?.kept ?? []).map((kept) => <p key={kept.plugin}>{kept.name} {kept.version}: {kept.message}</p>)}
    </div>;
  }});
});
