import assert from "node:assert/strict";
import { createTurn, inspectLabel } from "../../state/turnReducer";
import { continueRequest, isOperationTurn, resendRequest, turnLabel } from "./turnCommand";

const plain = createTurn("r1", "Fix the door", 0);
const prompt = createTurn("r2", "the shop door", 0, [], [], { command: "playtest" });
const compact = createTurn("r3", "keep the shop work", 0, [], [], { command: "compact" });
const bareCompact = createTurn("r4", "", 0, [], [], { command: "compact" });
const goal = createTurn("r5", "Build a working shop", 0, [], [], { command: "goal" });
const continuation = createTurn("r6", "", 0, [], [], { origin: "goal" });

// Sending a turn again sends it the way it was first sent.
assert.deepEqual(resendRequest(plain, "t"), { type: "run", threadId: "t", text: "Fix the door", references: [], attachments: [] });
const cloud = { projectId: "place:12", universeId: 77, link: "demo".repeat(10) };
const report = { ...plain, userText: "How many visits?", cloud };
for (const request of [resendRequest(report, "t"), continueRequest(report, "t")]) {
  assert(request.type === "run" && request.access === "read_only");
  assert.deepEqual(request.cloud, cloud, "replaying a saved question must not turn it into a Studio task");
}
assert.deepEqual(resendRequest(prompt, "t"), { type: "run", threadId: "t", text: "the shop door", references: [], attachments: [], command: "playtest" });
assert.deepEqual(resendRequest(compact, "t"), { type: "compact_thread", threadId: "t", instructions: "keep the shop work" });
assert.deepEqual(resendRequest(bareCompact, "t"), { type: "compact_thread", threadId: "t" });
assert.deepEqual(resendRequest(goal, "t"), { type: "goal", threadId: "t", action: "set", objective: "Build a working shop" });
assert.deepEqual(resendRequest(continuation, "t"), { type: "goal", threadId: "t", action: "resume" }, "A run Wright started has no message to resend: the goal is resumed.");

// Continue carries on the goal for a goal's run, and is a message otherwise.
assert.deepEqual(continueRequest(plain, "t"), { type: "run", threadId: "t", text: "Continue", references: [], attachments: [] });
assert.deepEqual(continueRequest(prompt, "t"), { type: "run", threadId: "t", text: "Continue", references: [], attachments: [] });
assert.deepEqual(continueRequest(goal, "t"), { type: "goal", threadId: "t", action: "resume" });
assert.deepEqual(continueRequest(continuation, "t"), { type: "goal", threadId: "t", action: "resume" });

// Only /compact asked the agent for nothing.
assert.deepEqual([plain, prompt, compact, goal, continuation].map(isOperationTurn), [false, false, true, false, false]);

assert.equal(turnLabel(plain), "Fix the door");
assert.equal(turnLabel(prompt), "/playtest the shop door");
assert.equal(turnLabel(bareCompact), "/compact");
assert.equal(turnLabel(continuation), "Continuing toward the goal");

assert.equal(inspectLabel("update_goal", { status: "complete", summary: "x" }, "done"), "Goal reached");
assert.equal(inspectLabel("update_goal", { status: "blocked", summary: "x" }, "done"), "Goal blocked");
assert.equal(inspectLabel("update_goal", { status: "complete", summary: "x" }, "failed"), "Goal not marked complete yet");

console.log("Command turns resend, continue and read as the commands they were.");
