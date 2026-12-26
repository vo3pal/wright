import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AnthropicAdapter } from "../providers/anthropic.js";
import { AntigravityAdapter } from "../providers/antigravityAdapter.js";
import { providerModel } from "../providers/catalog.js";
import { ChatGptOAuthAdapter } from "../providers/chatgpt.js";
import { ClaudeCodeAdapter } from "../providers/claudeCodeAdapter.js";
import { DeepSeekAdapter, GenericCompatibleAdapter, KimiAdapter, OpenRouterAdapter, ZaiAdapter } from "../providers/compatible.js";
import { GeminiAdapter } from "../providers/gemini.js";
import { OpenAiAdapter } from "../providers/openai.js";
import { ProviderError, type ProviderAdapter, type ProviderModel, type ProviderRequest } from "../providers/types.js";
import { generateThreadTitle, parseGeneratedTitle, titleFromRequest, titleReasoningFor } from "./threadTitle.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ok   - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}`);
  }
}

check(
  "title parser accepts fenced structured output",
  parseGeneratedTitle('```json\n{"title":"Fix sprint controls"}\n```') === "Fix sprint controls",
);
check(
  "title parser rejects a leaked HTML answer",
  parseGeneratedTitle("```html <title>Session dump</title> A full assistant response follows here with many unrelated words.```") === null,
);
check(
  "request fallback stays short and strips markup",
  titleFromRequest("## Build a **multi-module** compiler pipeline in Python") === "Build a multi-module compiler pipeline in",
);

const requests: ProviderRequest[] = [];
const adapter: ProviderAdapter = {
  id: "openrouter",
  displayName: "OpenRouter",
  async *stream(request) {
    requests.push(request);
    yield { type: "text_delta", text: '{"title":"Session buffer tooling"}' };
  },
  async listModels() {
    return [];
  },
};
const generated = await generateThreadTitle(
  adapter,
  {
    model: "test/model",
    userText: "Build session buffer tooling",
    timeoutMs: 60_000,
    sessionId: "title-test",
  },
  new AbortController().signal,
);
check("title task returns only its structured title", generated === "Session buffer tooling");
check(
  "title task is bounded and has no Studio tools",
  requests[0]?.tools.length === 0 && requests[0]?.maxOutputTokens === 128 && requests[0]?.cache?.enabled === false,
);

// Verify wire payloads across every HTTP provider for title requests.
const cfg = { apiKey: "test-key", baseUrl: "https://fixture.invalid/v1", displayName: "Test" };
async function captureTitleBody(
  target: ProviderAdapter,
  model: ProviderModel,
): Promise<{ request: ProviderRequest; body: Record<string, any> }> {
  const reasoning = titleReasoningFor(model);
  let capturedRequest: ProviderRequest | null = null;
  const spy: ProviderAdapter = {
    id: target.id,
    displayName: target.displayName,
    async *stream(req) {
      capturedRequest = req;
      yield { type: "text_delta", text: '{"title":"Fix shop button"}' };
    },
    async listModels() { return []; },
  };
  const title = await generateThreadTitle(
    spy,
    {
      model: model.id,
      modelInfo: model,
      userText: "Fix the shop button not opening",
      timeoutMs: 30_000,
      sessionId: "wire-test",
      ...reasoning,
    },
    new AbortController().signal,
  );
  assert.equal(title, "Fix shop button");
  assert(capturedRequest);
  assert(target.requestInput);
  return { request: capturedRequest, body: target.requestInput(capturedRequest) as Record<string, any> };
}

// 1. Anthropic: optional adaptive disables thinking; mandatory adaptive uses lowest effort + 2048 tokens; legacy budget never violates max_tokens > budget_tokens.
const anthropic = new AnthropicAdapter(cfg);
const claudeOptional = await captureTitleBody(anthropic, providerModel("anthropic", "Anthropic", "claude-sonnet-5"));
check(
  "Anthropic optional adaptive model disables thinking and omits temperature",
  claudeOptional.body.thinking?.type === "disabled" && claudeOptional.body.temperature === undefined && claudeOptional.body.output_config === undefined,
);
const claudeMandatory = await captureTitleBody(anthropic, providerModel("anthropic", "Anthropic", "claude-opus-5-5"));
check(
  "Anthropic mandatory adaptive model uses lowest effort with reasoning token budget",
  claudeMandatory.body.thinking?.type === "adaptive" && claudeMandatory.body.output_config?.effort === "low" && claudeMandatory.body.max_tokens === 2_048 && claudeMandatory.body.temperature === undefined,
);
const claudeBudgetMandatory = await captureTitleBody(anthropic, {
  ...providerModel("anthropic", "Anthropic", "claude-future-budget"),
  thinkingMode: "enabled",
  supportsReasoning: true,
  reasoningEfforts: ["low", "high"],
  defaultReasoningEffort: "high",
  reasoningMandatory: true,
});
check(
  "Anthropic budget thinking always keeps max_tokens strictly greater than budget_tokens",
  claudeBudgetMandatory.body.thinking?.type === "enabled" && claudeBudgetMandatory.body.max_tokens > claudeBudgetMandatory.body.thinking.budget_tokens,
);

// 2. Gemini: 2.5 Flash disables thinking (budget 0); 3.5 Flash uses minimal; 4.x uses thinkingLevel (never thinkingBudget) + 2048 tokens.
const gemini = new GeminiAdapter(cfg);
const gemini25Flash = await captureTitleBody(gemini, providerModel("gemini", "Gemini", "gemini-2.5-flash"));
check(
  "Gemini 2.5 Flash disables thinking via thinkingBudget: 0",
  gemini25Flash.body.generationConfig?.thinkingConfig?.thinkingBudget === 0 && gemini25Flash.body.generationConfig?.maxOutputTokens === 128,
);
const gemini35Flash = await captureTitleBody(gemini, providerModel("gemini", "Gemini", "gemini-3.5-flash"));
check(
  "Gemini 3.5 Flash uses minimal thinkingLevel and reasoning token headroom",
  gemini35Flash.body.generationConfig?.thinkingConfig?.thinkingLevel === "minimal" && gemini35Flash.body.generationConfig?.maxOutputTokens === 2_048,
);
const gemini4Pro = await captureTitleBody(gemini, providerModel("gemini", "Gemini", "gemini-4-pro"));
check(
  "Gemini 4 uses thinkingLevel (not thinkingBudget) at low effort with 2048 tokens",
  gemini4Pro.body.generationConfig?.thinkingConfig?.thinkingLevel === "low" &&
    gemini4Pro.body.generationConfig?.thinkingConfig?.thinkingBudget === undefined &&
    gemini4Pro.body.generationConfig?.maxOutputTokens === 2_048,
);

// 3. OpenAI: optional disables reasoning without summary; mandatory uses lowest effort + 2048 tokens.
const openai = new OpenAiAdapter(cfg);
const gptOptional = await captureTitleBody(openai, providerModel("openai", "OpenAI", "gpt-5.6"));
check(
  "OpenAI optional reasoning model sends effort: none without summary",
  gptOptional.body.reasoning?.effort === "none" && gptOptional.body.reasoning?.summary === undefined && gptOptional.body.temperature === undefined,
);
const gptMandatory = await captureTitleBody(openai, providerModel("openai", "OpenAI", "gpt-6.1-sol"));
check(
  "OpenAI mandatory reasoning model sends lowest effort with 2048 max_output_tokens",
  gptMandatory.body.reasoning?.effort === "low" && gptMandatory.body.max_output_tokens === 2_048 && gptMandatory.body.temperature === undefined,
);

// 4. ChatGPT: uses lowest effort and omits output/sampling caps.
const chatgpt = new ChatGptOAuthAdapter({ ...cfg, oauthSession: { accessToken: "t", accountId: "a" } });
const codexModel = providerModel("chatgpt", "ChatGPT", "gpt-6.1-sol", {
  reasoning: { supported_efforts: ["low", "medium", "high", "ultra"], default_effort: "high", mandatory: true },
});
const chatgptTitle = await captureTitleBody(chatgpt, codexModel);
check(
  "ChatGPT title request uses lowest effort and omits max_output_tokens and service_tier",
  chatgptTitle.body.reasoning?.effort === "low" && chatgptTitle.body.max_output_tokens === undefined && chatgptTitle.body.service_tier === undefined,
);

// 5. DeepSeek: disables thinking for deepseek-v4 and deepseek-chat; budgets tokens for deepseek-reasoner.
const deepseek = new DeepSeekAdapter(cfg);
const dsV4 = await captureTitleBody(deepseek, providerModel("deepseek", "DeepSeek", "deepseek-v4-pro"));
check(
  "DeepSeek V4 explicitly disables thinking for title generation",
  dsV4.body.thinking?.type === "disabled" && dsV4.body.reasoning_effort === undefined && dsV4.body.max_tokens === 128,
);
const dsReasoner = await captureTitleBody(deepseek, providerModel("deepseek", "DeepSeek", "deepseek-reasoner"));
check(
  "DeepSeek reasoner keeps thinking enabled with 2048 max_tokens",
  dsReasoner.body.thinking?.type === "enabled" && dsReasoner.body.max_tokens === 2_048,
);

// 6. Z.AI: GLM-5.2 disables thinking; GLM-5.4 (mandatory) keeps enabled at low effort with 2048 tokens.
const zai = new ZaiAdapter(cfg);
const glm52 = await captureTitleBody(zai, providerModel("zai", "Z.AI", "glm-5.2"));
check(
  "Z.AI GLM-5.2 disables thinking for title generation",
  glm52.body.thinking?.type === "disabled" && glm52.body.reasoning_effort === undefined,
);
const glm54 = await captureTitleBody(zai, providerModel("zai", "Z.AI", "glm-5.4"));
check(
  "Z.AI GLM-5.4 keeps mandatory thinking enabled at low effort with 2048 max_tokens",
  glm54.body.thinking?.type === "enabled" && glm54.body.reasoning_effort === "low" && glm54.body.max_tokens === 2_048 && glm54.body.temperature === undefined,
);

// 7. Kimi: K2.5 disables thinking; K3.1 sends low reasoning_effort, no temperature, 2048 tokens.
const kimi = new KimiAdapter(cfg);
const kimi25 = await captureTitleBody(kimi, providerModel("kimi", "Kimi", "kimi-k2.5"));
check(
  "Kimi K2.5 disables thinking for title generation",
  kimi25.body.thinking?.type === "disabled",
);
const kimi31 = await captureTitleBody(kimi, providerModel("kimi", "Kimi", "kimi-k3.1-pro"));
check(
  "Kimi K3.1 uses low reasoning_effort without temperature and budgets 2048 tokens",
  kimi31.body.reasoning_effort === "low" && kimi31.body.thinking === undefined && kimi31.body.temperature === undefined && kimi31.body.max_tokens === 2_048,
);

// 8. OpenRouter & Compatible: unenumerated reasoning omits effort but budgets 2048 tokens and omits temperature.
const openrouter = new OpenRouterAdapter(cfg);
const orLegacy = await captureTitleBody(openrouter, providerModel("openrouter", "OpenRouter", "vendor/thinker", { supportedParameters: ["reasoning"] }));
check(
  "OpenRouter unenumerated reasoning omits effort and temperature while budgeting 2048 tokens",
  orLegacy.body.reasoning === undefined && orLegacy.body.temperature === undefined && orLegacy.body.max_tokens === 2_048,
);
const compatible = new GenericCompatibleAdapter(cfg);
const unverifiedLocal = await captureTitleBody(compatible, providerModel("compatible", "Local", "qwen3-local"));
check(
  "Compatible unverified model budgets 2048 tokens for possible server-default thinking",
  unverifiedLocal.body.max_tokens === 2_048 && unverifiedLocal.body.reasoning_effort === undefined,
);

// 9. CLI providers (Antigravity and Claude Code): generate titles via tool-free prompt, reject tool-bearing stream().
const tempDir = mkdtempSync(join(tmpdir(), "wright-title-cli-"));
try {
  const agentDir = join(dirname(fileURLToPath(import.meta.url)), "..", "agent");
  const agyAdapter = new AntigravityAdapter({ displayName: "Antigravity" });
  agyAdapter.dataDir = join(tempDir, "agy");
  agyAdapter.findCommand = () => ({ program: process.execPath, args: [join(agentDir, "fakeAntigravityCli.mjs")] });
  let agyRejectedTools = false;
  try {
    for await (const _ of agyAdapter.stream({ ...requests[0]!, tools: [{ name: "get_tree", description: "", parameters: {} }] }, new AbortController().signal)) {}
  } catch (error) {
    agyRejectedTools = error instanceof ProviderError && error.code === "cli_provider";
  }
  check("Antigravity adapter still rejects tool-bearing direct stream()", agyRejectedTools);
  const agyTitle = await generateThreadTitle(
    agyAdapter,
    {
      model: "gemini-4-hydrogen",
      userText: "Inspect the workspace tools",
      timeoutMs: 20_000,
      sessionId: "agy-title",
      ...titleReasoningFor(providerModel("antigravity", "Antigravity", "gemini-4-hydrogen")),
    },
    new AbortController().signal,
  );
  check("Antigravity generates a structured title via tool-free ACP", agyTitle === "Inspect workspace tools");

  const claudeAdapter = new ClaudeCodeAdapter({ displayName: "Claude Code" });
  claudeAdapter.findCommand = () => ({ program: process.execPath, args: [join(agentDir, "fakeClaudeCli.mjs"), "--fake-signed-in"] });
  let claudeRejectedTools = false;
  try {
    for await (const _ of claudeAdapter.stream({ ...requests[0]!, tools: [{ name: "get_tree", description: "", parameters: {} }] }, new AbortController().signal)) {}
  } catch (error) {
    claudeRejectedTools = error instanceof ProviderError && error.code === "cli_provider";
  }
  check("Claude Code adapter still rejects tool-bearing direct stream()", claudeRejectedTools);
  const claudeTitle = await generateThreadTitle(
    claudeAdapter,
    {
      model: "default",
      userText: "Inspect the workspace tools",
      timeoutMs: 20_000,
      sessionId: "claude-title",
      ...titleReasoningFor({ supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "high", reasoningMandatory: true }),
    },
    new AbortController().signal,
  );
  check("Claude Code generates a structured title via tool-free ephemeral print mode", claudeTitle === "Inspect workspace tools");
} finally {
  rmSync(tempDir, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
