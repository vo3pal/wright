import assert from "node:assert/strict";
import type { ProjectMeta, ThreadMeta } from "@/protocol/messages";
import {
  isScratchThread,
  recentSections,
  scratchDaysLeft,
  sidebarGroups,
  sidebarRowMeta,
  sidebarRowStatus,
  UNSAVED_GROUP,
} from "./sidebarModel";

const day = 86_400_000;
const now = new Date(2026, 5, 10, 12).getTime();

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

// Two places in one Roblox experience fold into a single project group.
const lobby = place("place:1", { placeName: "Lobby", placeId: 1, universeId: 42, identitySource: "place", kept: true });
const arena = place("place:2", { placeName: "Arena", placeId: 2, universeId: 42, identitySource: "place", kept: true, experienceName: "Stormbound" });
const scratch = place("unpublished:abc", { placeName: "Baseplate", createdAt: now - 2 * day });
const threads = [
  chat("lobby-chat", "place:1", 2 * day),
  chat("arena-chat", "place:2", day),
  chat("scratch-chat", "unpublished:abc", 60_000, { expiresAt: now + 5 * day }),
];

const groups = sidebarGroups([lobby, arena, scratch], threads, "place:1");
assert.equal(groups.length, 2, "kept experience + the scratch place's own group");
const stormbound = groups.find((group) => group.key === "uni:42")!;
assert.equal(stormbound.name, "Stormbound");
assert.equal(stormbound.live, true, "the connected place makes its experience live");
assert.equal(stormbound.scratch, false);
assert.equal(stormbound.actionProject?.id, "place:1", "header actions target the connected place");
assert.deepEqual(stormbound.threads.map((thread) => thread.id), ["arena-chat", "lobby-chat"], "newest chat first");
assert.equal(stormbound.members.length, 2);

const older = { ...lobby, lastConnectedAt: now - 2 * day };
const newer = { ...arena, experienceName: undefined };
const otherArena = place("other", { placeName: "Arena", universeId: 43, kept: true });
const duplicates = sidebarGroups([older, newer, otherArena], [], null);
assert.deepEqual(duplicates.map(({ name, suffix }) => [name, suffix]), [["Arena", "42"], ["Arena", "43"]]);
assert.equal(sidebarGroups([older, newer, { ...otherArena, kept: false }], [], null)[0]?.suffix, "",
  "hidden groups do not disambiguate visible headings");

const baseplate = groups.find((group) => group.key === "proj:unpublished:abc")!;
assert.equal(baseplate.name, "Baseplate");
assert.equal(baseplate.scratch, true, "an unkept place is marked expiring");
assert.deepEqual(baseplate.threads.map((thread) => thread.id), ["scratch-chat"]);

// Keeping the scratch place clears the flag; its chats were already filed here.
scratch.kept = true;
const afterKeep = sidebarGroups([lobby, arena, scratch], threads, null);
assert.equal(afterKeep.find((group) => group.key === "proj:unpublished:abc")?.scratch, false);

// An unkept place that was never used is connection noise — no empty group.
const noise = place("place:9", { placeName: "Whatever", placeId: 9, universeId: 9, identitySource: "place" });
assert.equal(sidebarGroups([noise], [], null).length, 0);
assert.equal(sidebarGroups([noise], [], "place:9").length, 1, "except while it is connected");

// Untitled places still share one bucket.
const keptUntitled = place("unpublished:zzz", { placeName: "Place2", kept: true });
const withUntitled = sidebarGroups([keptUntitled], [chat("u1", "unpublished:zzz", day)], "unpublished:zzz");
assert.equal(withUntitled[0]?.key, UNSAVED_GROUP);
assert.equal(withUntitled[0]?.live, true);
assert.equal(withUntitled[0]?.actionProject?.id, "unpublished:zzz");
assert.equal(withUntitled[0]?.scratch, false);

// A published game Studio still calls "Place1", with no name from Roblox yet, is a game of its own, never in the Untitled bucket.
const unnamedGame = place("place:77", { placeName: "Place1", placeId: 77, universeId: 700, identitySource: "place", kept: true });
const withGame = sidebarGroups([keptUntitled, unnamedGame], [chat("u1", "unpublished:zzz", day), chat("g1", "place:77", 2 * day)], "place:77");
const game = withGame.find((group) => group.key === "uni:700");
assert.equal(game?.name, "Untitled game");
assert.deepEqual(game?.threads.map((thread) => thread.id), ["g1"]);
assert.equal(game?.live, true);
assert.deepEqual(withGame.find((group) => group.key === UNSAVED_GROUP)?.members.map((member) => member.id), ["unpublished:zzz"]);

// Recents: kept chats only, calendar-bucketed, newest first.
const recents = recentSections([
  chat("t0", "place:1", 30_000),
  chat("t1", "place:1", day + 60_000),
  chat("t2", "place:2", 3 * day),
  chat("t3", "place:2", 30 * day),
  chat("scratch", "unpublished:abc", 10_000, { expiresAt: now + day }),
  chat("archived", "place:1", 5_000, { archived: true }),
], now);
assert.deepEqual(recents.map((section) => section.key), ["today", "yesterday", "week", "older"]);
assert.deepEqual(recents[0]!.threads.map((thread) => thread.id), ["t0"]);
assert.deepEqual(recents[2]!.threads.map((thread) => thread.id), ["t2"]);
assert.deepEqual(recents[3]!.threads.map((thread) => thread.id), ["t3"]);
assert.ok(!recents.some((section) => section.threads.some((thread) => thread.id === "scratch")), "scratch chats stay out of Recents");

const originalTZ = process.env.TZ;
try {
  process.env.TZ = "America/Los_Angeles";
  const fallBack = new Date(2026, 10, 2, 12).getTime();
  const springForward = new Date(2026, 2, 9, 12).getTime();
  const sectionAt = (at: number, updatedAt: number) =>
    recentSections([chat("dst", "p", 0, { updatedAt })], at)[0]?.key;
  assert.equal(sectionAt(fallBack, new Date(2026, 10, 1, 0, 15).getTime()), "yesterday", "yesterday can last 25 hours");
  assert.equal(sectionAt(springForward, new Date(2026, 2, 7, 23, 45).getTime()), "week", "yesterday can last 23 hours");
  assert.equal(sectionAt(fallBack, new Date(2026, 9, 25, 0, 15).getTime()), "week");
} finally {
  if (originalTZ === undefined) delete process.env.TZ;
  else process.env.TZ = originalTZ;
}

assert.equal(isScratchThread(chat("s", "p", 0, { expiresAt: now + day })), true);
assert.equal(isScratchThread(chat("k", "p", 0)), false);
assert.equal(scratchDaysLeft(chat("s", "p", 0, { expiresAt: now + 2.5 * day }), now), 3);
assert.equal(scratchDaysLeft(chat("s", "p", 0, { expiresAt: now - day }), now), 0);

assert.equal(sidebarRowStatus("running", now - 60_000, now), "Working");
assert.equal(sidebarRowStatus("queued", now - 60_000, now), "Queued");
assert.equal(sidebarRowStatus("waiting", now - 60_000, now), "Waiting for Studio");
assert.equal(sidebarRowStatus("activity", now - 60_000, now), "New activity");
assert.equal(sidebarRowStatus(null, now - 57 * 60_000, now), "57 minutes ago");
assert.equal(sidebarRowStatus(null, now - 2 * 60 * 60_000, now), "2 hours ago");
assert.equal(sidebarRowMeta(null, now - day, "Stormbound", now), "1 day ago · Stormbound");

console.log("ok - sidebar recents and experience grouping");
