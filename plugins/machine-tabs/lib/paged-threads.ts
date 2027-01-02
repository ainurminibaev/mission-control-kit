/**
 * Which rows the browser still has to load. bb's first page comes from its own
 * hook; the index (sidebar-index.ts) says what each group should show; the
 * difference is loaded by thread id, project by project, in small chunks.
 * Pure functions; the React side is paged-list.tsx.
 */
import type { IndexTree, SidebarIndex } from "./sidebar-index";

export const PAGE_SIZE = 5;
/** The "Last 5" block: top-level threads of every project together. */
export const RECENT_GROUP = "*";
/** Ids in one request; bb accepts up to 200. */
export const CHUNK_IDS = 100;
/** Requests at a time, so a fast scroll does not flood a busy server. */
export const CHUNKS_AT_ONCE = 3;

/** The same lift role threads get in the list (see rolesFirst in app.tsx). */
const ROLE_BOOST = 2e12;

export type Ranks = Readonly<Record<string, number>>;
export type Chunk = { key: string; group: string; projectId: string; ids: readonly string[]; state: "loading" | "ready" | "error" };

/** A group's top-level rows in list order, without pinned ones: bb's first page always has those. */
export function groupTrees(index: SidebarIndex, group: string, ranks: Ranks = {}): { projectId: string; tree: IndexTree }[] {
  const rows = group === RECENT_GROUP
    ? index.projects.flatMap((project) => project.trees.filter((tree) => tree.top).map((tree) => ({ projectId: project.id, tree })))
    : (index.projects.find((project) => project.id === group)?.trees ?? []).map((tree) => ({ projectId: group, tree }));
  const key = ({ tree }: { tree: IndexTree }) => {
    const rank = group !== RECENT_GROUP && Object.hasOwn(ranks, tree.ids[0]!) ? ranks[tree.ids[0]!] : undefined;
    return tree.at + (rank === undefined ? 0 : ROLE_BOOST * (2 - rank));
  };
  return rows.filter(({ tree }) => !tree.pinned).sort((a, b) => key(b) - key(a));
}

/** Rows of the group that are not in the browser. `settled` ids were asked for and are gone from bb. */
export function missingRows(index: SidebarIndex, group: string, has: (id: string) => boolean): number {
  let missing = 0;
  for (const { tree } of groupTrees(index, group)) if (!has(tree.ids[0]!)) missing += 1;
  return missing;
}

/**
 * The chunks to ask for so that every given group has its first `limit` rows
 * with everything nested under them. Ids already loaded, asked for or failed
 * are left out, so calling it again adds nothing.
 */
export function planChunks(args: {
  index: SidebarIndex;
  /** Group → how many top-level rows it must have. */
  limits: ReadonlyMap<string, number>;
  has: (id: string) => boolean;
  ranks?: Ranks;
}): Omit<Chunk, "state">[] {
  const { index, limits, has, ranks } = args;
  const taken = new Set<string>();
  const chunks: Omit<Chunk, "state">[] = [];
  for (const [group, limit] of limits) {
    const wanted = new Map<string, string[]>();
    for (const { projectId, tree } of groupTrees(index, group, ranks).slice(0, limit)) {
      for (const id of tree.ids) {
        if (has(id) || taken.has(id)) continue;
        taken.add(id);
        const owner = index.foreign[id] ?? projectId;
        // `foreign` is about nested threads; a tree's own thread is always in its project.
        const project = id === tree.ids[0] ? projectId : owner;
        const list = wanted.get(project);
        if (list) list.push(id);
        else wanted.set(project, [id]);
      }
    }
    for (const [projectId, ids] of wanted) {
      for (let at = 0; at < ids.length; at += CHUNK_IDS) {
        const part = ids.slice(at, at + CHUNK_IDS);
        chunks.push({ key: `${projectId}:${part[0]}:${part.length}`, group, projectId, ids: part });
      }
    }
  }
  return chunks;
}

type Mergeable = { id: string; isArchived?: boolean; isHidden?: boolean };

const merged = new WeakMap<object, WeakMap<object, readonly unknown[]>>();

/** mergeThreads, worked out once per pair: every project group of the list asks for the same one. */
export function mergeOnce<T extends Mergeable>(page: readonly T[], loaded: readonly (readonly T[])[]): readonly T[] {
  let byLoaded = merged.get(page);
  if (!byLoaded) merged.set(page, byLoaded = new WeakMap());
  let result = byLoaded.get(loaded) as readonly T[] | undefined;
  if (!result) byLoaded.set(loaded, result = mergeThreads(page, loaded));
  return result;
}

/** The page's threads, then loaded ones it does not have. The page's copy wins: bb updates it first. */
export function mergeThreads<T extends Mergeable>(page: readonly T[], loaded: Iterable<readonly T[]>): readonly T[] {
  const seen = new Set(page.map((thread) => thread.id));
  const extra: T[] = [];
  for (const threads of loaded) {
    for (const thread of threads) {
      if (seen.has(thread.id) || thread.isArchived || thread.isHidden) continue;
      seen.add(thread.id);
      extra.push(thread);
    }
  }
  return extra.length === 0 ? page : [...page, ...extra];
}

/** Waits before the index is asked for again after a failure. */
const INDEX_RETRY_MS = [1_000, 4_000];

/**
 * What to do after the index could not be read `failures` times in a row: wait
 * and ask again, keep the index the view already has, or give pages up. One
 * lost request (bb restarting, a laptop waking up) must not bring the whole
 * list back until the page is reloaded.
 */
export function afterIndexFailure(failures: number, hasIndex: boolean): { retryIn: number } | "keep" | "give-up" {
  const retryIn = INDEX_RETRY_MS[failures - 1];
  if (retryIn !== undefined) return { retryIn };
  return hasIndex ? "keep" : "give-up";
}

type Preferences = Readonly<Record<string, unknown>>;

/**
 * Whether the list can be loaded in pages: bb's own grouping by project in its
 * usual order. Any other arrangement (days, machines, two levels, by name)
 * needs every thread at once and loads the list the way it did before.
 */
export function canPage(preferences: Preferences, view: { outer: string; byDay: boolean }): boolean {
  const { organizationMode: mode, chronologicalSort: sort, sortDirection, groupByReadStatus, threadLifecycles } = preferences;
  return mode === "project" && view.outer === "none" && !view.byDay &&
    (sort === undefined || sort === "updated" || sort === "none") &&
    sortDirection !== "ascending" && groupByReadStatus !== true &&
    (threadLifecycles === undefined ||
      (Array.isArray(threadLifecycles) && threadLifecycles.length === 1 && threadLifecycles[0] === "active"));
}
