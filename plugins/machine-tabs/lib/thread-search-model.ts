/** The search behind the sidebar field: one request to bb, over titles and messages of every thread. */
export type FoundThread = {
  id: string; projectId: string; title: string | null; titleFallback: string | null;
  environmentHostId: string | null; archivedAt: number | null;
};
type Range = { start: number; end: number };
type Match = { sourceKind: string; text: string; highlightRanges?: readonly Range[] };
type Group = { total: number; results: readonly { thread: FoundThread; matches?: readonly Match[] }[] };
export type SearchAnswer = { active: Group; archived: Group };
export type SearchOptions = { archive: boolean; messages: boolean };
/** `snippet` is the matching message text when the title does not answer the search. */
export type Found = { thread: FoundThread; snippet: string | null; ranges?: readonly Range[] };

const byTitle = (match: Match) => match.sourceKind === "title" || match.sourceKind === "title_fallback";

/** What the options let through of an answer: archived threads and message matches only when asked for. */
export function foundThreads(answer: SearchAnswer, options: SearchOptions): { rows: Found[]; more: boolean } {
  const groups = options.archive ? [answer.active, answer.archived] : [answer.active];
  const rows = new Map<string, Found>();
  for (const group of groups) {
    for (const { thread, matches = [] } of group.results) {
      const title = matches.some(byTitle);
      if (!title && !options.messages && matches.length > 0) continue;
      if (!rows.has(thread.id)) rows.set(thread.id, title || !matches[0] ? { thread, snippet: null } : { thread, snippet: matches[0].text, ranges: matches[0].highlightRanges });
    }
  }
  return { rows: [...rows.values()], more: groups.some((group) => group.total > group.results.length) };
}

/** Characters kept before the first match, so that it stays visible in a one-line row. */
const LEAD = 18;

/** A message text cut to start near its match, split into plain and matching parts. */
export function snippetParts(text: string, ranges: readonly Range[] = []): { text: string; hit: boolean }[] {
  const hits = ranges.filter(({ start, end }) => start >= 0 && end > start && end <= text.length).sort((a, b) => a.start - b.start);
  if (!hits.length) return [{ text, hit: false }];
  let from = 0;
  if (hits[0]!.start > LEAD) {
    const cut = hits[0]!.start - LEAD;
    const space = text.indexOf(" ", cut);
    from = space >= 0 && space < hits[0]!.start ? space + 1 : cut;
  }
  const parts = from > 0 ? [{ text: "…", hit: false }] : [];
  let at = from;
  for (const { start, end } of hits) {
    if (start < at) continue;
    if (start > at) parts.push({ text: text.slice(at, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    at = end;
  }
  if (at < text.length) parts.push({ text: text.slice(at), hit: false });
  return parts;
}

const ENDING = /(?:иями|ями|ами|иях|иям|ией|ого|его|ому|ему|ыми|ими|ия|ию|ии|ие|ая|яя|ое|ее|ые|ый|ий|ой|ей|ую|юю|ом|ем|ам|ям|ах|ях|ов|ев|[ыиаяоеуюь])$/;

/** Russian words without their endings: bb matches beginnings of words, so «пагинац» also finds «пагинацию». */
export function withoutEndings(query: string): string {
  return query.replace(/[а-яё]{5,}/gi, (word) => {
    const stem = word.toLowerCase().replace(ENDING, "");
    return stem.length >= 4 ? stem : word;
  });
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

/** Fewer threads than this, and the search also asks for the words without their endings. */
const FEW = 10;

function merge(first: Group, second: Group): Group {
  const seen = new Set(first.results.map(({ thread }) => thread.id));
  const results = [...first.results, ...second.results.filter(({ thread }) => !seen.has(thread.id))];
  return { results, total: Math.max(first.total, second.total, results.length) };
}

/** The query as typed, with other word endings when it finds little; when nothing answers, the other keyboard layout. */
export async function searchThreads(
  ask: (query: string) => Promise<SearchAnswer>, query: string, variants: readonly string[],
): Promise<SearchAnswer> {
  const typed = query.trim();
  const answer = await ask(typed);
  const count = answer.active.results.length + answer.archived.results.length;
  const stems = withoutEndings(typed);
  if (count < FEW && stems !== typed && searchable(stems)) {
    // The exact answer is already there: a failed second request must not lose it.
    const wider = await ask(stems).catch(() => null);
    if (wider) {
      const both = { active: merge(answer.active, wider.active), archived: merge(answer.archived, wider.archived) };
      if (both.active.results.length + both.archived.results.length > 0) return both;
    }
  }
  if (count > 0) return answer;
  for (const other of variants) {
    if (other === typed.toLowerCase() || !searchable(other)) continue;
    const second = await ask(other);
    if (second.active.results.length > 0 || second.archived.results.length > 0) return second;
  }
  return answer;
}
