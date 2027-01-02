import { projectRolesFirst } from "./project-roles";
import { createContext, createElement, useContext, useEffect, useLayoutEffect, useMemo, useId, useRef, useState } from "react";
import type { ComponentType } from "react";
import { GroupPagesContext } from "./paged-list";
import { PAGE_SIZE } from "./paged-threads";
import { ArchiveContext, ArchivedRows, useProjectArchive } from "./project-archive";
import { archiveProject } from "./project-archive-model";

export const ProjectRoleRanks = createContext<Record<string, number>>({});
/** Set inside a paged list: lists nested in its rows (a worktree's threads) have all they show. */
const InsidePage = createContext(false);
/** How often a list may ask on its own for one page: several threads can share one row. */
const AUTO_TRIES = 3;
const ProjectPage = createContext<{ firstKey: string; size: number } | null>(null);

function ProjectItems({ Component, nativeProps }: { Component: ComponentType<any>; nativeProps: Props }) {
  const ranks = useContext(ProjectRoleRanks);
  const ordered = useMemo(() => projectRolesFirst(nativeProps.items, ranks), [nativeProps.items, ranks]);
  const thread = ordered.items[0]?.node?.thread;
  const page = thread ? { firstKey: "thread:" + thread.id, size: ordered.firstPage } : null;
  return <ProjectPage.Provider value={page}>{createElement(Component, { ...nativeProps, items: ordered.items })}</ProjectPage.Provider>;
}

type Props = Record<string, any>;
type JsxFactory = (type: any, props: any, key?: any) => any;

/** Page the native render input, before its windowing/navigation is calculated.
 * Never hide mounted rows: that leaves invisible keyboard and drag targets.
 */
function PagedList({ Component, nativeProps, pinned }: {
  Component: ComponentType<any>;
  nativeProps: Props;
  pinned: boolean;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  const id = useId();
  const items = pinned ? nativeProps.rootItems : nativeProps.itemKeys;
  const count = items.length;
  const project = useContext(ProjectPage);
  const firstPage = project && items[0] === project.firstKey ? project.size : PAGE_SIZE;
  const wanted = firstPage + limit - PAGE_SIZE;
  const visible = Math.min(wanted, count);
  // Rows of this group that bb has and the browser does not, when the list loads in pages.
  const pages = useContext(GroupPagesContext);
  const root = useRef<HTMLDivElement>(null);
  const [group, setGroup] = useState<string | null>(null);
  const nested = useContext(InsidePage);
  // A list of sections ("Last 5" sits in one) has no threads of its own: the list inside pages them.
  const sections = !pinned && typeof items[0] === "string" && items[0].startsWith("section:");
  const groupOf = nested || sections ? undefined : pages?.groupOf;
  useLayoutEffect(() => {
    if (pinned || !groupOf) return;
    setGroup(groupOf(root.current?.closest("[data-sidebar-visibility-group]")?.getAttribute("data-sidebar-visibility-group") ?? null));
  }, [pinned, groupOf]);
  // The project whose archive goes on after the live rows.
  const archiveOf = useContext(ArchiveContext);
  const [archiveId, setArchiveId] = useState<string | null>(null);
  const personalId = archiveOf?.personalId ?? null;
  const offersArchive = archiveOf !== null && !pinned && !nested && !sections;
  useLayoutEffect(() => {
    setArchiveId(!offersArchive ? null : archiveProject(
      root.current?.closest("[data-sidebar-visibility-group]")?.getAttribute("data-sidebar-visibility-group") ?? null, personalId));
  }, [offersArchive, personalId]);
  const archive = useProjectArchive(archiveId);
  const paged = pages !== null && !nested && !sections && group !== null ? { ...pages, group } : null;
  const missing = paged ? paged.missing(paged.group) : 0;
  const loading = paged !== null && paged.loading(paged.group);
  const failed = paged !== null && paged.failed(paged.group);
  const total = count + (missing ?? 0);
  const short = wanted > count && (missing ?? 0) > 0;
  const askMore = short && !loading && !failed && paged !== null && paged.visible(paged.group);
  const more = useRef<() => void>(() => undefined);
  more.current = () => { if (paged) paged.more(paged.group); };
  const tries = useRef({ wanted: 0, left: 0 });
  useEffect(() => {
    if (!askMore) return;
    if (tries.current.wanted !== wanted) tries.current = { wanted, left: AUTO_TRIES };
    if (tries.current.left-- > 0) more.current();
  }, [askMore, count, wanted]);
  const pagedProps = pinned
    ? {
        ...nativeProps,
        rootItems: items.slice(0, visible),
        // Pinned's ungrouped renderer uses rootNodes rather than rootItems.
        rootNodes: nativeProps.rootNodes?.slice(0, visible),
      }
    : { ...nativeProps, itemKeys: items.slice(0, visible),
        alwaysMountedKeys: nativeProps.alwaysMountedKeys
          ? new Set([...nativeProps.alwaysMountedKeys].filter((key) => items.slice(0, visible).includes(key)))
          : undefined };
  return (
    <div data-machine-tabs-page="" ref={root}>
      <div id={id}><InsidePage.Provider value={nested || !sections}>{createElement(Component, pagedProps)}</InsidePage.Provider></div>
      {archive.open ? <ArchivedRows rows={archive.rows} /> : null}
      {total > firstPage || archiveId !== null ? (
        <div className="machine-tabs-pager">
          {short && loading ? <span role="status">Загружаю…</span> : short && failed ? (
            <button type="button" onClick={() => more.current()}>Не загрузилось. Повторить</button>
          ) : visible < total ? (
            <button type="button" aria-controls={id}
              onClick={() => setLimit(limit + PAGE_SIZE)}>
              <span aria-hidden="true">↓</span> Показать ещё
            </button>
          ) : archiveId === null ? null : archive.status === "loading" ? <span role="status">Загружаю архив…</span>
            : archive.status === "failed" ? <button type="button" onClick={archive.more}>Архив не загрузился. Повторить</button>
            : archive.rest ? (
              <button type="button" onClick={archive.more}>
                <span aria-hidden="true">↓</span> {archive.open ? "Ещё из архива" : "Показать архив"}
              </button>
            ) : <span>{archive.rows.length > 0 ? "Архив показан весь" : "Архив пуст"}</span>}
          {visible > firstPage || archive.open ? (
            <button type="button" aria-controls={id}
              onClick={() => { setLimit(PAGE_SIZE); archive.close(); }}>
              <span aria-hidden="true">↑</span> Свернуть
            </button>
          ) : null}
          {total > firstPage ? <span className="machine-tabs-page-count" aria-live="polite">
            {missing === null ? visible : `${visible} / ${total}`}
          </span> : null}
        </div>
      ) : null}
    </div>
  );
}

/** The native bundle captures this runtime only during its queued import.
 * Match semantic props, never minified function names. All other JSX is intact.
 */
export function withGroupPaging(runtime: Record<string, any>) {
  const base = "default" in runtime ? runtime.default : runtime;
  const wrap = (factory: JsxFactory): JsxFactory => (type, props, key) => {
    const list = props && typeof type !== "string" &&
      typeof props.onToggleThreadCollapsed === "function" &&
      props.collapsedThreadIds instanceof Set;
    // 0.2.20: roles-first in project groups is off — reordering bb's items
    // hid threads in many project groups (0.2.19). Kept for a safe redo.
    const pinned = list && Array.isArray(props.rootItems) &&
      Array.isArray(props.rootNodes) && "onReorderPinnedRoot" in props;
    const normal = props && typeof type !== "string" &&
      Array.isArray(props.itemKeys) && typeof props.renderItem === "function" &&
      typeof props.getNavigationEntries === "function" &&
      typeof props.estimateRows === "function";
    return pinned || normal
      ? factory(PagedList, { Component: type, nativeProps: props, pinned }, key)
      : factory(type, props, key);
  };
  const wrapped = { ...base, jsx: wrap(base.jsx), jsxs: wrap(base.jsxs) };
  return "default" in runtime ? { ...runtime, ...wrapped, default: wrapped } : wrapped;
}

export const GROUP_PAGING_CSS = `
.machine-tabs-pager {
  display: flex; align-items: center; gap: 12px;
  height: 14px; padding: 0 12px 0 20px;
  font-size: 9.5px; line-height: 14px; color: var(--muted-foreground);
  opacity: 0; transition: opacity 120ms ease;
}
[data-machine-tabs-page]:hover > .machine-tabs-pager,
[data-machine-tabs-page]:focus-within > .machine-tabs-pager,
[data-sidebar-sticky-group]:hover > div > [data-machine-tabs-page] > .machine-tabs-pager {
  opacity: .65;
}
.machine-tabs-pager button {
  display: inline-flex; align-items: center; gap: 3px;
  border: 0; background: transparent; padding: 0 2px;
  cursor: pointer; white-space: nowrap; border-radius: 3px; color: inherit;
}
.machine-tabs-pager button:hover { text-decoration: underline; text-underline-offset: 3px; }
.machine-tabs-pager:focus-within, .machine-tabs-pager:hover { opacity: 1; }
.machine-tabs-pager button:focus-visible { outline: 2px solid var(--sidebar-ring); outline-offset: 2px; }
.machine-tabs-page-count { margin-left: auto; flex-shrink:0; white-space:nowrap; font-size: 9px; font-variant-numeric: tabular-nums; opacity: .7; }
@media (hover: none) { .machine-tabs-pager { opacity: .7; min-height: 32px; gap:6px; padding-inline:8px; } }
@media (prefers-reduced-motion: reduce) { .machine-tabs-pager { transition: none; } }
`;
