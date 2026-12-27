/** Offline regression tests: no authenticated provider or Studio access. */
import assert from "node:assert/strict";
import {mkdtemp, readFile, readdir, appendFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {ThreadStorage} from "./threadStorage.js";
import {modelRequestBudget} from "./modelBudget.js";
import {advertisedLimits, advertisedReasoning, configuredModelMetadata, openAiModelMetadata, zaiModelMetadata} from "../providers/modelMetadata.js";
import {providerModel} from "../providers/catalog.js";
import {AnthropicAdapter} from "../providers/anthropic.js";
import {OpenAiAdapter} from "../providers/openai.js";
import {GeminiAdapter} from "../providers/gemini.js";
import {estimateInput} from "../agent/inputBudget.js";
import {Agent} from "../agent/agent.js";
import {createTaskMemoryTool} from "../agent/taskMemory.js";
import {condenseHistory, fitContextBudget, repairInterruptedToolHistory} from "../agent/memory.js";
import {observeScriptRead, hasCompleteScriptRead} from "../tools/roblox/scriptObservations.js";
import type {StudioBridge} from "../bridge/studioBridge.js";
import {ProviderError} from "../providers/types.js";
import type {Message, Tool} from "../agent/types.js";
import type {ProviderAdapter, ProviderRequest, ProviderStreamEvent} from "../providers/types.js";

const signal = new AbortController().signal;
const model = providerModel("openai", "Offline", "future-model");
assert.equal(modelRequestBudget(undefined, 16_000, {...model, contextLength: 1_000_000}).maxInputTokens, 982_000);
assert.equal(modelRequestBudget(undefined, 16_000, {...model, contextLength: 1_000_000}).compactAtTokens, 800_000);
assert.equal(modelRequestBudget(undefined, 16_000, {...model, contextLength: 1_000_000}).targetTokens, 640_000);
assert.equal(modelRequestBudget(100_000, 16_000, {...model, contextLength: 1_000_000}).compactAtTokens, 80_000);
assert.equal(modelRequestBudget(undefined, 16_000, {...model, contextLength: 1_000_000, autoCompactTokenLimit: 500_000}).compactAtTokens, 500_000);
assert.equal(modelRequestBudget(undefined, 16_000, {...model, contextLength: null, maxInputTokens: 1_000_000, maxOutputTokens: 65_536}).maxInputTokens, 998_000);
assert.equal(modelRequestBudget(undefined, 16_000, model).maxInputTokens, 46_720);
assert.equal(advertisedLimits({context_length: 1_000_000, top_provider: {context_length: 200_000, max_completion_tokens: 8192}}, "fixture").contextLength, 200_000);
assert.equal(advertisedLimits({max_output_tokens: 128000, top_provider: {max_completion_tokens: 8192}}, "fixture").maxOutputTokens, 8192);
assert.equal(advertisedLimits({context_length: "1000000", max_tokens: -1}, "fixture").metadata?.status, "unknown");
assert.deepEqual(advertisedReasoning({effort: {supported_levels: ["low", "high", "max"], default_level: "high"}})?.supported_efforts, ["low", "high", "max"]);
assert.equal(configuredModelMetadata("kimi", model, '{"openai:future-model":{"context_length":2000000}}').contextLength, null);
assert.equal(configuredModelMetadata("openai", model, '{"openai:future-model":{"context_length":2000000}}').contextLength, 2_000_000);

const originalFetch = globalThis.fetch;
const seenUrls: string[] = [];
globalThis.fetch = async (input) => {
  const url = String(input); seenUrls.push(url);
  if (url.endsWith("future-model.md")) return new Response('`future-model`\n1,050,000 context window\nMaximum input tokens: 922,000\n128,000 max output tokens\n`reasoning.effort` supports `none`, `low`, `medium` (default), `high`, `max`.');
  if (url.endsWith("wrong-page.md")) return new Response('`another-model`\n1,000,000 context window');
  if (url.endsWith("llms.txt")) return new Response('- [GLM-Future](https://docs.z.ai/guides/llm/glm-future.md)');
  if (url.endsWith("glm-future.md")) return new Response('"model": "glm-future"\n1M-token context window and a maximum output length of 128K tokens. Disabling reasoning is no longer supported.\n| `reasoning_effort` | `low`, `high`, `max` | `max` | levels |');
  if (url.includes("models/future-claude")) return Response.json({id: "future-claude", display_name: "Future Claude", max_input_tokens: 1_000_000, max_tokens: 128_000, capabilities: {effort: {supported: true, low: {supported: true}, high: {supported: true}, xhigh: {supported: true}}, thinking: {supported: true, types: {adaptive: {supported: true}, disabled: {supported: true}}}}});
  return new Response("", {status: 404});
};
try {
  const discovered = await openAiModelMetadata(model, signal);
  assert.equal(discovered.maxInputTokens, 922_000);
  assert.equal(discovered.defaultReasoningEffort, "medium");
  assert.equal(modelRequestBudget(undefined, 16_000, discovered).maxInputTokens, 920_000);
  const wrong = await openAiModelMetadata({...model, id: "wrong-page"}, signal);
  assert.equal(wrong.contextLength, null, "Never assign another model's documentation limits.");
  const glm = await zaiModelMetadata(providerModel("zai", "Offline", "glm-future"), signal);
  assert.equal(glm.contextLength, 1_000_000); assert.equal(glm.maxOutputTokens, 128_000);
  assert.equal(glm.reasoningMandatory, true); assert(!glm.reasoningEfforts.includes("none"));
  const claude = new AnthropicAdapter({apiKey: "offline-fixture", baseUrl: "https://fixture.invalid/v1", displayName: "Offline"});
  const info = await claude.getModel(providerModel("anthropic", "Offline", "future-claude"), signal);
  assert.equal(info.thinkingMode, "adaptive"); assert.equal(info.reasoningMandatory, false); assert(info.reasoningEfforts.includes("none"));
  const body = claude.requestInput({model: info.id, modelInfo: info, messages: [{role: "user", content: "Fixture"}], tools: [], sessionId: "offline", timeoutMs: 1000, reasoningEffort: "xhigh", configureReasoningEffort: true}) as any;
  assert.equal(body.thinking.type, "adaptive"); assert.equal(body.output_config.effort, "xhigh");
} finally {globalThis.fetch = originalFetch;}
assert(seenUrls.every((url) => url.startsWith("https://developers.openai.com/") || url.startsWith("https://docs.z.ai/") || url.startsWith("https://fixture.invalid/")));

const countedRequests: Array<{url: string; body: any}> = [];
globalThis.fetch = async (input, init) => {
  const url = String(input);
  countedRequests.push({url, body: JSON.parse(String(init?.body))});
  return Response.json(url.endsWith(":countTokens") ? {totalTokens: 123} : {input_tokens: 123});
};
try {
  const countRequest: ProviderRequest = {model: "future-model", messages: [{role: "system", content: "Instructions"}, {role: "user", content: "Request"}], tools: [{name: "read", description: "Read fixture", parameters: {type: "object", properties: {}}}], sessionId: "fixture", timeoutMs: 1000, configureReasoningEffort: false};
  const config = {apiKey: "offline-fixture", baseUrl: "https://fixture.invalid/v1", displayName: "Offline"};
  assert.equal(await new OpenAiAdapter(config).countInputTokens(countRequest, signal), 123);
  assert.equal(await new AnthropicAdapter(config).countInputTokens({...countRequest, reasoningEffort: "none"}, signal), 123);
  assert.equal(await new GeminiAdapter(config).countInputTokens({...countRequest, model: "models/future-model"}, signal), 123);
  assert.equal(countedRequests[0]!.body.instructions, "Instructions");
  assert.equal(countedRequests[0]!.body.tools[0].name, "read");
  assert.equal(countedRequests[1]!.body.system, "Instructions");
  assert.equal(countedRequests[1]!.body.tools[0].input_schema.type, "object");
  assert.equal(countedRequests[2]!.body.generateContentRequest.model, "models/future-model");
  assert.equal(countedRequests[2]!.body.generateContentRequest.systemInstruction.parts[0].text, "Instructions");
  assert(countedRequests[2]!.url.endsWith("/models/future-model:countTokens"));
} finally {globalThis.fetch = originalFetch;}

const native = {type: "reasoning", encrypted_content: "r".repeat(60_000)};
const offline: ProviderAdapter = {id: "openai", displayName: "Offline", listModels: async () => [], async *stream() {}};
const request: ProviderRequest = {model: "future-model", messages: [{role: "assistant", content: "duplicated", provider_items: {provider: "openai", model: "future-model", items: [native]}, reasoning_details: [{item: native}]}], tools: [], sessionId: "fixture", timeoutMs: 1000, configureReasoningEffort: false};
assert(estimateInput(offline, request) < 21_000, "Opaque native reasoning must be counted once.");
const interrupted = repairInterruptedToolHistory([{role: "assistant", content: "", tool_calls: [{id: "unknown-write", type: "function", function: {name: "write_script", arguments: "{}"}}]}]);
assert.equal(interrupted[1]?.tool_outcome?.indeterminate, true);
const checkpoint = {objective: "Keep all deliverables", constraints: ["Preserve external changes"], decisions: ["Use the existing package"], evidence: ["Test passed"], remaining: ["Verify integration"]};
const memory: Message[] = [{role: "system", content: "System"}, {role: "user", content: JSON.stringify(checkpoint), internalContext: "task_checkpoint"}, {role: "user", content: "The actual request"}, {role: "assistant", content: "", reasoning: "x".repeat(50_000)}];
assert(JSON.stringify(fitContextBudget(memory, 2000)).includes("Preserve external changes"));
const provenance = condenseHistory([
  {role: "user", content: "Earlier", runId: "old"},
  {role: "user", content: "Combined evidence", internalContext: "summary", sourceRunIds: ["deleted", "old"]},
  {role: "assistant", content: "Finished", runId: "old"},
  {role: "user", content: "Latest", runId: "new"},
], {maxDetailedTurns: 1});
assert(provenance.some((message) => message.internalContext === "summary" && message.sourceRunIds?.includes("deleted")), "Further compaction must preserve deletion provenance.");
assert.equal(createTaskMemoryTool().validate?.({...checkpoint, constraints: ["x".repeat(500)]}), "constraints must contain at most 16 strings of at most 300 characters.");
const coverageBridge = {} as StudioBridge;
const toolContext = {signal, sessionId: "session", runId: "run", turn: 1, toolCallId: "read", ordinal: 1};
observeScriptRead(coverageBridge, toolContext, "Main", {sourceRevision: "revision", totalLines: 8, startLine: 1, endLine: 4});
assert(!hasCompleteScriptRead(coverageBridge, toolContext, "Main", "revision"));
observeScriptRead(coverageBridge, toolContext, "Main", {sourceRevision: "revision", totalLines: 8, startLine: 5, endLine: 8});
assert(hasCompleteScriptRead(coverageBridge, toolContext, "Main", "revision"));
assert(!hasCompleteScriptRead(coverageBridge, {...toolContext, runId: "another-run"}, "Main", "revision"));
observeScriptRead(coverageBridge, toolContext, "Unicode", {sourceRevision: "unicode", totalLines: 1, startLine: 1, endLine: 1, source: "😀", partialLine: true, nextChar: 5});
assert(!hasCompleteScriptRead(coverageBridge, toolContext, "Unicode", "unicode"));
observeScriptRead(coverageBridge, toolContext, "Unicode", {sourceRevision: "unicode", totalLines: 1, startLine: 1, endLine: 1, source: "a", partialLine: true}, 5);
assert(hasCompleteScriptRead(coverageBridge, toolContext, "Unicode", "unicode"));

const dir = await mkdtemp(join(tmpdir(), "wright-harness-regression-"));
try {
  const storage = new ThreadStorage(dir);
  const big = "source with unicode 😀\n".repeat(10_000);
  const initial: Message[] = [{role: "user", content: "Start"}];
  await storage.writeThread("chat-a", {messages: initial, events: [{source: big, after: big, literal: {$wrightBlob: "user-data"}}], historyProviderId: "old-provider"});
  const first = [...initial, {role: "assistant" as const, content: big}];
  await storage.checkpoint("chat-a", first, "new-provider");
  const final = [...first, {role: "user" as const, content: "Continue"}];
  await storage.checkpoint("chat-a", final, "new-provider");
  const recovered = new ThreadStorage(dir).readThread<any>("chat-a");
  assert.deepEqual(recovered.messages, final); assert.equal(recovered.historyProviderId, "new-provider");
  assert.equal(recovered.events[0].source, big); assert.deepEqual(recovered.events[0].literal, {$wrightBlob: "user-data"});
  assert.equal((await readdir(join(dir, "blobs"))).length, 1, "Large repeated source must be deduplicated.");
  const threadFile = (await readdir(join(dir, "threads"))).find((name) => name.endsWith(".json"))!;
  assert((await readFile(join(dir, "threads", threadFile), "utf8")).length < 2000);
  const ref = storage.archive("chat-a", final); await storage.flushContexts();
  assert((await readFile(join(dir, "context", ref + ".json"), "utf8")).length < 2000, "Archives share source blobs with journals and transcript snapshots.");
  assert.equal((await readdir(join(dir, "blobs"))).length, 1);
  assert.equal(JSON.parse(await storage.readContext("chat-a", ref))[1].content, big);
  await assert.rejects(() => storage.readContext("chat-b", ref), /different chat/);
  const journal = join(dir, "threads", createHash("sha256").update("chat-a").digest("hex") + ".journal.jsonl");
  await appendFile(journal, '{"interrupted":');
  assert.deepEqual(new ThreadStorage(dir).readThread<any>("chat-a").messages, final, "Recover a torn final append without losing confirmed outcomes.");
  await appendFile(journal, "\n");
  assert.throws(() => new ThreadStorage(dir).readThread("chat-a"), /Corrupt checkpoint journal/);
  await storage.writeThread("chat-a", {messages: final, events: []});
  const changed = final.slice(0, 2);
  await storage.checkpoint("chat-a", changed);
  assert.deepEqual(new ThreadStorage(dir).readThread<any>("chat-a").messages, changed, "Snapshot replacement and later deltas must replay in order.");
} finally {await rm(dir, {recursive: true, force: true});}

let round = 0, active = 0, peak = 0;
const read: Tool = {name: "inspect", readOnly: true, description: "Fixture", parameters: [{name: "index", type: "integer", required: true, description: "Fixture index"}], execute: async (params) => {active++; peak = Math.max(peak, active); await new Promise((resolve) => setTimeout(resolve, 15)); active--; return {ok: true, display: "Observed " + params.index};}};
const batch: ProviderAdapter = {id: "compatible", displayName: "Offline", listModels: async () => [], async *stream(): AsyncGenerator<ProviderStreamEvent> {
  if (++round === 1) {
    for (let index = 0; index < 6; index++) yield {type: "tool_call_delta", index, id: "read-" + index, name: "inspect", arguments: JSON.stringify({index})};
    yield {type: "finish", reason: "tool_calls"};
  } else {yield {type: "text_delta", text: "Completed fixture."}; yield {type: "finish", reason: "stop"};}
}};
const parallel = await new Agent({adapter: batch, model: "fixture", tools: [read], verbose: false}).run("Read fixtures");
assert(parallel.completed && peak > 1 && peak <= 4);
assert.deepEqual(parallel.messages.filter((message) => message.role === "tool").map((message) => message.tool_call_id), Array.from({length: 6}, (_, index) => "read-" + index));

round = 0;
const continuing: ProviderAdapter = {...batch, async *stream(): AsyncGenerator<ProviderStreamEvent> {
  if (++round < 3) {yield {type: "tool_call_delta", index: 0, id: "step-" + round, name: "inspect", arguments: JSON.stringify({index: round})}; yield {type: "finish", reason: "tool_calls"};}
  else {yield {type: "text_delta", text: "Finished beyond the first window."}; yield {type: "finish", reason: "stop"};}
}};
let saved = 0;
const continued = await new Agent({adapter: continuing, model: "fixture", tools: [read], verbose: false, maxIterations: 2, maxContinuationWindows: 1}).run("Finish", {checkpoint: async () => {saved++;}});
assert(continued.completed && continued.iterations === 3 && saved >= 5);
const abortExtended = new AbortController();
round = 0;
const stoppedExtended = await new Agent({adapter: {...continuing, async *stream() {
  if (++round === 3) {abortExtended.abort("Fixture stopped in the extended window."); throw Object.assign(new Error("Stopped"), {name: "AbortError"});}
  yield {type: "tool_call_delta" as const, index: 0, id: "extended-" + round, name: "inspect", arguments: JSON.stringify({index: round})};
  yield {type: "finish" as const, reason: "tool_calls"};
}}, model: "fixture", tools: [read], verbose: false, maxIterations: 2, maxContinuationWindows: 1}).run("Finish", {signal: abortExtended.signal});
assert.equal(stoppedExtended.iterations, 3, "Stop reports the actual extended round, not the first-window cap.");
assert.equal(stoppedExtended.terminationReason, "stopped");
round = 0;
const failedReads = await new Agent({adapter: {...continuing, async *stream() {
  round++;
  for (let index = 0; index < 2; index++) yield {type: "tool_call_delta" as const, index, id: `failure-${round}-${index}`, name: "inspect", arguments: JSON.stringify({index})};
  yield {type: "finish" as const, reason: "tool_calls"};
}}, model: "fixture", verbose: false, tools: [{...read, execute: () => ({ok: false, error: "Unchanged failure"})}]}).run("Inspect fixtures");
// Identical failures get a corrective note at three and end the run at five.
assert.equal(failedReads.iterations, 5);
assert.equal(failedReads.messages.filter((message) => message.role === "tool").length, 10, "Failed parallel reads keep every outcome before stopping the loop.");
let mutations = 0;
const unsafe = new Agent({adapter: {...continuing, async *stream() {yield {type: "tool_call_delta", index: 0, id: "mutation", name: "mutate", arguments: "{}"}; yield {type: "finish", reason: "tool_calls"};}}, model: "fixture", verbose: false, tools: [{name: "mutate", description: "Fixture", parameters: [], execute: () => {mutations++; return {ok: true, display: "Changed"};}}]});
const notSaved = await unsafe.run("Fixture", {checkpoint: async () => {throw new Error("Disk unavailable");}});
assert(!notSaved.completed && mutations === 0, "No mutation may start when the pre-operation checkpoint cannot be saved.");
round = 0; mutations = 0;
const overflow: ProviderAdapter = {...batch, async *stream(): AsyncGenerator<ProviderStreamEvent> {
  if (++round === 1) {yield {type: "tool_call_delta", index: 0, id: "once", name: "mutate", arguments: "{}"}; yield {type: "finish", reason: "tool_calls"};}
  else if (round === 2) throw new ProviderError({provider: "compatible", code: "context_length_exceeded", message: "This model's maximum context length is 16000 tokens.", retryable: false});
  else {yield {type: "text_delta", text: "Finished after compaction."}; yield {type: "finish", reason: "stop"};}
}};
const overflowResult = await new Agent({adapter: overflow, model: "fixture", verbose: false, maxTokens: 1024, memory: {maxInputTokens: 30000}, tools: [{name: "mutate", description: "Fixture", parameters: [], execute: () => {mutations++; return {ok: true, display: "__noTruncate__" + "x".repeat(60000)};}}]}).run("Finish the work.");
assert(overflowResult.completed && mutations === 1 && round === 3, "Provider overflow recovery retries only the model request; confirmed mutations must not replay.");
console.log("Dynamic limits, exact metadata, native counting, semantic memory, crash recovery, deduplicated storage, parallel reads and continuation regressions passed.");
