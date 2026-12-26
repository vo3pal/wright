import assert from "node:assert/strict";
import type { AgentEvent, AgentEventPayload } from "@/protocol/agentEvents";
import { applyAgentEvent, createTurn } from "./turnReducer";
import { useThreadsStore } from "./threadsStore";
import { remarkStreamWordFade } from "@/lib/streamWordFade";
import { updateReferenceClassSnapshot } from "@/lib/studioReferenceClasses";
import type { Root } from "mdast";

const fadeTree = {
  type: "root",
  children: [{ type: "paragraph", children: [
    { type: "text", value: "Hello world again", position: { start: { offset: 0 } } },
    { type: "inlineCode", value: "keep_code" },
  ] }],
};
remarkStreamWordFade({ fadeFrom: 6 })(fadeTree as unknown as Root);
const fadedWords = fadeTree.children[0]!.children as Array<{ value?: string; data?: { hProperties?: { className?: string[] } } }>;
assert.equal(fadedWords.map((node) => node.value).join(""), "Hello world againkeep_code");
assert.equal(fadedWords[0]?.value, "Hello ");
assert.deepEqual(fadedWords[1]?.data?.hProperties?.className, ["stream-word", "is-new", "delay-0"]);
assert.deepEqual(fadedWords[3]?.data?.hProperties?.className, ["stream-word", "is-new", "delay-1"]);
assert.equal(fadedWords[4]?.data, undefined, "inline code must retain its original node");
console.log("  ok   - streamed words fade in order without changing whitespace or inline code");

const restoredTextTree = {
  type: "root",
  children: [{ type: "paragraph", children: [
    { type: "text", value: "Already written text", position: { start: { offset: 0 } } },
  ] }],
};
remarkStreamWordFade({ fadeFrom: "Already written text".length })(restoredTextTree as unknown as Root);
assert.equal(restoredTextTree.children[0]!.children.every((node) => !("data" in node)), true);
assert.equal(restoredTextTree.children[0]!.children.length, 1, "old words must remain a single node");
console.log("  ok   - text present before opening a chat renders without a fade");

let sequence = 0;
const event = (payload: AgentEventPayload): AgentEvent => ({ sessionId: "stream-test", runId: "stream-run", timestamp: ++sequence * 100, sequence, ...payload });
const attempt = { turn: 1, attempt: 1, attemptId: "attempt-1" };

const whitespace = createTurn("stream-run", "Think", 0);
for (const text of ["Check", " ", "the", "\n\n", "scripts."]) applyAgentEvent(whitespace, event({ type: "reasoning_delta", ...attempt, text }));
assert.equal(whitespace.items[0]?.kind === "reasoning" && whitespace.items[0].text, "Check the\n\nscripts.");
console.log("  ok   - whitespace-only reasoning chunks preserve word and paragraph boundaries");

const interleaved = createTurn("stream-run", "Inspect", 0);
applyAgentEvent(interleaved, event({ type: "assistant_delta", ...attempt, text: "Before. " }));
applyAgentEvent(interleaved, event({ type: "tool_call_announced", ...attempt, queueId: "queue-1", index: 0 }));
applyAgentEvent(interleaved, event({ type: "assistant_delta", ...attempt, text: "After." }));
assert.deepEqual(interleaved.items.map((item) => item.kind), ["prose", "tool", "prose"]);
applyAgentEvent(interleaved, event({ type: "final", turn: 1, text: "Before. After." }));
assert.deepEqual(interleaved.items.filter((item) => item.kind === "prose").map((item) => item.text), ["Before. ", "After."]);
console.log("  ok   - prose stays in stream order around tools and final snapshots do not duplicate it");

const snapshot = createTurn("stream-run", "Inspect", 0);
applyAgentEvent(snapshot, event({ type: "assistant_delta", ...attempt, text: "Inspecting the game." }));
applyAgentEvent(snapshot, event({ type: "model_attempt_start", turn: 2, attempt: 1, attemptId: "attempt-2" }));
applyAgentEvent(snapshot, event({ type: "final", turn: 2, text: "Everything is ready." }));
assert.deepEqual(snapshot.items.filter((item) => item.kind === "prose").map((item) => item.text), ["Inspecting the game.", "Everything is ready."]);
console.log("  ok   - a final response with no deltas cannot overwrite an earlier model turn");

applyAgentEvent(interleaved, event({ type: "model_attempt_discarded", ...attempt, reason: "retry" }));
assert.equal(interleaved.items.length, 0);
console.log("  ok   - discarding an attempt retracts every prose segment and unstarted tool");

const store = useThreadsStore.getState();
store.reset();
const interruptedUser = { kind: "user" as const, runId: "old-run", text: "Earlier request", timestamp: 0 };
const interruptedDelta = { ...event({ type: "assistant_delta", ...attempt, text: "Saved response" }), runId: "old-run" };
store.applyHostEvent({ type: "replay", threadId: "old-thread", events: [interruptedUser, { kind: "agent", event: interruptedDelta }] });
const restored = useThreadsStore.getState().turnsByThread["old-thread"]?.[0];
assert.equal(restored?.status, "interrupted");
assert.equal(restored?.items[0]?.kind === "prose" && restored.items[0].streaming, false);
console.log("  ok   - interrupted saved turns do not resume text streaming when reopened");
store.reset();
const user = { type: "user_message" as const, threadId: "thread", runId: "stream-run", text: "Hello", timestamp: 0 };
store.applyHostEvent(user);
store.applyHostEvent(user);
assert.equal(useThreadsStore.getState().turnsByThread.thread?.length, 1);
const first = event({ type: "assistant_delta", ...attempt, text: "Hello " });
const second = event({ type: "assistant_delta", ...attempt, text: "world." });
store.applyHostEvent({ type: "agent", threadId: "thread", event: first });
store.applyHostEvent({ type: "agent", threadId: "thread", event: second });
store.applyHostEvent({ type: "agent", threadId: "thread", event: second });
store.applyHostEvent({ type: "replay", threadId: "thread", events: [
  { kind: "user", runId: "stream-run", text: "Hello", timestamp: 0 },
  { kind: "agent", event: first },
] });
const live = useThreadsStore.getState().turnsByThread.thread![0]!;
assert.equal(live.items[0]?.kind === "prose" && live.items[0].text, "Hello world.");
console.log("  ok   - repeated events and delayed replays cannot duplicate or rewind live text");
store.reset();

store.applyHostEvent({ type: "user_message", threadId: "unread-thread", runId: "stream-run", text: "Make a change", timestamp: 0 });
assert.equal(useThreadsStore.getState().activity["unread-thread"], undefined);
store.applyHostEvent({ type: "agent", threadId: "unread-thread", event: event({ type: "assistant_delta", ...attempt, text: "Working" }) });
assert.equal(useThreadsStore.getState().activity["unread-thread"], undefined, "streaming should not count as a completed unread chat");
store.applyHostEvent({ type: "agent", threadId: "unread-thread", event: event({ type: "run_end", completed: true, reason: "completed" }) });
assert.equal(useThreadsStore.getState().activity["unread-thread"], true);
store.selectThread("unread-thread");
assert.equal(useThreadsStore.getState().activity["unread-thread"], false);
console.log("  ok   - only a finished background chat gains unread status and opening it clears the marker");
store.reset();

const classTurn = createTurn("classes-run", "Read", 0);
const firstClasses = updateReferenceClassSnapshot([classTurn]);
const proseChanged = { ...classTurn, items: [...classTurn.items] };
const stableClasses = updateReferenceClassSnapshot([proseChanged], firstClasses);
assert.equal(stableClasses, firstClasses, "text updates must not rebuild reference metadata");
const draftChanged = { ...proseChanged, cards: { ...proseChanged.cards }, toolCalls: { ...proseChanged.toolCalls } };
assert.equal(updateReferenceClassSnapshot([draftChanged], stableClasses), stableClasses,
  "new draft containers without new class facts must reuse the map");
const newReference = {
  id: "ref-1", projectId: "project", dataModelId: "data-model", path: "Workspace.Part",
  name: "Part", className: "Part", parentPath: "Workspace", start: 0, end: 5,
};
const changedClasses = updateReferenceClassSnapshot([{ ...proseChanged, references: [newReference] }], stableClasses);
assert.notEqual(changedClasses.classes, firstClasses.classes);
assert.equal(changedClasses.classes.get("Workspace.Part"), "Part");
console.log("  ok   - streamed text reuses class metadata and verified reference changes update it");
