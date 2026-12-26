// Approval cards and tool pictures in the event-sourced turn model.
import assert from "node:assert/strict";
import type { AgentEvent, AgentEventPayload } from "@/protocol/agentEvents";
import { normalizeAccessMode } from "@/protocol/messages";
import { groupTranscriptItems } from "@/features/chat/presentation/activityModel";
import { applyAgentEvent, createTurn, type Turn } from "./turnReducer";

let sequence = 0;
function apply(turn: Turn, payload: AgentEventPayload): void {
  sequence += 1;
  applyAgentEvent(turn, { ...payload, sessionId: "s", runId: turn.runId, sequence, timestamp: 1_000 + sequence } as AgentEvent);
}

function announce(turn: Turn, toolCallId: string, name: string, index = 0): void {
  const queueId = `q-${toolCallId}`;
  apply(turn, { type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "a1" });
  apply(turn, { type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "a1", queueId, index });
  apply(turn, { type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "a1", queueId, index, toolCallId, name });
}

const summary = { title: "Make a Trees folder", preview: { language: "lua", text: "return 1" } };

// Approved: the card waits, then the tool's own row takes over.
{
  const turn = createTurn("run-1", "add trees", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-1", "run_luau");
  apply(turn, { type: "approval_requested", turn: 1, toolCallId: "call-1", approvalId: "ap-1", name: "run_luau", risk: "edit", summary });
  assert.equal(turn.approvals?.["call-1"]?.status, "waiting");
  assert.equal(turn.toolCalls["call-1"]?.status, "ready", "a call waiting for approval has not started");
  apply(turn, { type: "approval_resolved", turn: 1, toolCallId: "call-1", approvalId: "stale", outcome: "denied" });
  assert.equal(turn.approvals?.["call-1"]?.status, "waiting", "an answer for another request is ignored");
  apply(turn, { type: "approval_resolved", turn: 1, toolCallId: "call-1", approvalId: "ap-1", outcome: "approved_run" });
  assert.equal(turn.approvals?.["call-1"]?.status, "approved_run");
  apply(turn, { type: "tool_start", turn: 1, toolCallId: "call-1", ordinal: 1, name: "run_luau", params: { code: "return 1" } });
  apply(turn, { type: "tool_end", turn: 1, toolCallId: "call-1", ordinal: 1, name: "run_luau", params: { code: "return 1" }, ok: true, durationMs: 5, preview: "Ran.",
    result: { ok: true, display: "Ran.", media: [{ id: "a".repeat(24), mediaType: "image/png", bytes: 10 }] } });
  assert.equal(turn.toolCalls["call-1"]?.phase, "succeeded");
  assert.equal(turn.items.filter((item) => item.kind === "notice").length, 0, "an approved call leaves no notice");
  const result = turn.toolCalls["call-1"]?.result;
  assert.ok(result?.ok && result.media?.length === 1, "media references survive the reducer");
}

// Declined: a note in transcript order, no failed row, no change card.
{
  const turn = createTurn("run-2", "write a script", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  // Arguments stream between the announcement and the ready call.
  apply(turn, { type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "a1" });
  apply(turn, { type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "a1", queueId: "q-call-2", index: 0 });
  apply(turn, { type: "tool_call_delta", turn: 1, attempt: 1, attemptId: "a1", queueId: "q-call-2", index: 0, name: "create_script", argumentChars: 40,
    scriptDraft: { kind: "script", operation: "create", revision: 1, complete: true, parentPath: "ServerScriptService", name: "Main", scriptType: "Script", source: "print(1)" } });
  apply(turn, { type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "a1", queueId: "q-call-2", index: 0, toolCallId: "call-2", name: "create_script" });
  assert.equal(Object.keys(turn.cards).length, 1, "the proposed script is visible while the user decides");
  apply(turn, { type: "approval_requested", turn: 1, toolCallId: "call-2", approvalId: "ap-2", name: "create_script", risk: "edit", summary: { title: "Create script ServerScriptService.Main" } });
  apply(turn, { type: "approval_resolved", turn: 1, toolCallId: "call-2", approvalId: "ap-2", outcome: "denied" });
  apply(turn, { type: "tool_end", turn: 1, toolCallId: "call-2", ordinal: 1, name: "create_script", params: {}, ok: false, durationMs: 0, preview: "declined",
    result: { ok: false, code: "permission_denied", error: "The user declined this action, so it did not run." } });
  const call = turn.toolCalls["call-2"]!;
  assert.equal(call.phase, "cancelled", "a declined call is not a failure");
  assert.equal(call.folded, true, "the note replaces the tool row");
  assert.equal(Object.keys(turn.cards).length, 0, "a declined script leaves no change card");
  const notice = turn.items.find((item) => item.kind === "notice");
  assert.ok(notice?.kind === "notice" && notice.tone === "muted" && notice.text === "You declined: Create script ServerScriptService.Main");
}

// A call that waits for a sign-in instead of a yes: the card knows what to connect, and a cancel reads as one.
{
  const turn = createTurn("run-connect", "make a coin icon", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-c", "generate_image");
  apply(turn, { type: "approval_requested", turn: 1, toolCallId: "call-c", approvalId: "ap-c", name: "generate_image", risk: "irreversible",
    summary: { title: "Connect ChatGPT to generate an icon" }, connect: "chatgpt" });
  assert.equal(turn.approvals?.["call-c"]?.connect, "chatgpt", "the card is told which sign-in the call waits for");
  assert.equal(turn.toolCalls["call-c"]?.status, "ready", "a call waiting for a sign-in has not started");
  apply(turn, { type: "approval_resolved", turn: 1, toolCallId: "call-c", approvalId: "ap-c", outcome: "denied" });
  apply(turn, { type: "tool_end", turn: 1, toolCallId: "call-c", ordinal: 1, name: "generate_image", params: {}, ok: false, durationMs: 0, preview: "not connected",
    result: { ok: false, code: "permission_denied", error: "The user chose not to connect a ChatGPT subscription, so no picture was made." } });
  const call = turn.toolCalls["call-c"]!;
  assert.equal(call.phase, "cancelled", "a cancelled sign-in is not a failure");
  assert.equal(call.folded, true, "the note replaces the tool row");
  const notice = turn.items.find((item) => item.kind === "notice");
  assert.ok(notice?.kind === "notice" && notice.tone === "muted" && notice.text === "You cancelled: Connect ChatGPT to generate an icon");

  const ordinary = createTurn("run-plain", "make a coin icon", 1_000);
  apply(ordinary, { type: "run_start", model: "m" });
  announce(ordinary, "call-p", "generate_image");
  apply(ordinary, { type: "approval_requested", turn: 1, toolCallId: "call-p", approvalId: "ap-p", name: "generate_image", risk: "irreversible", summary: { title: "Generate an icon with ChatGPT" } });
  assert.equal(ordinary.approvals?.["call-p"]?.connect, undefined, "an ordinary approval names no sign-in");
}

// A run that ends while a card waits cannot be answered any more.
{
  const turn = createTurn("run-3", "upload it", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-3", "upload_asset");
  apply(turn, { type: "approval_requested", turn: 1, toolCallId: "call-3", approvalId: "ap-3", name: "upload_asset", risk: "irreversible", summary: { title: "Upload tree.png" } });
  apply(turn, { type: "run_end", completed: false, reason: "stopped" });
  assert.equal(turn.approvals?.["call-3"]?.status, "cancelled");
  assert.equal(turn.status, "stopped");
}

// A read that returned a picture keeps its own row instead of folding into a group.
{
  const turn = createTurn("run-4", "look", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  for (const [index, id] of ["read-a", "read-b"].entries()) {
    announce(turn, id, "get_selection", index);
    apply(turn, { type: "tool_start", turn: 1, toolCallId: id, ordinal: index + 1, name: "get_selection", params: {} });
    apply(turn, { type: "tool_end", turn: 1, toolCallId: id, ordinal: index + 1, name: "get_selection", params: {}, ok: true, durationMs: 1, preview: "ok",
      result: id === "read-b" ? { ok: true, display: "ok", media: [{ id: "b".repeat(24), mediaType: "image/jpeg", bytes: 5 }] } : { ok: true, display: "ok" } });
  }
  const entries = groupTranscriptItems(turn);
  assert.ok(entries.every((entry) => entry.kind === "item"), "a picture-bearing read is not folded into an inspection group");
}

assert.equal(normalizeAccessMode("ask"), "read_only");
assert.equal(normalizeAccessMode("full_auto"), "full_auto");
assert.equal(normalizeAccessMode(42), "auto");

console.log("approvals reducer smoke: ok");
