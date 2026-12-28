// Хост-RPC синхронизации: операции, которые выполняются на самой машине
// (исполнитель или опора). Сервер вызывает их через bb.hosts.experimental_client.
// Пути — абсолютные пути машины; относительные пути проверяются на «..».
import { defineRpcContract } from '@get-bb/plugin-sdk';
import { ATTACHMENT_CHUNK_BYTES, ATTACHMENT_PAGE_SIZE } from './attachments.ts';
import { MAX_META_FILE_BYTES, MAX_SKILL_BYTES, SKILL_CHUNK_BYTES } from './skills.ts';
import { z } from 'zod';

const hostTiming = { hostMs: z.number().nonnegative().optional() };

const relPaths = z.array(z.string().min(1)).max(10_000);

const attachmentRoot = z.string().min(1).max(2048);
const attachmentPath = z.string().min(1).max(1024);
const byteCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const attachmentFile = z.object({ path: attachmentPath, size: byteCount, mtimeMs: z.number().int() });
const attachmentData = z.base64().max(4 * Math.ceil(ATTACHMENT_CHUNK_BYTES / 3));

export const syncHostContract = defineRpcContract({
  syncAttachmentList: {
    input: z.object({ root: attachmentRoot, after: attachmentPath.nullable() }),
    output: z.object({ ...hostTiming, files: z.array(attachmentFile).max(ATTACHMENT_PAGE_SIZE), skipped: z.number(), next: attachmentPath.nullable() }),
  },
  syncAttachmentOffsets: {
    input: z.object({ root: attachmentRoot, files: z.array(attachmentFile).max(ATTACHMENT_PAGE_SIZE) }),
    output: z.object({ ...hostTiming, offsets: z.array(byteCount.nullable()).max(ATTACHMENT_PAGE_SIZE), unreachable: z.string().max(300).optional() }),
  },
  syncAttachmentRead: {
    input: z.object({ root: attachmentRoot, file: attachmentFile, offset: byteCount, length: byteCount.max(ATTACHMENT_CHUNK_BYTES) }),
    output: z.object({ ...hostTiming, data: attachmentData.nullable() }),
  },
  // 0.6.12: картинка с машины ступени для «Viewed image» (sync/stage-image.ts).
  syncImageRead: {
    input: z.object({ path: attachmentRoot, offset: byteCount, length: byteCount.max(ATTACHMENT_CHUNK_BYTES) }),
    output: z.object({ ...hostTiming, size: byteCount.nullable(), data: attachmentData.nullable() }),
  },
  syncAttachmentWrite: {
    input: z.object({ root: attachmentRoot, file: attachmentFile, offset: byteCount, data: attachmentData }),
    output: z.object({ ...hostTiming, offset: byteCount }),
  },
  syncCheckWorktree: {
    input: z.object({ root: z.string().min(1) }),
    output: z.object({ ...hostTiming, exists: z.boolean() }),
  },
  syncProjectNote: {
    input: z.object({ root: z.string().min(1), anchor: z.string(), mode: z.enum(['lazy', 'warm', 'off']), ignores: z.array(z.string()), updateGitignore: z.boolean().optional() }),
    output: z.object({ ...hostTiming, changed: z.boolean() }),
  },
  /** `mutagen <args>` без оболочки. Бинарь ищется в PATH и обычных местах установки. */
  syncMutagen: {
    input: z.object({ args: z.array(z.string()).min(1).max(200), timeoutMs: z.number().int().positive().max(600_000).default(120_000) }),
    output: z.object({ ...hostTiming, exitCode: z.number().nullable(), stdout: z.string(), stderr: z.string(), seconds: z.number(), binary: z.string().nullable() }),
  },
  /**
   * Корень проекта на исполнителе перед созданием сессий. Непустая папка без
   * снимка не доверяется: переносится в карантин целиком, опора — эталон.
   */
  syncPrepareBeta: {
    input: z.object({ root: z.string().min(1), key: z.string().min(1), quarantineBase: z.string().min(1) }),
    output: z.object({ ...hostTiming, created: z.boolean(), movedTo: z.string().nullable() }),
  },
  /** Stat-снимок дерева (путь → размер, mtime, режим) в данных плагина на машине. */
  syncSnapshot: {
    input: z.object({ root: z.string().min(1), key: z.string().min(1), ignores: z.array(z.string()) }),
    output: z.object({ ...hostTiming, entries: z.number(), seconds: z.number() }),
  },
  /** Сравнить дерево со снимком: изменённое и новое — копия в карантин, удалённое — в список. */
  syncQuarantine: {
    input: z.object({ root: z.string().min(1), key: z.string().min(1), ignores: z.array(z.string()), quarantineBase: z.string().min(1) }),
    output: z.object({ ...hostTiming, changed: z.number(), deleted: z.number(), dir: z.string().nullable(), hadSnapshot: z.boolean(), seconds: z.number() }),
  },
  /** Файлы `.env*` с правами — до хода исполнителя, чтобы вернуть 0600 после. */
  syncEnvModes: {
    input: z.object({ root: z.string().min(1), ignores: z.array(z.string()) }),
    output: z.object({ ...hostTiming, files: z.array(z.object({ path: z.string(), mode: z.number() })) }),
  },
  syncChmod: {
    input: z.object({ root: z.string().min(1), paths: relPaths, mode: z.number().int().min(0).max(0o777) }),
    output: z.object({ ...hostTiming, changed: z.array(z.string()) }),
  },
  /** Оставшиеся `.git/**\/*.lock` и есть ли живой процесс git на машине. */
  syncGitLocks: {
    input: z.object({ root: z.string().min(1) }),
    output: z.object({ ...hostTiming, locks: z.array(z.string()), gitRunning: z.boolean() }),
  },
  /** 0.4.6 (Д12): версия этой машины у файлов в конфликте — в карантин, из реплики — долой. */
  syncQuarantineFiles: {
    input: z.object({ root: z.string().min(1), paths: relPaths, quarantineBase: z.string().min(1) }),
    output: z.object({ ...hostTiming, moved: z.array(z.string()), dir: z.string().nullable() }),
  },
  /** Удалить файлы внутри `.git` (застрявший lock, проигравший `.git/index`). */
  syncRemoveGitFiles: {
    input: z.object({ root: z.string().min(1), paths: relPaths }),
    output: z.object({ ...hostTiming, removed: z.array(z.string()) }),
  },
  /** Опора: `/opt/bbfs/<проект>` — bind mount реальной папки (не symlink: тест А2, п. 1). */
  syncEnsureBindMount: {
    input: z.object({ source: z.string().min(1), target: z.string().min(1) }),
    output: z.object({ ...hostTiming, status: z.enum(['same-path', 'mounted', 'already']), seconds: z.number() }),
  },
  /** 0.4.2: можно ли синхронизировать папку проекта (путь, маркеры домашнего каталога, объём). */
  syncInspect: {
    input: z.object({ root: z.string().min(1), ignores: z.array(z.string()).default([]), maxFiles: z.number().int().positive(), maxBytes: z.number().positive() }),
    output: z.object({ ...hostTiming, ok: z.boolean(), reason: z.string().nullable(), files: z.number(), bytes: z.number(), truncated: z.boolean() }),
  },
  /** Опора: снять bind mount и удалить пустую точку монтирования. */
  syncRemoveBindMount: {
    input: z.object({ target: z.string().min(1) }),
    output: z.object({ ...hostTiming, unmounted: z.boolean(), removed: z.boolean() }),
  },
  /** Реплики единиц-worktree в общем пути машины: имена `<проект>-w<хеш>` (только чтение). */
  syncReplicaList: {
    input: z.object({ base: z.string().min(1) }),
    output: z.object({ ...hostTiming, names: z.array(z.string()) }),
  },
  /**
   * Убрать реплику брошенной единицы на исполнителе (gc). Изменения после снимка
   * последнего хода (снимка нет — всё дерево) — сначала в карантин; затем папка
   * удаляется. Только `<base>/<имя>-w<8 hex>`, не точка монтирования. dryRun — только посчитать.
   */
  syncRetireReplica: {
    input: z.object({ base: z.string().min(1), name: z.string().min(1), key: z.string().min(1), ignores: z.array(z.string()), quarantineBase: z.string().min(1), dryRun: z.boolean() }),
    output: z.object({ ...hostTiming,
      exists: z.boolean(), files: z.number(), changed: z.number(), deleted: z.number(), hadSnapshot: z.boolean(),
      quarantined: z.string().nullable(), removed: z.boolean(),
    }),
  },
  // 0.7.0: поштучный кеш навыков и инструкций на машине ступени (без SSH).
  syncSkillHas: {
    input: z.object({
      hashes: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).max(512),
      names: z.array(z.string().min(1).max(128)).max(512).optional(),
      treeHashes: z.record(z.string().regex(/^[0-9a-f]{64}$/u), z.string().regex(/^[0-9a-f]{64}$/u)).optional(),
    }),
    output: z.object({ ...hostTiming, present: z.array(z.string()), cacheRoot: z.string(), seededFromBb: z.number().int().min(0).optional() }),
  },
  syncSkillPut: {
    input: z.object({
      hash: z.string().regex(/^[0-9a-f]{64}$/u),
      uploadId: z.string().min(1).max(64),
      offset: byteCount,
      total: z.number().int().min(1).max(MAX_SKILL_BYTES),
      data: z.base64().max(4 * Math.ceil(SKILL_CHUNK_BYTES / 3)),
    }),
    output: z.object({ ...hostTiming, done: z.boolean(), bytes: byteCount }),
  },
  syncSkillAssemble: {
    input: z.object({
      rootHash: z.string().regex(/^[0-9a-f]{64}$/u),
      layout: z.enum(['plugin', 'flat']),
      entries: z.array(z.object({ name: z.string().min(1).max(128), hash: z.string().regex(/^[0-9a-f]{64}$/u) })).max(512),
      meta: z.array(z.object({ path: z.string().min(1).max(256), data: z.base64().max(4 * Math.ceil(MAX_META_FILE_BYTES / 3)) })).max(16).optional(),
    }),
    output: z.object({ ...hostTiming, rootPath: z.string() }),
  },
  syncBundleFile: {
    input: z.object({
      hash: z.string().regex(/^[0-9a-f]{64}$/u),
      name: z.string().min(1).max(128),
      data: z.base64().max(4 * Math.ceil(MAX_META_FILE_BYTES / 3)),
    }),
    output: z.object({ ...hostTiming, path: z.string() }),
  },
  syncInstructionHashes: {
    input: z.object({}),
    output: z.object({
      ...hostTiming,
      claude: z.string().nullable(),
      codex: z.string().nullable(),
      gemini: z.record(z.string(), z.string()),
    }),
  },
  syncSkillCacheGc: {
    input: z.object({
      maxAgeMs: z.number().int().positive().optional(),
      liveRootHashes: z.array(z.string().regex(/^[0-9a-f]{64}$/u)).max(512).optional(),
    }),
    output: z.object({
      ...hostTiming,
      removedRoots: z.number().int().min(0),
      removedSkills: z.number().int().min(0),
      removedFiles: z.number().int().min(0),
      removedTmp: z.number().int().min(0),
      keptRoots: z.number().int().min(0),
      keptSkills: z.number().int().min(0),
    }),
  },
});

export type SyncHostContract = typeof syncHostContract;
