import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHostCommand, type PersistedThreadEvent, type ProjectMeta, type ThreadMeta } from "./protocol.js";
import {
  buildSnippet,
  extractSearchEntries,
  findHighlightRanges,
  searchableEventsFromPersisted,
  searchThreadsContent,
  threadHeaderText,
  ThreadSearchIndex,
} from "./threadSearch.js";
import { ThreadStorage } from "./threadStorage.js";

const now = Date.now();
const project: ProjectMeta = {
  id: "place:1",
  placeName: "Neon Obby Rush",
  placeId: 1,
  universeId: 10,
  identitySource: "place",
  createdAt: now - 100_000,
  lastConnectedAt: now,
  kept: true,
};

const meta = (id: string, title: string, updatedAt: number, archived = false): ThreadMeta => ({
  id,
  projectId: project.id,
  title,
  createdAt: updatedAt - 10_000,
  updatedAt,
  archived,
});

// 1. Event extraction: keeps user & assistant prose, drops discarded retries, tool payloads, reasoning, and auto-goal prompts.
const events: PersistedThreadEvent[] = [
  { kind: "user", runId: "r1", text: "Okay, I think it is time to release. Now, what are the steps to publish?", timestamp: now - 5000 },
  {
    kind: "agent",
    event: {
      type: "reasoning_delta", sessionId: "s", runId: "r1", sequence: 1, timestamp: now - 4900,
      turn: 1, attempt: 1, attemptId: "a1", text: "secret-reasoning-token-should-not-match",
    },
  },
  {
    kind: "agent",
    event: {
      type: "assistant_delta", sessionId: "s", runId: "r1", sequence: 2, timestamp: now - 4800,
      turn: 1, attempt: 1, attemptId: "a1", text: "retracted-draft-token",
    },
  },
  {
    kind: "agent",
    event: {
      type: "model_attempt_discarded", sessionId: "s", runId: "r1", sequence: 3, timestamp: now - 4700,
      turn: 1, attempt: 1, attemptId: "a1", reason: "retry",
    },
  },
  {
    kind: "agent",
    event: {
      type: "assistant_delta", sessionId: "s", runId: "r1", sequence: 4, timestamp: now - 4600,
      turn: 1, attempt: 2, attemptId: "a2", text: "2. **What I verified live vs. offline:** ",
    },
  },
  {
    kind: "agent",
    event: {
      type: "assistant_delta", sessionId: "s", runId: "r1", sequence: 5, timestamp: now - 4500,
      turn: 1, attempt: 2, attemptId: "a2", text: "all checks passed.",
    },
  },
  {
    kind: "agent",
    event: {
      type: "tool_end", sessionId: "s", runId: "r1", sequence: 6, timestamp: now - 4400,
      turn: 1, toolCallId: "tc1", ordinal: 0, name: "read_script", params: {}, ok: true, durationMs: 10,
      preview: "tool-only-token", result: { ok: true, display: "tool-only-token" },
    },
  },
  {
    kind: "agent",
    event: {
      type: "final", sessionId: "s", runId: "r1", sequence: 7, timestamp: now - 4300,
      turn: 1, text: "2. **What I verified live vs. offline:** all checks passed.",
    },
  },
  { kind: "user", runId: "r2", text: "auto goal continuation token", timestamp: now - 3000, origin: "goal" },
];

const entries = extractSearchEntries(searchableEventsFromPersisted(events));
assert.equal(entries.length, 2, "only user message and settled assistant prose");
assert.equal(entries[0]!.role, "user");
assert.equal(entries[1]!.role, "assistant");
assert.equal(entries[1]!.text, "2. **What I verified live vs. offline:** all checks passed.");

// 2. Snippet building & highlight ranges: centered near match with word-boundary ellipsis and accurate offsets.
const longMsg = "First we checked every service in ServerScriptService, then we noticed a subtle debounce issue on the lava kill bricks that caused double respawns when two limbs touched at once.";
const built = buildSnippet(longMsg, ["debounce"], "debounce");
assert.ok(built.snippet.startsWith("… "), "trims leading text with ellipsis");
assert.ok(built.highlights.length === 1);
const [hs, he] = built.highlights[0]!;
assert.equal(built.snippet.slice(hs, he).toLowerCase(), "debounce");

const multiHighlight = findHighlightRanges("understanding what the plot what the", ["wha"]);
assert.deepEqual(multiHighlight, [[14, 17], [28, 31]]);

// Wright's internal pill links simplify cleanly to their visible label in snippets.
const pillSnippet = buildSnippet("The [@LobbySpawn](studio:Workspace.LobbySpawn) and [@LobbyHud](studio:StarterGui.LobbyHud) are ready.", ["spawn"], "spawn");
assert.equal(pillSnippet.snippet, "The @LobbySpawn and @LobbyHud are ready.");
assert.deepEqual(pillSnippet.highlights, [[10, 15]]);

// 3. Content search ranking: exact phrase > all terms in one message > cross-field (title/project + body), newest first.
const tOldPhrase = meta("t-phrase", "Release Planning", now - 20_000, true);
const tNewSplit = meta("t-split", "Other Chat", now - 1_000);
const tCrossField = meta("t-cross", "Checkpoints", now - 5_000);

const hits = searchThreadsContent("spawn pad", [
  {
    meta: tOldPhrase,
    headerText: threadHeaderText(tOldPhrase, project),
    entries: () => [{ runId: "r-p", role: "assistant", text: "Find the glowing spawn pad to begin." }],
  },
  {
    meta: tNewSplit,
    headerText: threadHeaderText(tNewSplit, project),
    entries: () => [{ runId: "r-s", role: "user", text: "The spawn point sits next to a launch pad." }],
  },
  {
    meta: tCrossField,
    headerText: threadHeaderText(tCrossField, project),
    entries: () => [
      { runId: "r-c1", role: "user", text: "Add a spawn location" },
      { runId: "r-c2", role: "assistant", text: "Placed a glowing pad" },
    ],
  },
]);
assert.deepEqual(hits.map((h) => h.threadId), ["t-phrase", "t-split", "t-cross"]);
assert.equal(hits[0]!.runId, "r-p");
assert.ok(hits[0]!.snippet.includes("spawn pad"));

// Cross-field query combining project name + message body.
const crossHits = searchThreadsContent("neon debounce", [
  {
    meta: tCrossField,
    headerText: threadHeaderText(tCrossField, project),
    entries: () => [{ runId: "r-d", role: "user", text: "Fix the kill brick debounce please." }],
  },
]);
assert.equal(crossHits.length, 1);
assert.equal(crossHits[0]!.threadId, "t-cross");

// 4. ThreadStorage.readThreadTextEvents reads persisted text + offloaded blobs while skipping messages/tools.
const dir = mkdtempSync(join(tmpdir(), "wright-search-"));
try {
  const storage = new ThreadStorage(dir);
  const hugeReply = `${"x".repeat(17_000)} unique-blob-needle ${"y".repeat(200)}`;
  await storage.writeThread("t-disk", {
    meta: meta("t-disk", "Disk Chat", now),
    messages: [{ role: "user", content: "never-from-messages-only" }],
    events: [
      ...events,
      {
        kind: "agent",
        event: {
          type: "final", sessionId: "s", runId: "r3", sequence: 8, timestamp: now - 100,
          turn: 1, text: hugeReply,
        },
      },
    ],
  });
  await storage.flush();

  const diskEvents = storage.readThreadTextEvents("t-disk");
  const diskEntries = extractSearchEntries(diskEvents);
  assert.ok(diskEntries.some((entry) => entry.text.includes("what are the steps")));
  assert.ok(diskEntries.some((entry) => entry.text.includes("unique-blob-needle")), "resolves offloaded text blobs");
  assert.ok(!diskEntries.some((entry) => entry.text.includes("retracted-draft-token")));
  assert.ok(!diskEntries.some((entry) => entry.text.includes("secret-reasoning-token")));
  assert.ok(!diskEntries.some((entry) => entry.text.includes("tool-only-token")));
  assert.ok(!diskEntries.some((entry) => entry.text.includes("never-from-messages-only")));

  // 5. ThreadSearchIndex caches by version and reloads when version changes.
  const index = new ThreadSearchIndex();
  let loads = 0;
  const loader = () => { loads += 1; return diskEvents; };
  index.get("t-disk", "disk:1", loader);
  index.get("t-disk", "disk:1", loader);
  assert.equal(loads, 1, "cache hit avoids reloading");
  index.get("t-disk", "disk:2", loader);
  assert.equal(loads, 2, "version change invalidates cache");
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// 6. Protocol command validation.
assert.ok(parseHostCommand(JSON.stringify({ id: "1", type: "search_threads", query: "wha", limit: 50 })));
assert.equal(parseHostCommand(JSON.stringify({ id: "1", type: "search_threads", query: "a".repeat(201) })), null);
assert.equal(parseHostCommand(JSON.stringify({ id: "1", type: "search_threads", query: "ok", limit: 0 })), null);

console.log("ok - thread content search");
