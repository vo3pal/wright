/** All accounts, credentials, catalogs and provider replies are offline fixtures. */
import assert from "node:assert/strict";
import {ChatGptOAuthAdapter} from "./chatgpt.js";
import {OpenAiAdapter} from "./openai.js";
import {providerModel} from "./catalog.js";
import {advertisedLimits, configuredModelMetadata, openAiModelMetadata} from "./modelMetadata.js";
import {publishedModelFallback} from "./modelCatalogSnapshot.js";
import {catalogScope, restoreScopedCatalog} from "../host/catalogScope.js";
import {modelRequestBudget} from "../host/modelBudget.js";
import {nativeCompactionResult} from "./nativeCompaction.js";
import type {ProviderRequest} from "./types.js";

const originalFetch = globalThis.fetch, signal = new AbortController().signal;
const config = {apiKey: "offline-fixture", baseUrl: "https://fixture.invalid/v1", displayName: "Fixture"};
const session = {accessToken: "offline-fixture", accountId: "fixture-a", lastRefresh: new Date().toISOString()};
const directSession = {...session, flow: "direct", clientId: "fixture-client", subject: "fixture-a"};
const seen: Array<{url: string; body: Record<string, any>}> = [];
let handler: (url: string, body: Record<string, any>) => Response;
globalThis.fetch = (async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
  seen.push({url, body}); return handler(url, body);
}) as typeof fetch;
const legacy = new ChatGptOAuthAdapter({...config, apiKey: JSON.stringify(session)});
const direct = new ChatGptOAuthAdapter({...config, apiKey: JSON.stringify(directSession)});
const row = {slug: "future-coder", display_name: "Future Coder", visibility: "list", context_window: 272_000,
  max_context_window: 872_000, effective_context_window_percent: 95,
  supported_reasoning_levels: [{reasoning_effort: "low"}, {reasoning_effort: "high"}], default_reasoning_level: "high"};
try {
  handler = (url) => Response.json(url.includes("registry.npmjs.org") ? {version: "0.999.0"} : {models: [row, {...row, slug: "hidden-model", visibility: "hide"}]});
  for (const adapter of [legacy, direct]) {
    const list = await adapter.listModels(signal);
    assert.equal(list.length, 1); assert.equal(list[0]!.id, "future-coder");
    assert.equal(list[0]!.maxContextLength, 872_000); assert.deepEqual(list[0]!.reasoningEfforts, ["low", "high"]);
    const count = seen.length;
    assert.deepEqual(await adapter.getModel(list[0]!, signal), list[0]); assert.equal(seen.length, count);
  }
  assert(seen.some((entry) => entry.url.endsWith("/models?client_version=0.999.0")), "Future catalog version is negotiated dynamically.");
  handler = () => Response.json({models: []});
  await assert.rejects(legacy.listModels(signal), /no available text models/);
  handler = () => Response.json({data: [{id: "future-coder", context_window: 100_000}]});
  assert.equal((await legacy.listModels(signal))[0]!.contextLength, 100_000);
  handler = (url) => {assert(url.includes("openai/codex/")); return Response.json({models: [row]});};
  const published = await legacy.getModel(providerModel("chatgpt", "Fixture", "future-coder"), signal);
  assert.equal(published.maxContextLength, 872_000); assert.equal(published.metadata?.scope, "route"); assert.equal(published.metadata?.status, "stale");
  handler = () => new Response("", {status: 404});
  const route = await legacy.getModel(providerModel("chatgpt", "Fixture", "gpt-6-luna"), signal);
  const api = await openAiModelMetadata(providerModel("openai", "Fixture", "gpt-6-luna"), signal);
  assert.equal(route.contextLength, 272_000); assert.equal(route.maxContextLength, 872_000);
  assert.equal(api.maxInputTokens, 922_000); assert.equal(api.metadata?.scope, "model");
  assert.equal(modelRequestBudget(undefined, 16_000, route).maxInputTokens, 810_400);
  assert.equal(modelRequestBudget(undefined, 16_000, api).maxInputTokens, 920_000);
  const unknown = await openAiModelMetadata(providerModel("openai", "Fixture", "unpublished-next-model"), signal);
  assert.equal(unknown.contextLength, null); assert.equal(unknown.metadata?.status, "unknown"); assert(unknown.metadata?.diagnostic);
  assert.equal(publishedModelFallback(unknown).maxContextLength, undefined);
  handler = () => new Response('`future-coder`\n2,000,000 context window\nMaximum input tokens: 1,900,000\n128,000 max output tokens');
  const future = await direct.getModel(providerModel("chatgpt", "Fixture", "future-coder"), signal);
  assert.equal(future.contextLength, 2_000_000); assert.equal(future.metadata?.status, "verified");
  const constrained = advertisedLimits({context_window: 1_000_000, max_context_window: 2_000_000,
    max_output_tokens: 128_000, top_provider: {context_length: 200_000, max_completion_tokens: 8192}}, "gateway");
  assert.equal(constrained.maxContextLength, 200_000); assert.equal(constrained.maxOutputTokens, 8192);
  const override = configuredModelMetadata("chatgpt", route, '{"chatgpt:gpt-6-luna":{"context_window":100000,"auto_compact_token_limit":50000}}');
  assert.equal(modelRequestBudget(undefined, 16_000, override).contextLength, 100_000);
  assert.equal(modelRequestBudget(undefined, 16_000, override).compactAtTokens, 50_000);
  const scope = catalogScope("chatgpt", config.baseUrl, JSON.stringify(session));
  assert.equal(scope, catalogScope("chatgpt", config.baseUrl + "/", JSON.stringify({...session, accessToken: "renewed-fixture"})));
  assert.notEqual(scope, catalogScope("chatgpt", config.baseUrl, JSON.stringify({...session, accountId: "fixture-b"})));
  assert.notEqual(scope, catalogScope("chatgpt", "https://other.invalid/v1", JSON.stringify(session)));
  assert.notEqual(scope, catalogScope("chatgpt", config.baseUrl, JSON.stringify(directSession)));
  assert.notEqual(scope, catalogScope("chatgpt", config.baseUrl, JSON.stringify({...session, isFedRamp: true})));
  assert.notEqual(catalogScope("chatgpt", config.baseUrl, JSON.stringify(directSession)), catalogScope("chatgpt", config.baseUrl, JSON.stringify({...directSession, clientId: "different-client"})));
  const cache = {models: [{...route, serviceTiers: ["default", "priority"] as NonNullable<typeof route.serviceTiers>}], fetchedAt: 1, scope};
  const restored = restoreScopedCatalog(cache, scope, undefined, 16_000)!;
  assert.equal(restored.models[0]!.serviceTiers, undefined, "A saved catalog cannot grant Fast before account discovery.");
  assert.equal(restored.models[0]!.requestBudget?.maxInputTokens, 810_400); assert(restored.models[0]!.requestBudget?.source.includes("stale"));
  assert.equal(restoreScopedCatalog(cache, "different-scope", undefined, 16_000), null);
  assert.equal(restoreScopedCatalog({...cache, scope: undefined}, scope, undefined, 16_000), null);
  const req: ProviderRequest = {model: "future-coder", messages: [{role: "system", content: "Rules"}, {role: "user", content: "Task"}],
    tools: [{name: "read", description: "Read", parameters: {type: "object", properties: {}}}], timeoutMs: 1000, configureReasoningEffort: false, sessionId: "fixture"};
  handler = () => Response.json({input_tokens: 1234});
  assert.equal(await direct.countInputTokens(req, signal), 1234);
  assert.equal(seen.at(-1)!.body.instructions, "Rules"); assert.equal(seen.at(-1)!.body.tools[0].type, "namespace");
  const before = seen.length;
  assert.equal(await legacy.countInputTokens(req, signal), undefined); assert.equal(await legacy.compact(req, signal), undefined); assert.equal(seen.length, before);
  const canonical = [{type: "message", role: "user", content: "Kept"}, {type: "compaction", encrypted_content: "fixture-encrypted-checkpoint"}];
  handler = () => Response.json({output: canonical, usage: {input_tokens: 20, output_tokens: 10, total_tokens: 30}});
  for (const adapter of [direct, new OpenAiAdapter(config)]) {
    const compacted = await adapter.compact(req, signal);
    assert.deepEqual(compacted?.items, canonical); assert.equal(compacted?.usage?.totalTokens, 30);
    assert.equal(seen.at(-1)!.body.stream, undefined); assert.equal(seen.at(-1)!.body.tools, undefined); assert.equal(seen.at(-1)!.body.instructions, "Rules");
    const wire = adapter.requestInput({...req, messages: [...req.messages, {role: "assistant", content: "Checkpoint archive pointer",
      provider_items: {provider: adapter.id, model: req.model, items: canonical}}]}) as {input: unknown[]};
    assert.deepEqual(wire.input.slice(-canonical.length), canonical);
  }
  assert.throws(() => nativeCompactionResult({output: [{type: "message", content: "no checkpoint"}]}), /canonical checkpoint/);
  const unsupported = new OpenAiAdapter(config);
  handler = () => Response.json({error: {message: "Unsupported"}}, {status: 404});
  const start = seen.length;
  assert.equal(await unsupported.compact(req, signal), undefined); assert.equal(await unsupported.compact(req, signal), undefined);
  assert.equal(seen.length, start + 1);
  const fakeFetch = globalThis.fetch;
  const stop = new AbortController();
  globalThis.fetch = (async (_input, init) => {
    assert(init?.signal, "Hidden OAuth metadata fetch inherits the request's signal.");
    init.signal.throwIfAborted();
    const pending = new Promise<Response>((_done, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), {once: true}));
    queueMicrotask(() => stop.abort(new Error("Fixture stopped")));
    return pending;
  }) as typeof fetch;
  try {
    const cancellable = new ChatGptOAuthAdapter({...config, apiKey: JSON.stringify(session)});
    await assert.rejects(async () => {for await (const _event of cancellable.stream(req, stop.signal)) {}}, /Fixture stopped/);
  } finally {globalThis.fetch = fakeFetch;}
} finally {globalThis.fetch = originalFetch;}
console.log("Direct/legacy catalogs, future models, route budgets, scoped offline cache and native request shapes passed.");
