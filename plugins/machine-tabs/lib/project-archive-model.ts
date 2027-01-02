/** Archived threads of one project, read from bb a page at a time and only when asked for. */
export type ArchivedThread = {
  id: string; projectId: string; title: string | null; titleFallback: string | null;
  environmentHostId: string | null; archivedAt: number | null; visibility?: string;
};
/** `offset` is where bb's list goes on; `done` when it has no more. */
export type ArchiveState = { rows: readonly ArchivedThread[]; offset: number; done: boolean };
export const EMPTY_ARCHIVE: ArchiveState = { rows: [], offset: 0, done: false };

/** Rows in one request: bb has no machine filter, so some of them may be left out. */
export const ARCHIVE_BATCH = 25;
/** Requests for one click, for a machine that has next to nothing in a big archive. */
const BATCHES_AT_ONCE = 8;

/** The state with at least `want` more rows, unless the archive ends first. */
export async function moreArchived(
  state: ArchiveState,
  read: (offset: number, limit: number) => Promise<readonly ArchivedThread[]>,
  machineId: string | null,
  want: number,
): Promise<ArchiveState> {
  const rows = [...state.rows];
  // A thread archived meanwhile moves the rest down: the same row may come twice.
  const seen = new Set(rows.map((row) => row.id));
  const goal = rows.length + want;
  let { offset, done } = state;
  for (let batch = 0; batch < BATCHES_AT_ONCE && !done && rows.length < goal; batch += 1) {
    const found = await read(offset, ARCHIVE_BATCH);
    offset += found.length;
    done = found.length < ARCHIVE_BATCH;
    for (const row of found) {
      if (seen.has(row.id) || row.archivedAt === null || row.visibility === "hidden") continue;
      if (machineId !== null && row.environmentHostId !== machineId) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  return { rows, offset, done };
}

/** The project a `data-sidebar-visibility-group` value stands for; null for any other group. */
export function archiveProject(group: string | null, personalId: string | null): string | null {
  if (group === null) return null;
  if (group.startsWith("project:")) return group.slice("project:".length) || null;
  return group === "threads" ? personalId : null;
}
