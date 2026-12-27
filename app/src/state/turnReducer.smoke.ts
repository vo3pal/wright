import assert from "node:assert/strict";
import { produce } from "immer";
import type { AgentEvent, ToolResult } from "@/protocol/agentEvents";
import "./streaming.smoke";
import { formatReasoningDuration } from "@/lib/format";
import { normalizeReasoningText } from "@/lib/reasoningText";
import { turnErrorText } from "@/features/chat/turnActionText";
import { studioReferenceClasses } from "@/lib/studioReferenceClasses";
import { groupTranscriptItems, pendingToolLabel, shouldAutoOpenInspectGroup, shouldPublishActivity } from "@/features/chat/presentation/activityModel";
import { inspectionClass } from "@/features/chat/cards/inspectionClass";
import { TOOL_CATEGORIES, appendPlaytestLogs, applyAgentEvent, applyPlaytestReconciliation, createTurn, inspectLabel, terminalMessage } from "./turnReducer";
import { generatedPictures } from "@/features/chat/cards/generatedImages";

const turn = createTurn("run-1", "hello", Date.now());
const context = {
  sessionId: "session-1",
  runId: "run-1",
  sequence: 1,
  timestamp: Date.now(),
};
const failure = "The model provider rejected this request (HTTP 401).";

{
  const cli = createTurn("cli", "Plan", 1000);
  const step = { ...context, runId: "cli", turn: 1, ordinal: 1, name: "finish_plan", params: {}, toolCallId: "cli-review" };
  applyAgentEvent(cli, { ...step, type: "tool_start" });
  applyAgentEvent(cli, { ...step, type: "tool_end", ok: true, durationMs: 10, preview: "", result: {
    ok: true, display: "", data: { summary: "Shop review" },
  } });
  applyAgentEvent(cli, { ...context, runId: "cli", type: "run_end", completed: true, reason: "completed" });
  assert(cli.toolCalls[step.toolCallId]?.result?.ok, "Unannounced CLI reviews survive replay.");
}

applyAgentEvent(turn, { ...context, type: "run_failure", turn: 1, message: failure } as AgentEvent);
applyAgentEvent(turn, { ...context, sequence: 2, type: "run_end", completed: false, reason: "provider_incomplete" } as AgentEvent);

const duplicateFailureNotice = turn.items.some(
  (item) => item.kind === "notice" && item.tone === "error" && item.text === failure,
);
if (duplicateFailureNotice || terminalMessage(turn) !== failure) {
  console.error("  FAIL - provider failure should render once as the terminal message");
  process.exitCode = 1;
} else {
  console.log("  ok   - provider failure renders once as the terminal message");
}

if (turnErrorText(turn) !== failure) {
  console.error("  FAIL - failed turns should expose the displayed error to Copy error");
  process.exitCode = 1;
} else {
  console.log("  ok   - Copy error uses the exact displayed terminal error");
}

const stepLimitedTurn = createTurn("run-step-limit", "inspect", Date.now());
stepLimitedTurn.status = "failed";
stepLimitedTurn.terminationReason = "iteration_limit";
stepLimitedTurn.terminationHealth = "converging";
if (terminalMessage(stepLimitedTurn) !== "Continue when ready.") {
  console.error("  FAIL - step-limited turns should announce the continuation action");
  process.exitCode = 1;
} else {
  console.log("  ok   - step-limited turns announce the continuation action");
}

const checkpointFailedTurn = createTurn("run-checkpoint-failed", "finish", Date.now());
applyAgentEvent(checkpointFailedTurn, {...context, runId: "run-checkpoint-failed", type: "run_end", completed: false, reason: "checkpoint_failed"} as AgentEvent);
if (checkpointFailedTurn.status !== "failed" || !terminalMessage(checkpointFailedTurn)?.includes("could not save")) {
  console.error("  FAIL - checkpoint failure must remain a failed task with a storage diagnostic");
  process.exitCode = 1;
} else {
  console.log("  ok   - checkpoint failure remains failed with a storage diagnostic");
}

const referenceIconTurn = createTurn("run-reference-icons", "inspect the map", Date.now());
referenceIconTurn.toolCalls.tree = {
  activityId: "run-reference-icons:attempt-1:tree",
  attemptId: "attempt-1",
  ordinal: 0,
  toolCallId: "tree",
  queueId: "tree",
  name: "get_tree",
  category: "inspect",
  status: "done",
  phase: "succeeded",
  params: {},
  folded: false,
  result: {
    ok: true,
    display: "Instance tree",
    data: {
      name: "Workspace",
      class: "Workspace",
      path: "Workspace",
      children: [
        { name: "Baseplate", class: "Part", path: "Workspace.Baseplate" },
        { name: "Terrain", class: "Terrain", path: "Workspace.Terrain" },
      ],
    },
  },
};
referenceIconTurn.toolCalls.generic = {
  ...referenceIconTurn.toolCalls.tree,
  activityId: "run-reference-icons:attempt-1:generic",
  toolCallId: "generic",
  queueId: "generic",
  ordinal: 1,
  result: { ok: true, display: "Edited Baseplate", data: { path: "Workspace.Baseplate", class: "Instance" } },
};
referenceIconTurn.toolCalls.properties = {
  ...referenceIconTurn.toolCalls.tree,
  activityId: "run-reference-icons:attempt-1:properties",
  toolCallId: "properties",
  queueId: "properties",
  ordinal: 2,
  name: "get_properties",
  params: { path: "Workspace.Detail" },
  result: { ok: true, display: "Properties", data: { Name: "Detail", ClassName: "MeshPart" } },
};
const referenceClasses = studioReferenceClasses(referenceIconTurn);
if (referenceClasses.get("Workspace.Baseplate") !== "Part" || referenceClasses.get("Workspace.Terrain") !== "Terrain" || referenceClasses.get("Workspace.Detail") !== "MeshPart") {
  console.error("  FAIL - assistant Studio links should inherit verified instance classes");
  process.exitCode = 1;
} else {
  console.log("  ok   - assistant Studio links inherit verified instance classes");
}

const scriptIconCall = {
  ...referenceIconTurn.toolCalls.tree,
  name: "read_script",
  params: { path: "Workspace.Client" },
  result: { ok: true as const, display: "source", data: { path: "Workspace.Client", className: "LocalScript" } },
};
const instanceIconCall = {
  ...referenceIconTurn.toolCalls.tree,
  params: { path: "Workspace.Baseplate" },
  result: { ok: true as const, display: "Baseplate", data: { path: "Workspace.Baseplate" } },
};
if (inspectionClass(scriptIconCall, referenceClasses) !== "LocalScript" ||
    inspectionClass(instanceIconCall, referenceClasses) !== "Part") {
  console.error("  FAIL - inspection rows should use verified Roblox class icons");
  process.exitCode = 1;
} else {
  console.log("  ok   - inspection rows use verified Roblox class icons");
}

const groupedTurn = createTurn("run-grouped-inspections", "inspect these", Date.now());
for (const [index, name] of ["get_studio_mode", "get_properties", "get_properties_tree", "read_script"].entries()) {
  const id = `inspect-${index}`;
  groupedTurn.toolCalls[id] = {
    activityId: `group:${id}`,
    attemptId: "attempt-1",
    ordinal: index,
    toolCallId: id,
    queueId: id,
    name,
    category: "inspect",
    status: "done",
    phase: "succeeded",
    params: { path: "Workspace.Plane" },
    folded: false,
    result: { ok: true, display: `Result ${index}` },
  };
  groupedTurn.items.push({ id, kind: "tool", toolCallId: id });
  if (index === 0) {
    groupedTurn.toolCalls.pending = {
      activityId: "group:pending",
      attemptId: "attempt-1",
      ordinal: 99,
      toolCallId: "pending",
      queueId: "pending",
      name: "",
      category: "unknown",
      status: "announced",
      phase: "collecting",
      params: {},
      folded: false,
    };
    groupedTurn.items.push({ id: "pending", kind: "tool", toolCallId: "pending" });
  }
  if (index === 2) groupedTurn.items.push({ id: "prose-divider", kind: "prose", attemptId: "attempt-1", text: "Now read the script", streaming: false });
}
const groupedEntries = groupTranscriptItems(groupedTurn);
if (
  groupedEntries.length !== 3 ||
  groupedEntries[0]?.kind !== "inspect-group" || groupedEntries[0].items.length !== 3 ||
  groupedEntries[1]?.kind !== "item" || groupedEntries[1].item.kind !== "prose" ||
  groupedEntries[2]?.kind !== "item" || groupedEntries[2].item.kind !== "tool" ||
  inspectLabel("get_properties_tree", { path: "Workspace.Plane" }) !== "View Plane properties"
) {
  console.error("  FAIL - adjacent reads group without swallowing prose or single reads");
  process.exitCode = 1;
} else {
  console.log("  ok   - adjacent reads group without swallowing prose or single reads");
}

const thoughtGroupTurn = createTurn("run-thought-inspections", "inspect scripts", Date.now());
for (const id of ["read-a", "read-b"]) {
  thoughtGroupTurn.toolCalls[id] = {
    ...groupedTurn.toolCalls["inspect-3"]!,
    activityId: `thought:${id}`,
    toolCallId: id,
    queueId: id,
  };
}
const thought = (id: string) => ({
  id,
  kind: "reasoning" as const,
  attemptId: "attempt-1",
  text: "Checking the script.",
  streaming: false,
  startedAt: 1_000,
  durationMs: 1_000,
  effort: "medium" as const,
});
thoughtGroupTurn.items.push(
  thought("thinking-before"),
  { id: "read-a", kind: "tool", toolCallId: "read-a" },
  thought("thinking-between"),
  { id: "read-b", kind: "tool", toolCallId: "read-b" },
  thought("thinking-after"),
  { id: "prose-after", kind: "prose", attemptId: "attempt-1", text: "Next step", streaming: false },
  thought("thinking-alone"),
);
const thoughtEntries = groupTranscriptItems(thoughtGroupTurn);
const hiddenThoughtEntries = groupTranscriptItems(thoughtGroupTurn, false);
if (
  thoughtEntries.length !== 3 || thoughtEntries[0]?.kind !== "inspect-group" ||
  thoughtEntries[0].items.map((item) => item.id).join(",") !==
    "thinking-before,read-a,thinking-between,read-b,thinking-after" ||
  thoughtEntries[2]?.kind !== "item" || thoughtEntries[2].item.kind !== "reasoning" ||
  hiddenThoughtEntries.length !== 2 || hiddenThoughtEntries[0]?.kind !== "inspect-group" ||
  hiddenThoughtEntries[0].items.some((item) => item.kind === "reasoning")
) {
  console.error("  FAIL - inspection groups should keep adjacent thoughts in order and honor hidden reasoning");
  process.exitCode = 1;
} else {
  console.log("  ok   - inspection groups keep adjacent thoughts in order and honor hidden reasoning");
}
const activeGroupTurn = createTurn("run-active-group", "inspect", Date.now());
for (const index of [0, 1]) {
  const id = `inspect-${index}`;
  activeGroupTurn.toolCalls[id] = groupedTurn.toolCalls[id]!;
  activeGroupTurn.items.push({ id, kind: "tool", toolCallId: id });
}
const activeEntries = groupTranscriptItems(activeGroupTurn);
if (!shouldAutoOpenInspectGroup(activeGroupTurn, activeEntries, 0)) {
  console.error("  FAIL - the latest inspection group should open while the turn runs");
  process.exitCode = 1;
} else {
  console.log("  ok   - the latest inspection group opens while the turn runs");
}
activeGroupTurn.items.push({ id: "continued", kind: "prose", attemptId: "attempt-1", text: "Continuing the task", streaming: true });
if (shouldAutoOpenInspectGroup(activeGroupTurn, groupTranscriptItems(activeGroupTurn), 0)) {
  console.error("  FAIL - an inspection group should fold when the transcript continues");
  process.exitCode = 1;
} else {
  console.log("  ok   - inspection groups fold when the transcript continues");
}

const reasoningTurn = createTurn("run-reasoning-duration", "think", 1_000);
applyAgentEvent(reasoningTurn, {
  ...context,
  runId: "run-reasoning-duration",
  timestamp: 1_000,
  type: "reasoning_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-reasoning",
  text: "Checking the requested change.",
} as AgentEvent);
applyAgentEvent(reasoningTurn, {
  ...context,
  runId: "run-reasoning-duration",
  sequence: 2,
  timestamp: 3_400,
  type: "assistant_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-reasoning",
  text: "Done.",
} as AgentEvent);
const reasoningItem = reasoningTurn.items.find((item) => item.kind === "reasoning");
if (reasoningItem?.kind !== "reasoning" || reasoningItem.streaming || reasoningItem.durationMs !== 2_400 || formatReasoningDuration(reasoningItem.durationMs) !== "Thought for 2s") {
  console.error("  FAIL - completed reasoning should retain its elapsed duration");
  process.exitCode = 1;
} else {
  console.log("  ok   - completed reasoning retains its elapsed duration");
}

const continuedThoughtTurn = createTurn("run-continued-thought", "think", 1_000);
applyAgentEvent(continuedThoughtTurn, {
  ...context, runId: "run-continued-thought", timestamp: 1_000,
  type: "reasoning_delta", turn: 1, attempt: 1, attemptId: "first-thought", text: "First working step.",
} as AgentEvent);
applyAgentEvent(continuedThoughtTurn, {
  ...context, runId: "run-continued-thought", sequence: 2, timestamp: 2_000,
  type: "model_stream_end", turn: 1, attempt: 1, attemptId: "first-thought",
  durationMs: 1_000, finishReason: "reasoning_pause",
  usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 1, totalTokens: 2, costUsd: 0 },
} as AgentEvent);
applyAgentEvent(continuedThoughtTurn, {
  ...context, runId: "run-continued-thought", sequence: 3, timestamp: 2_100,
  type: "reasoning_delta", turn: 2, attempt: 1, attemptId: "second-thought", text: "More thinking.",
} as AgentEvent);
const thoughtRows = continuedThoughtTurn.items.filter((item) => item.kind === "reasoning");
if (thoughtRows.length !== 2 || thoughtRows[0]?.kind !== "reasoning" || thoughtRows[0].streaming ||
    thoughtRows[0].text !== "First working step." || thoughtRows[1]?.kind !== "reasoning" ||
    thoughtRows[1].text !== "More thinking.") {
  console.error("  FAIL - paused reasoning stays visible when a new thinking step begins");
  process.exitCode = 1;
} else {
  console.log("  ok   - paused reasoning stays visible when a new thinking step begins");
}

const fragmented = "The\n\nplaytest\n\nsession\n\nis\n\nno longer\n\nactive.";
if (normalizeReasoningText(fragmented) !== "The playtest session is no longer active.") {
  console.error("  FAIL - fragmented reasoning should become a readable paragraph");
  process.exitCode = 1;
} else {
  console.log("  ok   - fragmented reasoning becomes a readable paragraph");
}
const screenshotReasoning = "array\n\n.\n\nLet me\n\njust\n\nrewrite\n\nthe\n\nentire\n\nServerExample\n\nfile";
if (normalizeReasoningText(screenshotReasoning) !== "array. Let me just rewrite the entire ServerExample file") {
  console.error("  FAIL - short provider fragments should not display one word per line");
  process.exitCode = 1;
} else {
  console.log("  ok   - short provider fragments display as a paragraph");
}

const markdown = "Plan:\n\n- Inspect the provider\n- Preserve paragraphs\n- Add focused tests\n\nThen verify the UI.";
if (normalizeReasoningText(markdown) !== markdown) {
  console.error("  FAIL - ordinary reasoning markdown should keep its structure");
  process.exitCode = 1;
} else {
  console.log("  ok   - ordinary reasoning markdown keeps its structure");
}

const gluedHeadings = "**Interpreting hollow glass skyscraper design****Planning hollow glass tower reconstruction****Detailing floor components**";
const separatedHeadings = "**Interpreting hollow glass skyscraper design**\n\n**Planning hollow glass tower reconstruction**\n\n**Detailing floor components**";
if (normalizeReasoningText(gluedHeadings) !== separatedHeadings) {
  console.error("  FAIL - adjacent reasoning headings should render as separate blocks");
  process.exitCode = 1;
} else {
  console.log("  ok   - adjacent reasoning headings render as separate blocks");
}

const malformedInventory = "**Workspace:**1.RandomBlockSpawner (Script)2. House.DoorScript (Script)**ServerScriptService:**3.CookieClickerServer (Script)";
const repairedInventory = normalizeReasoningText(malformedInventory);
if (
  !repairedInventory.includes("**Workspace:**\n\n1. RandomBlockSpawner") ||
  !repairedInventory.includes("\n\n2. House.DoorScript") ||
  !repairedInventory.includes("**ServerScriptService:**\n\n3. CookieClickerServer")
) {
  console.error("  FAIL - malformed reasoning inventories should become valid Markdown blocks");
  process.exitCode = 1;
} else {
  console.log("  ok   - malformed reasoning inventories become valid Markdown blocks");
}

const fencedReasoning = "```lua\nprint('Script)2.Test')\n```";
if (normalizeReasoningText(fencedReasoning) !== fencedReasoning) {
  console.error("  FAIL - reasoning repair should preserve fenced code verbatim");
  process.exitCode = 1;
} else {
  console.log("  ok   - reasoning repair preserves fenced code verbatim");
}

const scriptTurn = createTurn("run-script", "patch it", Date.now());
const scriptContext = { ...context, runId: "run-script" };
const scriptParams = { path: "StarterPlayer.StarterPlayerScripts.SprintSystem", patches: [] };
applyAgentEvent(scriptTurn, { ...scriptContext, sequence: 3, type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "attempt-script", queueId: "queue-script", index: 0 } as AgentEvent);
applyAgentEvent(scriptTurn, { ...scriptContext, sequence: 4, type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "attempt-script", queueId: "queue-script", index: 0, toolCallId: "call-script", name: "patch_script" } as AgentEvent);
applyAgentEvent(scriptTurn, { ...scriptContext, sequence: 5, type: "tool_start", turn: 1, toolCallId: "call-script", ordinal: 1, name: "patch_script", params: scriptParams } as AgentEvent);
applyAgentEvent(scriptTurn, { ...scriptContext, sequence: 6, type: "tool_end", turn: 1, toolCallId: "call-script", ordinal: 1, name: "patch_script", params: scriptParams, ok: true, durationMs: 1, preview: "patched", result: { ok: true, display: "patched", data: { path: scriptParams.path, className: "LocalScript", previousSource: "old", afterSource: "new" } } } as AgentEvent);
const scriptCard = Object.values(scriptTurn.cards).find((card) => card.path === scriptParams.path);
if (scriptCard?.className !== "LocalScript") {
  console.error("  FAIL - patched scripts should use Studio's confirmed class");
  process.exitCode = 1;
} else {
  console.log("  ok   - patched scripts use Studio's confirmed class");
}

const liveCreateTurn = createTurn("run-live-create", "create it", Date.now());
const liveCreateContext = { ...context, runId: "run-live-create", attemptId: "attempt-live-create" };
applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 7,
  type: "tool_call_announced",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-create",
  index: 0,
} as AgentEvent);
applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 8,
  type: "tool_call_delta",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-create",
  index: 0,
  name: "create_script",
  argumentChars: 40,
  scriptDraft: {
    kind: "script",
    operation: "create",
    revision: 40,
    complete: false,
    parentPath: "ServerScriptService",
    name: "LiveMain",
    scriptType: "Script",
  },
} as AgentEvent);
const preparingCard = Object.values(liveCreateTurn.cards).find((card) => card.path === "ServerScriptService.LiveMain");
if (preparingCard?.status !== "drafting" || preparingCard.draftSource !== undefined) {
  console.error("  FAIL - script cards show a stable preparing state before source arrives");
  process.exitCode = 1;
} else {
  console.log("  ok   - script cards show a stable preparing state before source arrives");
}
applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 9,
  type: "tool_call_delta",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-create",
  index: 0,
  name: "create_script",
  argumentChars: 120,
  scriptDraft: {
    kind: "script",
    operation: "create",
    revision: 120,
    complete: false,
    parentPath: "ServerScriptService",
    name: "LiveMain",
    scriptType: "Script",
    source: "local value = 1\npri",
  },
} as AgentEvent);
const liveCreateCard = Object.values(liveCreateTurn.cards).find((card) => card.path === "ServerScriptService.LiveMain");
if (
  liveCreateCard?.status !== "drafting" ||
  liveCreateCard.draftSource !== "local value = 1\npri" ||
  !liveCreateCard.toolCallIds.includes("pending:queue-live-create")
) {
  console.error("  FAIL - create_script should materialize its Change card while source streams");
  process.exitCode = 1;
} else {
  console.log("  ok   - create_script materializes its Change card while source streams");
}

applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 10,
  type: "tool_call_ready",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-create",
  index: 0,
  toolCallId: "call-live-create",
  name: "create_script",
} as AgentEvent);
if (!liveCreateCard?.toolCallIds.includes("call-live-create")) {
  console.error("  FAIL - a live script card should retain identity when its tool call becomes ready");
  process.exitCode = 1;
} else {
  console.log("  ok   - a live script card retains identity when its tool call becomes ready");
}

applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 11,
  type: "tool_start",
  turn: 1,
  toolCallId: "call-live-create",
  ordinal: 1,
  name: "create_script",
  params: { parentPath: "ServerScriptService", name: "LiveMain", scriptType: "Script" },
} as AgentEvent);
applyAgentEvent(liveCreateTurn, {
  ...liveCreateContext,
  sequence: 12,
  type: "tool_end",
  turn: 1,
  toolCallId: "call-live-create",
  ordinal: 1,
  name: "create_script",
  params: { parentPath: "ServerScriptService", name: "LiveMain", scriptType: "Script" },
  ok: true,
  durationMs: 1,
  preview: "created",
  result: { ok: true, display: "created", data: { path: "ServerScriptService.CanonicalMain", afterSource: "local value = 1\nprint(value)" } },
} as AgentEvent);
if (liveCreateCard?.displayPath !== "ServerScriptService.LiveMain" || liveCreateCard.path !== "ServerScriptService.CanonicalMain") {
  console.error("  FAIL - a visible script title must stay stable when Studio reports a different final path");
  process.exitCode = 1;
} else {
  console.log("  ok   - a visible script title stays stable through confirmation");
}

const noPreviewTurn = createTurn("run-no-preview", "create it", Date.now());
const noPreviewContext = { ...context, runId: noPreviewTurn.runId, attemptId: "attempt-no-preview" };
applyAgentEvent(noPreviewTurn, { ...noPreviewContext, sequence: 1, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "queue-no-preview", index: 0 } as AgentEvent);
applyAgentEvent(noPreviewTurn, { ...noPreviewContext, sequence: 2, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "queue-no-preview", index: 0, toolCallId: "call-no-preview", name: "create_script" } as AgentEvent);
applyAgentEvent(noPreviewTurn, { ...noPreviewContext, sequence: 3, type: "tool_start", turn: 1, toolCallId: "call-no-preview", ordinal: 1, name: "create_script", params: { parentPath: "ServerScriptService", name: "NoPreview" } } as AgentEvent);
if (Object.keys(noPreviewTurn.cards).length !== 0) {
  console.error("  FAIL - tools without streamed code must not show an empty script card");
  process.exitCode = 1;
} else {
  console.log("  ok   - tools without streamed code do not show an empty script card");
}
applyAgentEvent(noPreviewTurn, { ...noPreviewContext, sequence: 4, type: "tool_end", turn: 1, toolCallId: "call-no-preview", ordinal: 1, name: "create_script", params: { parentPath: "ServerScriptService", name: "NoPreview" }, ok: true, durationMs: 1, preview: "created", result: { ok: true, display: "created", data: { path: "ServerScriptService.NoPreview", afterSource: "print('ready')" } } } as AgentEvent);
if (Object.values(noPreviewTurn.cards)[0]?.afterSource !== "print('ready')") {
  console.error("  FAIL - tools without streamed code must show their confirmed source");
  process.exitCode = 1;
} else {
  console.log("  ok   - tools without streamed code show confirmed source");
}

const livePatchTurn = createTurn("run-live-patch", "patch it", Date.now());
const livePatchContext = { ...context, runId: "run-live-patch", attemptId: "attempt-live-patch" };
applyAgentEvent(livePatchTurn, {
  ...livePatchContext,
  sequence: 10,
  type: "tool_call_announced",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-patch",
  index: 0,
} as AgentEvent);
applyAgentEvent(livePatchTurn, {
  ...livePatchContext,
  sequence: 10.5,
  type: "script_before_source",
  turn: 1,
  queueId: "queue-live-patch",
  source: "local value = 1\n-- keep this tail",
  className: "ModuleScript",
} as AgentEvent);
applyAgentEvent(livePatchTurn, {
  ...livePatchContext,
  sequence: 11,
  type: "tool_call_delta",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-patch",
  index: 0,
  name: "patch_script",
  argumentChars: 100,
  scriptDraft: {
    kind: "script",
    operation: "patch",
    revision: 100,
    complete: false,
    path: "ServerScriptService.LiveMain",
    patches: [{ old: "local value = 1", new: "local value = 2" }],
  },
} as AgentEvent);
const livePatchCard = Object.values(livePatchTurn.cards).find((card) => card.path === "ServerScriptService.LiveMain");
if (
  livePatchCard?.status !== "drafting" ||
  livePatchCard.className !== "ModuleScript" ||
  livePatchCard.patches[0]?.old !== "local value = 1" ||
  livePatchCard.patches[0]?.new !== "local value = 2" ||
  livePatchCard.beforeSource !== "local value = 1\n-- keep this tail"
) {
  console.error("  FAIL - patch_script should stream a full diff with its original source");
  process.exitCode = 1;
} else {
  console.log("  ok   - patch_script streams a full diff with its original source");
}
applyAgentEvent(livePatchTurn, {
  ...livePatchContext,
  sequence: 12,
  type: "tool_call_ready",
  turn: 1,
  attempt: 1,
  queueId: "queue-live-patch",
  index: 0,
  toolCallId: "call-live-patch",
  name: "patch_script",
} as AgentEvent);
applyAgentEvent(livePatchTurn, {
  ...livePatchContext,
  sequence: 13,
  type: "script_before_source",
  turn: 1,
  toolCallId: "call-live-patch",
  source: "local value = 1\n-- keep this tail\n",
} as AgentEvent);
if (livePatchCard?.beforeSource !== "local value = 1\n-- keep this tail\n" || livePatchCard.className !== "ModuleScript") {
  console.error("  FAIL - tool execution should refresh the verified pre-edit source");
  process.exitCode = 1;
} else {
  console.log("  ok   - tool execution refreshes the verified pre-edit source");
}

const repeatedEditTurn = createTurn("run-repeated-edits", "edit twice", Date.now());
const repeatedContext = { ...context, runId: repeatedEditTurn.runId, attemptId: "attempt-repeat" };
for (const [index, callId, replacement] of [[0, "call-a", "two"], [1, "call-b", "three"]] as const) {
  const queueId = `queue-${callId}`;
  applyAgentEvent(repeatedEditTurn, { ...repeatedContext, sequence: 20 + index * 3, type: "tool_call_announced", turn: 1, attempt: 1, queueId, index } as AgentEvent);
  applyAgentEvent(repeatedEditTurn, { ...repeatedContext, sequence: 21 + index * 3, type: "tool_call_ready", turn: 1, attempt: 1, queueId, index, toolCallId: callId, name: "patch_script" } as AgentEvent);
  applyAgentEvent(repeatedEditTurn, { ...repeatedContext, sequence: 22 + index * 3, type: "tool_start", turn: 1, toolCallId: callId, ordinal: index + 1, name: "patch_script", params: { path: "ServerScriptService.Main", patches: [] } } as AgentEvent);
  applyAgentEvent(repeatedEditTurn, { ...repeatedContext, sequence: 23 + index * 3, type: "tool_end", turn: 1, toolCallId: callId, ordinal: index + 1, name: "patch_script", params: { path: "ServerScriptService.Main", patches: [] }, ok: true, durationMs: 1, preview: "patched", result: { ok: true, display: "patched", data: { path: "ServerScriptService.Main", previousSource: index === 0 ? "one" : "two", afterSource: replacement } } } as AgentEvent);
}
const repeatedCards = Object.values(repeatedEditTurn.cards).filter((card) => card.path === "ServerScriptService.Main");
if (repeatedCards.length !== 2 || repeatedCards[0]?.afterSource !== "two" || repeatedCards[1]?.afterSource !== "three") {
  console.error("  FAIL - repeated edits should retain distinct chronological revisions");
  process.exitCode = 1;
} else {
  console.log("  ok   - repeated edits retain distinct chronological revisions");
}

const heldTurn = createTurn("run-held-rewrite", "rewrite it", Date.now());
const heldContext = { ...context, runId: heldTurn.runId, attemptId: "attempt-held" };
const heldPath = "StarterGui.Hud.Controller";
const heldError = "Held, not saved yet: this rewrite changes 1 line of StarterGui.Hud.Controller that had not been read. Nothing is lost.\n\nTo save the rewrite exactly as you sent it, call write_script with useHeldSource.\n\nCurrent lines this rewrite changes or removes:\n30: local speed = 0";
const heldCalls = [
  ["held-a", { path: heldPath, source: "[redacted 9 characters]" }, { ok: false, code: "rewrite_held", error: heldError, data: { path: heldPath, previousSource: "old" } }],
  ["held-b", { path: heldPath, useHeldSource: true }, { ok: true, display: "Wrote source.", data: { path: heldPath, previousSource: "old", afterSource: "new source" } }],
] as const;
for (const [index, [callId, params, result]] of heldCalls.entries()) {
  const queueId = `queue-${callId}`;
  applyAgentEvent(heldTurn, { ...heldContext, sequence: 60 + index * 4, type: "tool_call_announced", turn: 1, attempt: 1, queueId, index } as AgentEvent);
  applyAgentEvent(heldTurn, { ...heldContext, sequence: 61 + index * 4, type: "tool_call_ready", turn: 1, attempt: 1, queueId, index, toolCallId: callId, name: "write_script" } as AgentEvent);
  applyAgentEvent(heldTurn, { ...heldContext, sequence: 62 + index * 4, type: "tool_start", turn: 1, toolCallId: callId, ordinal: index + 1, name: "write_script", params } as AgentEvent);
  applyAgentEvent(heldTurn, { ...heldContext, sequence: 63 + index * 4, type: "tool_end", turn: 1, toolCallId: callId, ordinal: index + 1, name: "write_script", params, ok: result.ok, durationMs: 1, preview: "", result } as AgentEvent);
  if (index === 0) {
    const heldCard = Object.values(heldTurn.cards).find((card) => card.path === heldPath);
    if (!heldCard?.held || heldCard.error !== heldError.split("\n\n")[0]) {
      console.error("  FAIL - a held rewrite's card should show only its first paragraph");
      process.exitCode = 1;
    } else {
      console.log("  ok   - a held rewrite's card shows only its first paragraph");
    }
  }
}
const heldCards = Object.values(heldTurn.cards).filter((card) => card.path === heldPath);
if (heldCards.length !== 1 || heldCards[0]?.status !== "done" || heldCards[0].afterSource !== "new source" || heldTurn.toolCalls["held-a"]?.folded !== true) {
  console.error("  FAIL - saving a held rewrite should leave one saved card", heldCards);
  process.exitCode = 1;
} else {
  console.log("  ok   - saving a held rewrite leaves one saved card");
}

const playtestTurn = createTurn("run-playtests", "test twice", Date.now());
const playContext = { ...context, runId: playtestTurn.runId, attemptId: "attempt-play" };
for (const [index, callId, sessionId] of [[0, "start-a", "session-a"], [1, "start-b", "session-b"]] as const) {
  const queueId = `queue-${callId}`;
  applyAgentEvent(playtestTurn, { ...playContext, sequence: 40 + index * 5, type: "tool_call_announced", turn: 1, attempt: 1, queueId, index } as AgentEvent);
  applyAgentEvent(playtestTurn, { ...playContext, sequence: 41 + index * 5, type: "tool_call_ready", turn: 1, attempt: 1, queueId, index, toolCallId: callId, name: "start_playtest" } as AgentEvent);
  applyAgentEvent(playtestTurn, { ...playContext, sequence: 42 + index * 5, type: "tool_start", turn: 1, toolCallId: callId, ordinal: index + 1, name: "start_playtest", params: { mode: "run" } } as AgentEvent);
  applyAgentEvent(playtestTurn, { ...playContext, sequence: 43 + index * 5, type: "playtest_session_bound", turn: 1, toolCallId: callId, sessionId, mode: "run" } as AgentEvent);
  applyAgentEvent(playtestTurn, { ...playContext, sequence: 44 + index * 5, type: "tool_end", turn: 1, toolCallId: callId, ordinal: index + 1, name: "start_playtest", params: { mode: "run" }, ok: true, durationMs: 1, preview: "ready", result: { ok: true, display: "ready", data: { sessionId } } } as AgentEvent);
}
appendPlaytestLogs(playtestTurn, "session-a", [{ sessionId: "session-a", sequence: 1, timestamp: 0.1, messageType: "MessageOutput", message: "first" }]);
appendPlaytestLogs(playtestTurn, "session-b", [
  { sessionId: "session-b", sequence: 1, timestamp: 0.2, messageType: "MessageWarning", message: "second", source: "server" },
  { sessionId: "session-b", sequence: 2, timestamp: 0.3, messageType: "MessageError", message: "Unable to cast double to Vector3", source: "client" },
]);
const sessionA = playtestTurn.playtests[playtestTurn.playtestBySession["session-a"]!];
const sessionB = playtestTurn.playtests[playtestTurn.playtestBySession["session-b"]!];
if (Object.keys(playtestTurn.playtests).length !== 2 || sessionA?.logs[0]?.message !== "first" ||
    sessionB?.logs[0]?.message !== "second" || sessionB.logs[1]?.source !== "client" || sessionB.errorCount !== 1) {
  console.error("  FAIL - playtest output should route to the exact session activity");
  process.exitCode = 1;
} else {
  console.log("  ok   - playtest output routes to the exact session activity");
}

// Plugin 2.14.0: a repeated entry comes again with a higher count and replaces its row;
// the server and the client number their entries separately.
appendPlaytestLogs(playtestTurn, "session-b", [
  { sessionId: "session-b", sequence: 2, timestamp: 0.3, lastTimestamp: 9.1, messageType: "MessageError", message: "Unable to cast double to Vector3", source: "client", count: 862, revision: 900, trace: "Script 'Hud', Line 4" },
  { sessionId: "session-b", sequence: 2, timestamp: 0.4, messageType: "MessageOutput", message: "server line two", source: "server" },
]);
appendPlaytestLogs(playtestTurn, "session-b", [
  { sessionId: "session-b", sequence: 2, timestamp: 0.3, messageType: "MessageError", message: "Unable to cast double to Vector3", source: "client", count: 5, revision: 7 },
]);
const grouped = playtestTurn.playtests[playtestTurn.playtestBySession["session-b"]!]!;
const clientRow = grouped.logs.find((log) => log.source === "client");
assert.equal(grouped.logs.length, 3, "a repeat replaces its row and a server entry with the same sequence is its own row");
assert.equal(clientRow?.count, 862, "an older copy does not replace a newer one");
assert.equal(clientRow?.trace, "Script 'Hud', Line 4");
assert.equal(grouped.errorCount, 862, "the error count adds every repeat up");
console.log("  ok   - repeated playtest output is one row with its count");

function startedPlaytest(runId: string, result: ToolResult): ReturnType<typeof createTurn> {
  const turn = createTurn(runId, "test", Date.now());
  const ctx = { ...context, runId: turn.runId, attemptId: `attempt-${runId}` };
  applyAgentEvent(turn, { ...ctx, sequence: 1, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "q", index: 0 } as AgentEvent);
  applyAgentEvent(turn, { ...ctx, sequence: 2, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "q", index: 0, toolCallId: "start", name: "start_playtest" } as AgentEvent);
  applyAgentEvent(turn, { ...ctx, sequence: 3, type: "tool_start", turn: 1, toolCallId: "start", ordinal: 1, name: "start_playtest", params: { mode: "play" } } as AgentEvent);
  applyAgentEvent(turn, { ...ctx, sequence: 4, type: "playtest_session_bound", turn: 1, toolCallId: "start", sessionId: "slow", mode: "play" } as AgentEvent);
  applyAgentEvent(turn, { ...ctx, sequence: 5, type: "tool_end", turn: 1, toolCallId: "start", ordinal: 1, name: "start_playtest", params: { mode: "play" }, ok: result.ok, durationMs: 1, preview: "", result } as AgentEvent);
  return turn;
}

const busyTurn = startedPlaytest("busy", { ok: true, display: "ready", data: { sessionId: "slow" } });
const noisyLogs = Array.from({ length: 2_001 }, (_, sequence) => ({
  sessionId: "slow", sequence, timestamp: sequence, messageType: "MessageError", message: `error ${sequence}`, count: 1, revision: 1,
}));
const initial = produce(busyTurn, (draft) => appendPlaytestLogs(draft, "slow", noisyLogs));
const repeated = produce(initial, (draft) => appendPlaytestLogs(draft, "slow", [{ ...noisyLogs[1]!, count: 8, revision: 8 }]));
const replayed = produce(repeated, (draft) => appendPlaytestLogs(draft, "slow", noisyLogs));
const busyCard = replayed.playtests[replayed.playtestBySession.slow!]!;
assert.equal(busyCard.logs.length, 2_000);
assert.equal(busyCard.logs[0]?.count, 8);
assert.equal(busyCard.errorCount, 2_008, "a repeat after truncation retains earlier counts without double counting a replay");
assert.equal(busyCard.captureStatus, "truncated");
assert.equal(initial.playtests[initial.playtestBySession.slow!]!.logs[0]?.count, 1, "an update leaves the previous state intact");
assert.equal(produce(replayed, (draft) => appendPlaytestLogs(draft, "slow", [noisyLogs[1]!])), replayed);

const loadingTurn = startedPlaytest("run-loading", { ok: false, code: "playtest_loading", error: "still loading", data: { sessionId: "slow" } });
const loadingCard = loadingTurn.playtests[loadingTurn.playtestBySession["slow"]!]!;
assert.equal(loadingCard.status, "loading", "a start that gave up waiting leaves the card loading, not unconfirmed");
applyPlaytestReconciliation(loadingTurn, { type: "playtest_loading", sessionId: "slow", elapsedMs: 4_000 });
assert.equal(loadingCard.loadingMs, 4_000);
applyPlaytestReconciliation(loadingTurn, { type: "playtest_ready", sessionId: "slow" });
assert.equal(loadingCard.status, "running", "the game finishing loading moves the card to running");
console.log("  ok   - a slow playtest goes from loading to running");

const unconfirmedTurn = startedPlaytest("run-unconfirmed", { ok: false, code: "timeout", indeterminate: true, error: "timed out", data: { sessionId: "slow" } });
const unconfirmedCard = unconfirmedTurn.playtests[unconfirmedTurn.playtestBySession["slow"]!]!;
assert.equal(unconfirmedCard.unconfirmed, "start", "an unconfirmed start is not called a stop");
applyPlaytestReconciliation(unconfirmedTurn, { type: "playtest_ready", sessionId: "slow" });
assert.equal(unconfirmedCard.status, "running", "a late ready event rescues an unconfirmed start");

const endedTurn = startedPlaytest("run-ended", { ok: false, code: "playtest_ended", error: "ended while loading", data: { sessionId: "slow" } });
const endedCard = endedTurn.playtests[endedTurn.playtestBySession["slow"]!]!;
assert.equal(endedCard.status, "stopped", "a test that ended while loading reads as stopped");
console.log("  ok   - start-unconfirmed and stop-unconfirmed are told apart");

const readLabel = inspectLabel("read_script", {
  path: "ServerScriptService.Main",
  startLine: 41,
  endLine: 73,
  totalLines: 180,
}, "done");
if (readLabel !== "Read Main #L41-L73") {
  console.error("  FAIL - read_script activity should show only its name and range");
  process.exitCode = 1;
} else {
  console.log("  ok   - read_script activity shows only its name and range");
}

const batchTurn = createTurn("run-batch-details", "change several things", Date.now());
const batchContext = { ...context, runId: batchTurn.runId, attemptId: "attempt-batch" };
const batchParams = { ops: [
  { id: "color", tool: "set_property", params: { path: "Workspace.Spawn", property: "Color", value: "Bright blue" } },
  { id: "move", tool: "reparent_instance", params: { path: "Workspace.Sign", newParentPath: "Workspace.Lobby" } },
] };
applyAgentEvent(batchTurn, { ...batchContext, sequence: 60, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "queue-batch", index: 0 } as AgentEvent);
applyAgentEvent(batchTurn, { ...batchContext, sequence: 61, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "queue-batch", index: 0, toolCallId: "call-batch", name: "batch_ops" } as AgentEvent);
applyAgentEvent(batchTurn, { ...batchContext, sequence: 62, type: "tool_start", turn: 1, toolCallId: "call-batch", ordinal: 1, name: "batch_ops", params: batchParams } as AgentEvent);
applyAgentEvent(batchTurn, { ...batchContext, sequence: 63, type: "tool_end", turn: 1, toolCallId: "call-batch", ordinal: 1, name: "batch_ops", params: batchParams, ok: true, durationMs: 1, preview: "done", result: { ok: true, display: "done", data: { successCount: 2, totalCount: 2, operations: [
  { id: "color", tool: "set_property", ok: true, path: "Workspace.Spawn" },
  { id: "move", tool: "reparent_instance", ok: true, path: "Workspace.Lobby.Sign" },
] } } } as AgentEvent);
const batchCard = batchTurn.bulkCards["call-batch"];
if (
  batchCard?.ops[0]?.label !== "Set Color on Spawn" ||
  batchCard.ops[0]?.detail !== "Bright blue | Workspace.Spawn" ||
  batchCard.ops[1]?.label !== "Move Sign" ||
  batchCard.ops[1]?.path !== "Workspace.Lobby.Sign"
) {
  console.error("  FAIL - batch groups should retain readable per-operation details");
  process.exitCode = 1;
} else {
  console.log("  ok   - batch groups retain readable per-operation details");
}

const uiTurn = createTurn("run-ui-array", "build UI", Date.now());
const uiContext = { ...context, runId: uiTurn.runId, attemptId: "attempt-ui" };
const uiParams = { tree: { class: "ScreenGui", props: { Name: "CoinRushHud" }, children: [
  { name: "ComboPanel", class: "Frame", children: [
    { name: "ComboLabel", class: "TextLabel", props: { Text: "Combo" } },
  ] },
] } };
applyAgentEvent(uiTurn, { ...uiContext, sequence: 64, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "queue-ui", index: 0 } as AgentEvent);
applyAgentEvent(uiTurn, { ...uiContext, sequence: 65, type: "tool_call_delta", turn: 1, attempt: 1, queueId: "queue-ui", index: 0, name: "create_ui_tree", argumentChars: 1000 } as AgentEvent);
const preparingUi = uiTurn.toolCalls["pending:queue-ui"]!;
if (!shouldPublishActivity(uiTurn, preparingUi) || pendingToolLabel(preparingUi) !== "Preparing UI tree…" ||
    pendingToolLabel({ ...preparingUi, phase: "cancelled", status: "failed" }) !== "UI creation cancelled") {
  console.error("  FAIL - streamed and cancelled UI arguments must show truthful activity");
  process.exitCode = 1;
} else {
  console.log("  ok   - UI argument streaming is visible and cancellation never claims execution");
}
applyAgentEvent(uiTurn, { ...uiContext, sequence: 66, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "queue-ui", index: 0, toolCallId: "call-ui", name: "create_ui_tree" } as AgentEvent);
applyAgentEvent(uiTurn, { ...uiContext, sequence: 67, type: "tool_start", turn: 1, toolCallId: "call-ui", ordinal: 1, name: "create_ui_tree", params: uiParams } as AgentEvent);
const uiTree = uiTurn.bulkCards["call-ui"]?.tree;
if (uiTree?.name !== "CoinRushHud" || uiTree.children[0]?.name !== "ComboPanel" ||
    uiTree.children[0]?.children[0]?.className !== "TextLabel") {
  console.error("  FAIL - array-shaped UI hierarchy should render named nested nodes");
  process.exitCode = 1;
} else {
  console.log("  ok   - array-shaped UI hierarchy renders named nested nodes");
}

applyAgentEvent(uiTurn, { ...uiContext, sequence: 68, type: "run_end", completed: false, reason: "provider_incomplete" } as AgentEvent);
if (uiTurn.bulkCards["call-ui"]?.status !== "failed" || !uiTurn.bulkCards["call-ui"]?.indeterminate) {
  console.error("  FAIL - interrupted UI creation must stop showing active execution");
  process.exitCode = 1;
} else {
  console.log("  ok   - interrupted UI creation shows an unconfirmed result instead of running forever");
}

const rejectedTodoTurn = createTurn("run-rejected-todo", "plan", Date.now());
const rejectedTodoContext = { ...context, runId: rejectedTodoTurn.runId, attemptId: "attempt-todo" };
const rejectedTodoParams = { todos: [{ content: "Inspect scripts", activeForm: "Inspecting scripts" }] };
applyAgentEvent(rejectedTodoTurn, { ...rejectedTodoContext, sequence: 70, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "queue-todo", index: 0 } as AgentEvent);
applyAgentEvent(rejectedTodoTurn, { ...rejectedTodoContext, sequence: 71, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "queue-todo", index: 0, toolCallId: "call-todo", name: "update_todos" } as AgentEvent);
applyAgentEvent(rejectedTodoTurn, { ...rejectedTodoContext, sequence: 72, type: "tool_start", turn: 1, toolCallId: "call-todo", ordinal: 1, name: "update_todos", params: rejectedTodoParams } as AgentEvent);
applyAgentEvent(rejectedTodoTurn, { ...rejectedTodoContext, sequence: 73, type: "tool_end", turn: 1, toolCallId: "call-todo", ordinal: 1, name: "update_todos", params: rejectedTodoParams, ok: false, durationMs: 1, preview: "missing status", result: { ok: false, error: "missing status" } } as AgentEvent);
if (rejectedTodoTurn.todoCards["call-todo"]?.todos.length !== 0 || rejectedTodoTurn.todos !== null) {
  console.error("  FAIL - rejected todo payloads should not render as an accepted task list");
  process.exitCode = 1;
} else {
  console.log("  ok   - rejected todo payloads never render as an accepted task list");
}

const skippedTurn = createTurn("run-skipped", "revise a failed batch", Date.now());
const skippedContext = { ...context, runId: skippedTurn.runId, attemptId: "attempt-skipped" };
applyAgentEvent(skippedTurn, { ...skippedContext, sequence: 80, type: "tool_call_announced", turn: 1, attempt: 1, queueId: "queue-skipped", index: 0 } as AgentEvent);
applyAgentEvent(skippedTurn, { ...skippedContext, sequence: 81, type: "tool_call_ready", turn: 1, attempt: 1, queueId: "queue-skipped", index: 0, toolCallId: "call-skipped", name: "read_script" } as AgentEvent);
applyAgentEvent(skippedTurn, { ...skippedContext, sequence: 82, type: "tool_end", turn: 1, toolCallId: "call-skipped", ordinal: 1, name: "read_script", params: { path: "ServerScriptService.Main" }, ok: false, durationMs: 0, preview: "Not executed: an earlier tool failed.", result: { ok: false, code: "tool_skipped", error: "Not executed: an earlier tool failed." } } as AgentEvent);
if (skippedTurn.toolCalls["call-skipped"]?.phase !== "cancelled" || skippedTurn.toolCalls["call-skipped"]?.durationMs !== 0) {
  console.error("  FAIL - skipped calls must settle before the agent's next model turn");
  process.exitCode = 1;
} else {
  console.log("  ok   - skipped calls settle without showing an execution while the agent replans");
}

// Internal memory updates must never replace or render the visible todo plan.
const planIsolationTurn = createTurn("plan-isolation", "Build an island", 1);
const planIsolationEvents: AgentEvent[] = [];
let planIsolationIndex = 0;
function emitPlanIsolation(payload: Record<string, unknown>) {
  const event = {sessionId: "test", runId: "plan-isolation", sequence: planIsolationEvents.length + 1, timestamp: 1, ...payload} as AgentEvent;
  planIsolationEvents.push(event);
  applyAgentEvent(planIsolationTurn, event);
}
function runPlanIsolationTool(name: string, params: Record<string, unknown>, result: ToolResult) {
  const index = planIsolationIndex++;
  const queueId = `plan-queue-${index}`;
  const toolCallId = `plan-call-${index}`;
  const model = {turn: 1, attempt: 1, attemptId: "plan-attempt", index, queueId};
  emitPlanIsolation({...model, type: "tool_call_announced"});
  emitPlanIsolation({...model, type: "tool_call_delta", name, argumentChars: 100});
  if (name !== "update_todos") assert.equal(shouldPublishActivity(planIsolationTurn, planIsolationTurn.toolCalls[`pending:${queueId}`]!), false);
  emitPlanIsolation({...model, type: "tool_call_ready", toolCallId, name});
  const execution = {turn: 1, toolCallId, ordinal: index + 1, name, params};
  emitPlanIsolation({...execution, type: "tool_start"});
  if (name !== "update_todos") assert.equal(shouldPublishActivity(planIsolationTurn, planIsolationTurn.toolCalls[toolCallId]!), false);
  emitPlanIsolation({...execution, type: "tool_end", ok: result.ok, result, durationMs: 1, preview: result.ok ? result.display : result.error});
  return toolCallId;
}
const unfinishedPlan = [{content: "Inspect island", activeForm: "Inspecting island", status: "in_progress"}, {content: "Build hub", activeForm: "Building hub", status: "pending"}];
const activePlanId = runPlanIsolationTool("update_todos", {todos: unfinishedPlan}, {ok: true, display: "Plan saved", data: {todos: unfinishedPlan}});
const activePlanSnapshot = planIsolationTurn.todos;
runPlanIsolationTool("update_task_checkpoint", {objective: "Build an island", constraints: [], decisions: [], evidence: [], remaining: ["Build hub"]}, {ok: true, display: "Checkpoint saved", data: {taskCheckpoint: {remaining: ["Build hub"]}}});
assert.equal(planIsolationTurn.todos, activePlanSnapshot, "saving task memory must not clear an unfinished plan");
assert.equal(planIsolationTurn.todoItemId, activePlanId);
assert.equal(planIsolationTurn.acceptedTodoItemId, activePlanId);
assert.equal(Object.keys(planIsolationTurn.todoCards).length, 1, "a checkpoint has no todo card");
const completedPlan = unfinishedPlan.map(todo => ({...todo, status: "completed"}));
const completedPlanId = runPlanIsolationTool("update_todos", {todos: completedPlan}, {ok: true, display: "Plan complete", data: {todos: completedPlan}});
const completedPlanSnapshot = planIsolationTurn.todos;
const checkpointId = runPlanIsolationTool("update_task_checkpoint", {objective: "Build an island", remaining: []}, {ok: true, display: "Checkpoint saved", data: {taskCheckpoint: {remaining: []}}});
runPlanIsolationTool("remember_project", {facts: ["The hub exists"]}, {ok: true, display: "Project memory saved", data: {saved: true}});
runPlanIsolationTool("update_task_checkpoint", {}, {ok: false, error: "Invalid checkpoint"});
assert.equal(planIsolationTurn.todos, completedPlanSnapshot, "internal updates preserve the completed list");
assert.equal(planIsolationTurn.todoItemId, completedPlanId);
assert.equal(planIsolationTurn.acceptedTodoItemId, completedPlanId);
assert.equal(Object.keys(planIsolationTurn.todoCards).length, 2);
assert.deepEqual(groupTranscriptItems(planIsolationTurn).map(entry => entry.kind === "item" && entry.item.kind === "tool" ? entry.item.toolCallId : entry.kind), [activePlanId, completedPlanId], "only actual plan updates appear in the transcript");
assert.equal(shouldPublishActivity(planIsolationTurn, {...planIsolationTurn.toolCalls[checkpointId]!, category: "plan"}), false, "already-reduced memory calls are hidden too");
const planIsolationReplay = createTurn("plan-isolation", "Build an island", 1);
for (const event of planIsolationEvents) applyAgentEvent(planIsolationReplay, event);
assert.deepEqual(planIsolationReplay.todoCards, planIsolationTurn.todoCards);
assert.deepEqual(planIsolationReplay.todos, completedPlan);
assert.equal(planIsolationReplay.acceptedTodoItemId, completedPlanId);
console.log("  ok   - checkpoint and project memory updates preserve plans and their anchors during streaming and replay");

{
  // The run report is kept on the turn, live and on replay, for the card under the final answer.
  const reported = createTurn("run-report", "Make a door", Date.now());
  const report = { verdict: "not_verified" as const, checks: ["screenshot"],
    kinds: [{ kind: "scripts" as const, status: "unchecked" as const, changes: 1, reason: "Nothing ran the scripts after the last script change." }] };
  const at = { runId: "run-report", sessionId: "s", timestamp: 1 };
  applyAgentEvent(reported, { ...at, sequence: 1, type: "run_report", report } as AgentEvent);
  applyAgentEvent(reported, { ...at, sequence: 2, type: "final", turn: 1, text: "Done." } as AgentEvent);
  applyAgentEvent(reported, { ...at, sequence: 3, type: "run_end", completed: true, reason: "completed" } as AgentEvent);
  assert.deepEqual(reported.report, report);
  assert.equal(reported.status, "completed", "an unverified report does not change how the run ended");
  console.log("  ok   - the run report is kept on the turn without changing its outcome");
}

// A generated image keeps its own row (the picture sits under it) and knows when it began.
{
  const imageTurn = createTurn("run-image", "Make a coin icon", 1);
  const at = { sessionId: "session", runId: "run-image", timestamp: 5_000 };
  const params = { prompt: "a gold coin", name: "coin-icon" };
  let sequence = 0;
  const send = (event: Record<string, unknown>, timestamp = 5_000) => applyAgentEvent(imageTurn, { ...at, timestamp, sequence: ++sequence, ...event } as AgentEvent);
  const announce = (id: string, index: number, name: string) => {
    send({ type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "attempt-image", queueId: `queue-${id}`, index });
    send({ type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "attempt-image", queueId: `queue-${id}`, index, toolCallId: id, name });
  };
  const read = (id: string, index: number) => {
    announce(id, index, "list_upload_files");
    send({ type: "tool_start", turn: 1, toolCallId: id, ordinal: index + 1, name: "list_upload_files", params: {} });
    send({ type: "tool_end", turn: 1, toolCallId: id, ordinal: index + 1, name: "list_upload_files", params: {}, ok: true, durationMs: 5, preview: "", result: { ok: true, display: "No files." } });
  };
  send({ type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "attempt-image" });
  read("before", 0);
  announce("image", 1, "generate_image");
  const waiting = imageTurn.toolCalls.image ?? Object.values(imageTurn.toolCalls).find((call) => call.name === "generate_image")!;
  assert.equal(shouldPublishActivity(imageTurn, waiting), false, "no tile while the user is still deciding");
  send({ type: "tool_start", turn: 1, toolCallId: "image", ordinal: 2, name: "generate_image", params }, 7_000);
  const running = Object.values(imageTurn.toolCalls).find((call) => call.name === "generate_image")!;
  assert.equal(running.startedAt, 7_000, "the tile counts from when the call began to run");
  assert.equal(inspectLabel("generate_image", params, "running"), "Generating coin-icon.png");
  assert.equal(shouldPublishActivity(imageTurn, running), true, "the tile is on screen while the picture is made");
  read("after", 2);
  const kinds = groupTranscriptItems(imageTurn).map((entry) => entry.kind === "item" && entry.item.kind === "tool" ? imageTurn.toolCalls[entry.item.toolCallId]?.name : entry.kind);
  assert.deepEqual(kinds, ["list_upload_files", "generate_image", "list_upload_files"], "a picture being made is never folded into a group of reads");
  assert.equal(inspectLabel("generate_image", params), "Generated coin-icon.png");
  assert.equal(inspectLabel("generate_image", { prompt: "a sky", kind: "picture" }, "failed"), "Could not generate a picture");
  console.log("  ok   - a generated image has its own row, label and start time");

  // The viewer's side strip: every picture a chat generated, in order, and nothing else.
  const picture = (id: string, label: string) => [{ id, mediaType: "image/png" as const, bytes: 10, width: 512, height: 512, label }];
  assert.deepEqual(generatedPictures([imageTurn]), [], "a picture still being made is not in the strip");
  send({ type: "tool_end", turn: 1, toolCallId: "image", ordinal: 2, name: "generate_image", params, ok: true, durationMs: 9, preview: "", result: { ok: true, display: "Generated coin-icon.png", data: { file: "coin-icon.png" }, media: picture("a".repeat(24), "coin-icon.png") } });
  const laterTurn = createTurn("run-image-2", "And a gem", 2);
  const later = (event: Record<string, unknown>) => applyAgentEvent(laterTurn, { sessionId: "session", runId: "run-image-2", timestamp: 9_000, sequence: ++sequence, ...event } as AgentEvent);
  later({ type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "attempt-later" });
  // A call exists once the model has announced it; only then can it start.
  [["shot", "screenshot"], ["gem", "generate_image"], ["bad", "generate_image"]].forEach(([id, name], index) => {
    later({ type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "attempt-later", queueId: `queue-${id}`, index });
    later({ type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "attempt-later", queueId: `queue-${id}`, index, toolCallId: id, name });
  });
  later({ type: "tool_start", turn: 1, toolCallId: "shot", ordinal: 1, name: "screenshot", params: {} });
  later({ type: "tool_end", turn: 1, toolCallId: "shot", ordinal: 1, name: "screenshot", params: {}, ok: true, durationMs: 9, preview: "", result: { ok: true, display: "Studio viewport", media: picture("b".repeat(24), "Studio viewport") } });
  later({ type: "tool_start", turn: 1, toolCallId: "gem", ordinal: 2, name: "generate_image", params: { prompt: "a blue gem", name: "gem-icon" } });
  later({ type: "tool_end", turn: 1, toolCallId: "gem", ordinal: 2, name: "generate_image", params: { prompt: "a blue gem", name: "gem-icon" }, ok: true, durationMs: 9, preview: "", result: { ok: true, display: "Reused gem-icon.png", data: { file: "gem-icon.png", reused: true }, media: picture("c".repeat(24), "gem-icon.png") } });
  later({ type: "tool_start", turn: 1, toolCallId: "bad", ordinal: 3, name: "generate_image", params: { prompt: "x", name: "bad" } });
  later({ type: "tool_end", turn: 1, toolCallId: "bad", ordinal: 3, name: "generate_image", params: { prompt: "x", name: "bad" }, ok: false, durationMs: 9, preview: "", result: { ok: false, error: "ChatGPT did not make the picture." } });
  const strip = generatedPictures([imageTurn, laterTurn]);
  assert.deepEqual(strip.map((entry) => entry.file), ["coin-icon.png", "gem-icon.png"], "generated pictures only, oldest first, across turns; no screenshots and no failures");
  assert.equal(strip[0]!.prompt, "a gold coin");
  assert.deepEqual(strip.map((entry) => entry.reused), [false, true]);
  assert.equal(new Set(strip.map((entry) => entry.key)).size, 2);
  console.log("  ok   - the image viewer lists every picture a chat generated");
}

// Roblox's own generators: a row each, with a plain label, never folded into a group of reads.
{
  const turn = createTurn("run-mesh", "Make a treasure chest", 1);
  let sequence = 0;
  const send = (event: Record<string, unknown>) => applyAgentEvent(turn, { sessionId: "session", runId: "run-mesh", timestamp: 5_000, sequence: ++sequence, ...event } as AgentEvent);
  send({ type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "attempt-mesh" });
  const calls: Array<[string, string, Record<string, unknown>]> = [
    ["before", "get_children", { path: "Workspace" }],
    ["mesh", "generate_mesh", { prompt: "[redacted 24 characters]" }],
    ["material", "generate_material", { name: "MossyBrick", prompt: "[redacted 20 characters]", baseMaterial: "Brick" }],
    ["after", "get_children", { path: "Workspace" }],
  ];
  calls.forEach(([id, name, params], index) => {
    send({ type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "attempt-mesh", queueId: `queue-${id}`, index });
    send({ type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "attempt-mesh", queueId: `queue-${id}`, index, toolCallId: id, name });
    send({ type: "tool_start", turn: 1, toolCallId: id, ordinal: index + 1, name, params });
    send({ type: "tool_end", turn: 1, toolCallId: id, ordinal: index + 1, name, params, ok: true, durationMs: 5, preview: "", result: { ok: true, display: "done" } });
  });
  const kinds = groupTranscriptItems(turn).map((entry) => entry.kind === "item" && entry.item.kind === "tool" ? turn.toolCalls[entry.item.toolCallId]?.name : entry.kind);
  assert.deepEqual(kinds, ["get_children", "generate_mesh", "generate_material", "get_children"], "a generation is never folded into a group of reads");
  assert.equal(inspectLabel("generate_mesh", {}, "running"), "Generating a mesh");
  assert.equal(inspectLabel("generate_mesh", {}), "Generated a mesh");
  assert.equal(inspectLabel("generate_material", { name: "MossyBrick" }), "Generated the material MossyBrick");
  assert.equal(inspectLabel("generate_material", { name: "MossyBrick" }, "failed"), "Could not generate the material MossyBrick");
  assert.equal(inspectLabel("generate_animation", {}, "running"), "Generating an animation");
  assert.equal(inspectLabel("generate_animation", {}, "failed"), "Could not generate an animation");
  console.log("  ok   - a generated mesh, material and animation each have their own row and label");
}

{
  // The game's plan in a chat: reads and edits are lines, the finished plan is a card of its own.
  assert.equal(inspectLabel("read_plan", { note: "Systems/Shop", heading: "Done when" }), "Read the plan: Systems/Shop › Done when");
  assert.equal(inspectLabel("update_plan", { note: "Systems/Shop", edits: [{ op: "tick", item: "Buying leaves 50 coins", state: "doing" }] }), "Started “Buying leaves 50 coins” in the plan");
  assert.equal(inspectLabel("update_plan", { note: "UI", edits: [{ op: "image", file: "shop-mockup.png", alt: "Shop mockup" }] }), "Added a picture to the plan: UI");
  assert.equal(inspectLabel("update_plan", { note: "UI", edits: [{ op: "append", text: "x" }, { op: "image", file: "a.png", alt: "A" }] }), "Updated the plan: UI");
  assert.equal(inspectLabel("finish_plan", { summary: "Ready." }), "Plan ready");
  assert.equal(inspectLabel("finish_plan", { summary: "Ready." }, "failed"), "The plan is not ready to build yet");
  const planTurn = createTurn("run-plan-ready", "the plan looks right", Date.now());
  const planContext = { ...context, runId: planTurn.runId, attemptId: "attempt-plan" };
  const planCalls = [
    { id: "call-read-plan", name: "read_plan", params: {}, result: { ok: true as const, display: "Notes: Overview" } },
    { id: "call-finish-plan", name: "finish_plan", params: { summary: "A survival game. The core loop comes first." },
      result: { ok: true as const, display: "The user now sees the plan.", data: { summary: "A survival game. The core loop comes first.", total: 4, done: 1, notes: [{ path: "Overview", total: 4, done: 1 }] } } },
  ];
  planCalls.forEach((call, index) => {
    applyAgentEvent(planTurn, { ...planContext, sequence: 900 + index * 4, type: "tool_call_announced", turn: 1, attempt: 1, queueId: `queue-${call.id}`, index } as AgentEvent);
    applyAgentEvent(planTurn, { ...planContext, sequence: 901 + index * 4, type: "tool_call_ready", turn: 1, attempt: 1, queueId: `queue-${call.id}`, index, toolCallId: call.id, name: call.name } as AgentEvent);
    applyAgentEvent(planTurn, { ...planContext, sequence: 902 + index * 4, type: "tool_start", turn: 1, toolCallId: call.id, ordinal: index + 1, name: call.name, params: call.params } as AgentEvent);
    applyAgentEvent(planTurn, { ...planContext, sequence: 903 + index * 4, type: "tool_end", turn: 1, toolCallId: call.id, ordinal: index + 1, name: call.name, params: call.params, ok: true, durationMs: 1, preview: "ok", result: call.result } as AgentEvent);
  });
  const planEntries = groupTranscriptItems(planTurn);
  const last = planEntries.at(-1);
  assert(last?.kind === "item" && last.item.kind === "tool" && last.item.toolCallId === "call-finish-plan", "The finished plan is never folded into a group of reads: it is the card the user acts on.");
  assert.deepEqual((planTurn.toolCalls["call-finish-plan"]?.result as { data?: { total?: number } } | undefined)?.data?.total, 4);
  console.log("  ok   - plan reads and edits are labelled, and a finished plan keeps a row of its own");
}

{
  const switchTurn = createTurn("run-switch", "keep going", Date.now());
  const switchContext = { ...context, runId: switchTurn.runId };
  applyAgentEvent(switchTurn, { ...switchContext, sequence: 1000, type: "run_start", model: "anthropic/claude-sonnet", reasoningEffort: "low" } as AgentEvent);
  applyAgentEvent(switchTurn, { ...switchContext, sequence: 1001, type: "model_switch", model: "openai/gpt-5", reasoningEffort: "xhigh", label: "OpenAI: GPT-5" } as AgentEvent);
  applyAgentEvent(switchTurn, { ...switchContext, sequence: 1002, type: "model_switch", model: "openai/gpt-5", reasoningEffort: "low" } as AgentEvent);
  assert.equal(switchTurn.model, "openai/gpt-5", "a failure notice names the model the run ended on");
  assert.equal(switchTurn.reasoningEffort, "low");
  assert.deepEqual(switchTurn.items.filter((item) => item.kind === "notice").map((item) => item.kind === "notice" && item.text),
    ["Switched to GPT-5 · Extra High", "Reasoning set to Low"]);
  console.log("  ok   - a model or effort switched mid-run is shown where it takes effect");
}

{
  assert.equal(inspectLabel("wait", { seconds: 30, reason: "for the map to load" }, "running"), "Waiting 30s for the map to load");
  assert.equal(inspectLabel("wait", { seconds: 1.5 }), "Waited 1.5s");
  assert.equal(inspectLabel("wait", { seconds: 150 }), "Waited 2m 30s");
  assert.equal(inspectLabel("wait", { seconds: 240 }), "Waited 4m");
  assert.equal(inspectLabel("wait", { seconds: 5 }, "failed"), "Could not wait");
  assert.equal(TOOL_CATEGORIES.wait, "inspect", "a wait is its own quiet line");
  console.log("  ok   - a wait says how long and what for");
}
