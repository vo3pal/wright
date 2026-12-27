import type { ProjectMeta, ThreadMeta, ThreadSearchMatch } from "@/protocol/messages";
import { orderedThreads, projectName, sidebarGroups, type SidebarGroup } from "./sidebarModel";

/** Chats listed before anything is typed. */
export const RECENT_CHAT_LIMIT = 6;

// One page covers the entire 500px search panel. Keep a page on either side
// for scrolling and the two group headings, which take up less than two rows.
export const SEARCH_ROW_HEIGHT = 34;
export const SEARCH_SNIPPET_ROW_HEIGHT = 54;
export const SEARCH_PAGE_ROWS = 16;

export interface RowLayout {
  tops: number[];
  heights: number[];
  totalHeight: number;
}

/** Precompute row offsets for a section whose rows may be single-line or two-line snippets. */
export function computeRowLayout(heights: readonly number[]): RowLayout {
  const tops = new Array<number>(heights.length);
  let y = 0;
  for (let i = 0; i < heights.length; i += 1) {
    tops[i] = y;
    y += heights[i]!;
  }
  return { tops, heights: [...heights], totalHeight: y };
}

/** Visible row indices for a variable-height section, always keeping `active` mounted for ARIA. */
export function visibleRowIndices(
  layout: RowLayout,
  scrollTop: number,
  viewportHeight: number,
  active: number,
  overscan = 320,
): number[] {
  const count = layout.heights.length;
  if (count === 0) return [];
  const minY = Math.max(0, scrollTop - overscan);
  const maxY = scrollTop + viewportHeight + overscan;

  // Binary search for the first row whose bottom edge reaches minY.
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (layout.tops[mid]! + layout.heights[mid]! <= minY) lo = mid + 1;
    else hi = mid;
  }
  const first = lo;
  let end = first;
  while (end < count && layout.tops[end]! < maxY) end += 1;

  const indices: number[] = [];
  if (active >= 0 && active < first) indices.push(active);
  for (let i = first; i < end; i += 1) indices.push(i);
  if (active >= end && active < count) indices.push(active);
  return indices;
}

export function searchRowIndices(count: number, page: number, active: number): number[] {
  const first = Math.max(0, page - 1) * SEARCH_PAGE_ROWS;
  const end = Math.min(count, (page + 2) * SEARCH_PAGE_ROWS);
  const indices: number[] = [];
  // The combobox's aria-activedescendant must exist even after a scrollbar jump.
  if (active >= 0 && active < first) indices.push(active);
  for (let i = first; i < end; i++) indices.push(i);
  if (active >= end && active < count) indices.push(active);
  return indices;
}

/** Find sorted, non-overlapping `[start, end)` highlight spans for a query inside `text`. */
export function findHighlightRanges(text: string, query: string): Array<[number, number]> {
  const normalized = query.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized || !text) return [];
  const terms = [...new Set(normalized.split(" ").filter(Boolean))];
  if (terms.length === 0) return [];
  const lower = text.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const term of terms) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(term, from);
      if (idx < 0) break;
      spans.push([idx, idx + term.length]);
      from = idx + term.length;
    }
  }
  if (spans.length === 0) return [];
  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [spans[0]!];
  for (let i = 1; i < spans.length; i += 1) {
    const current = spans[i]!;
    const previous = merged[merged.length - 1]!;
    if (current[0] <= previous[1]) {
      if (current[1] > previous[1]) previous[1] = current[1];
    } else {
      merged.push(current);
    }
  }
  return merged;
}

export interface ChatSearchHit {
  thread: ThreadMeta;
  /** Present when a message inside this chat matched the query. */
  match?: ThreadSearchMatch;
}

export interface SearchResults {
  chats: ThreadMeta[];
  projects: SidebarGroup[];
}

export interface CombinedSearchResults {
  chats: ChatSearchHit[];
  projects: SidebarGroup[];
}

/**
 * What the quick switcher lists. With no query: the most recent open chats,
 * then every project as the sidebar groups them. With a query: every chat
 * (archived included) whose title or place matches, newest first, and the
 * projects whose name or member places match.
 */
export function searchResults(
  query: string,
  projects: ProjectMeta[],
  threads: ThreadMeta[],
  connectedProjectId: string | null,
): SearchResults {
  const active = threads.filter((thread) => !thread.archived);
  const groups = sidebarGroups(projects, active, connectedProjectId);
  const needle = query.trim().toLowerCase();
  if (!needle) return { chats: orderedThreads(active).slice(0, RECENT_CHAT_LIMIT), projects: groups };

  const terms = needle.split(/\s+/).filter(Boolean);
  const matchesAll = (haystack: string) => terms.every((term) => haystack.includes(term));
  const placeNames = new Map(projects.map((project) => [project.id, [projectName(project), project.experienceName, project.placeName].filter(Boolean).join(" ").toLowerCase()]));
  const rankTitle = (title: string) => {
    const lower = title.toLowerCase();
    if (lower.startsWith(needle)) return 0;
    if (lower.includes(needle)) return 1;
    if (matchesAll(lower)) return 2;
    return 3;
  };
  const chats = orderedThreads(
    threads.filter((thread) => {
      const title = (thread.title || "Untitled chat").toLowerCase();
      const place = placeNames.get(thread.projectId) ?? "";
      return matchesAll(`${title} ${place}`);
    }),
  ).sort((a, b) => rankTitle(a.title || "Untitled chat") - rankTitle(b.title || "Untitled chat"));
  const matchedProjects = groups
    .filter((group) => {
      const haystack = [group.name, ...group.members.flatMap((member) => [projectName(member), member.placeName])].join(" ").toLowerCase();
      return matchesAll(haystack);
    })
    .sort((a, b) => rankTitle(a.name) - rankTitle(b.name));
  return { chats, projects: matchedProjects };
}

/**
 * Combine immediate local title/project matches with asynchronous host-side
 * chat-content matches. Title matches keep top billing and are enriched with
 * their best message excerpt when one exists; content-only matches follow in
 * the host's relevance + recency order.
 */
export function mergeSearchResults(
  query: string,
  projects: ProjectMeta[],
  threads: ThreadMeta[],
  connectedProjectId: string | null,
  contentMatches: readonly ThreadSearchMatch[],
): CombinedSearchResults {
  const base = searchResults(query, projects, threads, connectedProjectId);
  if (!query.trim()) {
    return {
      chats: base.chats.map((thread) => ({ thread })),
      projects: base.projects,
    };
  }

  const matchByThread = new Map(contentMatches.map((match) => [match.threadId, match]));
  const threadById = new Map(threads.map((thread) => [thread.id, thread]));
  const seen = new Set<string>();
  const chats: ChatSearchHit[] = [];

  for (const thread of base.chats) {
    seen.add(thread.id);
    chats.push({ thread, match: matchByThread.get(thread.id) });
  }
  for (const match of contentMatches) {
    if (seen.has(match.threadId)) continue;
    const thread = threadById.get(match.threadId);
    if (!thread) continue;
    seen.add(match.threadId);
    chats.push({ thread, match });
  }

  return { chats, projects: base.projects };
}
