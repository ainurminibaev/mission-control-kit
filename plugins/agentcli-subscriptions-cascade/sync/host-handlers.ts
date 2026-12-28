// Обработчики хост-RPC синхронизации для host.ts:
//   contract: { ...hostContract, ...syncHostContract },
//   handlers: { probe, ...syncHostHandlers },
import { join } from 'node:path';
import type { ExperimentalHostRpcHandlers } from '@get-bb/plugin-sdk/host';
import { attachmentList, attachmentOffsets, attachmentRead, attachmentWrite } from './attachments.ts';
import { writeProjectNote } from './project-note.ts';
import { bundleFileWrite, localInstructionHashes, skillAssemble, skillCacheGc, skillHas, skillPut } from './skills.ts';
import { stageImageRead } from './stage-image.ts';
import type { SyncHostContract } from './contract.ts';
import { chmodFiles, ensureBindMount, inspectProjectFolder, envModes, expandHome, gitLocks, listReplicas, mutagen, prepareBeta, quarantine, quarantineFiles, removeBindMount, removeGitFiles, retireReplica, writeSnapshot, checkWorktree } from './host-ops.ts';

const handlers: ExperimentalHostRpcHandlers<SyncHostContract> = {
  syncAttachmentList: ({ root, after }) => attachmentList(root, after),
  syncAttachmentOffsets: ({ root, files }) => attachmentOffsets(root, files),
  syncAttachmentRead: ({ root, file, offset, length }) => attachmentRead(root, file, offset, length),
  syncAttachmentWrite: ({ root, file, offset, data }) => attachmentWrite(root, file, offset, data),
  syncImageRead: ({ path, offset, length }) => stageImageRead(path, offset, length),
  syncCheckWorktree: ({ root }) => checkWorktree(root),
  syncProjectNote: writeProjectNote,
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
  syncSkillHas: ({ hashes, names, treeHashes }, ctx) => skillHas(join(ctx.experimental_paths.dataDir, 'cascade-cache'), hashes, { names, treeHashes }),
  syncSkillPut: (input, ctx) => skillPut(join(ctx.experimental_paths.dataDir, 'cascade-cache'), input),
  syncSkillAssemble: (input, ctx) => skillAssemble(join(ctx.experimental_paths.dataDir, 'cascade-cache'), input),
  syncBundleFile: (input, ctx) => bundleFileWrite(join(ctx.experimental_paths.dataDir, 'cascade-cache'), input),
  syncInstructionHashes: async () => localInstructionHashes(),
  syncSkillCacheGc: async (input, ctx) => skillCacheGc(join(ctx.experimental_paths.dataDir, 'cascade-cache'), input),
};

export const syncHostHandlers = Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [
  name,
  async (input: never, ctx: Parameters<typeof handler>[1]) => {
    const started = performance.now();
    const result = await handler(input, ctx);
    return { ...result, hostMs: performance.now() - started };
  },
])) as ExperimentalHostRpcHandlers<SyncHostContract>;
