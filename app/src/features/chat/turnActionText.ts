import { terminalMessage, type Turn } from "@/state/turnReducer";
import { portableReply } from "@/lib/richReply";

/** The reply as the user read it: visible prose only, in arrival order. */
export function turnReplyText(turn: Turn): string {
  const parts: string[] = [];
  for (const item of turn.items) {
    if (item.kind === "prose" && item.text.trim()) parts.push(item.text.trim());
  }
  return portableReply(parts.join("\n\n"), turn);
}

/** Exact terminal error shown in the transcript, suitable for the clipboard. */
export function turnErrorText(turn: Turn): string | null {
  if (turn.status !== "failed" && turn.status !== "indeterminate") return null;
  return terminalMessage(turn);
}
