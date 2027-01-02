import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { UrlLink, useSdk } from "@get-bb/plugin-sdk/app";
import { EMPTY_ARCHIVE, moreArchived, type ArchiveState, type ArchivedThread } from "./project-archive-model";
import { PAGE_SIZE } from "./paged-threads";

/** Whose archive the project groups offer; null while a search or a filter narrows the list. */
export const ArchiveContext = createContext<{ machineId: string | null; personalId: string | null } | null>(null);

/** A project's archive after its live threads: nothing is asked for before the first `more`. */
export function useProjectArchive(projectId: string | null) {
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
    const wanted = (status === "failed" ? Math.max(0, limit - PAGE_SIZE) : limit) + PAGE_SIZE;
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
    rows: state.rows.slice(0, limit), open: limit > 0, status, more, close,
    /** The archive may have rows that are not shown. */
    rest: !state.done || state.rows.length > limit,
  };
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
