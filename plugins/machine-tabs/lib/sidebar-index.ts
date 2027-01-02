/**
 * The sidebar index: which threads a view of the list has, in what order and
 * how many, without the threads themselves. bb pages the sidebar by overall
 * recency, so its first page alone cannot say how many threads a project has
 * or which five of a quiet project are the latest. The plugin's server builds
 * the index from bb's thread list; the browser then loads only the rows it
 * shows (see paged-threads.ts). Pure functions, shared by server, app and tests.
 */
import type { QuickThread } from "./project-quick-model";
import { matchesFilters, topicForTitle, withAncestors } from "./thread-topics.ts";
import { textMatches } from "./text-match.ts";

/** One live thread as the server keeps it: enough for the index and for the project menu. */
export type IndexRow = QuickThread & {
  parentThreadId: string | null;
  hostId: string | null;
  isPinned: boolean;
  updatedAt: number;
  createdAt: number;
  attentionAt: number;
};

export type IndexView = {
  machineId: string | null;
  /** Topic id, or "all". */
  topic: string;
  /** Project id, or "all". */
  project: string;
  /** What is typed in the search field, with its keyboard-layout variants; null without a search. */
  needles: string[] | null;
  /** Day groups ("today", "12 nov") whose name answers the search, by the browser's clock. */
  days: { todayStart: number; field: "updatedAt" | "createdAt"; buckets: number[] } | null;
};

/** A top-level row of a project group and the threads nested under it. */
export type IndexTree = {
  /** Sort key, greater first: running threads above the rest, as bb sorts them. */
  at: number;
  /** The thread itself, then its descendants. */
  ids: string[];
  /** False for a subthread whose parent is in another project: it heads a row only in its own project. */
  top: boolean;
  pinned: boolean;
};

export type IndexProject = { id: string; count: number; latest: number; trees: IndexTree[] };

export type SidebarIndex = {
  /** Live threads on every machine, and per machine: the numbers on the tabs. */
  live: number;
  hosts: Record<string, number>;
  /** Live threads of the machine tab before search and filters, and after them. */
  tabTotal: number;
  shown: number;
  projects: IndexProject[];
  /** The project of each nested thread that is not in its tree's project. */
  foreign: Record<string, string>;
  facets: { topics: Record<string, number>; perProject: Record<string, number>; forTopics: number; forProjects: number };
};

type Raw = Record<string, any>;
const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

const RUNTIME_BUSY = new Set(["active", "provisioning", "starting", "stopping"]);

/** The mark bb 0.52 draws for a thread, from the server's fields (no drafts: those live in the browser). */
function indicatorOf(raw: Raw, isUnread: boolean): string {
  const activity: Raw = raw.activity ?? {};
  const unread = raw.parentThreadId == null && isUnread && (raw.status === "error" || raw.status === "idle");
  if (unread && raw.status === "error") return "unread-error";
  if (raw.hasPendingInteraction) return "waiting-for-input";
  if (num(activity.activePlanModeCount) > 0) return "plan-mode";
  if (RUNTIME_BUSY.has(raw.runtime?.displayStatus)) return "runtime";
  if (num(activity.activeWorkflowCount) > 0) return "workflow";
  if (raw.queuedWork === "failed") return "queued-failed";
  if (unread) return "unread-success";
  if (num(activity.activeBackgroundAgentCount) > 0) return "background-agent";
  if (num(activity.activeBackgroundCommandCount) > 0) return "background-command";
  if (raw.queuedWork === "waiting") return "queued-waiting";
  return "none";
}

/** A thread of bb's list as an index row; null for anything the sidebar does not list. */
export function indexRow(raw: unknown): IndexRow | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Raw;
  const id = text(t.id), projectId = text(t.projectId);
  if (!id || !projectId || t.archivedAt != null || t.deletedAt != null || t.visibility === "hidden") return null;
  const attentionAt = num(t.latestAttentionAt) || num(t.updatedAt);
  const isUnread = t.latestAttentionAt !== undefined && num(t.lastReadAt) < attentionAt;
  return {
    id, projectId,
    parentThreadId: text(t.parentThreadId),
    displayTitle: text(t.title) ?? text(t.titleFallback) ?? "Untitled",
    hostId: text(t.environmentHostId),
    isPinned: t.pinnedAt != null,
    status: text(t.status) ?? undefined,
    runtimeStatus: text(t.runtime?.displayStatus) ?? undefined,
    indicator: indicatorOf(t, isUnread),
    hasPendingInteraction: t.hasPendingInteraction === true,
    isUnread,
    updatedAt: num(t.updatedAt), createdAt: num(t.createdAt), attentionAt,
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Running threads sort above the rest, the latest created first. Far above any real time. */
const RUNNING = 1e15;

function sortKey(row: IndexRow): number {
  return row.status === "active" ? RUNNING + row.createdAt : row.attentionAt;
}

function inDays(row: IndexRow, days: NonNullable<IndexView["days"]>): boolean {
  const at = row[days.field] || row.updatedAt;
  return days.buckets.includes(Math.min(Math.max(0, Math.ceil((days.todayStart - at) / DAY_MS)), 7));
}

export function buildSidebarIndex(
  rows: readonly IndexRow[],
  view: IndexView,
  names: { projects: ReadonlyMap<string, string>; hosts: ReadonlyMap<string, string> },
): SidebarIndex {
  const hosts: Record<string, number> = {};
  for (const row of rows) if (row.hostId) hosts[row.hostId] = (hosts[row.hostId] ?? 0) + 1;

  const onTab = view.machineId === null ? rows : rows.filter((row) => row.hostId === view.machineId);
  const facets: SidebarIndex["facets"] = { topics: {}, perProject: {}, forTopics: 0, forProjects: 0 };
  for (const row of onTab) {
    const topic = topicForTitle(row.displayTitle).id;
    if (view.project === "all" || view.project === row.projectId) {
      facets.forTopics += 1;
      facets.topics[topic] = (facets.topics[topic] ?? 0) + 1;
    }
    if (view.topic === "all" || view.topic === topic) {
      facets.forProjects += 1;
      facets.perProject[row.projectId] = (facets.perProject[row.projectId] ?? 0) + 1;
    }
  }

  const { needles, days } = view;
  let shown = onTab;
  if (needles !== null || view.topic !== "all" || view.project !== "all") {
    const matched = new Set<string>();
    for (const row of rows) {
      if (!matchesFilters(row.displayTitle, row.projectId, view.topic, view.project)) continue;
      if (needles === null || textMatches(row.displayTitle, needles) ||
        textMatches(names.projects.get(row.projectId) ?? "", needles) ||
        (row.hostId !== null && textMatches(names.hosts.get(row.hostId) ?? "", needles)) ||
        (days !== null && inDays(row, days))) matched.add(row.id);
    }
    const kept = withAncestors(rows, matched);
    shown = onTab.filter((row) => kept.has(row.id));
  }

  const byId = new Map(shown.map((row) => [row.id, row]));
  const children = new Map<string, IndexRow[]>();
  for (const row of shown) {
    if (!row.parentThreadId || row.parentThreadId === row.id || !byId.has(row.parentThreadId)) continue;
    const list = children.get(row.parentThreadId);
    if (list) list.push(row);
    else children.set(row.parentThreadId, [row]);
  }
  const projects = new Map<string, IndexProject>();
  const foreign: Record<string, string> = {};
  for (const row of shown) {
    let project = projects.get(row.projectId);
    if (!project) projects.set(row.projectId, project = { id: row.projectId, count: 0, latest: 0, trees: [] });
    project.count += 1;
    project.latest = Math.max(project.latest, row.updatedAt || row.createdAt);
    const parent = row.parentThreadId && row.parentThreadId !== row.id ? byId.get(row.parentThreadId) : undefined;
    if (parent && parent.projectId === row.projectId && !row.isPinned) continue;
    const ids = [row.id];
    const seen = new Set(ids);
    for (let at = 0; at < ids.length; at += 1) {
      for (const kid of children.get(ids[at]!) ?? []) {
        if (seen.has(kid.id)) continue;
        seen.add(kid.id);
        ids.push(kid.id);
        if (kid.projectId !== row.projectId) foreign[kid.id] = kid.projectId;
      }
    }
    project.trees.push({ at: sortKey(row), ids, top: parent === undefined, pinned: row.isPinned });
  }
  for (const project of projects.values()) project.trees.sort((a, b) => b.at - a.at);
  return {
    live: rows.length, hosts, tabTotal: onTab.length, shown: shown.length,
    projects: [...projects.values()].sort((a, b) => b.latest - a.latest), foreign, facets,
  };
}
