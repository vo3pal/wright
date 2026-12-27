/**
 * The chat's goal, as the first segment of the pill above the composer: a
 * dartboard and how long the goal has been running (or Paused, Blocked,
 * Reached). Clicking it opens the Goal side panel, where the objective is
 * edited and the controls that belong to the user live. Only the agent
 * reports a goal reached.
 */
import { useEffect, useState } from "react";
import { Target } from "lucide-react";
import type { ThreadGoal } from "@/protocol/messages";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { activePanel, listGroups } from "@/features/workspace/layoutModel";

/** One line saying where a goal stands. */
export function goalStatusLine(goal: ThreadGoal): string {
  const runs = `${goal.runs} ${goal.runs === 1 ? "run" : "runs"}`;
  switch (goal.status) {
    case "active": return goal.runs === 0 ? "Starting" : `Working toward it · ${runs} so far`;
    case "paused": return goal.note ?? "Paused";
    case "blocked": return `Blocked: ${goal.note ?? "it needs you"}`;
    case "complete": return `Reached in ${runs}${goal.unverified ? ", not fully checked" : ""}${goal.note ? `: ${goal.note}` : ""}`;
  }
}

/** "42s", "3m 05s", "1h 12m". */
export function elapsedText(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** What the segment says after its icon. */
export function goalPillText(goal: ThreadGoal, now: number): string {
  switch (goal.status) {
    case "active": return elapsedText(now - goal.setAt);
    case "paused": return "Paused";
    case "blocked": return "Blocked";
    case "complete": return "Reached";
  }
}

/** Ticks once a second while `on`, for a running clock. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [on]);
  return now;
}

export function GoalSegment({ goal }: { goal: ThreadGoal }) {
  const now = useNow(goal.status === "active");
  const text = goalPillText(goal, now);
  const open = useLayoutStore((state) => listGroups(state.layout).some((group) => activePanel(group)?.kind === "goal"));
  return (
    <button type="button" className={`run-pill-segment goal-segment is-${goal.status}`} aria-pressed={open}
      aria-label={`Goal: ${goal.objective}. ${goal.status === "active" ? `Running for ${text}` : text}. Open the goal panel`}
      title={goal.objective}
      onClick={() => useLayoutStore.getState().showSidePanel("goal")}>
      <Target size={15} strokeWidth={1.8} aria-hidden="true" className="goal-segment-icon" />
      <span>{text}</span>
    </button>
  );
}
