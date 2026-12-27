/** Several chats running at once, as the thread store sees it. */
import assert from "node:assert/strict";
import type { AgentEvent, AgentEventPayload } from "@/protocol/agentEvents";
import type { HostEvent, PersistedThreadEvent, ThreadMeta } from "@/protocol/messages";
import { useThreadsStore } from "./threadsStore";

const apply = (event: HostEvent) => useThreadsStore.getState().applyHostEvent(event);
const state = () => useThreadsStore.getState();
const meta = (id: string, extra: Partial<ThreadMeta> = {}): ThreadMeta =>
  ({ id, projectId: "p", title: id, createdAt: 1, updatedAt: 1, archived: false, ...extra });
const sequences = new Map<string, number>();
function agent(threadId: string, runId: string, payload: AgentEventPayload): AgentEvent {
  const sequence = (sequences.get(runId) ?? 0) + 1;
  sequences.set(runId, sequence);
  const event = { sessionId: `session-${threadId}`, runId, sequence, timestamp: sequence, ...payload } as AgentEvent;
  apply({ type: "agent", threadId, event });
  return event;
}
const turn = (threadId: string, runId: string) => state().turnsByThread[threadId]!.find((entry) => entry.runId === runId)!;

state().reset();
apply({ type: "thread", thread: meta("a") });
apply({ type: "thread", thread: meta("b", { model: "model-two", reasoningEffort: "high" }) });

// Two chats start; each run belongs to its own chat.
apply({ type: "user_message", threadId: "a", runId: "ra", text: "task A", timestamp: 1 });
apply({ type: "user_message", threadId: "b", runId: "rb", text: "task B", timestamp: 2 });
apply({ type: "run_state", runs: [{ threadId: "a", status: "running", runId: "ra" }, { threadId: "b", status: "running", runId: "rb" }] });
assert.deepEqual(Object.keys(state().runs).sort(), ["a", "b"], "every running chat is tracked");
assert.equal(state().runs.a?.runId, "ra");
assert.deepEqual(state().pendingTurnAnchors, { a: "ra", b: "rb" }, "each chat keeps its own just-sent turn to place");
assert.equal(state().threads.find((thread) => thread.id === "b")?.updatedAt, 2, "sending a message makes its chat recent");
state().acknowledgeTurnAnchor("a", "ra");
assert.deepEqual(state().pendingTurnAnchors, { b: "rb" }, "placing one chat's turn leaves the other chat's pending");
state().acknowledgeTurnAnchor("b", "stale");
assert.deepEqual(state().pendingTurnAnchors, { b: "rb" }, "a stale acknowledgement is ignored");

// Interleaved events land on their own turns.
agent("a", "ra", { type: "run_start", model: "model-one" });
agent("b", "rb", { type: "run_start", model: "model-two" });
agent("a", "ra", { type: "assistant_delta", turn: 1, attempt: 1, attemptId: "ra-1", text: "from A" });
agent("b", "rb", { type: "assistant_delta", turn: 1, attempt: 1, attemptId: "rb-1", text: "from B" });
const prose = (threadId: string, runId: string) => turn(threadId, runId).items.filter((item) => item.kind === "prose").map((item) => item.kind === "prose" ? item.text : "").join("");
assert.equal(prose("a", "ra"), "from A");
assert.equal(prose("b", "rb"), "from B");

// Switching the viewed chat never drops a chat that is still running.
for (const id of ["v1", "v2", "v3", "v4", "v5", "v6"]) {
  apply({ type: "thread", thread: meta(id) });
  apply({ type: "replay", threadId: id, events: [] });
  state().selectThread(id);
}
assert(state().turnsByThread.a && state().turnsByThread.b, "running chats stay in memory while others are viewed");
assert(!state().turnsByThread.v1, "idle chats beyond the recent few are released");

// One chat finishing leaves the other running.
agent("a", "ra", { type: "run_end", completed: true, reason: "completed" });
apply({ type: "run_state", runs: [{ threadId: "b", status: "running", runId: "rb" }] });
assert.deepEqual(Object.keys(state().runs), ["b"]);
assert.equal(turn("a", "ra").status, "completed");
assert.equal(state().threads.find((thread) => thread.id === "a")?.updatedAt, 3, "finishing a run refreshes its chat's activity time");
assert.equal(turn("b", "rb").status, "running", "another chat finishing does not end this one");

// Waiting on another chat, and getting the turn.
const waitEvent = { type: "waiting_for_turn" as const, operationId: "s:rb:call_1", command: "set_property", reason: "edit" as const, heldByRun: "ra", heldByThreadId: "a" };
apply({ type: "studio", threadId: "b", runId: "rb", toolCallId: "call_1", event: waitEvent });
assert.deepEqual(turn("b", "rb").waitingFor, { reason: "edit", threadId: "a", operationId: "s:rb:call_1" });
apply({ type: "studio", threadId: "b", runId: "rb", event: { type: "sent", commandId: "c0", operationId: "s:rb:other", command: "get_properties" } });
assert(turn("b", "rb").waitingFor, "an unrelated command does not end the wait");
const before = state().turnsByThread;
apply({ type: "studio", threadId: "a", runId: "ra", event: { type: "sent", commandId: "c1", operationId: "s:ra:x", command: "set_property" } });
assert.equal(state().turnsByThread, before, "ordinary commands with nothing waiting do not touch the store");
apply({ type: "studio", threadId: "b", runId: "rb", event: { type: "sent", commandId: "c2", operationId: "s:rb:call_1", command: "set_property" } });
assert.equal(turn("b", "rb").waitingFor, null, "the wait ends when the edit is sent");
apply({ type: "studio", threadId: "b", runId: "rb", toolCallId: "call_2", event: { ...waitEvent, operationId: "s:rb:call_2", reason: "playtest" } });
assert.equal(turn("b", "rb").waitingFor?.reason, "playtest");
agent("b", "rb", { type: "tool_end", turn: 1, toolCallId: "call_2", ordinal: 1, name: "set_property", params: {}, ok: false, durationMs: 1, preview: "refused", result: { ok: false, error: "refused" } });
assert.equal(turn("b", "rb").waitingFor, null, "the wait ends when its tool call ends");

// Overlap notices, live and after a reload.
const overlap = { type: "edit_overlap" as const, operationId: "s:rb:call_3", command: "set_property", paths: ["Workspace.Door"], otherRuns: ["ra"], otherThreadIds: ["a"] };
apply({ type: "studio", threadId: "b", runId: "rb", toolCallId: "call_3", event: overlap });
apply({ type: "studio", threadId: "b", runId: "rb", toolCallId: "call_3", event: overlap });
assert.deepEqual(turn("b", "rb").overlaps, [{ paths: ["Workspace.Door"], otherThreadIds: ["a"] }], "the same overlap is noted once");
apply({ type: "studio", threadId: "b", runId: "rb", toolCallId: "call_4", event: { ...overlap, paths: ["Workspace.Window"] } });
assert.deepEqual(turn("b", "rb").overlaps![0]!.paths, ["Workspace.Door", "Workspace.Window"], "more overlap with the same chat joins its notice");
const saved: PersistedThreadEvent[] = [
  { kind: "user", runId: "rc", text: "task C", timestamp: 5 },
  { kind: "studio", runId: "rc", toolCallId: "call_1", event: overlap },
  { kind: "agent", event: { sessionId: "s", runId: "rc", sequence: 1, timestamp: 6, type: "run_end", completed: true, reason: "completed" } as AgentEvent },
];
apply({ type: "thread", thread: meta("c") });
apply({ type: "replay", threadId: "c", events: saved });
assert.deepEqual(turn("c", "rc").overlaps, [{ paths: ["Workspace.Door"], otherThreadIds: ["a"] }], "an overlap notice survives a reload");

// A reload while two chats run keeps both live, and only those.
state().reset();
apply({ type: "bootstrap", state: { protocolVersion: 8, sessionId: "s", model: "model-one", reasoningEffort: "low", provider: "p",
  providerAuth: { configured: true, source: "vault" }, connection: { status: "disconnected", info: null }, projects: [],
  threads: [meta("a"), meta("b"), meta("d")], queue: [], hasConnectedOnce: true, activeThreadIds: ["a", "b"] } });
assert.deepEqual(Object.keys(state().runs).sort(), ["a", "b"]);
const unfinished = (runId: string): PersistedThreadEvent[] => [
  { kind: "user", runId, text: "task", timestamp: 1 },
  { kind: "agent", event: { sessionId: "s", runId, sequence: 1, timestamp: 2, type: "run_start", model: "model-one" } as AgentEvent },
];
apply({ type: "replay", threadId: "a", events: unfinished("ra2") });
apply({ type: "replay", threadId: "d", events: unfinished("rd") });
assert.equal(turn("a", "ra2").status, "running", "a chat the host reports as running stays running after a reload");
assert.equal(turn("d", "rd").status, "interrupted", "a chat that is not running shows its unfinished turn as interrupted");

// Removing a chat forgets its pending state.
apply({ type: "user_message", threadId: "d", runId: "rd2", text: "again", timestamp: 9 });
assert.equal(state().pendingTurnAnchors.d, "rd2");
apply({ type: "thread_removed", threadId: "d" });
assert(!("d" in state().pendingTurnAnchors) && !state().turnsByThread.d);

// A chat that changed place keeps the note beside its turns, never inside one.
const published = { kind: "place" as const, reason: "published" as const, from: "unpublished:x", to: "place:7", placeName: "Obby", fromName: "Baseplate", timestamp: 3, afterRunId: "ra3" };
apply({ type: "replay", threadId: "a", events: [...unfinished("ra3"), published] });
assert.deepEqual(state().placeNotes.a, [published], "a replay brings the chat's place notes");
assert.deepEqual(state().turnsByThread.a!.map((item) => item.runId).sort(), ["ra2", "ra3"], "a place note is not a turn");
const moved = { ...published, reason: "moved" as const, from: "place:7", to: "place:8", timestamp: 4 };
apply({ type: "place_note", threadId: "a", change: moved });
assert.deepEqual(state().placeNotes.a, [published, moved], "a live note is added after the saved ones");

// Mid-generation handoff: a user message arriving while an earlier turn is
// still finishing does not push the earlier turn off-screen, routes errors to
// the active turn, and stays running (not interrupted) across replay.
state().reset();
apply({ type: "thread", thread: meta("steer") });
apply({ type: "user_message", threadId: "steer", runId: "s1", text: "first", timestamp: 1 });
apply({ type: "run_state", runs: [{ threadId: "steer", status: "running", runId: "s1" }] });
state().acknowledgeTurnAnchor("steer", "s1");
agent("steer", "s1", { type: "run_start", model: "model-one" });
apply({ type: "user_message", threadId: "steer", runId: "s2", text: "second mid-gen", timestamp: 2 });
assert.equal(state().pendingTurnAnchors.steer, undefined, "mid-generation send does not spacer-anchor over a still-running turn");
assert.equal(turn("steer", "s1").status, "running");
assert.equal(turn("steer", "s2").status, "running");
apply({ type: "replay", threadId: "steer", events: [
  { kind: "user", runId: "s1", text: "first", timestamp: 1 },
  { kind: "agent", event: { sessionId: "s", runId: "s1", sequence: 1, timestamp: 1, type: "run_start", model: "model-one" } as AgentEvent },
  { kind: "user", runId: "s2", text: "second mid-gen", timestamp: 2 },
] });
assert.equal(turn("steer", "s1").status, "running", "active turn stays running on replay");
assert.equal(turn("steer", "s2").status, "running", "waiting mid-generation turn is not falsely marked interrupted on replay");
apply({ type: "error", threadId: "steer", message: "boom" });
assert.equal(turn("steer", "s1").status, "failed", "top-level run error targets the active run, not the waiting steered turn");
assert.equal(turn("steer", "s2").status, "running");

console.log("parallel chat store regressions passed");
