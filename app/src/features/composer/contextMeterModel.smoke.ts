import assert from "node:assert/strict";
import {contextMeterModel, contextMeterHeadline, chatTotals} from "./contextMeterModel";
import {applyAgentEvent, createTurn} from "../../state/turnReducer";
import type {AgentEvent} from "../../protocol/agentEvents";
import type {OpenRouterModel} from "../../protocol/messages";

const model: OpenRouterModel = {id: "model", name: "Model", provider: "Fixture", createdAt: null, contextLength: 1_000_000,
  inputModalities: ["text"], outputModalities: ["text"], supportsReasoning: false, deprecated: false,
  pricing: {promptPer1M: null, completionPer1M: null, cachedPromptPer1M: null},
  metadata: {source: "fixture", status: "verified", fetchedAt: 1, routeKey: "route-a"},
  requestBudget: {maxInputTokens: 920_000, maxOutputTokens: 16_000, contextLength: 1_000_000, framingTokens: 2000,
    compactAtTokens: 800_000, targetTokens: 640_000, source: "current fixture"}};
const turn = createTurn("run", "Task", 1); turn.model = "model";
assert.equal(contextMeterHeadline(contextMeterModel("model", model, [])), "1M context window", "Show the full window, not the smaller input allowance.");
assert.equal(contextMeterHeadline(contextMeterModel("model", {...model, requestBudget: undefined}, [])), "1M context window");
let sequence = 0;
const apply = (payload: Record<string, unknown>) => applyAgentEvent(turn, {...payload, runId: "run", sessionId: "fixture", timestamp: 1, sequence: ++sequence} as AgentEvent);
const usage = {promptTokens: 23_991, completionTokens: 114, totalTokens: 24_105, cachedTokens: 1000, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0};
apply({type: "context_budget", inputTokens: 55_000, maxInputTokens: 46_720, maxOutputTokens: 16_000, contextLength: null,
  source: "old fallback", estimated: true, compacted: false, routeKey: "route-a", model: "model", turn: 1});
assert.equal(contextMeterModel("model", model, [turn]).limit, 46_720);
apply({type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "attempt-1"});
apply({type: "model_stream_end", turn: 1, attempt: 1, attemptId: "attempt-1", durationMs: 1, finishReason: "stop", usage});
let view = contextMeterModel("model", model, [turn]);
assert.equal(view.used, 23_991); assert.equal(view.estimated, false);
assert.equal(contextMeterHeadline(view), "51% (24k / 47k) context used");
turn.status = "completed";
view = contextMeterModel("model", model, [turn]);
assert.equal(view.limit, 920_000); assert.equal(view.historicalLimit, 46_720); assert.equal(view.budget?.maxInputTokens, 46_720);
assert.equal(contextMeterHeadline(view), "2% (24k / 1M) context used");
assert.equal(view.fraction, 23_991 / 1_000_000);
assert.equal(contextMeterModel("model", {...model, metadata: {...model.metadata!, routeKey: "route-b"}}, [turn]).used, null);
assert.equal(contextMeterModel("other", {...model, id: "other"}, [turn]).used, null);
apply({type: "context_budget", inputTokens: 30_000, maxInputTokens: 920_000, maxOutputTokens: 16_000, contextLength: 1_050_000,
  source: "current fixture", estimated: true, compacted: false, routeKey: "route-a", model: "model", turn: 2});
apply({type: "model_stream_end", turn: 1, attempt: 1, attemptId: "attempt-1", durationMs: 1, usage: {...usage, promptTokens: 20_000}});
view = contextMeterModel("model", model, [turn]);
assert.equal(view.used, 30_000); assert.equal(view.estimated, true);
assert.equal(contextMeterHeadline(view), "~3% (30k / 1M) context used");
assert.equal(contextMeterHeadline({...view, compacting: true}), "~3% (30k / 1M) context used", "Compaction activity lives in the transcript; the capacity stays readable.");
assert.equal(turn.usage.contextTokens, 23_991, "Late usage cannot overwrite the paired measurement or its cached share.");
const priorTotal = turn.usage.totalTokens;
apply({type: "context_compaction", phase: "end", strategy: "summary", calls: 2, usage: {...usage, totalTokens: 700}});
assert.equal(chatTotals([turn.usage]).tokens, priorTotal + 700); assert.equal(view.used, 30_000);

// An estimate is read in the provider's terms once one request has been both estimated and counted.
const steady = createTurn("run-2", "Task", 2); steady.model = "model";
let steadySequence = 0;
const step = (target: typeof steady, payload: Record<string, unknown>) =>
  applyAgentEvent(target, {...payload, runId: target.runId, sessionId: "fixture-2", timestamp: 2, sequence: ++steadySequence} as AgentEvent);
const estimate = (target: typeof steady, inputTokens: number, modelTurn: number) => step(target, {type: "context_budget", inputTokens,
  maxInputTokens: 920_000, maxOutputTokens: 16_000, contextLength: 1_000_000, source: "current fixture", estimated: true, compacted: false,
  routeKey: "route-a", model: "model", turn: modelTurn});
const count = (target: typeof steady, promptTokens: number, modelTurn: number) => {
  step(target, {type: "model_attempt_start", turn: modelTurn, attempt: 1, attemptId: `${target.runId}-${modelTurn}`});
  step(target, {type: "model_stream_end", turn: modelTurn, attempt: 1, attemptId: `${target.runId}-${modelTurn}`, durationMs: 1, finishReason: "stop", usage: {...usage, promptTokens}});
};
estimate(steady, 16_000, 1);
assert.equal(contextMeterModel("model", model, [steady]).used, 16_000, "The first estimate has nothing to be read against.");
count(steady, 13_000, 1);
assert.deepEqual(steady.usage.calibration, {estimated: 16_000, measured: 13_000});
assert.equal(contextMeterModel("model", model, [steady]).used, 13_000);
estimate(steady, 16_400, 2);
view = contextMeterModel("model", model, [steady]);
assert.equal(view.used, 13_325, "The next estimate must not jump back up to the estimator's own scale.");
assert.equal(view.estimated, true);
assert.equal(contextMeterHeadline(view), "~1% (13k / 1M) context used");
count(steady, 13_300, 2);
view = contextMeterModel("model", model, [steady]);
assert.equal(view.used, 13_300); assert.equal(view.estimated, false);
const followUp = createTurn("run-3", "More", 3); followUp.model = "model";
estimate(followUp, 17_000, 1);
assert.equal(contextMeterModel("model", model, [steady, followUp]).used, Math.round(17_000 * 13_300 / 16_400), "The reading carries into the chat's next message.");
assert.equal(contextMeterModel("model", model, [followUp]).used, 17_000);
assert.equal(contextMeterModel("model", {...model, metadata: {...model.metadata!, routeKey: "route-b"}}, [steady, followUp]).used, null, "A reading never crosses to another route.");
const wild = createTurn("run-4", "Task", 4); wild.model = "model";
estimate(wild, 40_000, 1); count(wild, 12_000, 1); estimate(wild, 41_000, 2);
assert.equal(contextMeterModel("model", model, [wild]).used, 41_000, "A pair that far apart is not the same request measured twice.");

// What the last request was made of, and what happens to it once the provider's cache lapses.
const cachedTurn = createTurn("run-5", "Task", 5); cachedTurn.model = "model";
let cachedSequence = 0;
const at = (timestamp: number, payload: Record<string, unknown>) =>
  applyAgentEvent(cachedTurn, {...payload, runId: "run-5", sessionId: "fixture-5", timestamp, sequence: ++cachedSequence} as AgentEvent);
at(1_000, {type: "context_budget", inputTokens: 590_000, maxInputTokens: 920_000, maxOutputTokens: 16_000, contextLength: 1_000_000, source: "current fixture",
  estimated: true, compacted: false, compactAtTokens: 800_000, cacheTtlMs: 300_000, routeKey: "route-a", model: "model", turn: 1});
at(1_000, {type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "cached-1"});
at(2_000, {type: "model_stream_end", turn: 1, attempt: 1, attemptId: "cached-1", durationMs: 1, finishReason: "stop",
  usage: {...usage, promptTokens: 576_000, cachedTokens: 512_000, cacheWriteTokens: 4_000, completionTokens: 1_200, totalTokens: 577_200}});
cachedTurn.status = "completed";
view = contextMeterModel("model", model, [cachedTurn], 2_000 + 60_000);
assert.deepEqual(view.request, {cached: 512_000, cacheWrite: 4_000, input: 60_000, output: 1_200, total: 576_000});
assert.equal(view.cacheExpired, false);
assert.equal(view.cacheExpiresInMs, 240_000, "The countdown runs from the last counted request.");
assert.equal(contextMeterHeadline(view), "58% (576k / 1M) context used");
assert.deepEqual(chatTotals([cachedTurn.usage]), {tokens: 577_200, costUsd: 0, calls: 1, promptTokens: 576_000, cachedTokens: 512_000});
view = contextMeterModel("model", model, [cachedTurn], 2_000 + 300_001);
assert.equal(view.cacheExpired, true);
assert.equal(view.cacheExpiresInMs, null, "An expired cache has no countdown, only its notice.");
assert.deepEqual(view.request, {cached: 0, cacheWrite: 0, input: 576_000, output: 1_200, total: 576_000}, "A lapsed cache means the whole history is new input again.");
cachedTurn.status = "running";
assert.equal(contextMeterModel("model", model, [cachedTurn], 2_000 + 300_001).cacheExpired, false, "A run in progress keeps its cache warm.");
assert.equal(contextMeterModel("model", model, [cachedTurn], 2_000 + 60_000).cacheExpiresInMs, null, "No countdown while a run keeps the cache warm.");
cachedTurn.status = "completed";
cachedTurn.usage.budget = {...cachedTurn.usage.budget!, cacheTtlMs: undefined};
assert.equal(contextMeterModel("model", model, [cachedTurn], 2_000 + 300_001).cacheExpired, false, "A provider that does not cache has nothing to lose.");
assert.equal(contextMeterModel("model", model, [cachedTurn], 2_000 + 60_000).cacheExpiresInMs, null, "No countdown without a known lifetime.");
assert.equal(contextMeterHeadline(contextMeterModel("model", model, [])), "1M context window");
console.log("Context meter measurements, request pairing, estimate calibration, catalog refresh, route isolation, compaction totals, cache breakdown and cache expiry passed.");

{
  // Antigravity reports one usage for a whole prompt of many calls; only its context update is the window's fill.
  const agy = createTurn("agy", "Task", 1); agy.model = "gemini";
  let n = 0;
  const send = (payload: Record<string, unknown>) => applyAgentEvent(agy, {...payload, runId: "agy", sessionId: "fixture", timestamp: 1, sequence: ++n} as AgentEvent);
  send({type: "context_budget", inputTokens: 114_687, maxInputTokens: 1_048_576, maxOutputTokens: 65_536, contextLength: 1_048_576,
    source: "Antigravity", estimated: false, compacted: false, model: "gemini", turn: 45});
  const whole = {promptTokens: 1_961_381, completionTokens: 51_420, totalTokens: 2_012_801, cachedTokens: 1_825_348, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0};
  send({type: "model_stream_end", turn: 45, attempt: 1, attemptId: "a45", durationMs: 1, finishReason: "stop", usage: whole, countsContext: false});
  assert.equal(contextMeterModel("gemini", undefined, [agy]).used, 114_687, "A whole prompt's usage is not the context size.");
  assert.equal(chatTotals([agy.usage]).tokens, 2_012_801, "It still counts toward the chat total.");
  assert.deepEqual(contextMeterModel("gemini", undefined, [agy]).message, {input: 136_033, cached: 1_825_348, cacheWrite: 0, output: 51_420, calls: 1},
    "The message's own totals are the breakdown once it ends.");
  send({type: "model_stream_end", turn: 45, attempt: 1, attemptId: "a45", durationMs: 1, finishReason: "stop", usage: whole});
  assert.equal(contextMeterModel("gemini", undefined, [agy]).used, 114_687, "A saved chat without the flag: a prompt over the window was not one request.");
}

{
  // While an Antigravity message runs, calls end with no usage: output is estimated from what streamed.
  const agy = createTurn("agy-live", "Task", 1); agy.model = "gemini";
  let n = 0;
  const send = (payload: Record<string, unknown>) => applyAgentEvent(agy, {...payload, runId: "agy-live", sessionId: "fixture", timestamp: 1, sequence: ++n} as AgentEvent);
  const none = {promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0};
  send({type: "context_budget", inputTokens: 40_000, maxInputTokens: 1_048_576, maxOutputTokens: 65_536, contextLength: 1_048_576,
    source: "Antigravity", estimated: false, compacted: false, model: "gemini", turn: 1});
  send({type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "l1"});
  send({type: "assistant_delta", turn: 1, attempt: 1, attemptId: "l1", text: "x".repeat(400)});
  assert.equal(contextMeterModel("gemini", undefined, [agy]).live, null, "No estimate before a call has ended without usage.");
  send({type: "model_stream_end", turn: 1, attempt: 1, attemptId: "l1", durationMs: 1, finishReason: "tool_calls", usage: none, countsContext: false});
  send({type: "reasoning_delta", turn: 2, attempt: 1, attemptId: "l2", text: "y".repeat(400)});
  const live = contextMeterModel("gemini", undefined, [agy]);
  assert.deepEqual(live.live, {output: 200, calls: 1});
  assert.equal(live.used, 40_000);
  agy.status = "completed";
  assert.equal(contextMeterModel("gemini", undefined, [agy]).live, null, "A finished message never shows an estimate.");
}

{
  // Antigravity compacts its own session mid-run (516,510 to 36,337 in a recorded chat): the meter says so in later messages too.
  let n = 0;
  const budget = (target: ReturnType<typeof createTurn>, inputTokens: number, extra: Record<string, unknown> = {}) =>
    applyAgentEvent(target, {type: "context_budget", inputTokens, maxInputTokens: 1_048_576, maxOutputTokens: 65_536, contextLength: 1_048_576,
      source: "Antigravity", estimated: false, compacted: false, model: "gemini", turn: 1, ...extra, runId: target.runId, sessionId: "fixture", timestamp: 5, sequence: ++n} as AgentEvent);
  const before = createTurn("agy-a", "Task", 1); before.model = "gemini"; before.status = "completed";
  budget(before, 510_423); budget(before, 516_510); budget(before, 36_337); budget(before, 37_247);
  assert.deepEqual(before.usage.providerCompaction, {from: 516_510, to: 36_337, at: 5});
  const after = createTurn("agy-b", "More", 2); after.model = "gemini"; after.status = "completed";
  budget(after, 39_939); budget(after, 58_900);
  const view = contextMeterModel("gemini", undefined, [before, after]);
  assert.equal(view.used, 58_900);
  assert.deepEqual(view.providerCompaction, {from: 516_510, to: 36_337, at: 5, source: "Antigravity"});
  assert.equal(contextMeterModel("other", undefined, [before, after]).providerCompaction, null, "Only the chat's own route.");
  const steadyRun = createTurn("agy-c", "Task", 3); steadyRun.model = "gemini";
  budget(steadyRun, 60_000); budget(steadyRun, 45_000); budget(steadyRun, 10_000, {estimated: true});
  assert.equal(steadyRun.usage.providerCompaction, undefined, "A small dip, or an estimate, is not a compaction.");
  const small = createTurn("agy-d", "Task", 4); small.model = "gemini";
  budget(small, 15_000); budget(small, 2_000);
  assert.equal(small.usage.providerCompaction, undefined, "Too small a context to call it one.");
}
