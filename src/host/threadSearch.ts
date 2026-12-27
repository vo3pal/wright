/**
 * Full-text search across saved and in-memory chats.
 *
 * Searches user messages and visible assistant prose (never raw tool payloads,
 * scripts, or reasoning traces) so quick-switcher results match what a person
 * actually reads in the transcript. Results return at most one best excerpt per
 * chat, with highlight ranges ready for the UI.
 */

import type { PersistedThreadEvent, ProjectMeta, ThreadMeta, ThreadSearchMatch } from "./protocol.js";

/** One searchable prose block from a chat transcript. */
export interface ThreadSearchEntry {
  runId: string;
  role: "user" | "assistant";
  text: string;
  timestamp?: number;
}

/** Lightweight event subset produced either from in-memory events or fast disk reads. */
export type SearchableEvent =
  | { kind: "user"; runId: string; text: string; timestamp?: number; origin?: string }
  | { kind: "assistant_delta"; runId: string; turn: number; attemptId: string; text: string; timestamp?: number }
  | { kind: "final"; runId: string; turn: number; text: string; timestamp?: number }
  | { kind: "discard"; runId: string; attemptId: string }
  | { kind: "break" };

/** Cap indexed text per chat so an enormous transcript never bloats memory. */
const MAX_CHARS_PER_THREAD = 512_000;
const MAX_CACHED_THREADS = 500;
const MAX_SNIPPET_CHARS = 150;
const LEAD_CONTEXT_CHARS = 32;
const DEFAULT_LIMIT = 50;

/** Project a full persisted event stream into the small text-only events search needs. */
export function searchableEventsFromPersisted(events: readonly PersistedThreadEvent[]): SearchableEvent[] {
  const out: SearchableEvent[] = [];
  for (const record of events) {
    if (record.kind === "user") {
      out.push({
        kind: "user",
        runId: record.runId,
        text: record.text,
        timestamp: record.timestamp,
        origin: record.origin,
      });
      continue;
    }
    if (record.kind !== "agent") continue;
    const ev = record.event;
    if (ev.type === "assistant_delta") {
      if (ev.text) {
        out.push({
          kind: "assistant_delta",
          runId: ev.runId,
          turn: ev.turn,
          attemptId: ev.attemptId,
          text: ev.text,
          timestamp: ev.timestamp,
        });
      }
    } else if (ev.type === "final") {
      if (ev.text) {
        out.push({
          kind: "final",
          runId: ev.runId,
          turn: ev.turn,
          text: ev.text,
          timestamp: ev.timestamp,
        });
      }
    } else if (ev.type === "model_attempt_discarded") {
      out.push({ kind: "discard", runId: ev.runId, attemptId: ev.attemptId });
    } else if (ev.type === "tool_start" || ev.type === "tool_end" || ev.type === "reasoning_delta") {
      out.push({ kind: "break" });
    }
  }
  return out;
}

interface ProseSegment {
  runId: string;
  attemptId: string;
  text: string;
  timestamp?: number;
}

/** Clean Wright's internal pill links (`[@Name](studio:...)`, `[Note](plan:...)`) to their visible label and collapse whitespace. */
function normalizeProseText(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\((?:studio|plan|cloud|media):[^)]+\)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Fold searchable events into ordered user/assistant text blocks, mirroring
 * turnReducer's prose rules (retracted retries dropped, final snapshots settled
 * without duplicating streamed deltas).
 */
export function extractSearchEntries(events: readonly SearchableEvent[]): ThreadSearchEntry[] {
  type Item =
    | { kind: "user"; entry: ThreadSearchEntry }
    | { kind: "prose"; segment: ProseSegment };

  const items: Item[] = [];
  const attemptByTurn = new Map<string, string>();
  let openProse: ProseSegment | null = null;

  for (const ev of events) {
    if (ev.kind === "break") {
      openProse = null;
      continue;
    }
    if (ev.kind === "user") {
      openProse = null;
      if (ev.origin === "goal") continue;
      const text = ev.text.trim();
      if (!text) continue;
      items.push({
        kind: "user",
        entry: { runId: ev.runId, role: "user", text, timestamp: ev.timestamp },
      });
      continue;
    }
    if (ev.kind === "assistant_delta") {
      if (!ev.text) continue;
      attemptByTurn.set(`${ev.runId}:${ev.turn}`, ev.attemptId);
      if (openProse && openProse.runId === ev.runId && openProse.attemptId === ev.attemptId) {
        openProse.text += ev.text;
      } else {
        openProse = { runId: ev.runId, attemptId: ev.attemptId, text: ev.text, timestamp: ev.timestamp };
        items.push({ kind: "prose", segment: openProse });
      }
      continue;
    }
    if (ev.kind === "discard") {
      if (openProse && openProse.runId === ev.runId && openProse.attemptId === ev.attemptId) {
        openProse = null;
      }
      for (let i = items.length - 1; i >= 0; i -= 1) {
        const item = items[i]!;
        if (item.kind === "prose" && item.segment.runId === ev.runId && item.segment.attemptId === ev.attemptId) {
          items.splice(i, 1);
        }
      }
      continue;
    }
    if (ev.kind === "final") {
      openProse = null;
      const attemptId = attemptByTurn.get(`${ev.runId}:${ev.turn}`);
      const segments = attemptId
        ? items
            .filter((item): item is Extract<Item, { kind: "prose" }> =>
              item.kind === "prose" && item.segment.runId === ev.runId && item.segment.attemptId === attemptId)
            .map((item) => item.segment)
        : [];
      const last = segments.at(-1);
      if (last) {
        const prefix = segments.slice(0, -1).map((seg) => seg.text).join("");
        if (segments.length === 1) last.text = ev.text;
        else if (ev.text.startsWith(prefix)) last.text = ev.text.slice(prefix.length);
      } else if (ev.text.trim()) {
        items.push({
          kind: "prose",
          segment: {
            runId: ev.runId,
            attemptId: `final-${ev.turn}`,
            text: ev.text,
            timestamp: ev.timestamp,
          },
        });
      }
    }
  }

  // Keep the most recent entries within the per-thread memory budget.
  const entries: ThreadSearchEntry[] = [];
  let chars = 0;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    const raw = item.kind === "user" ? item.entry.text : item.segment.text;
    const text = normalizeProseText(raw);
    if (!text) continue;
    if (chars + text.length > MAX_CHARS_PER_THREAD && entries.length > 0) break;
    const bounded = text.length > MAX_CHARS_PER_THREAD ? text.slice(0, MAX_CHARS_PER_THREAD) : text;
    chars += bounded.length;
    entries.push(
      item.kind === "user"
        ? { ...item.entry, text: bounded }
        : { runId: item.segment.runId, role: "assistant", text: bounded, timestamp: item.segment.timestamp },
    );
  }
  entries.reverse();
  return entries;
}

/** Find sorted, non-overlapping `[start, end)` highlight spans for `terms` inside `text`. */
export function findHighlightRanges(
  text: string,
  terms: readonly string[],
  windowStart = 0,
  windowEnd = text.length,
): Array<[number, number]> {
  if (terms.length === 0 || windowEnd <= windowStart) return [];
  const slice = text.slice(windowStart, windowEnd).toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from < slice.length) {
      const idx = slice.indexOf(term, from);
      if (idx < 0) break;
      spans.push([windowStart + idx, windowStart + idx + term.length]);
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

/**
 * Build a single-line excerpt centered near the match, keeping enough leading
 * context that the first highlight stays comfortably visible even when the row
 * clips with `text-overflow: ellipsis`.
 */
export function buildSnippet(
  text: string,
  terms: readonly string[],
  phrase: string,
): { snippet: string; highlights: Array<[number, number]> } {
  const normalized = normalizeProseText(text);
  const lower = normalized.toLowerCase();

  let anchor = phrase ? lower.indexOf(phrase) : -1;
  let anchorLen = anchor >= 0 ? phrase.length : 0;
  if (anchor < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0 && (anchor < 0 || idx < anchor)) {
        anchor = idx;
        anchorLen = term.length;
      }
    }
  }
  if (anchor < 0) anchor = 0;

  let start = 0;
  let prefix = "";
  if (anchor > LEAD_CONTEXT_CHARS + 8) {
    let candidate = anchor - LEAD_CONTEXT_CHARS;
    // Snap forward to the next word boundary so the snippet never begins mid-word.
    const nextSpace = normalized.indexOf(" ", candidate);
    if (nextSpace >= 0 && nextSpace + 1 <= anchor && nextSpace - candidate <= 14) {
      candidate = nextSpace + 1;
    }
    start = candidate;
    prefix = "… ";
  }

  const budget = MAX_SNIPPET_CHARS - prefix.length;
  let end = normalized.length;
  let suffix = "";
  if (normalized.length - start > budget) {
    let candidate = start + budget;
    const minEnd = Math.min(normalized.length, anchor + Math.max(anchorLen, 1) + 12);
    const prevSpace = normalized.lastIndexOf(" ", candidate);
    if (prevSpace >= minEnd && candidate - prevSpace <= 18) {
      candidate = prevSpace;
    }
    end = candidate;
    suffix = "…";
  }

  const body = normalized.slice(start, end).trimEnd();
  const snippet = `${prefix}${body}${suffix}`;
  const highlightTerms = phrase && lower.slice(start, end).includes(phrase)
    ? [...new Set([phrase, ...terms])]
    : terms;
  const highlights = findHighlightRanges(snippet, highlightTerms, prefix.length, prefix.length + body.length);
  return { snippet, highlights };
}

export interface SearchableThread {
  meta: ThreadMeta;
  /** Lowercased title + place names so multi-word queries can span title and body. */
  headerText: string;
  entries: () => readonly ThreadSearchEntry[];
}

interface RankedMatch {
  match: ThreadSearchMatch;
  /** 0 = exact phrase in one message, 1 = all terms in one message, 2 = terms span header/messages. */
  tier: number;
  updatedAt: number;
}

/**
 * Search across threads and return at most one best content match per thread.
 * Queries shorter than 1 non-whitespace character return nothing.
 */
export function searchThreadsContent(
  query: string,
  threads: readonly SearchableThread[],
  limit = DEFAULT_LIMIT,
): ThreadSearchMatch[] {
  const normalizedQuery = query.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalizedQuery) return [];
  const terms = [...new Set(normalizedQuery.split(" ").filter(Boolean))];
  if (terms.length === 0) return [];

  const ranked: RankedMatch[] = [];

  for (const thread of threads) {
    const entries = thread.entries();
    if (entries.length === 0) continue;

    // Terms not already satisfied by the chat's title or project name.
    const missingFromHeader = terms.filter((term) => !thread.headerText.includes(term));

    let bestEntry: ThreadSearchEntry | null = null;
    let bestTier = Number.POSITIVE_INFINITY;
    let matchCount = 0;
    const seenTerms = new Set<string>();
    for (const term of terms) {
      if (thread.headerText.includes(term)) seenTerms.add(term);
    }

    // Walk newest-first so ties naturally surface the latest relevant message.
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i]!;
      const lower = entry.text.toLowerCase();

      const hasPhrase = lower.includes(normalizedQuery);
      let hitsInEntry = 0;
      for (const term of terms) {
        if (lower.includes(term)) {
          hitsInEntry += 1;
          seenTerms.add(term);
        }
      }
      if (hitsInEntry === 0) continue;

      const allTermsInEntry = hitsInEntry === terms.length;
      const missingInEntry = missingFromHeader.length > 0 && missingFromHeader.every((term) => lower.includes(term));

      let tier: number;
      if (hasPhrase) tier = 0;
      else if (allTermsInEntry) tier = 1;
      else if (missingInEntry) tier = 2;
      else tier = 3;

      if (tier <= 2 || missingFromHeader.length === 0) {
        matchCount += 1;
      }

      if (tier < bestTier) {
        bestTier = tier;
        bestEntry = entry;
      }
    }

    // Every query term must appear somewhere in this chat (title/project + messages).
    if (!bestEntry || seenTerms.size < terms.length) continue;

    // If the title/project already matched all terms, only attach a snippet if
    // a message actually contains at least one query term (bestEntry guarantees this).
    const { snippet, highlights } = buildSnippet(bestEntry.text, terms, normalizedQuery);
    ranked.push({
      tier: bestTier,
      updatedAt: thread.meta.updatedAt,
      match: {
        threadId: thread.meta.id,
        runId: bestEntry.runId,
        role: bestEntry.role,
        snippet,
        highlights,
        matchCount: Math.max(1, matchCount),
        ...(bestEntry.timestamp !== undefined ? { timestamp: bestEntry.timestamp } : {}),
      },
    });
  }

  ranked.sort((a, b) => a.tier - b.tier || b.updatedAt - a.updatedAt || a.match.threadId.localeCompare(b.match.threadId));
  return ranked.slice(0, Math.max(1, limit)).map((item) => item.match);
}

/** Build the lowercased header string (chat title + project names) for cross-field matching. */
export function threadHeaderText(meta: ThreadMeta, project: ProjectMeta | undefined): string {
  return [meta.title, project?.displayName, project?.experienceName, project?.placeName]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

/**
 * In-memory per-thread cache of extracted search entries. Avoids re-reading
 * thread files from disk on every keystroke while staying immediately fresh
 * for active/edited chats.
 */
export class ThreadSearchIndex {
  private readonly cache = new Map<string, { version: string; entries: ThreadSearchEntry[] }>();

  get(threadId: string, version: string, load: () => readonly SearchableEvent[]): readonly ThreadSearchEntry[] {
    const cached = this.cache.get(threadId);
    if (cached && cached.version === version) {
      // Refresh LRU position.
      this.cache.delete(threadId);
      this.cache.set(threadId, cached);
      return cached.entries;
    }
    const entries = extractSearchEntries(load());
    this.cache.set(threadId, { version, entries });
    if (this.cache.size > MAX_CACHED_THREADS) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    return entries;
  }

  delete(threadId: string): void {
    this.cache.delete(threadId);
  }

  prune(liveThreadIds: ReadonlySet<string>): void {
    for (const id of this.cache.keys()) {
      if (!liveThreadIds.has(id)) this.cache.delete(id);
    }
  }
}
