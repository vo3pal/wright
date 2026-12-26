/** Offline behavioral checks. All conversation, tools and providers are fixtures. */
import assert from "node:assert/strict";
import {Agent, type AgentEvent} from "./agent.js";
import {compactContext, restoreNativeContext} from "./contextCompaction.js";
import {estimateInput} from "./inputBudget.js";
import {providerModel} from "../providers/catalog.js";
import {emptyUsage, ProviderError, type ProviderAdapter, type ProviderRequest} from "../providers/types.js";
import type {Message, Tool} from "./types.js";

const signal = new AbortController().signal;
const model = {...providerModel("openai", "Fixture", "fixture-model"), contextLength: 200_000,
  metadata: {source: "fixture route", status: "verified" as const, fetchedAt: 1, routeKey: "route-a"}};
const request: ProviderRequest = {model: model.id, modelInfo: model, messages: [], tools: [], sessionId: "fixture",
  timeoutMs: 1000, configureReasoningEffort: false};
const archives = new Map<string, Message[]>();
const archive = (messages: Message[]) => {const ref = `context:fixture-${archives.size}`; archives.set(ref, structuredClone(messages)); return ref;};
const read = async (ref: string) => {assert(archives.has(ref)); return structuredClone(archives.get(ref)!);};
const original: Message = {role: "user", content: "Build WrightNet. Keep server authority and existing public names.", runId: "root"};
const latest: Message = {role: "user", content: "Fix validation; do not redo the confirmed Shop write.", runId: "latest"};
function rounds(n: number, size = 1700, start = 0): Message[] {
  return Array.from({length: n}, (_, offset): Message[] => {
    const id = `read-${start + offset}`;
    return [{role: "assistant", content: "Inspecting", runId: id,
      tool_calls: [{id, type: "function", function: {name: "read_script", arguments: JSON.stringify({path: `ServerScriptService.Module${start + offset}`})}}]},
    {role: "tool", tool_call_id: id, tool_outcome: {ok: true}, runId: id,
      content: `revision=rev-${start + offset}; validation failed: bad endpoint.\n` + "local endpoint = serverOnly\n".repeat(Math.ceil(size / 27))}];
  }).flat();
}
const state: Message = {role: "user", internalContext: "task_state", content: "Shop write APPLIED. Remaining: verify endpoint validation."};
const history: Message[] = [{role: "system", content: "Stable coding instructions."}, original, state, ...rounds(40), latest, ...rounds(1, 150, 999)];
const summaryRequests: ProviderRequest[] = [];
const adapter: ProviderAdapter = {id: "openai", displayName: "Fixture", listModels: async () => [], async *stream(value) {
  if (value.messages.at(-1)?.content.startsWith("Summarize the earlier conversation")) {
    summaryRequests.push(structuredClone(value));
    yield {type: "text_delta", text: JSON.stringify({objective: "Finish WrightNet", constraints: ["Keep server authority and public names"],
      decisions: ["Share endpoint schemas"], progress: ["Shop write applied"], remaining: ["Verify endpoint validation"], evidence: ["bad endpoint check failed"]})};
    yield {type: "usage", usage: {...emptyUsage(), promptTokens: 400, completionTokens: 100, totalTokens: 500}};
  } else yield {type: "text_delta", text: "Finished."};
  yield {type: "finish", reason: "stop"};
}};
const measure = (messages: Message[]) => estimateInput(adapter, {...request, messages});

// A turn-count setting must never discard exact evidence below token pressure.
const small: Message[] = [{role: "system", content: "Stable rules."}, original];
for (let i = 0; i < 12; i++) small.push({role: "user", content: `Correction ${i}: preserve field ${i}.`}, ...rounds(1, 40, i));
const seen: ProviderRequest[] = [];
const preserving: ProviderAdapter = {...adapter, async *stream(value) {seen.push(structuredClone(value)); yield {type: "text_delta", text: "Done"}; yield {type: "finish", reason: "stop"};}};
const smallResult = await new Agent({adapter: preserving, model: model.id, modelInfo: model, tools: [], verbose: false,
  memory: {maxDetailedTurns: 1}}).run(small);
assert(smallResult.completed);
for (const message of small) assert(seen[0]!.messages.some((item) => item.content === message.content && item.tool_call_id === message.tool_call_id));

const first = await compactContext({messages: history, adapter, request, signal, target: 6000, allowance: 12_000, measure, archive});
assert.equal(first.strategy, "summary"); assert.equal(first.usage?.totalTokens, 500); assert.equal(first.calls, 1);
assert(measure(first.messages) <= 6000);
assert(first.messages.includes(original) && first.messages.includes(latest) && first.messages.includes(state));
assert(first.messages.findIndex((item) => item.internalContext === "summary") < first.messages.indexOf(latest),
  "Older summarized work must precede the latest user correction.");
const retainedBeforeCorrection = history.find((item) => item.tool_call_id === "read-39")!;
assert(first.messages.indexOf(retainedBeforeCorrection) < first.messages.indexOf(latest),
  "Retained tool evidence must stay on its original side of the latest user correction.");
assert.deepEqual(first.messages.slice(-2), history.slice(-2), "Recent calls and their exact source revision stay together.");
assert([...archives.values()].some((items) => items.some((item) => item.tool_call_id === "read-0" && item.content === history[4]!.content)));
assert(summaryRequests[0]!.tools.length === 0 && measure(summaryRequests[0]!.messages) < 12_000, "The summary request itself must fit.");
const largeSchemas = {...request, tools: [{name: "fixture_read", description: "Schema description ".repeat(1800), parameters: {type: "object", properties: {}}}]};
const schemaMeasure = (messages: Message[]) => estimateInput(adapter, {...largeSchemas, messages});
const recent = [original, state, ...rounds(1, 200)];
const tight = await compactContext({messages: recent, adapter, request: largeSchemas, signal,
  target: schemaMeasure([]) - 1, allowance: schemaMeasure(recent) + 100, measure: schemaMeasure, archive});
assert.deepEqual(tight.messages, recent, "A fixed prompt above the soft target must not erase a fresh tool result that fits.");
const withSchemas = await compactContext({messages: history, adapter, request: largeSchemas, signal, target: 20_000, allowance: 50_000,
  measure: schemaMeasure, archive});
assert.equal(withSchemas.strategy, "summary");
assert(withSchemas.messages.some((item) => item.tool_call_id === "read-39") && withSchemas.messages.some((item) => item.tool_call_id === "read-38"),
  "Fixed tool-schema cost is reserved once, allowing multiple recent exact source reads to survive.");
const second = await compactContext({messages: [...first.messages, ...rounds(40, 1700, 1000)], adapter, request, signal,
  target: 6000, allowance: 12_000, measure, archive});
assert.equal(second.strategy, "summary");
assert(second.messages.includes(original) && second.messages.includes(latest) && second.messages.includes(state));
assert(summaryRequests.at(-1)!.messages.some((item) => item.content.includes("Share endpoint schemas")), "Prior decisions survive repeated compaction.");

const invalid: ProviderAdapter = {...adapter, async *stream() {yield {type: "text_delta", text: "Everything probably worked"}; yield {type: "finish", reason: "stop"};}};
const fallback = await compactContext({messages: history, adapter: invalid, request, signal, target: 6000, allowance: 12_000, measure, archive});
assert.equal(fallback.strategy, "fallback"); assert.equal(fallback.calls, 1);
assert(fallback.messages.includes(original) && fallback.messages.includes(latest) && fallback.messages.includes(state));
assert(!fallback.messages.some((item) => item.content === "Everything probably worked"));

const canonical = [{type: "message", role: "user", content: [{type: "input_text", text: "Retained user evidence"}]},
  {type: "compaction", encrypted_content: "fixture-opaque-".repeat(20_000)}];
let nativeCalls = 0;
const native: ProviderAdapter = {...adapter, compact: async () => {nativeCalls++; return {items: canonical, usage: {...emptyUsage(), promptTokens: 600, completionTokens: 100, totalTokens: 700}};},
  countInputTokens: async () => 1000};
const compacted = await compactContext({messages: history, adapter: native, request, signal, target: 6000, allowance: 50_000, measure, archive, nativeAllowed: true});
assert.equal(compacted.strategy, "native"); assert.equal(nativeCalls, 1);
const inflated = await compactContext({messages: history, adapter: {...native, countInputTokens: undefined}, request, signal,
  target: 6000, allowance: 50_000, measure, archive, nativeAllowed: true});
assert.equal(inflated.strategy, "summary"); assert.equal(inflated.calls, 2);
assert.equal(inflated.usage?.promptTokens, 1000); assert.equal(inflated.usage?.completionTokens, 200); assert.equal(inflated.usage?.totalTokens, 1200);
const checkpoint = compacted.messages.find((item) => item.internalContext === "native_compaction")!;
assert.deepEqual(checkpoint.provider_items?.items, canonical, "Canonical output is kept whole even when opaque byte length overestimates tokens.");
const reloaded = structuredClone(compacted.messages);
assert.deepEqual(await restoreNativeContext(reloaded, native, request, read), reloaded);
const switched = await restoreNativeContext(reloaded, native, {...request, model: "different-model"}, read);
assert(!switched.some((item) => item.internalContext === "native_compaction"));
assert(switched.some((item) => item.tool_call_id === "read-0"));
assert(switched.findIndex((item) => item.tool_call_id === "read-0") < switched.findIndex((item) => item.content === latest.content),
  "Restored native history must precede later corrections.");
const accountSwitch = await restoreNativeContext(reloaded, native, {...request, modelInfo: {...model, metadata: {...model.metadata, routeKey: "route-b"}}}, read);
assert(!accountSwitch.some((item) => item.internalContext === "native_compaction"));
await assert.rejects(restoreNativeContext(reloaded, native, {...request, model: "different-model"}), /archived history/);
const stripped = reloaded.map(({provider_items: _items, ...item}) => item);
assert((await restoreNativeContext(stripped, native, request, read)).some((item) => item.tool_call_id === "read-0"));
const signed: Message = {role: "assistant", content: "Exact portable commentary", reasoning: "Old reasoning", reasoning_details: [{signature: "old-signed-trace"}],
  provider_items: {provider: "openai", model: model.id, routeKey: "route-a", items: [{type: "reasoning", encrypted_content: "old-opaque"}]}};
const signedRef = archive([signed, ...rounds(1, 80, 444)]);
const foreignCheckpoint = {...checkpoint, contextArchive: signedRef};
const portable = await restoreNativeContext([foreignCheckpoint], native, {...request, modelInfo: {...model, metadata: {...model.metadata, routeKey: "route-b"}}}, read);
assert.equal(portable[0]!.content, signed.content); assert.equal(portable[0]!.provider_items, undefined); assert.equal(portable[0]!.reasoning_details, undefined);
assert(portable.some((item) => item.tool_call_id === "read-444"));

const events: AgentEvent[] = [];
const usageResult = await new Agent({adapter, model: model.id, modelInfo: model, tools: [], verbose: false,
  memory: {maxInputTokens: 12_000}, onEvent: (event) => events.push(event)}).run(history, {archiveContext: archive});
assert(usageResult.completed); assert.equal(usageResult.usage.totalTokens, 500);
assert(events.some((event) => event.type === "context_budget" && event.compactionStrategy === "summary"));

const abortedAdapter: ProviderAdapter = {...adapter, async *stream(_value, stop) {
  stop.throwIfAborted();
  await new Promise<void>((_done, reject) => stop.addEventListener("abort", () => reject(stop.reason), {once: true}));
}};
let stopped!: Agent;
stopped = new Agent({adapter: abortedAdapter, model: model.id, modelInfo: model, tools: [], verbose: false,
  memory: {maxInputTokens: 12_000}, onEvent: (event) => {if (event.type === "context_compaction") stopped.stop();}});
const stopResult = await stopped.run(history, {archiveContext: archive});
assert.equal(stopResult.terminationReason, "stopped");
const cancellationEvents: AgentEvent[] = [];
let cancelCompaction!: Agent;
cancelCompaction = new Agent({adapter: abortedAdapter, model: model.id, modelInfo: model, tools: [], verbose: false,
  memory: {maxInputTokens: 12_000}, onEvent: (event) => {
    cancellationEvents.push(event);
    if (event.type === "context_compaction" && event.phase === "start") cancelCompaction.stop();
  }});
await cancelCompaction.run(history, {archiveContext: archive});
assert(cancellationEvents.some((event) => event.type === "context_compaction" && event.phase === "end" && event.outcome === "cancelled"),
  "Stopped compaction always emits a terminal activity event.");
const callsBeforeFixed = seen.length;
const oversized: Message[] = [{role: "system", content: "Fixed instructions\n".repeat(3000)}, original, latest];
const fixedResult = await new Agent({adapter: preserving, model: model.id, modelInfo: model, tools: [], verbose: false,
  memory: {maxInputTokens: 12_000}}).run(oversized, {archiveContext: archive});
assert.equal(fixedResult.completed, false); assert.equal(seen.length, callsBeforeFixed);
assert(fixedResult.messages.some((item) => item.content === oversized[0]!.content));

// Provider overflow after a confirmed mutation retries only inference.
let writes = 0, calls = 0;
const writeTool: Tool = {name: "fixture_write", description: "Fixture mutation", parameters: [], execute: () => {writes++; return {ok: true, display: "Applied"};}};
const recovery: ProviderAdapter = {...adapter, async *stream(value) {
  calls++;
  if (calls === 1) {yield {type: "tool_call_delta", index: 0, id: "write-1", name: "fixture_write", arguments: "{}"}; yield {type: "finish", reason: "tool_calls"};}
  else if (calls === 2) throw new ProviderError({provider: "openai", status: 400, code: "context_length_exceeded", message: "maximum context length is 100000 tokens", retryable: false});
  else {assert(value.messages.some((item) => item.role === "tool" && item.content.includes("Applied"))); yield {type: "text_delta", text: "Verified."}; yield {type: "finish", reason: "stop"};}
}};
const recoveryResult = await new Agent({adapter: recovery, model: model.id, modelInfo: model, tools: [writeTool], verbose: false}).run("Apply once and verify.");
assert(recoveryResult.completed); assert.equal(writes, 1); assert.equal(calls, 3);

const calibration = {factor: 1};
const measured: ProviderAdapter = {...adapter, async *stream(value) {yield {type: "text_delta", text: "Done"}; yield {type: "usage", usage: {...emptyUsage(), promptTokens: Math.ceil(estimateInput(adapter, value) * .5)}}; yield {type: "finish", reason: "stop"};}};
await new Agent({adapter: measured, model: model.id, modelInfo: model, tools: [], verbose: false, tokenCalibration: calibration}).run(small);
assert(calibration.factor < 1);
const freshEvents: AgentEvent[] = [];
await new Agent({adapter: preserving, model: model.id, modelInfo: model, tools: [], verbose: false, tokenCalibration: calibration,
  onEvent: (event) => freshEvents.push(event)}).run(small);
const freshBudget = freshEvents.find((event) => event.type === "context_budget");
assert(freshBudget?.type === "context_budget" && freshBudget.inputTokens < estimateInput(adapter, seen.at(-1)!));

// A provider reuses its cached copy of a request only while the start of the
// next request is the same. Nothing a run does may rewrite an earlier message.
const source = "__noTruncate__Source of ServerScriptService.Main (lines 1-80 of 80):\n" + "local value = require(script.Parent.Value)\n".repeat(80);
const planTool: Tool = {name: "update_todos", description: "Plan", parameters: [{name: "todos", description: "todos", required: true, type: "array"}],
  execute: (params) => ({ok: true, display: "Plan updated.", data: {todos: params.todos}})};
const readTool: Tool = {name: "read_script", description: "Read", parameters: [], readOnly: true, execute: () => ({ok: true, display: source})};
const plan = (status: string) => JSON.stringify({todos: [{content: "Fix validation", activeForm: "Fixing validation", status}]});
const steps = [["plan-1", "update_todos", plan("in_progress")], ["read-1", "read_script", "{}"], ["plan-2", "update_todos", plan("completed")], ["read-2", "read_script", "{}"]];
const stable: ProviderRequest[] = [];
const stepping: ProviderAdapter = {...adapter, async *stream(value) {
  stable.push(structuredClone(value));
  const step = steps[stable.length - 1];
  if (step) {yield {type: "tool_call_delta", index: 0, id: step[0], name: step[1], arguments: step[2]}; yield {type: "finish", reason: "tool_calls"};}
  else {yield {type: "text_delta", text: "Done."}; yield {type: "finish", reason: "stop"};}
}};
const budgets: AgentEvent[] = [];
const stableResult = await new Agent({adapter: stepping, model: model.id, modelInfo: model, tools: [planTool, readTool], verbose: false,
  onEvent: (event) => {if (event.type === "context_budget") budgets.push(event);}}).run("Fix validation.");
assert(stableResult.completed); assert.equal(stable.length, 5);
for (let index = 1; index < stable.length; index++) {
  assert.deepEqual(stable[index]!.messages.slice(0, stable[index - 1]!.messages.length), stable[index - 1]!.messages,
    "Each request must begin with the whole previous request, or its cached prefix is thrown away.");
}
assert(!stable.some((item) => item.messages.some((message) => message.internalContext === "task_state")), "A plan update must not insert a message during the run.");
assert.equal(stableResult.messages.at(-1)?.internalContext, "task_state", "The latest plan is saved once, at the end.");
assert(stableResult.messages.at(-1)!.content.includes('"status":"completed"'));
assert.equal(stableResult.messages.filter((message) => message.internalContext === "task_state").length, 1);
const reads = stableResult.messages.filter((message) => message.tool_call_id?.startsWith("read-"));
assert.equal(reads[0]!.content, source.slice("__noTruncate__".length));
assert.match(reads[1]!.content, /^Fresh Studio read is unchanged from tool result read-1\./, "The same source is not sent to the model twice.");
assert(reads[1]!.content.length < 400);
assert(budgets.every((event) => event.type === "context_budget" && event.cacheTtlMs === 300_000), "The meter is told how long the provider keeps the prompt.");

// The summary call is the largest request of a chat. It keeps the tools and
// settings of the request before it, so that request's cached history is reused.
assert.equal(summaryRequests.find((item) => item.tools.length)?.tools.length, 1, "The summary request keeps the tool schemas of the run.");
let reached = 0;
const reaching: ProviderAdapter = {...adapter, async *stream(value, stop) {
  if (value.tools.length) {reached++; yield {type: "tool_call_delta", index: 0, id: "stray", name: "fixture_read", arguments: "{}"}; yield {type: "finish", reason: "tool_calls"};}
  else yield* adapter.stream(value, stop);
}};
const retried = await compactContext({messages: history, adapter: reaching, request: largeSchemas, signal, target: 20_000, allowance: 50_000, measure: schemaMeasure, archive});
assert.equal(retried.strategy, "summary", "A model that reaches for a tool is asked again without tools."); assert.equal(reached, 1); assert.equal(retried.calls, 2);

// Only the newest plan is pinned; a one-line repeated read gets its text back.
const olderPlan: Message = {role: "user", internalContext: "task_state", content: "Superseded plan: " + "old step. ".repeat(40)};
const pointer: Message[] = [{role: "assistant", content: "", tool_calls: [{id: "again", type: "function", function: {name: "read_script", arguments: "{}"}}]},
  {role: "tool", tool_call_id: "again", tool_outcome: {ok: true}, content: "Fresh Studio read is unchanged from tool result read-3. It is current: use it instead of reading again."}];
const pinning = await compactContext({messages: [history[0]!, original, olderPlan, ...rounds(40), state, latest, ...pointer], adapter, request, signal,
  target: 6000, allowance: 12_000, measure, archive});
assert.equal(pinning.strategy, "summary");
assert(pinning.messages.includes(state) && !pinning.messages.includes(olderPlan), "A superseded plan is not carried through compaction.");
assert.equal(pinning.messages.at(-1)!.content, history.find((item) => item.tool_call_id === "read-3")!.content,
  "A repeated read must not outlive the result it points at.");
// /compact: the user asks for a summary between runs, while nothing is over a limit.
{
  const emitted: AgentEvent[] = [];
  const manual = new Agent({adapter, model: model.id, modelInfo: model, tools: [], verbose: false, onEvent: (event) => emitted.push(event)});
  const before = structuredClone(history);
  const asked = summaryRequests.length;
  const result = await manual.compactNow(history, {runId: "compact-run", instructions: "the endpoint validation work", archiveContext: archive, readArchivedContext: read});
  assert.equal(result.outcome, "completed");
  assert(result.after < result.before && result.messages !== history);
  assert.deepEqual(history, before, "The history passed in is never rewritten in place: the caller decides whether to keep the result.");
  assert(result.messages.includes(original) && result.messages.includes(latest) && result.messages.includes(state), "The first request, the newest one and the current plan stay word for word.");
  assert(result.messages.some((item) => item.internalContext === "summary" && item.content.startsWith("CONTEXT CHECKPOINT")));
  assert.equal(summaryRequests.length, asked + 1);
  assert(summaryRequests.at(-1)!.messages.at(-1)!.content.endsWith("the endpoint validation work"), "The user's focus reaches the summary request.");
  assert.deepEqual(emitted.map((event) => event.type === "context_compaction" ? `${event.type}:${event.phase}` : event.type),
    ["run_start", "context_compaction:start", "context_compaction:end", "context_budget", "run_end"]);
  assert(emitted.every((event) => event.runId === "compact-run"));
  const ended = emitted[2]!, budget = emitted[3]!, last = emitted[4]!;
  assert(ended.type === "context_compaction" && ended.outcome === "completed" && ended.strategy === "summary" && ended.usage?.totalTokens === 500);
  assert(budget.type === "context_budget" && budget.compacted && budget.inputTokens === result.after, "The context meter is told the new size.");
  assert(last.type === "run_end" && last.completed);

  // Too little to be worth a request: nothing is asked of the provider and the same array comes back.
  const tiny: Message[] = [history[0]!, original, {role: "assistant", content: "Understood."}];
  const untouched = await manual.compactNow(tiny, {runId: "compact-tiny"});
  assert.equal(untouched.outcome, "unchanged");
  assert.equal(untouched.messages, tiny);
  assert.equal(summaryRequests.length, asked + 1);

  // A summary that cannot be made fails: unlike automatic compaction it never shortens the history another way.
  const refusing: ProviderAdapter = {...adapter, async *stream() {throw new ProviderError({provider: "openai", status: 503, message: "summary unavailable", retryable: true});}};
  emitted.length = 0;
  const failed = await new Agent({adapter: refusing, model: model.id, modelInfo: model, tools: [], verbose: false, onEvent: (event) => emitted.push(event)})
    .compactNow(history, {runId: "compact-failed", archiveContext: archive});
  assert.equal(failed.outcome, "failed");
  assert.equal(failed.messages, history);
  assert.match(failed.error ?? "", /context was left as it was/);
  assert(emitted.some((event) => event.type === "run_failure") && emitted.at(-1)!.type === "run_end" && !(emitted.at(-1) as Extract<AgentEvent, {type: "run_end"}>).completed);

  // Stop cancels it, and a new run can start on the same agent afterwards.
  const stopping = new AbortController();
  const waiting: ProviderAdapter = {...adapter, async *stream(_value, streamSignal) {
    stopping.abort("Stopped by user.");
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (streamSignal?.aborted) throw streamSignal.reason;
    yield {type: "finish", reason: "stop"};
  }};
  const stoppable = new Agent({adapter: waiting, model: model.id, modelInfo: model, tools: [], verbose: false});
  const cancelled = await stoppable.compactNow(history, {runId: "compact-stopped", signal: stopping.signal});
  assert.equal(cancelled.outcome, "cancelled");
  assert.equal(cancelled.messages, history);
  assert.equal((await stoppable.compactNow(tiny, {runId: "compact-again"})).outcome, "unchanged", "The agent is free again after a cancelled compaction.");
}

console.log("Manual compaction (/compact) keeps the pinned messages, reports its size, and leaves the history whole when it fails or is stopped.");
console.log("Long-session retention, repeated semantic/native compaction, archive restoration, cancellation, mutation recovery, shared calibration, cache-stable requests and repeated reads passed.");
