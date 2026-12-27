/** /goal's rules: when a goal carries on, when it pauses, and what update_goal accepts. */
import assert from "node:assert/strict";
import type { RunReport } from "../agent/evidence.js";
import type { ToolExecutionContext, ToolResult } from "../agent/types.js";
import { DEFAULT_GOAL_RUNS, GOAL_CONTINUATION, afterRun, createGoalTool, goalNote, goalRunCap, newGoal, settleGoalsOnStart, type GoalRunOutcome } from "./goal.js";
import type { ThreadGoal } from "./protocol.js";

function check(name: string, run: () => void): void {
  run();
  console.log(`  ok - ${name}`);
}

const worked: GoalRunOutcome = { reason: "completed", toolCalls: 4, userQueued: false };
const active = (change: Partial<ThreadGoal> = {}): ThreadGoal => ({ ...newGoal("Finish the shop", 1_000), runs: 1, ...change });

check("a run that worked and did not finish the goal is followed by another", () => {
  assert.deepEqual(afterRun(active(), worked, 25), { action: "continue" });
  assert.deepEqual(afterRun(active(), { ...worked, reason: "iteration_limit" }, 25), { action: "continue" }, "Reaching one run's step limit is progress, not an error.");
});

check("nothing follows once the goal is complete, blocked or paused", () => {
  for (const status of ["complete", "blocked", "paused"] as const) assert.deepEqual(afterRun(active({ status }), worked, 25), { action: "none" });
});

check("a message of the user's goes first", () => {
  assert.deepEqual(afterRun(active(), { ...worked, userQueued: true }, 25), { action: "none" });
  assert.deepEqual(afterRun(active(), { reason: "stopped", toolCalls: 0, userQueued: true }, 25), { action: "none" }, "A run stopped to make way for a new message does not pause the goal.");
});

check("Stop pauses the goal", () => {
  for (const reason of ["stopped", "indeterminate"]) {
    const decision = afterRun(active(), { ...worked, reason }, 25);
    assert(decision.action === "pause" && /stopped/.test(decision.note));
  }
});

check("a failed run pauses the goal and says whether a limit was the cause", () => {
  for (const failureCode of ["usage_limit", "rate_limit", "credits"]) {
    const decision = afterRun(active(), { reason: "provider_incomplete", failureCode, toolCalls: 2, userQueued: false }, 25);
    assert(decision.action === "pause" && /limit/.test(decision.note), failureCode);
  }
  for (const reason of ["provider_incomplete", "length", "content_filter", "empty_response", "checkpoint_failed"]) {
    const decision = afterRun(active(), { reason, failureCode: "provider_error", toolCalls: 2, userQueued: false }, 25);
    assert(decision.action === "pause" && /error/.test(decision.note), reason);
  }
});

check("a run that did nothing pauses the goal, and so does the cap", () => {
  const idle = afterRun(active(), { reason: "completed", toolCalls: 0, userQueued: false }, 25);
  assert(idle.action === "pause" && /did not do anything new/.test(idle.note));
  assert.deepEqual(afterRun(active({ autoRuns: 4 }), worked, 5), { action: "continue" });
  const capped = afterRun(active({ autoRuns: 5 }), worked, 5);
  assert(capped.action === "pause" && /after 5 runs in a row/.test(capped.note));
});

check("the cap comes from the saved setting, within bounds", () => {
  assert.equal(goalRunCap(10), 10);
  for (const bad of [undefined, null, "10", 0, -3, 2.5, 101, Number.NaN]) assert.equal(goalRunCap(bad), DEFAULT_GOAL_RUNS);
});

check("the note and the continuation name the tool and carry the objective", () => {
  const note = goalNote(active({ runs: 3 }), 25);
  assert(note.includes("Finish the shop") && note.includes("update_goal") && note.includes("run 3") && note.includes("After 25 runs"));
  assert(GOAL_CONTINUATION.includes("update_goal"));
});

check("opening the app starts nothing: active goals wait paused and their queued runs are dropped", () => {
  const chats = [
    { id: "working", goal: active() },
    { id: "unstarted", goal: active({ runs: 0 }) },
    { id: "done", goal: active({ status: "complete", note: "Checked." }) },
    { id: "plain" },
  ];
  const queue = [
    { threadId: "working", origin: "goal" as const },
    { threadId: "unstarted", command: "goal" },
    { threadId: "plain" },
  ];
  const kept = settleGoalsOnStart(chats, queue, 5_000);
  assert.deepEqual(kept, [{ threadId: "unstarted", command: "goal" }, { threadId: "plain" }], "The user's own queued messages stay; Wright's do not.");
  assert.deepEqual([chats[0]!.goal!.status, chats[0]!.goal!.updatedAt], ["paused", 5_000]);
  assert.match(chats[0]!.goal!.note ?? "", /Wright was closed/);
  assert.equal(chats[1]!.goal!.status, "active", "A goal whose first message never ran is still the user's queued request.");
  assert.deepEqual([chats[2]!.goal!.status, chats[2]!.goal!.note], ["complete", "Checked."]);
});

// ── update_goal ──
interface Settled { status: string; summary: string; unverified: boolean }
function harness(options: { goal?: ThreadGoal; strict?: boolean; report?: RunReport | null }) {
  const settled: Settled[] = [];
  const tool = createGoalTool({
    goal: () => options.goal,
    strict: () => options.strict ?? true,
    settle: (_runId, status, summary, unverified) => { settled.push({ status, summary, unverified }); if (options.goal) options.goal.status = status; },
  });
  const call = (params: Record<string, unknown>, runId = "run-1") =>
    tool.execute(params as never, { runId, evidenceReport: () => options.report ?? null } as unknown as ToolExecutionContext) as ToolResult;
  return { tool, call, settled };
}
const unproven: RunReport = { verdict: "not_verified", checks: [], kinds: [{ kind: "scripts", status: "unchecked", changes: 2, reason: "2 scripts changed and nothing ran them afterwards." }] };
const proven: RunReport = { verdict: "verified", checks: ["playtest output"], kinds: [{ kind: "scripts", status: "proven", changes: 2, reason: "Playtest output after the last change: 0 errors." }] };

check("update_goal is a read at every mode and validates its arguments", () => {
  const { tool } = harness({ goal: active() });
  assert.equal(tool.name, "update_goal");
  assert.equal(tool.risk, "read");
  assert.equal(tool.validate!({ status: "complete", summary: "Done and checked." }), null);
  assert.match(tool.validate!({ status: "paused", summary: "x" }) ?? "", /complete.*blocked/);
  assert.match(tool.validate!({ status: "complete", summary: " " }) ?? "", /summary is required/);
  assert.match(tool.validate!({ status: "complete", summary: "x".repeat(601) }) ?? "", /600/);
});

check("with no active goal it changes nothing", () => {
  for (const goal of [undefined, active({ status: "paused" }), active({ status: "complete" })]) {
    const { call, settled } = harness({ goal });
    const result = call({ status: "complete", summary: "Done." });
    assert(!result.ok && result.code === "no_goal");
    assert.equal(settled.length, 0);
  }
});

check("complete is accepted when the run changed nothing or proved its changes", () => {
  for (const report of [null, proven]) {
    const { call, settled } = harness({ goal: active(), report });
    assert(call({ status: "complete", summary: "The shop works." }).ok);
    assert.deepEqual(settled, [{ status: "complete", summary: "The shop works.", unverified: false }]);
  }
});

check("an unproven complete is sent back once, then accepted as unverified", () => {
  const { call, settled } = harness({ goal: active(), report: unproven });
  const first = call({ status: "complete", summary: "The shop works." });
  assert(!first.ok && first.code === "goal_unproven" && /2 scripts changed/.test(first.error) && /unverified/.test(first.error));
  assert.equal(settled.length, 0, "The goal stays active while the agent is sent to check its work.");
  const second = call({ status: "complete", summary: "The shop works; a playtest cannot start here." });
  assert(second.ok && /unverified/.test(second.display));
  assert.deepEqual(settled, [{ status: "complete", summary: "The shop works; a playtest cannot start here.", unverified: true }]);
});

check("another run is sent back afresh, and a mode that asks first is not held to the checks", () => {
  const strict = harness({ goal: active(), report: unproven });
  assert(!strict.call({ status: "complete", summary: "Done." }, "run-a").ok);
  assert(!strict.call({ status: "complete", summary: "Done." }, "run-b").ok, "Each run gets its own reminder.");
  const lenient = harness({ goal: active(), report: unproven, strict: false });
  assert(lenient.call({ status: "complete", summary: "Done." }).ok);
  assert.equal(lenient.settled[0]!.unverified, false);
});

check("blocked records the reason and needs no proof", () => {
  const { call, settled } = harness({ goal: active(), report: unproven });
  const result = call({ status: "blocked", summary: "The place is not published, so the DataStore cannot be tested." });
  assert(result.ok && /starts no further run/.test(result.display));
  assert.deepEqual(settled, [{ status: "blocked", summary: "The place is not published, so the DataStore cannot be tested.", unverified: false }]);
});

check("a goal tied to the plan is not reached while the plan has open items", async () => {
  const goal = newGoal("Build everything in the plan", 1_000, true);
  assert.equal(goal.plan, true);
  assert.match(goalNote({ ...goal, runs: 1 }, 25), /every checklist item in the plan is ticked/);
  assert.doesNotMatch(goalNote({ ...newGoal("Finish the shop", 1_000), runs: 1 }, 25), /checklist item in the plan/);
  let open = ["Systems/Shop: Buying with 100 coins leaves 50", "Core loop: A round starts"];
  const settled: string[] = [];
  const tool = createGoalTool({ goal: () => goal, strict: () => false, settle: (_runId, status) => { settled.push(status); }, openPlanItems: () => open });
  const context = { runId: "run-plan" } as ToolExecutionContext;
  const refused = await tool.execute({ status: "complete", summary: "All built." }, context) as ToolResult;
  assert(!refused.ok && refused.code === "plan_open" && /2 checklist items/.test(refused.error) && /Buying with 100 coins/.test(refused.error));
  assert.deepEqual(settled, []);
  open = [];
  const reached = await tool.execute({ status: "complete", summary: "All built and ticked." }, context) as ToolResult;
  assert(reached.ok);
  assert.deepEqual(settled, ["complete"]);
});

console.log("\nGoal rules passed.");
