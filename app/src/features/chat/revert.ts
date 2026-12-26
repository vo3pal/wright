/**
 * Which changes Wright can undo itself, and how. Script
 * edits restore the captured previous source; scripts and instances this turn
 * created are deleted. The host refuses when Studio changed since, so a later
 * edit is never overwritten. Deletes and property changes are not covered:
 * those point to Studio's own undo.
 */
import { hostClient } from "@/bridge/client";
import type { HostCommand } from "@/protocol/messages";
import type { ChangeCard } from "@/state/turnReducer";

type RevertChange = Extract<HostCommand, { type: "revert_change" }>["change"];

export function revertChangeFor(card: ChangeCard): RevertChange | null {
  if (card.status !== "done" || card.deleted || card.skipped || card.indeterminate) return null;
  if (card.isScript) {
    if (card.afterSource === undefined) return null;
    if (card.isNew) return { kind: "created_script", path: card.path, afterSource: card.afterSource };
    if (card.beforeSource === undefined || card.beforeSource === card.afterSource) return null;
    return { kind: "script", path: card.path, previousSource: card.beforeSource, afterSource: card.afterSource };
  }
  if (card.isNew && !card.reparented) return { kind: "created_instance", path: card.path };
  return null;
}

export async function revertChange(change: RevertChange, threadId?: string): Promise<void> {
  const ack = await hostClient.request({ type: "revert_change", change, threadId });
  if (!ack.ok) throw new Error(ack.error ?? "Studio refused the revert.");
}
