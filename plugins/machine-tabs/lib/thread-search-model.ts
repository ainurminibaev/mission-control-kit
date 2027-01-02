/** The search behind the sidebar field: one request to bb, over titles and messages of every thread. */
export type FoundThread = {
  id: string; projectId: string; title: string | null; titleFallback: string | null;
  environmentHostId: string | null; archivedAt: number | null;
};
type Match = { sourceKind: string; text: string };
type Group = { total: number; results: readonly { thread: FoundThread; matches?: readonly Match[] }[] };
export type SearchAnswer = { active: Group; archived: Group };
export type SearchOptions = { archive: boolean; messages: boolean };
/** `snippet` is the matching message text when the title does not answer the search. */
export type Found = { thread: FoundThread; snippet: string | null };

const byTitle = (match: Match) => match.sourceKind === "title" || match.sourceKind === "title_fallback";

/** What the options let through of an answer: archived threads and message matches only when asked for. */
export function foundThreads(answer: SearchAnswer, options: SearchOptions): { rows: Found[]; more: boolean } {
  const groups = options.archive ? [answer.active, answer.archived] : [answer.active];
  const rows = new Map<string, Found>();
  for (const group of groups) {
    for (const { thread, matches = [] } of group.results) {
      const title = matches.some(byTitle);
      if (!title && !options.messages && matches.length > 0) continue;
      if (!rows.has(thread.id)) rows.set(thread.id, { thread, snippet: title ? null : matches[0]?.text ?? null });
    }
  }
  return { rows: [...rows.values()], more: groups.some((group) => group.total > group.results.length) };
}

/** bb answers from two characters on. */
export function searchable(query: string): boolean {
  return query.replace(/\s/g, "").length >= 2;
}

/**
 * Runs searches one after another: a new one aborts the one before it, and an
 * answer that still comes late is dropped.
 */
export function latestOnly() {
  let current: AbortController | null = null;
  return {
    cancel() { current?.abort(); current = null; },
    async run<T>(work: (signal: AbortSignal) => Promise<T>, done: (result: { ok: true; value: T } | { ok: false }) => void): Promise<void> {
      current?.abort();
      const mine = current = new AbortController();
      let result: { ok: true; value: T } | { ok: false };
      try { result = { ok: true, value: await work(mine.signal) }; } catch { result = { ok: false }; }
      if (current === mine && !mine.signal.aborted) done(result);
    },
  };
}

/** The query as typed; when nothing at all answers it, the same keys in the other keyboard layout. */
export async function searchThreads(
  ask: (query: string) => Promise<SearchAnswer>, query: string, variants: readonly string[],
): Promise<SearchAnswer> {
  const typed = query.trim();
  const answer = await ask(typed);
  if (answer.active.results.length > 0 || answer.archived.results.length > 0) return answer;
  for (const other of variants) {
    if (other === typed.toLowerCase() || !searchable(other)) continue;
    const second = await ask(other);
    if (second.active.results.length > 0 || second.archived.results.length > 0) return second;
  }
  return answer;
}
