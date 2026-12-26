import type { HostCommand } from "@/protocol/messages";
import type { Turn } from "@/state/turnReducer";

export type Request = HostCommand extends infer Command ? Command extends { id: string } ? Omit<Command, "id"> : never : never;

/** The host command that sends a turn's message again the way it was first sent: as the slash command it was, if it was one. */
export function resendRequest(turn: Turn, threadId: string): Request {
  if (turn.command === "compact") return { type: "compact_thread", threadId, ...(turn.userText ? { instructions: turn.userText } : {}) };
  if (turn.command === "goal") return { type: "goal", threadId, action: "set", objective: turn.userText };
  // A run Wright started for the goal has no message of its own: trying it again is resuming the goal.
  if (turn.origin === "goal") return { type: "goal", threadId, action: "resume" };
  return {
    type: "run", threadId, text: turn.userText, references: turn.references, attachments: turn.attachments,
    ...(turn.cloud && { cloud: turn.cloud, access: "read_only" as const }),
    ...(turn.command ? { command: turn.command } : {}),
  };
}

/** A turn that asked the agent for nothing: there is no task for "Continue" to pick up. */
export function isOperationTurn(turn: Turn): boolean {
  return turn.command === "compact";
}

/** What carries on after a turn that ended early: the goal for a goal's run, otherwise a "Continue" message. */
export function continueRequest(turn: Turn, threadId: string): Request {
  return turn.origin === "goal" || turn.command === "goal"
    ? { type: "goal", threadId, action: "resume" }
    : { type: "run", threadId, text: "Continue", references: [], attachments: [],
        ...(turn.cloud && { cloud: turn.cloud, access: "read_only" as const }) };
}

/** What the turn's message reads as in a list: its words, or the command it was. */
export function turnLabel(turn: Turn): string {
  if (turn.origin === "goal") return "Continuing toward the goal";
  return [turn.command ? `/${turn.command}` : "", turn.userText].filter(Boolean).join(" ");
}
