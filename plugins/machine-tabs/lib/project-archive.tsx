import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { UrlLink, useSdk } from "@get-bb/plugin-sdk/app";
import { EMPTY_ARCHIVE, archiveProject, moreArchived, type ArchiveState, type ArchivedThread } from "./project-archive-model";
import { PAGE_SIZE } from "./paged-threads";

/** Whose archive the project groups offer; null while a search or a filter narrows the list. */
export const ArchiveContext = createContext<{
  machineId: string | null; personalId: string | null;
  /** The latest archived threads of projects that have no live ones. */
  tops: ReadonlyMap<string, readonly ArchivedThread[]>;
} | null>(null);
const NO_ROWS: readonly ArchivedThread[] = [];

/** A project's archive after its live threads: nothing is asked for before the first `more`. */
/** `seed`: rows that are there already, shown while the archive is closed. */
export function useProjectArchive(projectId: string | null, seed: readonly ArchivedThread[] = NO_ROWS) {
  const sdk = useSdk();
  const machineId = useContext(ArchiveContext)?.machineId ?? null;
  const [state, setState] = useState<ArchiveState>(EMPTY_ARCHIVE);
  const [limit, setLimit] = useState(0);
  const [status, setStatus] = useState<"idle" | "loading" | "failed">("idle");
  const turn = useRef(0);
  const close = useCallback(() => {
    turn.current += 1;
    setState(EMPTY_ARCHIVE);
    setLimit(0);
    setStatus("idle");
  }, []);
  useEffect(() => close, [close, projectId, machineId]);
  const more = () => {
    if (projectId === null || status === "loading") return;
    const wanted = (status === "failed" ? Math.max(0, limit - PAGE_SIZE) : limit || seed.length) + PAGE_SIZE;
    setLimit(wanted);
    if (state.done || state.rows.length >= wanted) { setStatus("idle"); return; }
    const mine = ++turn.current;
    setStatus("loading");
    moreArchived(state, (offset, count) => sdk.threads.list({
      archived: true, projectId, hasParent: false, limit: count, offset,
    }) as Promise<readonly ArchivedThread[]>, machineId, wanted - state.rows.length).then(
      (next) => { if (mine === turn.current) { setState(next); setStatus("idle"); } },
      () => { if (mine === turn.current) setStatus("failed"); },
    );
  };
  return {
    rows: state.rows.length > 0 ? state.rows.slice(0, limit) : seed, open: limit > 0, status, more, close,
    /** The archive may have rows that are not shown. */
    rest: !state.done || state.rows.length > limit,
  };
}

/** Latest archived threads of the given projects: one request, asked again only when the set changes. */
export function useArchiveTops(projectIds: readonly string[], read: (ids: string[]) => Promise<Record<string, ArchivedThread[]>>) {
  const [tops, setTops] = useState<ReadonlyMap<string, readonly ArchivedThread[]>>(new Map());
  const key = [...projectIds].sort().join(",");
  useEffect(() => {
    if (key === "") { setTops((old) => (old.size === 0 ? old : new Map())); return; }
    let current = true;
    // bb may still be sending the list: ask when the set has settled.
    const timer = window.setTimeout(() => {
      read(key.split(",")).then((found) => {
        if (current) setTops(new Map(Object.entries(found).filter(([, rows]) => rows.length > 0)));
      }, () => undefined); // without an answer the project stays an empty one
    }, 1_000);
    return () => { current = false; window.clearTimeout(timer); };
  }, [key, read]);
  return tops;
}

/** In place of bb's "No threads" in a project group: what the project has in its archive. */
export function EmptyProject({ render }: { render: () => ReactNode }) {
  const context = useContext(ArchiveContext);
  const root = useRef<HTMLDivElement>(null);
  const [projectId, setProjectId] = useState<string | null>(null);
  useLayoutEffect(() => {
    setProjectId(archiveProject(
      root.current?.closest("[data-sidebar-visibility-group]")?.getAttribute("data-sidebar-visibility-group") ?? null, null));
  }, []);
  const seed = (projectId !== null && context?.tops.get(projectId)) || NO_ROWS;
  const archive = useProjectArchive(seed.length > 0 ? projectId : null, seed);
  return <div ref={root} data-machine-tabs-empty={seed.length > 0 ? "archive" : ""} data-machine-tabs-page="" className="min-w-0 flex-1">
    {seed.length === 0 ? render() : <>
      <ArchivedRows rows={archive.rows} />
      {seed.length < PAGE_SIZE && !archive.open ? null : <div className="machine-tabs-pager">
        <ArchiveButton archive={archive} more="Показать ещё" />
        {archive.open ? <button type="button" onClick={archive.close}><span aria-hidden="true">↑</span> Свернуть</button> : null}
      </div>}
    </>}
  </div>;
}

/** The pager's part about the archive. */
export function ArchiveButton({ archive, more }: { archive: ReturnType<typeof useProjectArchive>; more: string }) {
  if (archive.status === "loading") return <span role="status">Загружаю архив…</span>;
  if (archive.status === "failed") return <button type="button" onClick={archive.more}>Архив не загрузился. Повторить</button>;
  if (archive.rest) return <button type="button" onClick={archive.more}><span aria-hidden="true">↓</span> {more}</button>;
  return <span>{archive.rows.length > 0 ? "Архив показан весь" : "Архив пуст"}</span>;
}

export function ArchivedRows({ rows }: { rows: readonly ArchivedThread[] }) {
  return <div data-machine-tabs-archive="">
    {rows.map((thread) => <UrlLink key={thread.id} href={`/projects/${thread.projectId}/threads/${thread.id}`}
      className="flex items-center gap-2 rounded-md py-1 pl-5 pr-3 text-xs text-muted-foreground hover:bg-state-hover hover:text-sidebar-foreground">
      <span className="min-w-0 flex-1 truncate">{thread.title ?? thread.titleFallback ?? "Untitled"}</span>
      <span className="shrink-0 text-[9px]">Архив</span>
    </UrlLink>)}
  </div>;
}
