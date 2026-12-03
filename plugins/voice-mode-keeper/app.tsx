import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRpc, useRealtime } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract, KeeperStatus } from "./server";

function useStatus() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<KeeperStatus | null>(null);
  const refresh = useCallback(() => { rpc.call("status").then(setStatus).catch(() => {}); }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime("status", refresh);
  return status;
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
  app.slots.settingsSection({ id: "update-status", title: "Правки плагинов после обновлений", component: () => {
    const status = useStatus();
    return <div role="status">
      <p>Voice Mode: {status?.message ?? "Проверяю…"}</p>
      {(status?.kept ?? []).map((kept) => <p key={kept.plugin}>{kept.name} {kept.version}: {kept.message}</p>)}
    </div>;
  }});
});
