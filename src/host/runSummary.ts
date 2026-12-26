import type { AgentResult } from "../agent/agent.js";

/** Classify an iteration-limited run for the desktop's completion summary. */
export function terminationHealth(result: Pick<AgentResult, "terminationReason" | "turnLog">): string | undefined {
  if (result.terminationReason !== "iteration_limit") return undefined;
  const recentTools = result.turnLog.slice(-3).filter((turn) => turn.action.kind === "tool_call");
  const errors = recentTools.filter((turn) => turn.toolResult && !turn.toolResult.ok).length;
  const names = recentTools.flatMap((turn) => turn.action.kind === "tool_call" ? [turn.action.name] : []);
  if (recentTools.length === 0) return "unknown";
  if (errors >= 2) return "stuck_errors";
  if (names.length >= 2 && names.every((name) => name === names[0])) return "stuck_repeating";
  if (errors === 0 && recentTools.length >= 2) return "converging";
  return "mixed";
}
