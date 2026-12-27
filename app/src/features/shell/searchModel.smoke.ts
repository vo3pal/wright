import assert from "node:assert/strict";
import type { ProjectMeta, ThreadMeta, ThreadSearchMatch } from "@/protocol/messages";
import {
  computeRowLayout,
  findHighlightRanges,
  mergeSearchResults,
  RECENT_CHAT_LIMIT,
  SEARCH_PAGE_ROWS,
  SEARCH_ROW_HEIGHT,
  SEARCH_SNIPPET_ROW_HEIGHT,
  searchResults,
  searchRowIndices,
  visibleRowIndices,
} from "./searchModel";
import { UNSAVED_GROUP } from "./sidebarModel";

const day = 86_400_000;
const now = Date.now();

const place = (id: string, overrides: Partial<ProjectMeta> = {}): ProjectMeta => ({
  id,
  placeName: id,
  placeId: 0,
  universeId: 0,
  identitySource: "place_attribute",
  createdAt: now - 20 * day,
  lastConnectedAt: now - day,
  ...overrides,
});

const chat = (id: string, projectId: string, ageMs: number, overrides: Partial<ThreadMeta> = {}): ThreadMeta => ({
  id,
  projectId,
  title: id,
  createdAt: now - ageMs,
  updatedAt: now - ageMs,
  archived: false,
  ...overrides,
});

const lobby = place("place:1", { placeName: "Lobby", placeId: 1, universeId: 42, identitySource: "place", kept: true, experienceName: "Stormbound" });
const arena = place("place:2", { placeName: "Arena", placeId: 2, universeId: 42, identitySource: "place", kept: true, experienceName: "Stormbound" });
const untitledA = place("unpublished:a", { placeName: "Place1" });
const untitledB = place("unpublished:b", { placeName: "Place2" });
const projects = [lobby, arena, untitledA, untitledB];
const threads = [
  ...Array.from({ length: 8 }, (_, index) => chat(`Inventory pass ${index}`, "place:1", (index + 1) * 60_000)),
  chat("Arena spawn fix", "place:2", 2 * day),
  chat("Old shop rewrite", "place:1", 9 * day, { archived: true }),
  chat("Voxel test", "unpublished:a", 3 * day, { expiresAt: now + 4 * day }),
  chat("Terrain test", "unpublished:b", 4 * day, { expiresAt: now + 3 * day }),
];

// Nothing typed: a short recent list and the sidebar's own project groups.
const idle = searchResults("  ", projects, threads, null);
assert.equal(idle.chats.length, RECENT_CHAT_LIMIT);
assert.equal(idle.chats[0]?.id, "Inventory pass 0", "newest chat first");
assert.ok(idle.chats.every((thread) => !thread.archived), "archived chats stay out of the recent list");
assert.deepEqual(idle.projects.map((group) => group.key), ["uni:42", UNSAVED_GROUP], "one row per experience; untitled places share one");

// A query searches every chat, archived included, newest first.
assert.deepEqual(searchResults("SHOP", projects, threads, null).chats.map((thread) => thread.id), ["Old shop rewrite"]);
assert.deepEqual(searchResults("test", projects, threads, null).chats.map((thread) => thread.id), ["Voxel test", "Terrain test"]);
assert.equal(searchResults("inventory", projects, threads, null).chats.length, 8, "matches are not capped");

// A place name finds its chats and the project that contains it.
const byPlace = searchResults("arena", projects, threads, null);
assert.deepEqual(byPlace.chats.map((thread) => thread.id), ["Arena spawn fix"]);
assert.deepEqual(byPlace.projects.map((group) => group.name), ["Stormbound"]);
assert.deepEqual(searchResults("stormbound", projects, [], null).projects.map((group) => group.key), ["uni:42"]);

const none = searchResults("zzz", projects, threads, null);
assert.equal(none.chats.length + none.projects.length, 0);

// Multi-word search matches across title and project name, ranking title prefix matches first.
assert.deepEqual(searchResults("stormbound shop", projects, threads, null).chats.map((thread) => thread.id), ["Old shop rewrite"]);
assert.deepEqual(searchResults("arena fix", projects, threads, null).chats.map((thread) => thread.id), ["Arena spawn fix"]);

// A scrollbar jump must not lose the keyboard selection or any visible row.
const total = 10_000;
for (const top of [0, 511, 80_000, total * SEARCH_ROW_HEIGHT - 400]) {
  const page = Math.floor(top / (SEARCH_ROW_HEIGHT * SEARCH_PAGE_ROWS));
  const active = top === 0 ? total - 1 : 0;
  const rows = searchRowIndices(total, page, active);
  assert.ok(rows.length < 100 && rows.includes(active));
  assert.equal(new Set(rows).size, rows.length);
  for (const headingHeight of [24, 54]) {
    const first = Math.max(0, Math.floor((top - headingHeight) / SEARCH_ROW_HEIGHT));
    const last = Math.min(total - 1, Math.floor((top + 415 - headingHeight) / SEARCH_ROW_HEIGHT));
    for (let i = first; i <= last; i++) assert.ok(rows.includes(i), `missing visible result ${i}`);
  }
}
assert.deepEqual(searchRowIndices(0, 0, -1), []);

// Highlight range extraction handles case-insensitivity and overlapping terms.
assert.deepEqual(findHighlightRanges("What the plot what the", "wha"), [[0, 3], [14, 17]]);
assert.deepEqual(findHighlightRanges("SpawnLocation pad", "spawn pad"), [[0, 5], [14, 17]]);
assert.deepEqual(findHighlightRanges("Hello world", "   "), []);

// Merging title matches with host content matches enriches title hits and appends body-only hits.
const contentHits: ThreadSearchMatch[] = [
  {
    threadId: "Arena spawn fix",
    runId: "r-arena",
    role: "assistant",
    snippet: "Adjusted the arena spawn pad CFrame.",
    highlights: [[13, 18]],
    matchCount: 1,
  },
  {
    threadId: "Voxel test",
    runId: "r-voxel",
    role: "user",
    snippet: "… test the arena fog settings next",
    highlights: [[11, 16]],
    matchCount: 2,
  },
  {
    threadId: "deleted-chat-id",
    runId: "r-gone",
    role: "user",
    snippet: "should be ignored",
    highlights: [],
    matchCount: 1,
  },
];
const merged = mergeSearchResults("arena", projects, threads, null, contentHits);
assert.deepEqual(merged.chats.map((hit) => hit.thread.id), ["Arena spawn fix", "Voxel test"]);
assert.equal(merged.chats[0]?.match?.runId, "r-arena", "title match is enriched with snippet");
assert.equal(merged.chats[1]?.match?.runId, "r-voxel", "content-only match is appended");
assert.equal(mergeSearchResults("  ", projects, threads, null, contentHits).chats.every((hit) => !hit.match), true, "idle list never shows snippets");

// Variable-height virtualization keeps every visible mixed-height row and the active row mounted.
const mixedHeights = Array.from({ length: 1_000 }, (_, i) => (i % 3 === 0 ? SEARCH_SNIPPET_ROW_HEIGHT : SEARCH_ROW_HEIGHT));
const layout = computeRowLayout(mixedHeights);
for (const scrollTop of [0, 600, 18_000, layout.totalHeight - 400]) {
  const active = scrollTop === 0 ? 999 : 0;
  const rows = visibleRowIndices(layout, scrollTop, 440, active);
  assert.ok(rows.includes(active), "keeps active row for ARIA");
  assert.equal(new Set(rows).size, rows.length);
  for (let i = 0; i < mixedHeights.length; i += 1) {
    const top = layout.tops[i]!;
    const bottom = top + layout.heights[i]!;
    if (bottom > scrollTop && top < scrollTop + 440) {
      assert.ok(rows.includes(i), `missing visible mixed-height row ${i}`);
    }
  }
}

console.log("ok - quick switcher results");
