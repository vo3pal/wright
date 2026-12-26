/** Public documentation and provider responses are offline fixtures; no accounts. */
import assert from "node:assert/strict";
import {OpenAiAdapter} from "./openai.js";
import {ChatGptOAuthAdapter} from "./chatgpt.js";
import {AnthropicAdapter} from "./anthropic.js";
import {GenericCompatibleAdapter, OpenRouterAdapter} from "./compatible.js";
import {providerModel} from "./catalog.js";
import {advertisedLimits, advertisedModelDetails, enrichModelCatalog} from "./modelMetadata.js";
import {modelRequestBudget} from "../host/modelBudget.js";

const originalFetch = globalThis.fetch, signal = new AbortController().signal;
const seen: Array<{url: string; headers: Headers}> = [];
let handler: (url: string) => Response;
globalThis.fetch = (async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  seen.push({url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))});
  return handler(url);
}) as typeof fetch;
const config = {apiKey: "fixture-key", baseUrl: "https://fixture.invalid/v1", displayName: "Fixture"};
const page = (id: string) => new Response(`Model ID: \`${id}\`
- Input modalities: text, image
- Output modalities: text
- 1,050,000 context window
- Maximum input tokens: 922,000
- 128,000 max output tokens
\`reasoning.effort\` supports \`low\`, \`medium\` (default), \`high\`, \`xhigh\`, and
\`max\`. The \`none\` and \`minimal\` reasoning efforts are not supported.
| Input | $2 | 1M tokens |
| Cached input | $0.1 | 1M tokens |
| Output | $10 | 1M tokens |`);
try {
  const api = new OpenAiAdapter(config);
  const rows: Record<string, unknown>[] = [{id: "catalog-coder-a"}, {id: "catalog-coder-b", service_tiers: []}];
  let pricing = `### Fast pricing data
| Model | Input |
| --- | --- |
| catalog-coder-a (<272K context length) | $1 |
| catalog-coder-b | $3 |
| future-coder | $4 |
### Batch pricing data
| Model | Input |
| future-batch | $1 |
#### Flex
| Model | Input |
| future-coder | $1 |
### Ultrafast pricing data
| Model | Input |
| future-coder | $10 |
| future-batch | - |`;
  handler = (url) => url.endsWith("/models") ? Response.json({data: rows})
    : url.endsWith("/pricing.md") ? new Response(pricing, {status: pricing ? 200 : 503})
    : page(url.split("/").at(-1)!.replace(/\.md$/, ""));
  const apiModels = await api.listModels(signal);
  assert.equal(apiModels.length, 2);
  assert.deepEqual(apiModels[0]!.serviceTiers, ["auto", "default", "priority"]);
  assert.equal(apiModels[1]!.serviceTiers, undefined, "An explicit account restriction beats published prices.");
  for (const model of apiModels) {
    assert.equal(model.contextLength, 1_050_000, "Every catalog model is enriched, not only the selection.");
    assert.equal(model.maxInputTokens, 922_000); assert.equal(model.maxOutputTokens, 128_000);
    assert.deepEqual(model.inputModalities, ["text", "image"]);
    assert.deepEqual(model.reasoningEfforts, ["low", "medium", "high", "xhigh", "max"]);
    assert.deepEqual(model.pricing, {promptPer1M: 2, cachedPromptPer1M: .1, completionPer1M: 10});
  }
  rows.push({id: "future-coder"}, {id: "future-batch"}, {id: "future-private", service_tiers: [{id: "fast"}]});
  const released = await api.listModels(signal);
  assert.equal(seen.filter((entry) => entry.url.endsWith("/catalog-coder-a.md")).length, 1, "Refresh reuses public model pages without caching account availability.");
  assert.deepEqual(released[2]!.serviceTiers, ["auto", "default", "flex", "priority", "ultrafast"]);
  assert.equal(released[3]!.serviceTiers, undefined, "Batch pricing and unpriced cells never grant a speed.");
  assert.equal(seen.filter((entry) => entry.url.endsWith("/pricing.md")).length, 2, "One price lookup per catalog, not per model.");
  pricing = "";
  const offline = await api.listModels(signal);
  assert.equal(offline.length, rows.length, "Missing documentation never hides a new model.");
  assert.equal(offline[2]!.serviceTiers, undefined);
  assert.deepEqual(offline[4]!.serviceTiers, ["auto", "default", "priority"]);
  rows.length = 0;
  assert.deepEqual(await api.listModels(signal), [], "An empty account catalog does not manufacture older models.");
  assert(seen.filter((entry) => entry.url.startsWith("https://developers.openai.com/")).every((entry) => !entry.headers.has("Authorization")), "Provider credentials never reach public documentation.");

  const session = {accessToken: "fixture-token", accountId: "fixture", lastRefresh: new Date().toISOString()};
  handler = (url) => url.includes("registry.npmjs.org") ? Response.json({version: "0.999.0"})
    : url.startsWith("https://developers.openai.com/") ? (url.endsWith("/route-published.md") ? page("route-published") : new Response("", {status: 404}))
    : url.includes("openai/codex/") ? Response.json({models: [
    {slug: "route-published", context_window: 272_000, max_context_window: 872_000, input_modalities: ["text", "image"]},
  ]}) : Response.json({models: [
    {slug: "route-account", visibility: "list", context_window: 500_000, max_context_window: 700_000, input_modalities: ["text", "image"]},
    {slug: "route-published", visibility: "list"},
  ]});
  const subscriptionModels = await new ChatGptOAuthAdapter({...config, apiKey: JSON.stringify(session)}).listModels(signal);
  assert.equal(subscriptionModels[0]!.maxContextLength, 700_000, "Account restrictions override published specifications.");
  assert.equal(subscriptionModels[1]!.maxContextLength, 872_000);
  assert.equal(subscriptionModels[1]!.metadata?.status, "stale");
  assert.deepEqual(subscriptionModels[1]!.inputModalities, ["text", "image"]);
  assert.deepEqual(subscriptionModels[1]!.listPricing, {promptPer1M: 2, cachedPromptPer1M: .1, completionPer1M: 10}, "A plan's models carry the published API rates for comparison.");
  assert.equal(subscriptionModels[1]!.pricing.promptPer1M, null, "Published rates stay apart from what the plan charges.");
  assert.equal(subscriptionModels[0]!.listPricing, undefined, "A model without a documentation page has no list price.");
  assert.equal(subscriptionModels[1]!.maxContextLength, 872_000, "List prices add nothing but the rates.");
  const direct = new ChatGptOAuthAdapter({...config, apiKey: JSON.stringify({...session, flow: "direct", clientId: "fixture-client", subject: "fixture"})});
  handler = (url) => url.endsWith("/models") ? Response.json({data: [{id: "subscription-coder"}]}) : page("subscription-coder");
  const directModel = (await direct.listModels(signal))[0]!;
  assert.equal(directModel.contextLength, 1_050_000); assert.equal(directModel.pricing.promptPer1M, null, "API prices must not masquerade as subscription charges.");
  assert.equal(directModel.listPricing?.completionPer1M, 10);

  const claude = {id: "claude-fixture", display_name: "Claude Fixture", max_input_tokens: 1_000_000, max_tokens: 128_000,
    capabilities: {image_input: {supported: true}, pdf_input: {supported: true}, effort: {supported: true, high: {supported: true}, max: {supported: true}},
      thinking: {supported: true, types: {adaptive: {supported: true}, disabled: {supported: false}}}}};
  handler = () => Response.json({data: [claude], has_more: false});
  const anthropicModel = (await new AnthropicAdapter(config).listModels(signal))[0]!;
  assert.equal(anthropicModel.contextLength, 1_000_000); assert.equal(anthropicModel.maxOutputTokens, 128_000);
  assert.deepEqual(anthropicModel.inputModalities, ["text", "image", "file"]);
  assert.equal(anthropicModel.reasoningMandatory, true); assert(!anthropicModel.reasoningEfforts.includes("none"));
  assert.equal(modelRequestBudget(undefined, 16_000, anthropicModel).compactAtTokens, 800_000);

  handler = () => Response.json({data: [{id: "author/coder", context_length: 1_000_000,
    top_provider: {context_length: 200_000, max_completion_tokens: 8192},
    architecture: {input_modalities: ["text", "image"], output_modalities: ["text"]}, supported_parameters: ["tools"],
    pricing: {prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000001"}}]});
  const routedModel = (await new OpenRouterAdapter(config).listModels(signal))[0]!;
  assert.equal(routedModel.contextLength, 200_000); assert.equal(routedModel.maxOutputTokens, 8192);
  assert.equal(routedModel.pricing.promptPer1M, 2);
  assert.equal(advertisedLimits({max_model_len: 65_536}, "vLLM").contextLength, 65_536);
  assert.equal(advertisedLimits({max_context_length: 131_072}, "LM Studio").maxContextLength, 131_072);
  assert.equal(advertisedLimits({max_context_length: 131_072, loaded_context_length: 8192}, "LM Studio").maxContextLength, 8192, "Loaded context caps the model's larger capability.");
  assert.equal(advertisedLimits({model_info: {max_input_tokens: 262_144, max_output_tokens: 8192}}, "LiteLLM").maxInputTokens, 262_144);
  assert.equal(advertisedModelDetails({model_info: {input_cost_per_token: .000002}}).pricing.promptPer1M, 2);
  assert.equal(advertisedModelDetails({pricing: {prompt: "", completion: "-1"}}).pricing.promptPer1M, null);

  const gateway = new GenericCompatibleAdapter(config);
  const privateModel = providerModel("compatible", "Fixture", "private-coder");
  handler = () => Response.json({id: "private-coder", max_model_len: 32_768});
  assert.equal((await gateway.getModel(privateModel, signal)).contextLength, 32_768);
  handler = () => Response.json({id: "wrong-model", context_length: 1_000_000});
  assert.equal((await gateway.getModel(privateModel, signal)).contextLength, null, "A different model's metadata must never leak into an alias.");
  handler = () => new Response("", {status: 404});
  const before = seen.length;
  const unknown = await gateway.getModel(providerModel("compatible", "Fixture", "gpt-6.1-sol"), signal);
  assert.equal(unknown.contextLength, null); assert.equal(unknown.metadata?.status, "unknown");
  assert(seen.slice(before).every((entry) => entry.url.startsWith(config.baseUrl)), "Private gateways are never assigned public API limits by name.");

  const local = new GenericCompatibleAdapter({...config, baseUrl: "http://localhost:11434/v1"});
  handler = (url) => url.endsWith("/api/show") ? Response.json({parameters: "num_ctx 32768", capabilities: ["completion", "vision"], model_info: {"llama.context_length": 131_072}})
    : url.endsWith("/api/ps") ? Response.json({models: [{name: "local-coder", context_length: 8192}]}) : new Response("", {status: 404});
  assert.equal((await local.getModel(providerModel("compatible", "Local", "local-coder"), signal)).contextLength, 8192, "Use the server's active allocation rather than GGUF capacity.");
  handler = (url) => url.endsWith("/api/show") ? Response.json({model_info: {"llama.context_length": 131_072}}) : new Response("", {status: 404});
  const unloaded = await local.getModel(providerModel("compatible", "Local", "unloaded-coder"), signal);
  assert.equal(unloaded.contextLength, null); assert.equal(unloaded.metadata?.status, "unknown"); assert(unloaded.metadata?.diagnostic?.includes("131,072"));
  const lmStudio = new GenericCompatibleAdapter({...config, baseUrl: "http://localhost:1234/v1"});
  handler = (url) => url.endsWith("/api/v1/models") ? Response.json({models: [{key: "studio-coder", display_name: "Studio Coder", max_context_length: 131_072,
    capabilities: {vision: true}, loaded_instances: [{id: "studio-coder", config: {context_length: 4096}}]}]}) : Response.json({data: [{id: "studio-coder"}]});
  const studioModel = (await lmStudio.listModels(signal))[0]!;
  assert.equal(studioModel.contextLength, 4096); assert.equal(studioModel.maxContextLength, 4096);
  assert.deepEqual(studioModel.inputModalities, ["text", "image"]);
  assert.equal(studioModel.name, "Studio Coder");
  handler = () => Response.json({models: [{key: "studio-coder", max_context_length: 131_072, loaded_instances: []}]});
  const unloadedStudio = await lmStudio.getModel(providerModel("compatible", "Fixture", "studio-coder"), signal);
  assert.equal(unloadedStudio.contextLength, null); assert.equal(unloadedStudio.maxContextLength, null);

  let inFlight = 0, peak = 0;
  const batch = Array.from({length: 12}, (_, index) => providerModel("openai", "Fixture", `batch-${index}`));
  const enriched = await enrichModelCatalog(batch, async (model) => {
    peak = Math.max(peak, ++inFlight); await new Promise((done) => setTimeout(done, 5)); inFlight--;
    if (model.id === "batch-0") throw new Error("Unavailable");
    return {...model, contextLength: 1234};
  }, signal);
  assert.equal(peak, 4); assert.equal(enriched[0]!.contextLength, null); assert.equal(enriched[11]!.contextLength, 1234);
  const cancelled = new AbortController(); cancelled.abort();
  await assert.rejects(enrichModelCatalog(batch, async (model) => model, cancelled.signal));
  console.log("Full catalogs, published/API/account limits, capabilities, pricing, gateway variants, local allocation, isolation and bounded enrichment passed.");
} finally {globalThis.fetch = originalFetch;}
