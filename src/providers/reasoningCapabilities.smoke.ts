/** Offline checks for provider reasoning capabilities. */
import assert from "node:assert/strict";
import type {ReasoningEffort} from "../agent/types.js";
import {effectiveReasoningEffort, resolveReasoningCapabilities} from "../host/modelReasoning.js";
import {parseHostCommand} from "../host/protocol.js";
import {providerModel} from "./catalog.js";
import {advertisedReasoning} from "./modelMetadata.js";
import {ChatGptOAuthAdapter} from "./chatgpt.js";
import {OpenAiAdapter} from "./openai.js";
import {AnthropicAdapter} from "./anthropic.js";
import {GeminiAdapter} from "./gemini.js";
import {DeepSeekAdapter, GenericCompatibleAdapter, KimiAdapter, OpenRouterAdapter, ZaiAdapter} from "./compatible.js";
import type {ProviderAdapter, ProviderId, ProviderRequest} from "./types.js";

const signal = new AbortController().signal;
const config = {apiKey: "offline-fixture", baseUrl: "https://fixture.invalid/v1", displayName: "Fixture"};
const session = {accessToken: "offline-token", accountId: "offline", lastRefresh: new Date().toISOString()};
const subscription = new ChatGptOAuthAdapter({...config, oauthSession: session});
const direct = new ChatGptOAuthAdapter({...config, oauthSession: {...session, flow: "direct" as const, clientId: "issued-fixture", subject: "offline"}});
const codexEfforts: ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra"];
const codex = {slug: "gpt-6.1-sol", visibility: "list", context_window: 500_000,
  supported_reasoning_levels: codexEfforts.map((effort) => ({effort, description: `${effort} reasoning`})), default_reasoning_level: "low"};
const resolved = resolveReasoningCapabilities("", advertisedReasoning(codex), false);
assert.deepEqual(resolved.reasoningEfforts, codexEfforts, "Real Codex {effort, description} rows must not disappear.");
assert.equal(resolved.defaultReasoningEffort, "low");
assert.equal(resolved.reasoningMandatory, true);
assert.deepEqual(advertisedReasoning({supported_reasoning_levels: [{reasoning_effort: "high"}]})?.supported_efforts, ["high"]);
assert.equal(advertisedReasoning({supported_reasoning_levels: [{description: "No usable setting"}]}), undefined);
assert.equal(providerModel("anthropic", "Fixture", "claude-haiku-3-5", {reasoning: advertisedReasoning({capabilities: {thinking: {supported: false}, effort: {supported: false}}})}).supportsReasoning, false, "Explicit lack of thinking support overrides model-family guesses.");
assert.equal(resolveReasoningCapabilities("", {supported_efforts: ["low", "high"], default_effort: "max", mandatory: true}, false).defaultReasoningEffort, "low", "Defaults must belong to the advertised choices.");
assert.equal(resolveReasoningCapabilities("", {supported_efforts: ["none", "low"], default_effort: "none"}, false).defaultReasoningEffort, "none");
assert(!resolveReasoningCapabilities("unknown", undefined, true).reasoningEfforts.includes("ultra"), "Legacy support must not invent Codex-only effort.");
assert.deepEqual(resolveReasoningCapabilities("unknown", {supported_efforts: null}, true).reasoningEfforts, [], "A nullable/unknown range cannot establish valid choices.");
assert.deepEqual(providerModel("chatgpt", "Fixture", "gpt-6-luna").reasoningEfforts, [], "Subscription discovery must never inherit API Off choices when account metadata is absent.");
assert.deepEqual(providerModel("openrouter", "Fixture", "openai/gpt-6.1-sol", {supportedParameters: ["reasoning"]}).reasoningEfforts, [], "A gateway support flag isn't a native API effort range.");
assert(parseHostCommand(JSON.stringify({id: "effort", type: "set_reasoning_effort", reasoningEffort: "ultra"})));
assert.equal(parseHostCommand(JSON.stringify({id: "effort", type: "set_reasoning_effort", reasoningEffort: "invented"})), null);

const request = (model: string, reasoningEffort: ReasoningEffort, modelInfo?: ProviderRequest["modelInfo"]): ProviderRequest => ({
  model, modelInfo, reasoningEffort, configureReasoningEffort: true, sessionId: "offline",
  messages: [{role: "user", content: "Fixture"}], tools: [], timeoutMs: 1000, maxOutputTokens: 16_384,
});
function input(adapter: ProviderAdapter, model: string, value: ReasoningEffort, modelInfo?: ProviderRequest["modelInfo"]): any {
  assert(adapter.requestInput, `${adapter.id} must expose the request representation.`);
  return adapter.requestInput(request(model, value, modelInfo));
}
const fixtures: Array<{provider: ProviderId; model: string; choices: ReasoningEffort[]; adapter: ProviderAdapter; read: (body: any) => unknown}> = [
  {provider: "chatgpt", model: codex.slug, choices: codexEfforts, adapter: subscription, read: (body) => body.reasoning.effort},
  {provider: "openai", model: "gpt-6.1-sol", choices: ["low", "medium", "high", "xhigh", "max"], adapter: new OpenAiAdapter(config), read: (body) => body.reasoning.effort},
  {provider: "anthropic", model: "claude-haiku-5-5", choices: ["none", "low", "medium", "high", "xhigh", "max"], adapter: new AnthropicAdapter(config), read: (body) => body.thinking.type === "disabled" ? "none" : body.output_config.effort},
  {provider: "gemini", model: "gemini-3.8-flash", choices: ["low", "medium", "high"], adapter: new GeminiAdapter(config), read: (body) => body.generationConfig.thinkingConfig.thinkingLevel},
  {provider: "openrouter", model: "author/coder", choices: ["none", "low", "high", "max"], adapter: new OpenRouterAdapter(config), read: (body) => body.reasoning.effort},
  {provider: "compatible", model: "custom", choices: ["low", "high"], adapter: new GenericCompatibleAdapter(config), read: (body) => body.reasoning_effort},
  {provider: "zai", model: "glm-5.3", choices: ["low", "high", "max"], adapter: new ZaiAdapter(config), read: (body) => body.reasoning_effort},
  {provider: "kimi", model: "kimi-k3", choices: ["low", "high", "max"], adapter: new KimiAdapter(config), read: (body) => body.reasoning_effort},
  {provider: "deepseek", model: "deepseek-flash", choices: ["none", "low", "high", "max"], adapter: new DeepSeekAdapter(config), read: (body) => body.thinking.type === "disabled" ? "none" : body.reasoning_effort},
];
let checked = 0;
for (const fixture of fixtures) {
  const metadata = ["chatgpt", "compatible", "openrouter"].includes(fixture.provider)
    ? {reasoning: {supported_efforts: fixture.choices, default_effort: fixture.choices[0], mandatory: !fixture.choices.includes("none")}} : {};
  const model = providerModel(fixture.provider, "Fixture", fixture.model, metadata);
  assert.deepEqual(model.reasoningEfforts, fixture.choices, `${fixture.provider} choices`);
  for (const value of model.reasoningEfforts) {
    assert.equal(fixture.read(input(fixture.adapter, model.id, value, model)), value, `${fixture.provider}/${model.id}: ${value} must reach the wire unchanged.`);
    checked++;
  }
}
for (const value of codexEfforts) assert.equal(input(direct, codex.slug, value, {...providerModel("chatgpt", "Fixture", codex.slug), ...resolved}).reasoning.effort, value);
assert.equal(input(new AnthropicAdapter(config), "claude-haiku-5-5", "xhigh").thinking.type, "adaptive");
assert.equal(providerModel("anthropic", "Fixture", "claude-haiku-5-5").defaultReasoningEffort, "medium");
assert.equal(input(new AnthropicAdapter(config), "claude-opus-4-5", "high").output_config.effort, "high", "Native effort is transmitted even with budget-based thinking.");
const budgetEffortModel = {...providerModel("anthropic", "Fixture", "future-effort"), thinkingMode: "enabled" as const, supportsEffortControl: true};
assert.equal(input(new AnthropicAdapter(config), budgetEffortModel.id, "high", budgetEffortModel).output_config.effort, "high");
const nonThinkingEffortModel = {...budgetEffortModel, thinkingMode: "disabled" as const};
const nonThinkingEffort = input(new AnthropicAdapter(config), nonThinkingEffortModel.id, "high", nonThinkingEffortModel);
assert.equal(nonThinkingEffort.output_config.effort, "high"); assert.equal(nonThinkingEffort.thinking, undefined);
assert.equal(providerModel("anthropic", "Fixture", "claude-mythos-preview").reasoningEfforts.includes("xhigh"), false);
assert.deepEqual(providerModel("zai", "Fixture", "glm-5.2").reasoningEfforts, ["none", "high", "max"]);
const oldGlm = input(new ZaiAdapter(config), "glm-4.7", "high");
assert.equal(oldGlm.reasoning_effort, undefined, "Older GLM models have a thinking toggle, not the newer effort parameter.");
assert.equal(oldGlm.thinking.clear_thinking, false); assert.equal(oldGlm.clear_thinking, undefined);
assert.equal(input(new ZaiAdapter(config), "glm-5.3", "none").thinking.type, "enabled", "GLM 5.3 must never disable mandatory thinking.");
assert.equal(input(new ZaiAdapter(config), "glm-5.3", "none").reasoning_effort, "max");
assert.equal(input(new GeminiAdapter(config), "gemini-3.8-flash", "minimal").generationConfig.thinkingConfig.thinkingLevel, "medium");
assert.deepEqual(providerModel("gemini", "Fixture", "gemini-3-pro-preview").reasoningEfforts, ["low", "high"]);
assert.equal(providerModel("gemini", "Fixture", "gemini-3.1-flash-lite").defaultReasoningEffort, "minimal");
assert.equal(input(new GeminiAdapter(config), "gemini-2.5-flash", "none").generationConfig.thinkingConfig.thinkingBudget, 0);
assert.notEqual(input(new GeminiAdapter(config), "gemini-2.5-pro", "none").generationConfig.thinkingConfig.thinkingBudget, 0);
assert.deepEqual(providerModel("kimi", "Fixture", "kimi-k2.7-code").reasoningEfforts, []);
assert.equal(input(new KimiAdapter(config), "kimi-k2.5", "none").thinking.type, "disabled");
const unknown = new GenericCompatibleAdapter(config);
assert.equal((unknown.requestInput!({...request("gpt-6.1-sol", "high"), configureReasoningEffort: false}) as any).reasoning_effort, undefined);
assert.equal(providerModel("compatible", "Fixture", "gpt-6.1-sol").supportsReasoning, false, "A compatible server isn't native OpenAI just because its model name matches.");

const originalFetch = globalThis.fetch;
let handle: (url: string) => Response;
globalThis.fetch = (async (input) => handle(String(input))) as typeof fetch;
try {
  handle = (url) => url.includes("registry.npmjs.org") ? Response.json({version: "0.999.0"})
    : url.includes("openai/codex/") ? Response.json({models: [codex, {...codex, slug: "account-restricted"}, {...codex, slug: "published-only"}]})
      : Response.json({models: [{...codex, service_tiers: [{id: "priority"}, {id: "fast"}, {id: "ultrafast"}, {id: "unknown"}]},
        {...codex, slug: "account-restricted", additional_speed_tiers: ["fast"], supported_reasoning_levels: [{effort: "low"}, {effort: "high"}]},
        {slug: "published-only", visibility: "list", context_window: 123_000}]});
  const models = await subscription.listModels(signal);
  assert.deepEqual(models.map((model) => model.serviceTiers), [["default", "priority", "ultrafast"], ["default", "priority"], undefined]);
  const accelerated = subscription.requestInput!({...request(codex.slug, "ultra"), serviceTier: "ultrafast"}) as any;
  assert.equal(accelerated.reasoning.effort, "ultra");
  assert.equal(accelerated.service_tier, "ultrafast");
  assert.equal((subscription.requestInput!({...request(codex.slug, "high"), serviceTier: "default"}) as any).service_tier, undefined);
  assert.deepEqual(models[0]!.reasoningEfforts, codexEfforts);
  assert.deepEqual(models[1]!.reasoningEfforts, ["low", "high"], "Account choices override broader public catalog choices.");
  assert.deepEqual(models[2]!.reasoningEfforts, codexEfforts, "Published reasoning must be enriched even when account context limits are already known.");
  assert.equal(models[2]!.contextLength, 123_000, "Reasoning enrichment must preserve account context restrictions.");
  assert.equal(effectiveReasoningEffort("max", models[1]!), "low");

  for (const thinking of [{values: [false, true], default: true}, {values: ["low", "medium", "high"], default: "medium"}]) {
    handle = (url) => url.endsWith("/api/show") ? Response.json({thinking, capabilities: ["thinking"], parameters: "num_ctx 8192"}) : new Response("", {status: 404});
    const local = new GenericCompatibleAdapter({...config, apiKey: "", baseUrl: "http://127.0.0.1:11434/v1"});
    const model = await local.getModel(providerModel("compatible", "Fixture", "local-model"), signal);
    assert.deepEqual(model.reasoningEfforts, thinking.values.includes(false as never) ? ["none", "high"] : ["low", "medium", "high"]);
    for (const value of model.reasoningEfforts) assert.equal(input(local, model.id, value, model).reasoning_effort, value);
  }
  handle = () => Response.json({models: [{key: "local-model", loaded_instances: [{id: "local-model", config: {context_length: 8192}}], capabilities: {reasoning: {allowed_options: ["low", "medium", "high"], default: "medium"}}}]});
  const studio = new OpenAiAdapter({...config, apiStyle: "responses", baseUrl: "http://127.0.0.1:1234/v1"}, "compatible");
  const studioModel = await studio.getModel(providerModel("compatible", "Fixture", "local-model"), signal);
  assert.deepEqual(studioModel.reasoningEfforts, ["low", "medium", "high"]);
  assert.equal(studioModel.defaultReasoningEffort, "medium");
} finally {globalThis.fetch = originalFetch;}
console.log(`Reasoning audit passed: all 9 providers, ${checked} selectable wire values, both subscription transports, exact metadata, route restrictions and local servers.`);
