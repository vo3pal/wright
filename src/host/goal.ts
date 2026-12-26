/**
 * /goal: a chat's standing objective. While a goal is active, Wright starts
 * the chat's next run itself each time one ends, until the agent reports the
 * goal reached or blocked through update_goal, the user pauses or clears it,
 * or one of the guards below stops it. A goal is saved with its chat and
 * never starts work when the app is opened.
 */
import { verificationReminder, type RunReport } from "../agent/evidence.js";
import type { Tool, ToolExecutionContext, ToolResult } from "../agent/types.js";
import type { ThreadGoal } from "./protocol.js";

/** Runs Wright may start in a row for one goal before it waits for the user. */
export const DEFAULT_GOAL_RUNS = 25;

/** The saved cap (integrations.goal.maxRuns), or the default when it is missing or out of range. */
export function goalRunCap(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 100 ? value : DEFAULT_GOAL_RUNS;
}

export function newGoal(objective: string, now = Date.now(), plan = false): ThreadGoal {
  return { objective, status: "active", setAt: now, updatedAt: now, runs: 0, autoRuns: 0, tokens: 0, ...(plan ? { plan: true } : {}) };
}

/** What the agent is told on every run while the goal is active. It goes at the end of the context, never into the saved history. */
export function goalNote(goal: ThreadGoal, cap: number): string {
  return [
    "GOAL FOR THIS CHAT (set by the user; it stands until it is reached):",
    goal.objective,
    "",
    "Working toward a goal:",
    "- Keep the whole goal. If it cannot be finished in this run, make real progress and end the run: Wright starts your next run itself. Never shrink the goal to what fits in one run.",
    "- Studio may have changed since earlier messages. Read the current state before relying on what they say.",
    "- When everything the goal asks for is true and you have checked it in this run (playtest output, a screenshot, a read of the result), call update_goal with status \"complete\". Probably done is not complete.",
    "- If the same obstacle still stops you after you tried other ways, and only the user can clear it, call update_goal with status \"blocked\" and say what would unblock it.",
    ...(goal.plan ? [
      "- Before each item read its current note, linked rules and style sections with read_plan. For visuals use images:true, then compare the Studio result against the enabled references.",
      "- This goal is the game's plan: it is reached when every checklist item in the plan is ticked. Each run, take the next open item (the GAME PLAN note lists them), mark it doing with update_plan, build it, check it, and tick it with a result.",
      "- An item that cannot be built as written: say why in its note, leave it open, and move to the next. Call update_goal \"blocked\" only when nothing left can be built without the user.",
    ] : []),
    `- This is run ${goal.runs} toward the goal. After ${cap} runs in a row without the user, Wright pauses and waits for them.`,
  ].join("\n");
}

/** The message Wright sends itself to start the next run. */
export const GOAL_CONTINUATION =
  "Continue toward the goal for this chat (the GOAL note above). Say in one line where the work stands, then take the next step. " +
  "If the goal already looks met, check it and call update_goal with status \"complete\".";

export interface GoalRunOutcome {
  /** How the run ended (the agent's termination reason). */
  reason: string;
  /** The failure's code, when it failed (rate_limit, usage_limit, auth, ...). */
  failureCode?: string;
  /** Tool calls the run made, not counting update_goal. */
  toolCalls: number;
  /** A message of the user's is waiting to run in the chat. */
  userQueued: boolean;
}

export type GoalDecision = { action: "continue" } | { action: "pause"; note: string } | { action: "none" };

/** What happens to an active goal when one of its chat's runs ends. */
export function afterRun(goal: ThreadGoal, outcome: GoalRunOutcome, cap: number): GoalDecision {
  if (goal.status !== "active") return { action: "none" };
  // The user is steering: their message runs next, and the goal carries on after it.
  if (outcome.userQueued) return { action: "none" };
  if (outcome.reason === "stopped" || outcome.reason === "indeterminate") return { action: "pause", note: "Paused when the run was stopped." };
  if (outcome.reason !== "completed" && outcome.reason !== "iteration_limit") {
    const limited = outcome.failureCode === "usage_limit" || outcome.failureCode === "rate_limit" || outcome.failureCode === "credits";
    return { action: "pause", note: limited ? "Paused: the model provider's limit was reached." : "Paused: the last run ended with an error." };
  }
  // A run that touched nothing is waiting on the user, or going round in circles.
  if (outcome.reason === "completed" && outcome.toolCalls === 0) return { action: "pause", note: "Paused: the last run did not do anything new." };
  if (goal.autoRuns >= cap) return { action: "pause", note: `Paused after ${cap} runs in a row. Resume to keep going.` };
  return { action: "continue" };
}

export interface GoalToolHost {
  /** The goal of the chat a run belongs to. */
  goal: (runId: string) => ThreadGoal | undefined;
  /** Whether "complete" must be backed by this run's own checks: verification is on Require and the run may change Studio unasked. */
  strict: (runId: string) => boolean;
  /** Record the agent's report. */
  settle: (runId: string, status: "complete" | "blocked", summary: string, unverified: boolean) => void;
  /** Checklist items of the game's plan that are not ticked, as "Note: item", for a goal tied to the plan. */
  openPlanItems?: (runId: string) => string[];
}

const MAX_SUMMARY_CHARS = 600;
/** Runs whose first unproven "complete" was sent back; a run only needs its own entry while it lasts. */
const REMEMBERED_RUNS = 64;

/** update_goal: the only way a goal becomes complete or blocked. Pausing, resuming and clearing belong to the user. */
export function createGoalTool(host: GoalToolHost): Tool {
  const sentBack = new Set<string>();
  return {
    name: "update_goal",
    risk: "read",
    description:
      "Report on this chat's goal, when it has one (a GOAL note in your context says so). " +
      "status \"complete\": everything the goal asks for is true and you checked it in this run. status \"blocked\": you cannot go further without the user. " +
      "Never call it to report progress: while a goal is active Wright starts your next run by itself.",
    parameters: [
      { name: "status", type: "string", required: true, description: "\"complete\" or \"blocked\".", schema: { type: "string", enum: ["complete", "blocked"] } },
      { name: "summary", type: "string", required: true, description: `Complete: what is now true and how you checked it. Blocked: what stops you and what would unblock it. At most ${MAX_SUMMARY_CHARS} characters.` },
    ],
    example: '{ "status": "complete", "summary": "The shop opens from the HUD and all six items can be bought; a playtest ran with no errors." }',
    validate: (params) => {
      if (params.status !== "complete" && params.status !== "blocked") return "status must be \"complete\" or \"blocked\".";
      if (typeof params.summary !== "string" || !params.summary.trim()) return "summary is required: what is true now, or what is blocking you.";
      if (params.summary.length > MAX_SUMMARY_CHARS) return `Keep summary within ${MAX_SUMMARY_CHARS} characters.`;
      return null;
    },
    execute: (params, context?: ToolExecutionContext): ToolResult => {
      const runId = context?.runId ?? "";
      const goal = host.goal(runId);
      if (!goal || goal.status !== "active") return { ok: false, code: "no_goal", error: "This chat has no active goal, so there is nothing to update. Finish your answer normally." };
      const summary = String(params.summary).trim();
      if (params.status === "blocked") {
        host.settle(runId, "blocked", summary, false);
        return { ok: true, display: "Goal marked blocked. Tell the user what is in the way and what would unblock it. Wright waits for them and starts no further run." };
      }
      // A goal tied to the plan is the plan: it is not reached while the plan says something is still to do.
      const open = goal.plan ? host.openPlanItems?.(runId) ?? [] : [];
      if (open.length > 0) {
        return { ok: false, code: "plan_open", error:
          `Not marked complete: the plan still has ${open.length} checklist item${open.length === 1 ? "" : "s"} that ${open.length === 1 ? "is" : "are"} not ticked: ${open.slice(0, 6).join("; ")}${open.length > 6 ? "; and more" : ""}. ` +
          "Build the next one and tick it with update_plan. If an item will not be built, the user removes it from the plan; if nothing left can be built without them, call update_goal with status \"blocked\"." };
      }
      const report: RunReport | null = context?.evidenceReport?.() ?? null;
      const missing = host.strict(runId) ? verificationReminder(report, new Set()) : null;
      if (missing && !sentBack.has(runId)) {
        sentBack.add(runId);
        if (sentBack.size > REMEMBERED_RUNS) sentBack.delete(sentBack.values().next().value!);
        return { ok: false, code: "goal_unproven", error:
          `Not marked complete yet. ${missing.text}\n` +
          "Then call update_goal again. If a check truly cannot be done here, call it again and say why in the summary: the goal is then recorded as complete but unverified." };
      }
      host.settle(runId, "complete", summary, !!missing);
      return { ok: true, display: `Goal marked complete${missing ? " (unverified: part of this run's work was not checked)" : ""}. Give the user your final summary now. Wright starts no further run.` };
    },
  };
}

/**
 * Opening the app never starts work: goals that were active wait, paused, for
 * the user, and the runs Wright had queued for them are dropped. The exception
 * is a goal whose first message is still waiting for its place to connect,
 * which is the user's own queued request. Returns the queue to keep.
 */
export function settleGoalsOnStart<Entry extends { threadId: string; command?: string; origin?: "goal" }>(
  chats: ReadonlyArray<{ id: string; goal?: ThreadGoal }>, queue: readonly Entry[], now = Date.now(),
): Entry[] {
  const unstarted = new Set(queue.filter((entry) => entry.command === "goal").map((entry) => entry.threadId));
  for (const chat of chats) {
    if (chat.goal?.status !== "active" || unstarted.has(chat.id)) continue;
    Object.assign(chat.goal, { status: "paused", note: "Paused when Wright was closed. Resume to keep going.", updatedAt: now });
  }
  return queue.filter((entry) => entry.origin !== "goal");
}
