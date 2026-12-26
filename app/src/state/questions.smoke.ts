// ask_user in the event-sourced turn model: the question waits from the call's start to its end, and the app reads the arguments as the host does.
import assert from "node:assert/strict";
import type { AgentEvent, AgentEventPayload } from "@/protocol/agentEvents";
import { parseAskedAnswers, parseQuestions } from "@/protocol/questions";
import { fieldActivity } from "@/features/workspace/asciiFieldModel";
import { applyAgentEvent, cancelWaitingQuestions, createTurn, inspectLabel, waitingQuestion, type Turn } from "./turnReducer";

let sequence = 0;
function apply(turn: Turn, payload: AgentEventPayload): void {
  sequence += 1;
  applyAgentEvent(turn, { ...payload, sessionId: "s", runId: turn.runId, sequence, timestamp: 1_000 + sequence } as AgentEvent);
}

function announce(turn: Turn, toolCallId: string): void {
  const queueId = `q-${toolCallId}`;
  apply(turn, { type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "a1" });
  apply(turn, { type: "tool_call_announced", turn: 1, attempt: 1, attemptId: "a1", queueId, index: 0 });
  apply(turn, { type: "tool_call_ready", turn: 1, attempt: 1, attemptId: "a1", queueId, index: 0, toolCallId, name: "ask_user" });
}

const STYLE = { question: "Which art style should the shop use?", header: "Style", options: [{ label: "Low-poly", description: "Flat colours" }, { label: "Cartoony" }, { label: "Realistic" }] };
const EXTRAS = { question: "Which extras?", options: ["Sell button", "Daily deal", "Search"], multiSelect: true };
const params = { questions: [STYLE, EXTRAS] };
const start = (turn: Turn, toolCallId: string, ordinal = 1, args: Record<string, unknown> = params) =>
  apply(turn, { type: "tool_start", turn: 1, toolCallId, ordinal, name: "ask_user", params: args });
const end = (turn: Turn, toolCallId: string, result: Extract<AgentEventPayload, { type: "tool_end" }>["result"], ordinal = 1) =>
  apply(turn, { type: "tool_end", turn: 1, toolCallId, ordinal, name: "ask_user", params, ok: result.ok, durationMs: 9_000, preview: "", result });

// Answered: the question waits from the call's start to its end.
{
  const turn = createTurn("run-1", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-1");
  assert.equal(waitingQuestion(turn), undefined, "an announced call asks nothing yet");
  start(turn, "call-1");
  const waiting = waitingQuestion(turn);
  assert.equal(waiting?.questionId, "call-1", "an answer names the call by the host's id");
  assert.equal(waiting?.questions.length, 2);
  assert.deepEqual(waiting?.questions[1]?.options.map((option) => option.label), ["Sell button", "Daily deal", "Search"]);
  assert.equal(waiting?.questions[1]?.multiSelect, true);
  assert.equal(fieldActivity(turn), "waiting", "the backdrop shows the chat waiting on the user");
  assert.equal(inspectLabel("ask_user", params, "running"), "Waiting for your answer");
  end(turn, "call-1", { ok: true, display: "The user answered: ...", data: { skipped: false, answers: [
    { question: STYLE.question, picked: ["Low-poly"] }, { question: EXTRAS.question, picked: ["Sell button", "Search"], text: "and a wishlist" }] } });
  assert.equal(waitingQuestion(turn), undefined);
  const settled = turn.questions?.["call-1"];
  assert.equal(settled?.status, "answered");
  assert.deepEqual(settled?.answers?.[1], { question: EXTRAS.question, picked: ["Sell button", "Search"], text: "and a wishlist" });
  assert.equal(turn.toolCalls["call-1"]?.phase, "succeeded");
  assert.equal(turn.items.filter((item) => item.kind === "tool").length, 1, "the call keeps one row, where the answer is shown");
}

// Skipped.
{
  const turn = createTurn("run-2", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-2");
  start(turn, "call-2");
  end(turn, "call-2", { ok: true, display: "The user skipped this without answering.", data: { skipped: true, answers: [] } });
  assert.equal(turn.questions?.["call-2"]?.status, "skipped");
  assert.equal(turn.questions?.["call-2"]?.answers, undefined);
}

// Stopped while it waited: not answered, and nothing is "unconfirmed".
{
  const turn = createTurn("run-3", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-3");
  start(turn, "call-3");
  end(turn, "call-3", { ok: false, code: "tool_skipped", error: "Stopped while waiting for the user's answer. Nothing was answered." });
  apply(turn, { type: "run_end", completed: false, reason: "stopped" });
  assert.equal(turn.questions?.["call-3"]?.status, "cancelled");
  assert.equal(turn.toolCalls["call-3"]?.phase, "cancelled");
  assert.equal(turn.status, "stopped");
}

// The run ended with no word about the call (the host stopped): the question cannot be answered any more.
{
  const turn = createTurn("run-4", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-4");
  start(turn, "call-4");
  apply(turn, { type: "run_end", completed: false, reason: "provider_incomplete" });
  assert.equal(turn.questions?.["call-4"]?.status, "cancelled");
  assert.equal(turn.toolCalls["call-4"]?.phase, "cancelled", "a question that was never answered leaves nothing unconfirmed in Studio");
  assert.notEqual(turn.toolCalls["call-4"]?.indeterminate, true);
  assert.equal(waitingQuestion(turn), undefined);
}

// A chat reopened after the app closed mid-question.
{
  const turn = createTurn("run-5", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-5");
  start(turn, "call-5");
  turn.status = "interrupted";
  cancelWaitingQuestions(turn);
  assert.equal(turn.questions?.["call-5"]?.status, "cancelled");
}

// A call no announcement came for (a CLI provider can send one): it still gets a row and its question.
{
  const turn = createTurn("run-6", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  start(turn, "cli-abc", 101);
  assert.equal(waitingQuestion(turn)?.questionId, "cli-abc");
  assert.equal(turn.items.filter((item) => item.kind === "tool").length, 1, "the unannounced question has a row");
  end(turn, "cli-abc", { ok: true, display: "answered", data: { skipped: false, answers: [{ question: STYLE.question, picked: [], text: "voxel" }, { question: EXTRAS.question, picked: [] }] } }, 101);
  assert.equal(turn.questions?.["cli-abc"]?.status, "answered");
  assert.equal(turn.questions?.["cli-abc"]?.answers?.[0]?.text, "voxel");
}

// Arguments the host refuses never show as a question.
{
  const turn = createTurn("run-7", "build the shop", 1_000);
  apply(turn, { type: "run_start", model: "m" });
  announce(turn, "call-7");
  start(turn, "call-7", 1, { questions: [{ question: "Why?", options: ["Only one"] }] });
  assert.equal(waitingQuestion(turn), undefined);
  end(turn, "call-7", { ok: false, code: "invalid_tool_arguments", error: "Question 1 has 1 option. Give 2 to 4." });
  assert.equal(turn.questions, undefined);
  assert.equal(turn.toolCalls["call-7"]?.phase, "failed");
}

// A result from an older build, or a half-written one, reads as skipped rather than as an answer.
assert.deepEqual(parseAskedAnswers(undefined), { skipped: true, answers: [] });
assert.equal(parseAskedAnswers({ answers: [{ question: "Q", picked: [], text: "" }] }).skipped, true);
assert.equal(parseAskedAnswers({ skipped: false, answers: [{ question: "Q", picked: ["A"] }] }).skipped, false);

// The app and the host read the same arguments the same way: an answer names an option by its position.
{
  const host = await import(new URL("../../../src/host/questions.ts", import.meta.url).href) as {
    parseQuestions: (raw: unknown) => { ok: true; questions: unknown[] } | { ok: false; error: string };
  };
  const samples: unknown[] = [
    [STYLE, EXTRAS],
    STYLE,
    JSON.stringify([STYLE]),
    [{ question: "  Which\n one? ", header: "A header that is far too long to fit", options: [" A ", "B"], multiSelect: "true" }],
    [{ question: "Pick", options: [{ label: "A", description: "x".repeat(400) }, { label: "B", description: "  " }] }],
    [{ question: "Pick", options: ["A", "B", "C", "D"], multiSelect: true }],
    [],
    [STYLE, STYLE, STYLE, STYLE, STYLE],
    [{ options: ["A", "B"] }],
    [{ question: "Why?" }],
    [{ question: "Why?", options: ["A"] }],
    [{ question: "Why?", options: ["A", "B", "C", "D", "E"] }],
    [{ question: "Why?", options: ["A", "a"] }],
    [{ question: "Why?", options: [{ description: "x" }, "B"] }],
    [{ question: "x".repeat(301), options: ["A", "B"] }],
    [{ question: "Why?", options: ["x".repeat(81), "B"] }],
    "which one?",
    42,
    null,
    [null],
    [["A", "B"]],
  ];
  for (const sample of samples) {
    const theirs = host.parseQuestions(sample);
    const ours = parseQuestions(sample);
    assert.deepEqual(ours, theirs.ok ? theirs.questions : null, `the app and the host disagree about ${JSON.stringify(sample)?.slice(0, 80)}`);
  }
}

console.log("questions reducer smoke: ok");
