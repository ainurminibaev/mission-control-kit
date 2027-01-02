import { useEffect, useMemo, useRef, useState } from "react";
import { UrlLink, useSdk, experimental_Icon as Icon } from "@get-bb/plugin-sdk/app";

import { matchesFilters } from "./thread-topics";
import { foundThreads, latestOnly, searchThreads, searchable, snippetParts, type SearchAnswer, type SearchOptions } from "./thread-search-model";

export type { SearchOptions };

export function SearchSettings({ options, onChange }: {
  options: SearchOptions; onChange: (options: SearchOptions) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
        root.current?.querySelector("button")?.focus();
      }
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", key);
    };
  }, [open]);
  return <div ref={root} className="absolute right-3 top-1">
    <button type="button" aria-label="Настройки поиска" aria-expanded={open}
      onClick={() => setOpen(!open)}
      className="machine-tabs-search-settings flex size-5 items-center justify-center rounded text-muted-foreground hover:text-sidebar-foreground focus-visible:outline focus-visible:outline-2"
      data-open={open ? "" : undefined}>
      <Icon name="SlidersHorizontal" className="size-3.5" />
    </button>
    {open ? <div role="group" aria-label="Настройки поиска"
      className="absolute right-0 top-7 z-[110] w-52 rounded-lg border border-border bg-popover p-2 text-xs text-popover-foreground shadow-lg">
      <label className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 hover:bg-state-hover">
        <input type="checkbox" checked={options.messages}
          onChange={(event) => onChange({ ...options, messages: event.target.checked })} />По тексту сообщений
      </label>
      <p className="px-2 pt-1 text-[10px] text-muted-foreground">Архив ищется всегда. Поиск учитывает выбранные машину, тему и проект.</p>
    </div> : null}
  </div>;
}

/** What bb's own search finds beyond the rows of the list: message texts, and the archive when asked for. */
export function SearchExtras({ query, needles, options, machineId, topicFilter, projectFilter, localIds }: {
  query: string; needles: readonly string[]; options: SearchOptions;
  topicFilter: string; projectFilter: string; machineId: string | null; localIds: ReadonlySet<string>;
}) {
  const sdk = useSdk();
  const text = query.trim();
  const wanted = (options.archive || options.messages) && searchable(text);
  const [result, setResult] = useState<{ text: string; answer: SearchAnswer | null } | null>(null);
  const [limit, setLimit] = useState(5);
  const [attempt, setAttempt] = useState(0);
  const queue = useRef(latestOnly());
  const variants = useRef(needles);
  variants.current = needles;
  useEffect(() => { setLimit(5); }, [text, options, machineId, topicFilter, projectFilter]);
  // One answer holds titles, messages and the archive, so the options only filter it.
  useEffect(() => {
    if (!wanted) return;
    const searches = queue.current;
    setResult(null);
    const timer = window.setTimeout(() => {
      void searches.run(
        (signal) => searchThreads((q) => sdk.threads.search({ query: q, limitPerGroup: "50", signal }) as Promise<SearchAnswer>, text, variants.current),
        (done) => setResult({ text, answer: done.ok ? done.value : null }),
      );
    }, 250);
    return () => { window.clearTimeout(timer); searches.cancel(); };
  }, [sdk, text, wanted, attempt]);
  const current = result?.text === text ? result : null;
  const { rows, more } = useMemo(() => {
    if (!current?.answer) return { rows: [], more: false };
    const found = foundThreads(current.answer, options);
    return { more: found.more, rows: found.rows.filter(({ thread }) =>
      (machineId === null || thread.environmentHostId === machineId) &&
      matchesFilters(thread.title ?? thread.titleFallback ?? "", thread.projectId, topicFilter, projectFilter) &&
      !localIds.has(thread.id)) };
  }, [current, options, machineId, topicFilter, projectFilter, localIds]);
  if (!wanted) return null;
  const loading = current === null;
  const failed = current !== null && current.answer === null;
  return <section data-machine-tabs-page="" data-machine-tabs-found="" className="mx-2 mb-2 rounded-md border border-border/50 px-2 py-1 text-xs">
    <div className="flex items-center gap-2 py-1 text-[10px] text-muted-foreground" role="status">
      {loading ? 'Ищем дальше…' : failed ? <>Не удалось завершить поиск.
        <button type="button" className="underline" onClick={() => setAttempt(attempt + 1)}>Повторить</button></>
        : rows.length ? (options.messages ? 'Ещё найдено, в том числе в сообщениях' : 'Ещё найдено') : 'Других совпадений нет'}
    </div>
    {rows.slice(0, limit).map(({ thread, snippet, ranges }) => <UrlLink key={thread.id}
      href={`/projects/${thread.projectId}/threads/${thread.id}`}
      className="block rounded px-1 py-1.5 text-sidebar-foreground hover:bg-state-hover">
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate">{thread.title ?? thread.titleFallback ?? 'Untitled'}</span>
        {thread.archivedAt !== null ? <span className="text-[9px] text-muted-foreground">Архив</span> : null}
      </span>
      {snippet ? <span className="block truncate text-[10px] text-muted-foreground" title={snippet}>{snippetParts(snippet, ranges).map((part, i) =>
        part.hit ? <mark key={i} className="bg-transparent font-semibold text-sidebar-foreground">{part.text}</mark> : part.text)}</span> : null}
    </UrlLink>)}
    {rows.length > 5 ? <div className="machine-tabs-pager">
      {limit < rows.length ? <button type="button" onClick={() => setLimit(limit + 5)}>↓ Показать ещё</button> : null}
      {limit > 5 ? <button type="button" onClick={() => setLimit(5)}>↑ Свернуть</button> : null}
    </div> : null}
    {more ? <p className="py-1 text-[10px] text-muted-foreground">Найдено больше. Уточните запрос — BB возвращает первые 50 тредов каждой категории.</p> : null}
  </section>;
}
