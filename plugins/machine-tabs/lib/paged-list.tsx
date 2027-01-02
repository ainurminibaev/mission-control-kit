/**
 * The React side of loading the sidebar in pages (see paged-threads.ts): the
 * index from the plugin's server, the groups on screen, and the rows they
 * still miss. Rows are loaded through bb's own thread hook, so they live in
 * bb's cache: statuses, renames and archiving reach them like any other row.
 */
import { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import { experimental_useSidebarThreads, useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "../server";
import type { IndexView, SidebarIndex } from "./sidebar-index";
import type { QuickThread } from "./project-quick-model";
import {
  CHUNKS_AT_ONCE, PAGE_SIZE, RECENT_GROUP, afterIndexFailure, canPage, groupTrees, mergeOnce, missingRows, planChunks,
  type Chunk, type Ranks,
} from "./paged-threads";

/** Realtime channel: threads appeared, left or moved; the index is out of date. */
const INDEX_CHANGED = "machine-tabs-index";
const INDEX_REFRESH_MS = 60_000;

/** What bb's wrapped hook reads: whether to ask for a page, and the rows loaded on top of it. */
export type PagedData = {
  /** null while the arrangement is unknown: ask for nothing yet. */
  pages: boolean | null;
  extra: readonly (readonly PluginSidebarThread[])[];
};
export const PagedDataContext = createContext<PagedData>({ pages: false, extra: [] });

/** What a group's pager reads; null when everything is loaded at once. */
export type GroupPages = {
  /** Top-level rows the group has beyond the loaded ones; null while that is not known yet. */
  missing: (group: string) => number | null;
  loading: (group: string) => boolean;
  failed: (group: string) => boolean;
  /** Load the group's next rows. */
  more: (group: string) => void;
  /** On screen now. */
  visible: (group: string) => boolean;
  /** The group a `data-sidebar-visibility-group` value names, if it is one that pages. */
  groupOf: (visibilityGroup: string | null) => string | null;
};
export const GroupPagesContext = createContext<GroupPages | null>(null);

type HookOptions = Record<string, unknown>;
type HookResult = { status?: string; threads: readonly PluginSidebarThread[]; experimental_page?: unknown };
/** The published types of the hook take no options; older versions of bb ignore them. */
const useSidebarThreads = experimental_useSidebarThreads as unknown as (options?: HookOptions) => HookResult;

/** Options for bb's hook in each state. Without pages they are the ones the list asked with. */
export function hookOptions(pages: boolean | null, options?: HookOptions): HookOptions | undefined {
  if (pages === true) return { ...options, experimental_paginateActive: true };
  if (pages === null) return { ...options, experimental_enabled: false };
  return options === undefined ? undefined : { ...options, experimental_paginateActive: false };
}

const PAGED_KEY = "bb-machine-tabs:paged";

/** Whether this arrangement loads in pages; remembered, so the first request of a page load is the right one. */
export function usePagingChoice(view: { outer: string; byDay: boolean } | null): boolean | null {
  const rpc = useRpc<typeof rpcContract>();
  const [preferences, setPreferences] = useState<Record<string, unknown> | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    rpc.call("listPreferences", null).then(
      (result) => { setPreferences(result.preferences); setFailed(false); },
      () => setFailed(true),
    );
  }, [rpc]);
  useEffect(load, [load]);
  useRealtime("preferences", load);
  const [remembered] = useState(() => {
    try {
      const value = window.localStorage.getItem(PAGED_KEY);
      return value === null ? null : value === "1";
    } catch { return null; }
  });
  const known = preferences && view ? canPage(preferences, view) : null;
  useEffect(() => {
    if (known === null) return;
    try { window.localStorage.setItem(PAGED_KEY, known ? "1" : "0"); } catch { /* storage blocked */ }
  }, [known]);
  return known ?? (failed ? false : remembered);
}

/** The server's index for a view. `index` is null until this very view has answered. */
function useSidebarIndex(enabled: boolean, view: IndexView) {
  const rpc = useRpc<typeof rpcContract>();
  const key = JSON.stringify(view);
  const [state, setState] = useState<{ key: string; index: SidebarIndex } | null>(null);
  const [failed, setFailed] = useState(false);
  const turn = useRef(0);
  const answered = useRef<string | null>(null);
  const retry = useRef<number | undefined>(undefined);
  const load = useCallback(() => {
    if (!enabled) return;
    const mine = ++turn.current;
    window.clearTimeout(retry.current);
    const ask = (failures: number) => {
      rpc.call("sidebar_index", JSON.parse(key) as IndexView).then(
        (index) => {
          if (mine !== turn.current) return;
          answered.current = key;
          setState({ key, index });
          setFailed(false);
        },
        () => {
          if (mine !== turn.current) return;
          const next = afterIndexFailure(failures + 1, answered.current === key);
          if (next === "give-up") setFailed(true);
          else if (next !== "keep") retry.current = window.setTimeout(() => ask(failures + 1), next.retryIn);
        },
      );
    };
    ask(0);
  }, [rpc, enabled, key]);
  // Another view, or no list any more: the answer and the retry on their way are not wanted.
  useEffect(() => () => { turn.current += 1; window.clearTimeout(retry.current); }, [load]);
  const searching = view.needles !== null;
  useEffect(() => {
    // Typing asks once it pauses; a tab or a filter at once.
    const timer = window.setTimeout(load, searching ? 150 : 0);
    return () => window.clearTimeout(timer);
  }, [load, searching]);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { if (document.visibilityState !== "hidden") load(); };
    const timer = window.setInterval(refresh, INDEX_REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [enabled, load]);
  useRealtime(INDEX_CHANGED, load);
  return { index: state?.key === key ? state.index : null, latest: state?.index ?? null, failed };
}

/** `data-sidebar-visibility-group` values on screen or close to it. */
function useVisibleGroups(list: RefObject<HTMLElement | null>, enabled: boolean): ReadonlySet<string> {
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const root = list.current;
    if (!enabled || !root) return;
    const on = new Map<Element, string>();
    const watched = new Set<Element>();
    let timer: number | undefined;
    const publish = () => {
      window.clearTimeout(timer);
      // A group passed during a fast scroll is not worth a request.
      timer = window.setTimeout(() => {
        const next = new Set(on.values());
        setVisible((old) => (old.size === next.size && [...next].every((name) => old.has(name)) ? old : next));
      }, 120);
    };
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const name = entry.target.getAttribute("data-sidebar-visibility-group");
        if (entry.isIntersecting && name) on.set(entry.target, name);
        else on.delete(entry.target);
      }
      publish();
    }, { rootMargin: "200px" });
    let frame = 0;
    const scan = () => {
      frame = 0;
      for (const node of watched) {
        if (node.isConnected) continue;
        observer.unobserve(node);
        watched.delete(node);
        if (on.delete(node)) publish();
      }
      for (const node of Array.from(root.querySelectorAll("[data-sidebar-visibility-group]"))) {
        if (watched.has(node)) continue;
        watched.add(node);
        observer.observe(node);
      }
    };
    scan();
    const mutations = new MutationObserver(() => { frame ||= window.requestAnimationFrame(scan); });
    mutations.observe(root, { childList: true, subtree: true });
    return () => {
      window.clearTimeout(timer);
      window.cancelAnimationFrame(frame);
      mutations.disconnect();
      observer.disconnect();
    };
  }, [list, enabled]);
  return visible;
}

type Loaded = Chunk & { threads: readonly PluginSidebarThread[] };

/** One request for rows of one project, kept up to date by bb while it is mounted. */
function ChunkLoader({ chunk, onRows }: {
  chunk: Chunk;
  onRows: (key: string, state: Chunk["state"], threads: readonly PluginSidebarThread[]) => void;
}) {
  const { key, projectId, ids } = chunk;
  const options = useMemo(() => ({ experimental_projectFilter: { projectId, threadIds: ids } }), [projectId, ids]);
  const { status, threads } = useSidebarThreads(options);
  useEffect(() => {
    if (status === "ready") {
      // An older bb ignores the ids and answers with its whole list.
      const asked = new Set(ids);
      onRows(key, "ready", threads.filter((thread) => asked.has(thread.id)));
    } else if (status === "error") onRows(key, "error", []);
  }, [key, ids, status, threads, onRows]);
  return null;
}

/**
 * Everything the list needs to work in pages.
 * @param page bb's first page (or the whole list when it does not page).
 */
export function usePagedThreads({ enabled, view, page, list, ranks, personalId }: {
  enabled: boolean;
  view: IndexView;
  page: readonly PluginSidebarThread[];
  list: RefObject<HTMLElement | null>;
  ranks: Ranks;
  personalId: string | null;
}) {
  const { index, latest, failed: indexFailed } = useSidebarIndex(enabled, view);
  const shown = useVisibleGroups(list, enabled);
  const [chunks, setChunks] = useState<ReadonlyMap<string, Loaded>>(new Map());
  const [limits, setLimits] = useState<ReadonlyMap<string, number>>(new Map());

  const groupOf = useCallback((name: string | null) => {
    if (name === null) return null;
    if (name.startsWith("project:")) return name.slice("project:".length);
    if (name === "section:machine-tabs-recent") return RECENT_GROUP;
    return name === "threads" ? personalId : null;
  }, [personalId]);
  const visible = useMemo(() => {
    const groups = new Set<string>([RECENT_GROUP]);
    for (const name of shown) {
      const group = groupOf(name);
      if (group) groups.add(group);
    }
    return groups;
  }, [shown, groupOf]);

  const extra = useMemo(() => [...chunks.values()].map((chunk) => chunk.threads), [chunks]);
  const threads = useMemo(() => (enabled ? mergeOnce(page, extra) : page), [enabled, page, extra]);
  const loaded = useMemo(() => new Set(threads.map((thread) => thread.id)), [threads]);
  /** Asked for, whatever came of it: an id bb no longer has must not be asked for again and again. */
  const asked = useMemo(() => {
    const ids = new Map<string, Chunk["state"]>();
    for (const chunk of chunks.values()) for (const id of chunk.ids) ids.set(id, chunk.state);
    return ids;
  }, [chunks]);

  useEffect(() => {
    if (!enabled || !index) return;
    const wanted = new Map<string, number>();
    for (const group of visible) wanted.set(group, Math.max(PAGE_SIZE, limits.get(group) ?? 0));
    const plan = planChunks({ index, limits: wanted, ranks, has: (id) => loaded.has(id) || asked.has(id) });
    if (plan.length === 0) return;
    setChunks((old) => {
      const next = new Map(old);
      for (const chunk of plan) if (!next.has(chunk.key)) next.set(chunk.key, { ...chunk, state: "loading", threads: [] });
      return next;
    });
  }, [enabled, index, visible, limits, ranks, loaded, asked]);

  const onRows = useCallback((key: string, state: Chunk["state"], rows: readonly PluginSidebarThread[]) => {
    setChunks((old) => {
      const chunk = old.get(key);
      if (!chunk || (chunk.state === state && chunk.threads === rows)) return old;
      return new Map(old).set(key, { ...chunk, state, threads: rows });
    });
  }, []);
  // Rows off screen keep their last data and are read again when they come back.
  const mounted = useMemo(() => {
    let free = CHUNKS_AT_ONCE;
    return [...chunks.values()].filter((chunk) =>
      chunk.state === "ready" ? visible.has(chunk.group) || visible.has(chunk.projectId)
        : chunk.state === "loading" && free-- > 0);
  }, [chunks, visible]);
  const loaders = enabled
    ? mounted.map(({ key, group, projectId, ids, state }) => (
      <ChunkLoader key={key} chunk={{ key, group, projectId, ids, state }} onRows={onRows} />))
    : null;

  const pages = useMemo<GroupPages | null>(() => {
    if (!enabled) return null;
    const has = (id: string) => loaded.has(id) || asked.get(id) === "ready";
    const states = (group: string, state: Chunk["state"]) => [...chunks.values()].some((chunk) => chunk.group === group && chunk.state === state);
    return {
      groupOf,
      visible: (group) => visible.has(group),
      missing: (group) => (index ? missingRows(index, group, has) : null),
      loading: (group) => states(group, "loading"),
      failed: (group) => states(group, "error"),
      more: (group) => {
        if (!index) return;
        // A failed request is asked again only by this click.
        setChunks((old) => (states(group, "error") ? new Map([...old].filter(([, chunk]) => !(chunk.group === group && chunk.state === "error"))) : old));
        const have = groupTrees(index, group, ranks).filter(({ tree }) => has(tree.ids[0]!)).length;
        setLimits((old) => new Map(old).set(group, have + PAGE_SIZE));
      },
    };
  }, [enabled, index, loaded, asked, chunks, visible, groupOf, ranks]);

  const data = useMemo<PagedData>(() => ({ pages: enabled, extra }), [enabled, extra]);
  return { index, latest, indexFailed, threads, pages, data, loaders, asked };
}

/** Light rows of every live thread for the project menu: asked for when it opens, never for drawing the list. */
export function useMenuThreads(enabled: boolean, live: readonly PluginSidebarThread[], hostNames: ReadonlyMap<string, string>) {
  const rpc = useRpc<typeof rpcContract>();
  const [rows, setRows] = useState<readonly QuickThread[] | null>(null);
  const [failed, setFailed] = useState(false);
  const open = useCallback(() => {
    if (!enabled) return;
    rpc.call("menu_threads", null).then(
      (result) => { setRows(result.threads); setFailed(false); },
      () => setFailed(true),
    );
  }, [rpc, enabled]);
  const threads = useMemo<readonly QuickThread[]>(() => {
    if (!enabled) return live as readonly QuickThread[];
    if (rows === null) return [];
    const fresh = new Map(live.map((thread) => [thread.id, thread as QuickThread]));
    const known = new Set(rows.map((row) => row.id));
    return [
      ...rows.map((row) => fresh.get(row.id) ?? {
        ...row, host: row.hostId ? { id: row.hostId, name: hostNames.get(row.hostId) ?? row.hostId } : null,
      }),
      ...[...fresh.values()].filter((thread) => !known.has(thread.id)),
    ];
  }, [enabled, live, rows, hostNames]);
  return { threads, open, loading: enabled && rows === null && !failed, failed: enabled && rows === null && failed };
}
