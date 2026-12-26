import type { ToolCallState, Turn, TurnItem } from "@/state/turnReducer";
import { TOOL_CATEGORIES } from "@/state/turnReducer";
import { STUDIO_GENERATORS } from "./generatorSetup";

type InspectItem = Extract<TurnItem, { kind: "tool" }>;
export type InspectGroupItem = InspectItem | Extract<TurnItem, { kind: "reasoning" }>;
export type TranscriptEntry =
  | { kind: "item"; item: TurnItem }
  | { kind: "inspect-group" | "work-group"; items: InspectGroupItem[] };

/** Fold adjacent reads, script scans and thoughts together in transcript order.
 * Visible prose and other tool cards still split groups. */
export function groupTranscriptItems(turn: Turn, showReasoning = true): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let pending: InspectGroupItem[] = [];
  const flush = () => {
    if (pending.length > 1 && pending.some((item) => item.kind === "tool")) {
      const hasMulti = pending.some((item) => item.kind === "tool" && turn.toolCalls[item.toolCallId]?.category === "multi");
      entries.push({ kind: hasMulti ? "work-group" : "inspect-group", items: pending });
    } else {
      for (const item of pending) entries.push({ kind: "item", item });
    }
    pending = [];
  };

  for (const item of turn.items) {
    if (item.kind === "reasoning" && !showReasoning) continue;
    // Some providers emit separator whitespace between parallel tool calls.
    // It has no visible transcript row and must not split one inspection group.
    if (item.kind === "prose" && item.text.trim().length === 0) continue;
    const call = item.kind === "tool" ? turn.toolCalls[item.toolCallId] : undefined;
    // An announced but not-yet-published call has no row in the transcript,
    // so it should not split two visible inspections while tools stream in.
    if (call && !shouldPublishActivity(turn, call)) continue;
    const isScriptScan = call?.category === "verify" &&
      (call.name === "scan_script" || call.name === "scan_scripts");
    // A call that returned a picture gets its own row, so the picture shows.
    const hasMedia = call?.result?.ok === true && (call.result.media?.length ?? 0) > 0;
    // Commands (run_luau) sit in the same group as reads and inspections.
    // An upload leaves the computer and cannot be undone, so it is never folded into a group.
    // A generation takes a minute and uses the user's Roblox allowance, so it has a row of its own too.
    // A finished plan is a card the user acts on, never a line inside a group.
    if (call && !hasMedia && call.name !== "upload_asset" && call.name !== "install_module" && call.name !== "generate_image" && call.name !== "finish_plan" && !STUDIO_GENERATORS.has(call.name) && (call.category === "inspect" || call.category === "multi" || call.category === "luau" || isScriptScan) && shouldPublishActivity(turn, call)) {
      pending.push(item as InspectItem);
      continue;
    }
    if (item.kind === "reasoning") {
      pending.push(item);
      continue;
    }
    flush();
    entries.push({ kind: "item", item });
  }
  flush();
  return entries;
}

/** The newest inspection group stays open until a later visible item arrives. */
export function shouldAutoOpenInspectGroup(turn: Turn, entries: readonly TranscriptEntry[], index: number): boolean {
  return index === entries.length - 1 && (entries[index]?.kind === "work-group" ||
    turn.status === "running" && entries[index]?.kind === "inspect-group");
}

/** Completion does not close multi. Only a later visible transcript entry does. */
export function shouldAutoOpenMultiGroup(turn: Turn, entries: readonly TranscriptEntry[], index: number): boolean {
  const entry = entries[index];
  return index === entries.length - 1 && entry?.kind === "item" && entry.item.kind === "tool" &&
    turn.toolCalls[entry.item.toolCallId]?.category === "multi";
}

export function shouldPublishActivity(turn: Turn, call: ToolCallState): boolean {
  if (call.folded || !call.name) return false;
  // Durable memory is recorded for replay, but it is not a user-visible plan.
  // Check the name too so already-reduced chats update correctly during HMR.
  if (call.category === "internal" || TOOL_CATEGORIES[call.name] === "internal") return false;
  if (call.category === "inspect" || call.category === "verify") {
    return call.status === "running" || call.status === "done" || call.status === "failed";
  }
  if (call.category === "change") {
    return Object.values(turn.cards).some((card) => card.activityId === call.activityId) ||
      call.status === "failed";
  }
  if (call.category === "runtime") return call.name === "start_playtest";
  if (call.category === "plan") return call.status !== "announced";
  if (call.category === "bulk" && call.phase === "collecting") return (call.argumentChars ?? 0) > 0;
  return call.status !== "announced";
}

export function pendingToolLabel(call: ToolCallState): string {
  if (!call.name) return "Working…";
  if (call.name === "create_ui_tree") {
    return call.phase === "collecting" ? "Preparing UI tree…" : call.phase === "queued" ? "UI tree ready"
      : call.phase === "running" ? "Creating UI tree…" : call.phase === "cancelled" ? "UI creation cancelled"
      : call.phase === "unconfirmed" ? "UI creation unconfirmed" : call.phase === "failed" ? "UI creation failed" : "Created UI tree";
  }
  const verb = call.phase === "collecting" ? "Preparing" : call.phase === "queued" ? "Ready to run"
    : call.phase === "running" ? "Running" : call.phase === "cancelled" ? "Cancelled"
    : call.phase === "unconfirmed" ? "Unconfirmed" : call.phase === "failed" ? "Failed" : "Ran";
  return `${verb} ${call.name.replaceAll("_", " ")}`;
}

export function hasExplanatoryActivity(turn: Turn, showReasoning = true): boolean {
  return turn.items.some((item) => {
    if (item.kind === "compaction") return item.status === "running";
    if (item.kind === "reasoning") return showReasoning && item.streaming;
    if (item.kind === "prose") return item.streaming && item.text.trim().length > 0;
    if (item.kind !== "tool") return false;
    const call = turn.toolCalls[item.toolCallId];
    return !!call && shouldPublishActivity(turn, call) &&
      (call.phase === "collecting" || call.phase === "queued" || call.phase === "running");
  });
}

/** `manual`: the user asked for it with /compact. */
export function compactionLabel(status: Extract<TurnItem, {kind: "compaction"}>["status"], manual = false): string {
  switch (status) {
    case "running": return "Compacting context…";
    case "completed": return manual ? "Context compacted" : "Context automatically compacted";
    case "unchanged": return manual ? "Nothing to compact: the context is already small" : "Context could not be reduced further";
    case "cancelled": return "Context compaction interrupted";
    case "failed": return "Context compaction failed";
  }
}
