// Обработчики хост-RPC синхронизации для host.ts:
//   contract: { ...hostContract, ...syncHostContract },
//   handlers: { probe, ...syncHostHandlers },
import type { ExperimentalHostRpcHandlers } from '@get-bb/plugin-sdk/host';
import type { SyncHostContract } from './contract.ts';
import { chmodFiles, ensureBindMount, inspectProjectFolder, envModes, expandHome, gitLocks, listReplicas, mutagen, prepareBeta, quarantine, quarantineFiles, removeBindMount, removeGitFiles, retireReplica, writeSnapshot } from './host-ops.ts';

export const syncHostHandlers: ExperimentalHostRpcHandlers<SyncHostContract> = {
  syncMutagen: ({ args, timeoutMs }) => mutagen(args, timeoutMs),
  syncPrepareBeta: ({ root, key, quarantineBase }, ctx) => prepareBeta(ctx.experimental_paths.dataDir, root, key, expandHome(quarantineBase)),
  syncSnapshot: ({ root, key, ignores }, ctx) => writeSnapshot(ctx.experimental_paths.dataDir, root, key, ignores),
  syncQuarantine: ({ root, key, ignores, quarantineBase }, ctx) => quarantine(ctx.experimental_paths.dataDir, root, key, ignores, quarantineBase),
  syncEnvModes: ({ root, ignores }) => envModes(root, ignores),
  syncChmod: ({ root, paths, mode }) => chmodFiles(root, paths, mode),
  syncGitLocks: ({ root }) => gitLocks(root),
  syncRemoveGitFiles: ({ root, paths }) => removeGitFiles(root, paths),
  syncQuarantineFiles: ({ root, paths, quarantineBase }) => quarantineFiles(root, paths, quarantineBase),
  syncEnsureBindMount: ({ source, target }) => ensureBindMount(source, target),
  syncRemoveBindMount: ({ target }) => removeBindMount(target),
  syncInspect: ({ root, ignores, maxFiles, maxBytes }) => inspectProjectFolder(root, ignores, { maxFiles, maxBytes }),
  syncReplicaList: ({ base }) => listReplicas(base),
  syncRetireReplica: (input, ctx) => retireReplica(ctx.experimental_paths.dataDir, input),
};
