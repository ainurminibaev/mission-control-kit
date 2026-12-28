// Серверная обвязка синхронизации: оркестратор поверх хост-RPC плагина,
// конфигурации каскада и проектов BB. Исполнитель хода получает отсюда
// prepareTurn / finishTurn.
//
// SSH-цель опоры для каждой машины-исполнителя (`tru`, `root@host`) задаётся
// в настройках машины (`machine.anchorSsh`, секция «Машины»). Прежнее значение
// из bb.storage.kv `sync:anchor-ssh:<hostId>` читается, если поле пустое.
import { defineRpcContract, type BbPluginApi } from '@get-bb/plugin-sdk';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ATTACHMENT_CHUNK_BYTES, copyAttachments, resolveAttachmentRoot, type AttachmentCopyReport } from './attachments.ts';
import { diagnosedRpc, feedsFailureCollector } from './rpc-diagnostics.ts';
import { z } from 'zod';
import { syncIgnores } from '../config.ts';
import type { CascadeConfig, Machine } from '../contract.ts';
import { syncHostContract } from './contract.ts';
import { runGc, threadFromWorkspace, type GcOptions, type GcPorts, type GcReport, type ThreadRecord, type UnitRecord } from './gc.ts';
import { symlinkModeFor, type SyncModeExt } from './mutagen.ts';
import { projectRoot, projectSlug, syncRpcStep, SyncOrchestrator, type ProjectSyncState, type SyncHostCall, type SyncMachine, type SyncProgress, type SyncProjectContext, type SyncResult, type SyncStepRef, type SyncThreadRef } from './orchestrator.ts';
import { noteFailureLine } from '../failures.ts';

/** Тред для синхронизации: проект и рабочая папка треда на опоре (worktree), если известна. */
export interface SyncThreadInput { threadId: string; projectId: string; workspace?: string | null }

export interface SyncService {
  /** Сборка брошенных реплик единиц-worktree (gc). */
  copyThreadAttachments(threadId: string, sourceHostId: string, targetHostId: string): Promise<AttachmentCopyReport | null>;
  /** 0.4.16: где на исполнителе лежат вложения треда, если не по исходному пути (для перевода путей Codex). */
  attachmentPaths?(threadId: string, sourceHostId: string, targetHostId: string): Promise<{ from: string; to: string } | null>;
  /** 0.6.5: папка треда в хранилище BB машины моста → машины ступени; null — одинаковы или неизвестны. */
  threadStoragePaths?(threadId: string, sourceHostId: string, targetHostId: string): Promise<{ from: string; to: string } | null>;
  /**
   * 0.6.15: вложения недоставленных сообщений (каскад подхватил их сам) — с сервера BB в папку
   * вложений треда на машине треда: BB кладёт их туда, только когда запускает ход по сообщению.
   */
  deliverServerAttachments?(threadId: string, projectId: string, hostId: string, names: readonly string[]): Promise<{ delivered: string[]; missing: string[] }>;
  /** 0.6.13: папки проекта ступени → копия проекта на машине треда (`homeProjectPaths`). */
  homePaths?(thread: SyncThreadInput, homeHostId: string, stageHostId: string): Promise<{ from: string; to: string }[] | null>;
  refreshProjectNote(thread: SyncThreadInput): Promise<string | null>;
  /** 0.6.12: кусок картинки на машине ступени (`syncImageRead`). */
  readStageImage(hostId: string, path: string, offset: number): Promise<{ size: number | null; data: string | null }>;
  /** 0.7.0: поштучный кеш навыков и бандлов на машине ступени (без SSH). */
  skillHas?(hostId: string, hashes: readonly string[], names?: readonly string[], treeHashes?: Readonly<Record<string, string>>): Promise<{ present: string[]; cacheRoot: string; seededFromBb?: number }>;
  skillPut?(hostId: string, input: { hash: string; uploadId: string; offset: number; total: number; data: string }): Promise<{ done: boolean; bytes: number }>;
  skillAssemble?(hostId: string, input: { rootHash: string; layout: 'plugin' | 'flat'; entries: ReadonlyArray<{ name: string; hash: string }>; meta?: ReadonlyArray<{ path: string; data: string }> }): Promise<{ rootPath: string }>;
  bundleFile?(hostId: string, input: { hash: string; name: string; data: string }): Promise<{ path: string }>;
  instructionHashes?(hostId: string): Promise<{ claude: string | null; codex: string | null; gemini: Record<string, string> }>;
  worktreeOnAnchor(root: string, anchorHostId: string): Promise<boolean>;
  /** 0.6.8: папка проекта на машине из источника BB (для текста отказа треда в отдельной папке). */
  projectFolderOn(projectId: string, hostId: string): Promise<string | null>;
  gc(options: GcOptions): Promise<GcReport>;
  prepareTurn(thread: SyncThreadInput, step: SyncStepRef, progress?: SyncProgress): Promise<SyncResult>;
  finishTurn(thread: SyncThreadInput, step: SyncStepRef): Promise<SyncResult>;
  /** 0.6.4: выровнять реплику машины (мост треда на исполнителе) по опоре после хода не на ней. */
  refreshReplica(thread: SyncThreadInput, hostId: string): Promise<SyncResult>;
  /** Кто сейчас пишет рабочую папку треда на исполнителе: машина и треды (0.3.0). */
  writerOf(thread: SyncThreadInput): Promise<{ hostId: string; threadIds: string[] } | null>;
  /**
   * Папка рабочей копии треда на машине (0.3.3): на опоре — настоящая папка
   * (checkout или worktree), на исполнителе — его реплика `<общий путь>/<slug>`.
   * Машина не в каскаде или с трансляцией путей — null.
   */
  folderOn(thread: SyncThreadInput, hostId: string): Promise<string | null>;
  applyMode(projectId: string): Promise<SyncResult>;
  teardown(projectId: string, options?: { removeMount?: boolean }): Promise<SyncResult>;
  status(projectId: string): Promise<ProjectSyncState & { mode: SyncModeExt }>;
  anchorSsh(hostId: string): Promise<string | null>;
  setAnchorSsh(hostId: string, target: string | null): Promise<void>;
}

const SSH_KEY = (hostId: string) => `sync:anchor-ssh:${hostId}`;
const UNIT_KEY = (unitId: string) => `sync:unit:${unitId}`;
const UNIT_MARK = '~w';

/**
 * Единица синхронизации: основная папка проекта на опоре — ключ = ID проекта;
 * отдельная рабочая папка треда (worktree) — `<проект>~w<хеш пути>`. У каждой
 * единицы своя папка в общем пути, свои сессии Mutagen и своя блокировка
 * «один писатель»: треды одного проекта в разных worktree не мешают друг другу.
 */
export function syncUnitId(projectId: string, workspace: string | null | undefined, projectDefault: string | null): string {
  const norm = (path: string) => path.replace(/\/+$/u, '');
  if (!workspace || (projectDefault !== null && norm(workspace) === norm(projectDefault))) return projectId;
  return `${projectId}${UNIT_MARK}${createHash('sha256').update(norm(workspace)).digest('hex').slice(0, 8)}`;
}

export function parseUnitId(unitId: string): { projectId: string; suffix: string | null } {
  const at = unitId.lastIndexOf(UNIT_MARK);
  return at === -1 ? { projectId: unitId, suffix: null } : { projectId: unitId.slice(0, at), suffix: unitId.slice(at + UNIT_MARK.length) };
}
const STATE_KEY = (projectId: string) => `sync:project:${projectId}`;
const SSH_TARGET = /^[A-Za-z0-9_.@-]+$/;

/** Режим проекта: значения вне известных (новые версии схемы) — «Ленивый». */
export function syncModeOf(config: CascadeConfig, projectId: string): SyncModeExt {
  const modes = config.files.projectSyncModes as Record<string, string>;
  const value = modes[projectId] ?? (config.files.defaultSyncMode as string);
  return value === 'warm' || value === 'off' || value === 'lazy' ? value : 'lazy';
}

const toSyncMachine = (m: Machine): SyncMachine => ({ hostId: m.hostId, label: m.label, sharedPath: m.sharedPath, platform: m.platform, pathTranslation: m.pathTranslation });

interface ProjectSourceLike { hostId?: unknown; path?: unknown; isDefault?: unknown }

/** Папка проекта на машине из ответа projects.get; читается терпимо. */
export function projectSourceOn(project: unknown, hostId: string): string | null {
  const record = (project && typeof project === 'object' ? project : {}) as { sources?: unknown; project?: { sources?: unknown } };
  const sources = (Array.isArray(record.sources) ? record.sources : Array.isArray(record.project?.sources) ? record.project.sources : []) as ProjectSourceLike[];
  const onHost = sources.filter(s => s?.hostId === hostId && typeof s.path === 'string');
  const chosen = onHost.find(s => s.isDefault === true) ?? onHost[0];
  return typeof chosen?.path === 'string' ? chosen.path : null;
}

/** SSH-цель из настроек машины, если она допустима. */
export function machineAnchorSsh(machine: Pick<Machine, 'anchorSsh'>): string | null {
  return machine.anchorSsh && SSH_TARGET.test(machine.anchorSsh) ? machine.anchorSsh : null;
}

/** Машина-исполнитель, которую каскад видел (kv `sync:machine:<hostId>`): нужна, когда её уберут из настроек. */
export interface SeenMachine { hostId: string; label: string; sharedPath: string; platform: string; pathTranslation?: boolean }

/**
 * Выбывшие исполнители (0.3.1): выключенные в настройках и убранные из них
 * (по записям `sync:machine:*`). Опора, включённые исполнители и нативный Windows — нет.
 */
export function retiredMachines(config: CascadeConfig, seen: readonly SeenMachine[]): SeenMachine[] {
  const anchor = config.machines.find(m => m.anchor)?.hostId;
  const active = new Set(config.machines.filter(m => m.enabled).map(m => m.hostId));
  const out = new Map<string, SeenMachine>();
  for (const m of config.machines) if (!m.enabled && !m.anchor) out.set(m.hostId, { hostId: m.hostId, label: m.label, sharedPath: m.sharedPath, platform: m.platform, pathTranslation: m.pathTranslation });
  for (const m of seen) if (!out.has(m.hostId) && !config.machines.some(c => c.hostId === m.hostId)) out.set(m.hostId, m);
  return [...out.values()].filter(m => m.hostId !== anchor && !active.has(m.hostId) && m.platform !== 'windows' && !m.pathTranslation);
}

export function buildContext(args: { config: CascadeConfig; projectId: string; projectName: string; anchorSource: string | null; ssh: ReadonlyMap<string, string>; unitId?: string; unitSuffix?: string | null; seen?: readonly SeenMachine[] }): SyncProjectContext {
  const { config, projectId } = args;
  const anchor = config.machines.find(m => m.anchor) ?? null;
  if (!anchor) throw new Error('В каскаде не выбрана опорная машина');
  if (!args.anchorSource) throw new Error(`У проекта нет папки на опорной машине ${anchor.label}`);
  const real = args.anchorSource.replace(/\/+$/, '');
  const shared = anchor.sharedPath.replace(/\/+$/, '');
  // Проект уже лежит в общем пути — его имя и есть папка; иначе имя реальной папки.
  const base = posix.dirname(real) === shared ? posix.basename(real) : projectSlug(posix.basename(real) || args.projectName, projectId);
  // Рабочая папка треда: своя папка в общем пути рядом с основной.
  const slug = args.unitSuffix ? `${base}-w${args.unitSuffix}` : base;
  return {
    projectId: args.unitId ?? projectId,
    slug,
    anchorRealPath: real,
    anchor: toSyncMachine(anchor),
    executors: config.machines.filter(m => m.enabled && !m.anchor).map(toSyncMachine),
    retired: retiredMachines(config, args.seen ?? []).map(m => ({ hostId: m.hostId, label: m.label, sharedPath: m.sharedPath, platform: m.platform, pathTranslation: m.pathTranslation ?? false })),
    mode: syncModeOf(config, projectId),
    ignores: syncIgnores(config, projectId),
    symlinkMode: symlinkModeFor([anchor, ...config.machines.filter(m => m.enabled && !m.anchor)]),
    anchorSsh: hostId => args.ssh.get(hostId) ?? null,
    tailMs: config.policies.warmTailMinutes * 60_000,
  };
}

/**
 * Папка единицы на машине: опора — настоящая папка; исполнитель (в том числе
 * выбывший) — `<его общий путь>/<slug>`. Неизвестная машина или машина с
 * трансляцией путей (нативный Windows) — null: путь там другой, не угадываем.
 */
export function folderIn(ctx: Pick<SyncProjectContext, 'anchor' | 'anchorRealPath' | 'executors' | 'retired' | 'slug'>, hostId: string): string | null {
  if (hostId === ctx.anchor.hostId) return ctx.anchorRealPath;
  const machine = [...ctx.executors, ...(ctx.retired ?? [])].find(m => m.hostId === hostId);
  if (!machine || machine.pathTranslation) return null;
  return posix.join(machine.sharedPath.replace(/\/+$/u, ''), ctx.slug);
}

/**
 * 0.6.15: папка вложений проекта на сервере BB — `<.bb-machines/<сервер>>/attachments/<проект>`,
 * по пути установки плагина (`…/.bb-machines/<сервер>/plugins/…`). API для неё в SDK нет; не
 * узнали — null (вложение остаётся как есть, ход идёт).
 */
export function serverAttachmentsDir(moduleFile: string, projectId: string): string | null {
  const match = /^(.*[\\/]\.bb-machines[\\/][^\\/]+)[\\/]plugins[\\/]/u.exec(moduleFile);
  return match && /^proj_[a-z0-9]+$/u.test(projectId) ? posix.join(match[1]!.replace(/\\/gu, '/'), 'attachments', projectId) : null;
}

/** Имя вложения из ввода BB: только имя файла, без папок и служебных частей. */
export const attachmentName = (value: unknown): string | null =>
  typeof value === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.-]{0,200}$/u.test(value) && !value.includes('..') ? value : null;

/**
 * 0.6.13: обратный перевод путей проекта ступень → машина треда. Агент на ступени пишет
 * путь своей папки (точка подключения `<общий путь>/<slug>`) или настоящую папку опоры
 * (`/srv/projects/<проект>`, её видно из инструкций и `git`); файлы на машине треда лежат в
 * её копии проекта (`folderIn`), а не обязательно в папке моста. null — машина неизвестна.
 */
export function homeProjectPaths(ctx: Pick<SyncProjectContext, 'anchor' | 'anchorRealPath' | 'executors' | 'retired' | 'slug'>, homeHostId: string, stageHostId: string): { from: string; to: string }[] | null {
  if (homeHostId === stageHostId) return null;
  const home = folderIn(ctx, homeHostId);
  const stage = folderIn(ctx, stageHostId);
  if (!home || !stage) return null;
  const roots = stageHostId === ctx.anchor.hostId ? [stage, projectRoot(ctx.anchor, ctx.slug)] : [stage];
  return [...new Set(roots.map(r => r.replace(/\/+$/u, '')))].filter(r => r && r !== home).map(from => ({ from, to: home }));
}

/**
 * 0.4.6 (Д14): рабочая папка worktree BB (`…/worktrees/<тред>-<n>/…`) принадлежит треду
 * из пути. Тред другого проекта — значит, ход пришёл не от своего треда (так было при Д2:
 * app-server чужого треда получил ID тестового): единицу с чужой папкой не заводим.
 * Проект владельца неизвестен — не мешаем (подтред в окружении родителя — тот же проект).
 */
export async function foreignWorkspaceOwner(workspace: string, threadId: string, projectId: string, ownerProjectOf: (threadId: string) => Promise<string | null>): Promise<string | null> {
  const owner = threadFromWorkspace(workspace);
  if (!owner || owner === threadId) return null;
  const ownerProject = await ownerProjectOf(owner).catch(() => null);
  return ownerProject && ownerProject !== projectId ? owner : null;
}

/** Статусы треда, при которых его ход ещё может идти. */
const LIVE_STATUSES = new Set(['active', 'running', 'starting', 'stopping', 'working', 'busy']);

const isNotFound = (error: unknown) => /not[ _-]?found|404|no such thread/iu.test(error instanceof Error ? error.message : String(error));

/**
 * Жив ли тред-владелец блокировки (читается терпимо): удалён или заархивирован —
 * false; статус хода известен и не «идёт» — false; ответ непонятен — null.
 */
export function threadActiveFrom(raw: unknown): boolean | null {
  if (raw === undefined || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r.missing === true) return false;
  const thread = (r.thread && typeof r.thread === 'object' ? r.thread : r) as Record<string, unknown>;
  if (thread.archivedAt !== null && thread.archivedAt !== undefined) return false;
  if (thread.deletedAt !== null && thread.deletedAt !== undefined) return false;
  const runtime = (thread.runtime && typeof thread.runtime === 'object' ? thread.runtime : {}) as Record<string, unknown>;
  const status = typeof runtime.displayStatus === 'string' ? runtime.displayStatus : typeof thread.status === 'string' ? thread.status : null;
  if (status === null) return null;
  return LIVE_STATUSES.has(status);
}

/**
 * 0.6.6: срок вызова хост-RPC синхронизации — и для AbortSignal, и для BB (`timeoutMs`).
 * Mutagen — предел шага + 15 с на сам вызов; остальное — 120 с (снимок, карантин и проверка
 * больших папок). BB без `timeoutMs` даёт 30 с и затем убивает рабочий процесс хоста.
 */
export function syncCallTimeoutMs(method: string, input: unknown): number {
  const step = Number((input as { timeoutMs?: unknown } | null)?.timeoutMs);
  return method === 'syncMutagen' ? (Number.isFinite(step) && step > 0 ? step : 120_000) + 15_000 : 120_000;
}

export function createSyncService(bb: BbPluginApi, loadConfig: () => Promise<{ config: CascadeConfig }>): SyncService {
  const client = bb.hosts.experimental_client({ contract: syncHostContract });
  /**
   * 0.6.24: `background` — фоновая уборка (gc): обрыв связи с машиной там не сбой каскада
   * (машина выключена), строка остаётся в журнале, но в сборщик сбоев не идёт.
   */
  const makeCall = (background: boolean): SyncHostCall => (hostId, method, input) => {
    const timeoutMs = syncCallTimeoutMs(method, input);
    const signal = AbortSignal.timeout(timeoutMs);
    return diagnosedRpc({
      hostId, method, signal, step: syncRpcStep.getStore()?.step ?? method,
      log: line => { bb.log.warn(line); if (feedsFailureCollector(line, background)) noteFailureLine(line); },
      // 0.6.6: срок вызова BB — свой (по умолчанию 30 с, потом рабочий процесс хоста убивается
      // SIGKILL). AbortSignal его не продлевает: без timeoutMs flush R дольше 30 с обрывался.
      call: () => { signal.throwIfAborted(); return client.call(method, input, { hostId, signal, timeoutMs }) as never; },
    });
  };
  const call = makeCall(false);

  async function anchorSsh(hostId: string): Promise<string | null> {
    const value = await bb.storage.kv.get<string>(SSH_KEY(hostId)).catch(() => undefined);
    return typeof value === 'string' && SSH_TARGET.test(value) ? value : null;
  }

  async function projectOf(projectId: string): Promise<unknown> {
    return bb.sdk.projects.get({ projectId } as Parameters<typeof bb.sdk.projects.get>[0]).catch(() => null);
  }

  /** Единица синхронизации треда; путь рабочей папки запоминается для context(). */
  async function unitOf(thread: SyncThreadInput): Promise<SyncThreadRef> {
    if (!thread.workspace) return { threadId: thread.threadId, projectId: thread.projectId };
    const { config } = await loadConfig();
    const anchor = config.machines.find(m => m.anchor);
    const projectDefault = anchor ? projectSourceOn(await projectOf(thread.projectId), anchor.hostId) : null;
    const unitId = syncUnitId(thread.projectId, thread.workspace, projectDefault);
    if (unitId !== thread.projectId) {
      const foreign = await foreignWorkspaceOwner(thread.workspace, thread.threadId, thread.projectId, async owner => {
        const raw = await bb.sdk.threads.get({ threadId: owner }) as unknown as { thread?: { projectId?: unknown }; projectId?: unknown };
        const value = raw?.thread?.projectId ?? raw?.projectId;
        return typeof value === 'string' ? value : null;
      });
      if (foreign) throw new Error(`рабочая папка ${thread.workspace} принадлежит треду ${foreign} другого проекта — ход в чужую папку не пойдёт`);
      // Треды единицы — для gc (единица живёт, пока жив хоть один её тред).
      const prev = await bb.storage.kv.get<{ threads?: string[] }>(UNIT_KEY(unitId)).catch(() => undefined);
      const threads = [...new Set([...(prev?.threads ?? []), thread.threadId])].slice(-50);
      if (!prev || threads.length !== (prev.threads?.length ?? 0)) await bb.storage.kv.set(UNIT_KEY(unitId), { projectId: thread.projectId, workspace: thread.workspace, threads });
    }
    return { threadId: thread.threadId, projectId: unitId };
  }

  async function context(unitId: string): Promise<SyncProjectContext> {
    const { config } = await loadConfig();
    const anchor = config.machines.find(m => m.anchor);
    const { projectId, suffix } = parseUnitId(unitId);
    const unit = suffix ? await bb.storage.kv.get<{ projectId: string; workspace: string }>(UNIT_KEY(unitId)).catch(() => undefined) : undefined;
    if (suffix && !unit) throw new Error(`Рабочая папка ${unitId} неизвестна: начните ход заново`);
    const project = await projectOf(projectId);
    const ssh = new Map<string, string>();
    for (const m of config.machines) {
      if (m.anchor) continue;
      const target = machineAnchorSsh(m) ?? await anchorSsh(m.hostId);
      if (target) ssh.set(m.hostId, target);
    }
    const name = (project as { name?: unknown } | null)?.name;
    const anchorSource = unit ? unit.workspace : anchor ? projectSourceOn(project, anchor.hostId) : null;
    return buildContext({ config, projectId, projectName: typeof name === 'string' ? name : projectId, anchorSource, ssh, unitId, unitSuffix: suffix, seen: await seenMachines() });
  }

  const MACHINE_KEY = (hostId: string) => `sync:machine:${hostId}`;
  async function seenMachines(): Promise<SeenMachine[]> {
    const keys = await bb.storage.kv.list('sync:machine:').catch(() => [] as string[]);
    const out: SeenMachine[] = [];
    for (const key of keys) {
      const m = await bb.storage.kv.get<SeenMachine>(key).catch(() => undefined);
      if (m && typeof m.hostId === 'string' && typeof m.sharedPath === 'string') out.push(m);
    }
    return out;
  }
  /** Запомнить исполнителя хода: если его уберут из настроек, каскад закроет его блокировки и соберёт реплики. */
  async function rememberMachine(hostId: string): Promise<void> {
    const { config } = await loadConfig();
    const m = config.machines.find(x => x.hostId === hostId && !x.anchor);
    if (!m) return;
    const rec: SeenMachine = { hostId: m.hostId, label: m.label, sharedPath: m.sharedPath, platform: m.platform, pathTranslation: m.pathTranslation };
    const prev = await bb.storage.kv.get<SeenMachine>(MACHINE_KEY(hostId)).catch(() => undefined);
    if (JSON.stringify(prev) !== JSON.stringify(rec)) await bb.storage.kv.set(MACHINE_KEY(hostId), rec);
  }

  const orchestrator = new SyncOrchestrator({
    call,
    context,
    log: line => { bb.log.info(line); noteFailureLine(line); },
    store: {
      get: id => bb.storage.kv.get<ProjectSyncState>(STATE_KEY(id)),
      set: (id, state) => bb.storage.kv.set(STATE_KEY(id), state),
    },
    threadActive: async threadId => threadActiveFrom(await bb.sdk.threads.get({ threadId }).catch(error => (isNotFound(error) ? { missing: true } : undefined))),
    // 0.3.6: закрытие тёплого хвоста по сроку (таймер не держит процесс; после перезагрузки — проход ниже).
    schedule: (ms, fn) => { const t = setTimeout(fn, ms); tailTimers.add(t); (t as { unref?: () => void }).unref?.(); },
  });
  const tailTimers = new Set<ReturnType<typeof setTimeout>>();
  bb.onDispose?.(() => { for (const t of tailTimers) clearTimeout(t); tailTimers.clear(); });
  // После перезагрузки плагина таймеров нет: открытые хвосты закрываются одним проходом через минуту.
  const sweep = setTimeout(() => {
    void bb.storage.kv.list('sync:project:').then(async keys => {
      for (const key of keys) {
        const st = await bb.storage.kv.get<ProjectSyncState>(key).catch(() => undefined);
        if (st?.tail) {
          const id = key.slice('sync:project:'.length);
          orchestrator.scheduleTailClose(id, st.tail.until);
        }
      }
    }).catch(() => undefined);
  }, 60_000);
  (sweep as { unref?: () => void }).unref?.();
  bb.onDispose?.(() => clearTimeout(sweep));

  const gcPorts: GcPorts = {
    loadConfig: async () => (await loadConfig()).config,
    async units() {
      const keys = await bb.storage.kv.list('sync:unit:');
      const out: UnitRecord[] = [];
      for (const key of keys) {
        const rec = await bb.storage.kv.get<{ projectId?: string; workspace?: string; threads?: string[] }>(key).catch(() => undefined);
        if (rec?.projectId && rec.workspace) out.push({ unitId: key.slice('sync:unit:'.length), projectId: rec.projectId, workspace: rec.workspace, threads: rec.threads ?? [] });
      }
      return out;
    },
    async threads() {
      const keys = await bb.storage.kv.list('exec:thread:');
      const out: ThreadRecord[] = [];
      for (const key of keys) {
        const st = await bb.storage.kv.get<{ workspace?: string | null; engine?: { projectId?: string } }>(key).catch(() => undefined);
        if (st?.engine?.projectId) out.push({ threadId: key.slice('exec:thread:'.length), projectId: st.engine.projectId, workspace: st.workspace ?? null });
      }
      return out;
    },
    async projectDefault(projectId) {
      const { config } = await loadConfig();
      const anchor = config.machines.find(m => m.anchor);
      return anchor ? projectSourceOn(await projectOf(projectId), anchor.hostId) : null;
    },
    unitState: unitId => bb.storage.kv.get<ProjectSyncState>(STATE_KEY(unitId)),
    async liveThreads(ids) {
      const live = new Set<string>();
      for (let i = 0; i < ids.length; i += 200) {
        const raw = await bb.sdk.threads.list({ threadIds: ids.slice(i, i + 200), archived: false, includeHidden: true } as never) as unknown;
        const items = Array.isArray(raw) ? raw : Array.isArray((raw as { threads?: unknown[] })?.threads) ? (raw as { threads: unknown[] }).threads : [];
        for (const item of items as { id?: unknown; archivedAt?: unknown; deletedAt?: unknown }[]) {
          if (typeof item.id === 'string' && !item.archivedAt && !item.deletedAt) live.add(item.id);
        }
      }
      return live;
    },
    async retiredMachines() { const { config } = await loadConfig(); return retiredMachines(config, await seenMachines()); },
    call: makeCall(true),
    async connectedHosts() {
      const list = await bb.sdk.hosts.list({ signal: AbortSignal.timeout(10_000) });
      return new Set(list.filter(h => h.status === 'connected').map(h => h.id));
    },
    async forgetUnit(unitId) { await bb.storage.kv.delete(UNIT_KEY(unitId)); await bb.storage.kv.delete(STATE_KEY(unitId)); },
    log: line => bb.log.info(line),
  };

  /** 0.4.15: треды и машины, о недосягаемом пути вложений которых уже сказано. */
  const unreachableNoted = new Set<string>();
  /** 0.4.16: куда на исполнителе кладутся вложения треда (`тред:машина` → корень; нет — исходный путь). */
  const targetRoots = new Map<string, string>();
  /** 0.4.16: о переносе в новое место уже сказано (строка — только при первом переносе). */
  const relocatedNoted = new Set<string>();
  /** Папка треда (или её подпапка) в хранилище BB машины; null — BB не сообщил хранилище. */
  async function storageDir(hostId: string, threadId: string, ...sub: string[]): Promise<string | null> {
    const machine = await bb.sdk.hosts.get({ hostId, signal: AbortSignal.timeout(10_000) });
    if (!machine.threadStorageRootPath) return null;
    const base = machine.threadStorageRootPath.replace(/[\\/]+$/u, '');
    const sep = base.includes('\\') ? '\\' : '/';
    return [base, threadId, ...sub].join(sep);
  }
  /** Папка Attachments треда в хранилище BB машины; null — BB не сообщил хранилище. */
  const attachmentsRoot = (hostId: string, threadId: string) => storageDir(hostId, threadId, 'Attachments');
  /** 0.4.16: корень вложений на исполнителе (`resolveAttachmentRoot`); удачный ответ запоминается на тред и машину. */
  async function targetRootFor(threadId: string, _source: string, target: string, root: string): Promise<{ root: string; unreachable: string | null }> {
    const key = `${threadId}:${target}`;
    const known = targetRoots.get(key);
    if (known) return { root: known, unreachable: null };
    const resolved = await resolveAttachmentRoot(call, target, root, () => attachmentsRoot(target, threadId));
    if (!resolved.unreachable) targetRoots.set(key, resolved.root);
    return resolved;
  }
  return {
    readStageImage: async (hostId, path, offset) => {
      const out = await call(hostId, 'syncImageRead', { path, offset, length: ATTACHMENT_CHUNK_BYTES });
      return { size: out.size, data: out.data };
    },
    skillHas: async (hostId, hashes, names, treeHashes) => {
      const out = await call(hostId, 'syncSkillHas', {
        hashes: [...hashes],
        ...(names?.length ? { names: [...names] } : {}),
        ...(treeHashes && Object.keys(treeHashes).length > 0 ? { treeHashes: { ...treeHashes } } : {}),
      });
      return { present: out.present, cacheRoot: out.cacheRoot, ...(typeof out.seededFromBb === 'number' ? { seededFromBb: out.seededFromBb } : {}) };
    },
    skillPut: async (hostId, input) => {
      const out = await call(hostId, 'syncSkillPut', input);
      return { done: out.done, bytes: out.bytes };
    },
    skillAssemble: async (hostId, input) => {
      const out = await call(hostId, 'syncSkillAssemble', {
        rootHash: input.rootHash,
        layout: input.layout,
        entries: [...input.entries],
        ...(input.meta ? { meta: [...input.meta] } : {}),
      });
      return { rootPath: out.rootPath };
    },
    bundleFile: async (hostId, input) => {
      const out = await call(hostId, 'syncBundleFile', input);
      return { path: out.path };
    },
    instructionHashes: async hostId => {
      const out = await call(hostId, 'syncInstructionHashes', {});
      return { claude: out.claude, codex: out.codex, gemini: out.gemini };
    },
    attachmentPaths: async (threadId, source, target) => {
      if (!/^thr_[a-z0-9]+$/u.test(threadId) || source === target) return null;
      try {
        const root = await attachmentsRoot(source, threadId);
        if (!root) return null;
        const resolved = await targetRootFor(threadId, source, target, root);
        return resolved.root !== root ? { from: root, to: resolved.root } : null;
      } catch (error) {
        bb.log.warn(`пути вложений треда ${threadId} на ${target}: ${String(error)}`);
        return null;
      }
    },
    // 0.6.5: хранилище треда машины моста → машины ступени; реле переводит его раньше папки проекта.
    threadStoragePaths: async (threadId, source, target) => {
      if (!/^thr_[a-z0-9]+$/u.test(threadId) || source === target) return null;
      try {
        const [from, to] = await Promise.all([storageDir(source, threadId), storageDir(target, threadId)]);
        return from && to && from !== to ? { from, to } : null;
      } catch (error) {
        bb.log.warn(`хранилище треда ${threadId} на ${target}: ${String(error)}`);
        return null;
      }
    },
    deliverServerAttachments: async (threadId, projectId, hostId, names) => {
      const delivered: string[] = [];
      const missing: string[] = [];
      const dir = serverAttachmentsDir(fileURLToPath(import.meta.url), projectId);
      const root = dir && /^thr_[a-z0-9]+$/u.test(threadId) ? await attachmentsRoot(hostId, threadId) : null;
      if (!dir || !root) return { delivered, missing: [...names] };
      for (const raw of names) {
        const name = attachmentName(raw);
        const local = name ? posix.join(dir, name) : null;
        const info = local ? await stat(local).catch(() => null) : null;
        if (!name || !local || !info?.isFile()) { missing.push(raw); continue; }
        const file = { path: name, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) };
        const { offsets } = await call(hostId, 'syncAttachmentOffsets', { root, files: [file] });
        let offset = offsets[0];
        if (offset === null) { delivered.push(name); continue; }
        if (offset === undefined) { missing.push(raw); continue; }
        const data = await readFile(local);
        do {
          const chunk = data.subarray(offset, offset + ATTACHMENT_CHUNK_BYTES);
          await call(hostId, 'syncAttachmentWrite', { root, file, offset, data: chunk.toString('base64') });
          offset += chunk.length;
        } while (offset < file.size);
        delivered.push(name);
      }
      return { delivered, missing };
    },
    homePaths: async (thread, home, stage) => {
      try { return homeProjectPaths(await context((await unitOf(thread)).projectId), home, stage); } catch (error) {
        bb.log.warn(`папки проекта треда ${thread.threadId} для перевода путей: ${String(error)}`);
        return null;
      }
    },
    copyThreadAttachments: async (threadId, source, target) => {
      if (!/^thr_[a-z0-9]+$/u.test(threadId) || source === target) return null;
      const started = performance.now();
      const unavailable = (warning: string): AttachmentCopyReport => ({ warning, bytes: 0, files: 0, ms: performance.now() - started });
      try {
        const root = await attachmentsRoot(source, threadId);
        if (!root) return unavailable('BB не сообщил путь к хранилищу вложений на машине треда');
        const resolved = await targetRootFor(threadId, source, target, root);
        const copied = resolved.unreachable
          ? { skipped: 0, bytes: 0, files: 0, unreachable: resolved.unreachable }
          : await copyAttachments(call, source, target, root, undefined, resolved.root);
        const { skipped, bytes, files, unreachable } = copied;
        const relocated = resolved.root !== root ? { from: root, to: resolved.root } : null;
        const key = `${threadId}:${target}`;
        const relocatedFirst = relocated !== null && files > 0 && !relocatedNoted.has(key);
        if (relocatedFirst) {
          relocatedNoted.add(key);
          bb.log.info(`вложения треда ${threadId} на ${target}: исходный путь недосягаем — кладу в ${relocated.to}`);
        }
        if (unreachable) {
          // 0.4.15: путь хранилища машины треда на исполнителе недосягаем (/root у не-root) —
          // перенос пропускается; строка в ленте и журнале — один раз на тред и машину.
          const key = `${threadId}:${target}`;
          if (unreachableNoted.has(key)) return null;
          unreachableNoted.add(key);
          bb.log.warn(`вложения треда ${threadId} ${source} → ${target}: путь недосягаем на исполнителе — ${unreachable}`);
          return unavailable(`Вложения треда не перенесены на машину ступени: путь хранилища там недоступен (${unreachable}). Ход идёт без них; файлы вложений агент не увидит`);
        }
        return {
          bytes, files, ms: performance.now() - started,
          warning: skipped ? `Не удалось прочитать часть вложений (${skipped}). Каскад проверит их при следующем ходе` : null,
          ...(relocated ? { relocated, relocatedFirst } : {}),
        };
      } catch (error) {
        bb.log.warn(`вложения треда ${threadId} ${source} → ${target}: ${String(error)}`);
        return unavailable('Не удалось завершить перенос вложений. Каскад продолжит его при следующем ходе. Подробности в журнале');
      }
    },
    refreshProjectNote: async thread => {
      try { return await orchestrator.refreshProjectNote(await unitOf(thread)); }
      catch (error) {
        bb.log.warn(`заметка синхронизации ${thread.threadId}: ${String(error)}`);
        return 'Не удалось обновить .bb-cascade-sync.md. Подробности в журнале каскада';
      }
    },
    worktreeOnAnchor: async (root, anchorHostId) => (await call(anchorHostId, 'syncCheckWorktree', { root })).exists,
    projectFolderOn: async (projectId, hostId) => projectSourceOn(await projectOf(projectId), hostId),
    gc: async options => {
      const { config } = await loadConfig();
      const report = await runGc(gcPorts, { ...options, ignores: options.ignores ?? syncIgnores(config) });
      // 0.7.0: в суточной уборке чистим неиспользуемый >14 дней кеш навыков на онлайн-машинах.
      if (!options.dryRun && !options.onlyThreads) {
        const connected = await gcPorts.connectedHosts?.().catch(() => null);
        for (const m of config.machines) {
          if (m.anchor) continue;
          if (connected && !connected.has(m.hostId)) continue;
          try {
            const res = await call(m.hostId, 'syncSkillCacheGc', {});
            if (res.removedRoots || res.removedSkills || res.removedFiles || res.removedTmp) {
              bb.log.info(`skill-cache gc ${m.label}: roots -${res.removedRoots}, skills -${res.removedSkills}, files -${res.removedFiles}, tmp -${res.removedTmp}`);
            }
          } catch (error) {
            bb.log.warn(`skill-cache gc ${m.label}: ${String(error)}`);
          }
        }
      }
      return report;
    },
    prepareTurn: async (thread, step, progress) => {
      await rememberMachine(step.hostId).catch(() => undefined);
      return orchestrator.prepareTurn(await unitOf(thread), step, progress);
    },
    finishTurn: async (thread, step) => orchestrator.finishTurn(await unitOf(thread), step),
    refreshReplica: async (thread, hostId) => orchestrator.refreshReplica(await unitOf(thread), hostId),
    writerOf: async thread => orchestrator.writerOf((await unitOf(thread)).projectId),
    folderOn: async (thread, hostId) => folderIn(await context((await unitOf(thread)).projectId), hostId),
    applyMode: projectId => orchestrator.applyMode(projectId),
    teardown: (projectId, options) => orchestrator.teardown(projectId, options),
    async status(projectId) {
      const { config } = await loadConfig();
      return { ...(await orchestrator.status(projectId)), mode: syncModeOf(config, projectId) };
    },
    anchorSsh,
    async setAnchorSsh(hostId, target) {
      if (target === null) { await bb.storage.kv.delete(SSH_KEY(hostId)); return; }
      if (!SSH_TARGET.test(target)) throw new Error('SSH-цель: имя из ~/.ssh/config или user@host, без пробелов и особых символов');
      await bb.storage.kv.set(SSH_KEY(hostId), target);
    },
  };
}

// ---- RPC экрана и CLI: статус проекта, SSH-цель опоры, режим, уборка ----

const resultSchema = z.object({
  ok: z.boolean(), reason: z.string().nullable(), message: z.string().nullable(), conflicts: z.array(z.string()),
  timings: z.array(z.object({ step: z.string(), hostId: z.string(), from: z.string().optional(), to: z.string().optional(), seconds: z.number(), hostMs: z.number().optional(), deliveryMs: z.number().optional(), ok: z.boolean(), detail: z.string().optional() })),
  notices: z.array(z.string()),
});

export const syncRpcContract = defineRpcContract({
  syncStatus: {
    input: z.object({ projectId: z.string().min(1) }),
    output: z.object({ mode: z.enum(['lazy', 'warm', 'off']), writer: z.object({ hostId: z.string(), threadId: z.string(), since: z.number() }).nullable(), anchorTurns: z.array(z.string()) }),
  },
  syncAnchorSsh: { input: z.object({ hostId: z.string().min(1) }), output: z.object({ target: z.string().nullable() }) },
  syncSetAnchorSsh: { input: z.object({ hostId: z.string().min(1), target: z.string().nullable() }), output: z.object({ target: z.string().nullable() }) },
  syncApplyMode: { input: z.object({ projectId: z.string().min(1) }), output: resultSchema },
  syncTeardown: { input: z.object({ projectId: z.string().min(1), removeMount: z.boolean().default(false) }), output: resultSchema },
});

/**
 * 0.4.6 (Д13): статус единицы для RPC — терпимо к состоянию после конфликта и старым
 * записям (писатель только со списком тредов, без since, лишние поля). До 0.4.6 такой
 * статус не проходил схему ответа: HTTP 500 «rpc output validation failed».
 */
export function statusWire(status: { mode: unknown; writer?: unknown; anchorTurns?: unknown }) {
  const rec = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null);
  const writer = rec(status.writer);
  const threads = writer ? Object.keys(rec(writer.threads) ?? {}) : [];
  const threadId = typeof writer?.threadId === 'string' && writer.threadId ? writer.threadId : threads[0] ?? '';
  const since = typeof writer?.since === 'number' && Number.isFinite(writer.since) ? writer.since : 0;
  const mode = status.mode === 'warm' || status.mode === 'off' || status.mode === 'lazy' ? status.mode : 'lazy';
  return {
    mode: mode as 'lazy' | 'warm' | 'off',
    writer: writer ? { hostId: typeof writer.hostId === 'string' ? writer.hostId : '', threadId, since } : null,
    anchorTurns: Object.keys(rec(status.anchorTurns) ?? {}),
  };
}

const toWire = (r: SyncResult) => ({
  ok: r.ok, reason: r.ok ? null : r.reason, message: r.ok ? null : r.message, conflicts: r.ok ? [] : r.conflicts, timings: r.timings, notices: r.notices,
});

/** Сервис синхронизации и его RPC. Исполнитель хода берёт prepareTurn / finishTurn из результата. */
export function registerSyncServer(bb: BbPluginApi, loadConfig: () => Promise<{ config: CascadeConfig }>): SyncService {
  const service = createSyncService(bb, loadConfig);
  bb.rpc.register(syncRpcContract, {
    syncStatus: async ({ projectId }) => statusWire(await service.status(projectId)),
    syncAnchorSsh: async ({ hostId }) => ({ target: await service.anchorSsh(hostId) }),
    syncSetAnchorSsh: async ({ hostId, target }) => { await service.setAnchorSsh(hostId, target); return { target: await service.anchorSsh(hostId) }; },
    syncApplyMode: async ({ projectId }) => toWire(await service.applyMode(projectId)),
    syncTeardown: async ({ projectId, removeMount }) => toWire(await service.teardown(projectId, { removeMount })),
  }, { experimental_discoverable: true, experimental_description: 'Каскад подписок: синхронизация проекта — статус, SSH к опоре (лучше задавать в настройках «Машины»), режим, уборка.' });
  return service;
}
