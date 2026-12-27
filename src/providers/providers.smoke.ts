import { AnthropicAdapter } from "./anthropic.js";
import { providerModel } from "./catalog.js";
import { ChatGptOAuthAdapter } from "./chatgpt.js";
import { DeepSeekAdapter, KimiAdapter, OpenRouterAdapter, ZaiAdapter } from "./compatible.js";
import { GeminiAdapter } from "./gemini.js";
import { providerFetch } from "./http.js";
import { OpenAiAdapter } from "./openai.js";
import { ProviderError, type ProviderAdapter, type ProviderRequest, type ProviderStreamEvent } from "./types.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed++;
    console.log(`  ok   - ${name}`);
  } else {
    failed++;
    console.log(`  FAIL - ${name}`);
  }
}

type SeenRequest = { url: string; init: RequestInit; body: Record<string, unknown> };
const seen: SeenRequest[] = [];
const responses: Response[] = [];
const originalFetch = globalThis.fetch;

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = input instanceof Request ? input.url : String(input);
  const body = typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
  seen.push({ url, init, body });
  const response = responses.shift();
  if (!response) throw new Error("No fake provider response queued.");
  return response;
}) as typeof fetch;

function fragmentedResponse(payload: string, headers: Record<string, string> = { "content-type": "text/event-stream" }): Response {
  const bytes = new TextEncoder().encode(payload);
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= bytes.length) {
        controller.close();
        return;
      }
      const width = index % 5 === 0 ? 1 : 3;
      controller.enqueue(bytes.slice(index, Math.min(bytes.length, index + width)));
      index += width;
    },
  });
  return new Response(body, { status: 200, headers });
}

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function request(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: "test-model",
    messages: [
      { role: "system", content: "System guidance" },
      { role: "user", content: "Hello" },
    ],
    tools: [{
      name: "lookup",
      description: "Look up a value",
      parameters: {
        type: "object",
        properties: { key: { type: "string" } },
        required: ["key"],
        additionalProperties: false,
      },
    }],
    maxOutputTokens: 2_048,
    temperature: 0,
    timeoutMs: 5_000,
    reasoningEffort: "high",
    configureReasoningEffort: true,
    sessionId: "provider-smoke",
    // Adapter-owned auth/protocol headers must win case-insensitively over
    // request extras. This is the regression case for OpenRouter's
    // "Missing Authentication header" failure.
    headers: {
      authorization: "",
      "x-api-key": "",
      "x-goog-api-key": "",
      "content-type": "text/plain",
    },
    ...overrides,
  };
}

async function collect(adapter: ProviderAdapter, value: ProviderRequest): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of adapter.stream(value, new AbortController().signal)) events.push(event);
  return events;
}

function config(displayName: string, baseUrl: string) {
  return { apiKey: "test-api-key", displayName, baseUrl, siteUrl: "http://localhost", appTitle: "Wright" };
}

function header(value: SeenRequest, name: string): string | null {
  return new Headers(value.init.headers).get(name);
}

async function compatibleAdaptersTest(): Promise<void> {
  const adapters: Array<{ adapter: ProviderAdapter; request: ProviderRequest }> = [
    {
      adapter: new OpenRouterAdapter(config("OpenRouter", "https://openrouter.ai/api/v1")),
      request: request({ model: "openai/gpt-5.6" }),
    },
    {
      adapter: new ZaiAdapter(config("Z.AI", "https://api.z.ai/api/paas/v4")),
      request: request({ model: "glm-5.3" }),
    },
    {
      adapter: new KimiAdapter(config("Kimi", "https://api.moonshot.ai/v1")),
      request: request({ model: "kimi-k3", temperature: 0.4 }),
    },
    {
      adapter: new DeepSeekAdapter(config("DeepSeek", "https://api.deepseek.com")),
      request: request({
        model: "deepseek-v4-pro",
        messages: [
          { role: "user", content: "Use a tool" },
          {
            role: "assistant",
            content: "",
            reasoning: "preserve me",
            tool_calls: [{ id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } }],
          },
          { role: "tool", tool_call_id: "call-1", content: "done" },
        ],
      }),
    },
  ];

  for (const entry of adapters) {
    responses.push(fragmentedResponse(
      `: keepalive\n\ndata: {"choices":[{"delta":{"reasoning_content":"think ","content":"o😀k","tool_calls":[{"index":0,"id":"call-1","function":{"name":"lookup","arguments":"{\\"key\\":\\"x\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}\n\ndata: [DONE]\n\n`,
    ));
    const events = await collect(entry.adapter, entry.request);
    check(`${entry.adapter.id} parses fragmented UTF-8 text`, events.some((event) => event.type === "text_delta" && event.text === "o😀k"));
    check(`${entry.adapter.id} streams reasoning and tools`, events.some((event) => event.type === "reasoning_delta") && events.some((event) => event.type === "tool_call_delta"));
  }

  const router = seen.at(-4)!;
  const zai = seen.at(-3)!;
  const kimi = seen.at(-2)!;
  const deepseek = seen.at(-1)!;
  check("OpenAI-compatible providers protect Bearer authentication", [router, zai, kimi, deepseek].every((entry) => header(entry, "Authorization") === "Bearer test-api-key"));
  check("OpenAI-compatible providers protect JSON content type", [router, zai, kimi, deepseek].every((entry) => header(entry, "Content-Type") === "application/json"));
  check("OpenRouter sends current attribution and normalized reasoning", header(router, "X-OpenRouter-Title") === "Wright" && (router.body.reasoning as { effort?: string }).effort === "high");
  check("Z.AI enables streamed tools and preserved thinking", zai.body.tool_stream === true && (zai.body.thinking as {clear_thinking?: boolean}).clear_thinking === false);
  check("Kimi K3 omits fixed sampling parameters", !("temperature" in kimi.body) && kimi.body.reasoning_effort === "high");
  const deepseekMessages = deepseek.body.messages as Array<Record<string, unknown>>;
  check("DeepSeek replays reasoning for tool turns", deepseekMessages.some((message) => message.reasoning_content === "preserve me"));
}

async function anthropicTest(): Promise<void> {
  responses.push(fragmentedResponse([
    "event: message_start\ndata: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":5}}}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"plan\"}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig\"}}\n\n",
    "event: content_block_stop\ndata: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
    "event: content_block_start\ndata: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu-1\",\"name\":\"lookup\",\"input\":{}}}\n\n",
    "event: content_block_delta\ndata: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"key\\\":\\\"x\\\"}\"}}\n\n",
    "event: message_delta\ndata: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":6}}\n\n",
    "event: message_stop\ndata: {\"type\":\"message_stop\"}\n\n",
  ].join("")));
  const adapter = new AnthropicAdapter(config("Anthropic", "https://api.anthropic.com/v1"));
  const events = await collect(adapter, request({ model: "claude-sonnet-5" }));
  const call = events.find((event) => event.type === "tool_call_delta" && event.id === "toolu-1");
  const detail = events.find((event) => event.type === "reasoning_detail");
  check("Anthropic parses named tool events", !!call);
  check("Anthropic preserves signed thinking blocks", detail?.type === "reasoning_detail" && (detail.detail.block as { signature?: string }).signature === "sig");
  const sent = seen.at(-1)!;
  check("Anthropic protects native authentication and protocol headers", header(sent, "x-api-key") === "test-api-key" && header(sent, "anthropic-version") === "2023-06-01" && header(sent, "Content-Type") === "application/json");
  check("Anthropic sends system and native tool schema", sent.body.system !== undefined && Array.isArray(sent.body.tools));
  check("Anthropic uses adaptive thinking and output effort for Sonnet 5", (sent.body.thinking as { type?: string }).type === "adaptive" && (sent.body.output_config as { effort?: string }).effort === "high");
}

async function geminiTest(): Promise<void> {
  responses.push(fragmentedResponse(
    `data: {"candidates":[{"content":{"role":"model","parts":[{"text":"plan","thought":true,"thoughtSignature":"sig"},{"functionCall":{"id":"fc-1","name":"lookup","args":{"key":"x"}},"thoughtSignature":"tool-sig"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":2,"candidatesTokenCount":3,"totalTokenCount":5}}\n\n`,
  ));
  const adapter = new GeminiAdapter(config("Google Gemini", "https://generativelanguage.googleapis.com/v1beta"));
  const events = await collect(adapter, request({ model: "gemini-3.7-flash" }));
  check("Gemini keeps exact thought-signature parts", events.filter((event) => event.type === "reasoning_detail").length === 2);
  check("Gemini keeps provider function call IDs", events.some((event) => event.type === "tool_call_delta" && event.id === "fc-1"));
  const sent = seen.at(-1)!;
  check("Gemini protects native API-key authentication", header(sent, "x-goog-api-key") === "test-api-key" && header(sent, "Content-Type") === "application/json");
  check("Gemini uses native endpoint and validated tool schema", sent.url.includes(":streamGenerateContent?alt=sse") &&
    "systemInstruction" in sent.body && Array.isArray(sent.body.tools) &&
    (sent.body.toolConfig as { functionCallingConfig?: { mode?: string } } | undefined)?.functionCallingConfig?.mode === "VALIDATED");
}

async function openAiTest(): Promise<void> {
  responses.push(fragmentedResponse([
    "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"call-1\",\"name\":\"lookup\",\"arguments\":\"\"}}\n\n",
    "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"key\\\":\\\"x\\\"}\"}\n\n",
    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"r-1\",\"summary_index\":0,\"delta\":\"Plan\"}\n\n",
    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"r-1\",\"summary_index\":0,\"delta\":\" the build.\"}\n\n",
    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"r-1\",\"summary_index\":1,\"delta\":\"Check the result.\"}\n\n",
    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"type\":\"reasoning\",\"id\":\"r-1\",\"encrypted_content\":\"opaque\"}}\n\n",
    "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":2,\"output_tokens\":3,\"total_tokens\":5}}}\n\n",
  ].join("")));
  const adapter = new OpenAiAdapter(config("OpenAI", "https://api.openai.com/v1"));
  const events = await collect(adapter, request({ model: "gpt-5.6" }));
  check("OpenAI parses Responses function arguments", events.some((event) => event.type === "tool_call_delta" && event.arguments?.includes("key")));
  check("OpenAI separates reasoning summary sections", events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("") === "Plan the build.\n\nCheck the result.");
  check("OpenAI preserves encrypted reasoning items", events.some((event) => event.type === "reasoning_detail" && event.detail.type === "openai_reasoning"));
  const sent = seen.at(-1)!;
  check("OpenAI protects Bearer authentication", header(sent, "Authorization") === "Bearer test-api-key" && header(sent, "Content-Type") === "application/json");
  check("OpenAI uses stateless Responses API", sent.url.endsWith("/responses") && sent.body.store === false && Array.isArray(sent.body.include));
}

async function chatGptOAuthTest(): Promise<void> {
  responses.push(jsonResponse({ models: [{ slug: "gpt-5.4-mini", visibility: "list", supported_in_api: true }] }));
  responses.push(fragmentedResponse([
    "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"type\":\"function_call\",\"call_id\":\"oauth-call-1\",\"name\":\"lookup\",\"arguments\":\"\"}}\n\n",
    "data: {\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"delta\":\"{\\\"key\\\":\\\"x\\\"}\"}\n\n",
    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"oauth-reasoning\",\"summary_index\":0,\"delta\":\"Review input.\"}\n\n",
    "data: {\"type\":\"response.reasoning_summary_text.delta\",\"item_id\":\"oauth-reasoning\",\"summary_index\":1,\"delta\":\"Plan output.\"}\n\n",
    "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":2,\"output_tokens\":3,\"total_tokens\":5}}}\n\n",
  ].join("")));
  const adapter = new ChatGptOAuthAdapter({
    ...config("Codex", "https://chatgpt.com/backend-api/codex"),
    oauthSession: { accessToken: "oauth-access-token", accountId: "chatgpt-account" },
  });
  const events = await collect(adapter, request({ model: "gpt-5.4-mini" }));
  const sent = seen.at(-1)!;
  check("ChatGPT OAuth parses Responses tool arguments", events.some((event) => event.type === "tool_call_delta" && event.arguments?.includes("key")));
  check("ChatGPT OAuth separates reasoning summary sections", events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("") === "Review input.\n\nPlan output.");
  check("ChatGPT OAuth attaches account-bound authentication", header(sent, "Authorization") === "Bearer oauth-access-token" && header(sent, "chatgpt-account-id") === "chatgpt-account");
  check("ChatGPT OAuth uses the Codex Responses endpoint", sent.url === "https://chatgpt.com/backend-api/codex/responses" && sent.body.store === false);

  // Codex keeps a chat on one prompt cache with a session id in the body and headers and
  // echoes the turn-state token within a turn. Without them most calls miss the cache.
  const done = "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n";
  const chat = (turnId: string, conversationId = "thread-a") => request({ model: "gpt-5.4-mini", conversationId, turnId });
  responses.push(fragmentedResponse(done, { "content-type": "text/event-stream", "x-codex-turn-state": "sticky-1" }));
  await collect(adapter, { ...chat("run-1"), serviceTier: "priority" });
  const first = seen.at(-1)!;
  responses.push(fragmentedResponse(done, { "content-type": "text/event-stream", "x-codex-turn-state": "sticky-2" }));
  await collect(adapter, { ...chat("run-1"), serviceTier: "ultrafast" });
  const second = seen.at(-1)!;
  check("Codex transport preserves Fast and Ultrafast on consecutive requests",
    first.body.service_tier === "priority" && second.body.service_tier === "ultrafast");
  responses.push(fragmentedResponse(done));
  await collect(adapter, chat("run-2"));
  const nextRun = seen.at(-1)!;
  responses.push(fragmentedResponse(done));
  await collect(adapter, chat("run-9", "thread-b"));
  const other = seen.at(-1)!;
  const key = first.body.prompt_cache_key;
  check("ChatGPT sends one prompt cache key per chat, as Codex does", typeof key === "string" && /^[0-9a-f-]{36}$/.test(key)
    && second.body.prompt_cache_key === key && nextRun.body.prompt_cache_key === key && other.body.prompt_cache_key !== key);
  check("ChatGPT names the chat in the session and thread headers", ["session_id", "session-id", "thread_id", "thread-id", "x-client-request-id"]
    .every((name) => header(first, name) === key && header(other, name) === other.body.prompt_cache_key));
  check("ChatGPT never sends the chat's own id", !JSON.stringify([first.body, [...new Headers(first.init.headers)]]).includes("thread-a"));
  check("ChatGPT echoes the first turn-state token only within its run", header(first, "x-codex-turn-state") === null
    && header(second, "x-codex-turn-state") === "sticky-1" && header(nextRun, "x-codex-turn-state") === null && header(other, "x-codex-turn-state") === null);

  // A used-up plan allowance must not be retried like a brief rate limit.
  const refused = (body: unknown) => new Response(JSON.stringify(body), { status: 429, headers: { "content-type": "application/json" } });
  const failure = async (body: unknown): Promise<unknown> => {
    responses.push(refused(body));
    try { await collect(adapter, request({ model: "gpt-5.4-mini" })); return undefined; } catch (error) { return error; }
  };
  const byMessage = await failure({ error: { message: "The usage limit has been reached" } });
  check("ChatGPT's plan usage limit is recognised from its message and not retried",
    byMessage instanceof ProviderError && byMessage.code === "usage_limit_reached" && byMessage.retryable === false && byMessage.status === 429);
  const byType = await failure({ error: { type: "usage_limit_reached", message: "You have hit your limit." } });
  check("ChatGPT's plan usage limit is recognised from the error type", byType instanceof ProviderError && byType.code === "usage_limit_reached" && byType.retryable === false);
  const brief = await failure({ error: { message: "Too many requests, slow down." } });
  check("an ordinary ChatGPT rate limit is still retried", brief instanceof ProviderError && brief.retryable === true && brief.code !== "usage_limit_reached");
}

async function modelDiscoveryTest(): Promise<void> {
  responses.push(jsonResponse({ models: [{ name: "models/gemini-3.7-flash", displayName: "Gemini 3.7 Flash", inputTokenLimit: 1_000_000, supportedGenerationMethods: ["generateContent"] }] }));
  const adapter = new GeminiAdapter(config("Google Gemini", "https://generativelanguage.googleapis.com/v1beta"));
  const models = await adapter.listModels(new AbortController().signal);
  check("native model discovery preserves Gemini's separate input limit", models[0]?.id === "gemini-3.7-flash" && models[0]?.maxInputTokens === 1_000_000 && models[0]?.contextLength === null);
}

async function incompleteToolStreamTest(): Promise<void> {
  const responseTool = `data: ${JSON.stringify({ type: "response.output_item.added", output_index: 0,
    item: { type: "function_call", call_id: "unfinished", name: "lookup", arguments: "{}" } })}\n\n`;
  const adapters = [
    { adapter: new OpenAiAdapter(config("OpenAI", "https://api.openai.com/v1")), payload: responseTool },
    { adapter: new ChatGptOAuthAdapter({ ...config("ChatGPT", "https://chatgpt.com/backend-api/codex"),
      oauthSession: { accessToken: "oauth-access-token", accountId: "chatgpt-account" },
    }), payload: responseTool },
    { adapter: new GeminiAdapter(config("Gemini", "https://generativelanguage.googleapis.com/v1beta")),
      payload: `data: ${JSON.stringify({ candidates: [{ content: { parts: [
        { functionCall: { id: "unfinished", name: "lookup", args: {} } },
      ] } }] })}\n\n` },
  ];
  for (const { adapter, payload } of adapters) {
    if (adapter.id === "chatgpt") {
      responses.push(jsonResponse({ models: [{ slug: "gpt-5.4-mini", visibility: "list", supported_in_api: true }] }));
    }
    responses.push(fragmentedResponse(payload));
    const events = await collect(adapter, request({ model: adapter.id === "chatgpt" ? "gpt-5.4-mini" : "test-model" }));
    check(`${adapter.id} never invents success when a tool stream ends without completion`,
      events.some((event) => event.type === "tool_call_delta") &&
      events.some((event) => event.type === "finish" && event.reason === null) &&
      !events.some((event) => event.type === "finish" && event.reason === "tool_calls"));
  }
}

async function rejectedToolResponseTest(): Promise<void> {
  for (const kind of ["openai", "chatgpt", "gemini"] as const) {
    const adapter = kind === "openai"
      ? new OpenAiAdapter(config("OpenAI", "https://api.openai.com/v1"))
      : kind === "gemini"
        ? new GeminiAdapter(config("Gemini", "https://generativelanguage.googleapis.com/v1beta"))
        : new ChatGptOAuthAdapter({ ...config("ChatGPT", "https://chatgpt.com/backend-api/codex"),
            oauthSession: { accessToken: "oauth-access-token", accountId: "chatgpt-account" } });
    for (const reason of ["length", "content_filter"] as const) {
      if (kind === "chatgpt" && reason === "length") {
        responses.push(jsonResponse({ models: [{ slug: "gpt-5.4-mini", visibility: "list", supported_in_api: true }] }));
      }
      const frames = kind === "gemini"
        ? [{ candidates: [{ content: { parts: [{ functionCall: { id: "call", name: "lookup", args: { key: "x" } } }] },
            finishReason: reason === "length" ? "MAX_TOKENS" : "SAFETY" }] }]
        : [
            { type: "response.output_item.added", output_index: 0,
              item: { type: "function_call", call_id: "call", name: "lookup", arguments: "" } },
            { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"key":"x"}' },
            { type: "response.incomplete", response: { status: "incomplete",
              incomplete_details: { reason: reason === "length" ? "max_output_tokens" : "content_filter" } } },
          ];
      responses.push(fragmentedResponse(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
      const events = await collect(adapter, request({ model: kind === "chatgpt" ? "gpt-5.4-mini" : "test-model" }));
      check(`${kind} preserves ${reason} even after a tool call`,
        events.some((event) => event.type === "finish" && event.reason === reason) &&
        !events.some((event) => event.type === "finish" && event.reason === "tool_calls"));
    }
  }
}

async function anthropicTruncatedStreamTest(): Promise<void> {
  const adapter = new AnthropicAdapter(config("Anthropic", "https://api.anthropic.com/v1"));
  responses.push(fragmentedResponse([
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call", name: "lookup", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"key":"x"}' } },
    { type: "message_delta", delta: { stop_reason: "tool_use" } },
  ].map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
  const events = await collect(adapter, request({ model: "claude-sonnet-5" }));
  check("Anthropic requires message_stop before confirming tool calls",
    events.some((event) => event.type === "finish" && event.reason === null) &&
    !events.some((event) => event.type === "finish" && event.reason === "tool_calls"));
}

async function geminiJsonSchemaTest(): Promise<void> {
  const adapter = new GeminiAdapter(config("Gemini", "https://generativelanguage.googleapis.com/v1beta"));
  const parameters = { type: "object", properties: {
    value: { description: "Any JSON value" },
    props: { type: "object", additionalProperties: true },
  }, required: ["value"], additionalProperties: false };
  responses.push(fragmentedResponse('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'));
  await collect(adapter, request({ tools: [{ name: "set_property", description: "Set a Roblox property", parameters }] }));
  const declarations = seen.at(-1)!.body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>;
  const declaration = declarations[0]!.functionDeclarations[0]!;
  check("Gemini uses JSON Schema for polymorphic values and dynamic property maps",
    JSON.stringify(declaration.parametersJsonSchema) === JSON.stringify(parameters) && !("parameters" in declaration));
}

async function openRouterReasoningReplayTest(): Promise<void> {
  const adapter = new OpenRouterAdapter(config("OpenRouter", "https://openrouter.ai/api/v1"));
  const details = [
    { type: "reasoning.summary", summary: "First ", id: "summary", index: 0, format: "openai-responses-v1" },
    { type: "reasoning.summary", summary: "step.", id: "summary", index: 0, format: "openai-responses-v1" },
    { type: "reasoning.text", text: "Use ", signature: null, id: "thought", index: 0, format: "anthropic-claude-v1" },
    { type: "reasoning.text", text: "a tool.", signature: "opaque-signature", id: "thought", index: 0, format: "anthropic-claude-v1" },
    { type: "reasoning.encrypted", data: "opaque-a", id: "encrypted-a", index: 0 },
    { type: "reasoning.encrypted", data: "opaque-b", id: "encrypted-b", index: 0 },
  ];
  const frames: unknown[] = details.map((detail) => ({ choices: [{ delta: { reasoning_details: [detail] } }] }));
  frames.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call", function: { name: "lookup", arguments: '{"key":"x"}' } }] }, finish_reason: "tool_calls" }] });
  responses.push(fragmentedResponse(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n"));
  const events = await collect(adapter, request());
  const replay = events.flatMap((event) => event.type === "reasoning_detail" ? [event.detail] : []);
  check("OpenRouter reassembles streamed reasoning blocks for tool continuation",
    replay.length === 4 && replay[0]?.summary === "First step." && replay[1]?.text === "Use a tool." &&
    replay[1]?.signature === "opaque-signature");
  check("OpenRouter preserves separate encrypted reasoning blobs byte for byte",
    JSON.stringify(replay.slice(-2)) === JSON.stringify(details.slice(-2)));
  check("OpenRouter still emits reasoning text incrementally",
    events.filter((event) => event.type === "reasoning_delta").map((event) => event.text).join("") === "First step.Use a tool.");
}

function capabilityCatalogTest(): void {
  const gemini37 = providerModel("gemini", "Google Gemini", "gemini-3.7-flash");
  const sonnet5 = providerModel("anthropic", "Anthropic", "claude-sonnet-5");
  check("Gemini 3.7 excludes its unsupported minimal thinking level", !gemini37.reasoningEfforts.includes("minimal") && gemini37.defaultReasoningEffort === "medium");
  check("Claude Sonnet 5 defaults to adaptive high effort", sonnet5.defaultReasoningEffort === "high" && sonnet5.reasoningEfforts.includes("xhigh") && sonnet5.reasoningEfforts.includes("max"));
}

async function requestTimeoutTest(): Promise<void> {
  const fakeFetch = globalThis.fetch;
  // Keep the smoke process alive long enough for the unref'd connection
  // deadline to fire while the fake fetch is pending.
  const keepAlive = setTimeout(() => undefined, 100);
  globalThis.fetch = ((_input: string | URL | Request, init: RequestInit = {}) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init.signal;
      if (!signal) return;
      const rejectAbort = () => reject(signal.reason);
      if (signal.aborted) rejectAbort();
      else signal.addEventListener("abort", rejectAbort, { once: true });
    })) as typeof fetch;
  try {
    await providerFetch(
      "openrouter",
      "OpenRouter",
      "https://openrouter.ai/api/v1/chat/completions",
      {},
      new AbortController().signal,
      5,
    );
    check("request timeout becomes a provider-specific diagnostic", false);
  } catch (error) {
    check(
      "request timeout becomes a provider-specific diagnostic",
        error instanceof ProviderError &&
        error.code === "request_timeout" &&
        error.message.includes("OpenRouter") &&
        error.retryable === true,
    );
  } finally {
    clearTimeout(keepAlive);
    globalThis.fetch = fakeFetch;
  }
}

async function responseBodyOutlivesConnectionDeadlineTest(): Promise<void> {
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      setTimeout(() => {
        controller.enqueue(new TextEncoder().encode("still streaming"));
        controller.close();
      }, 20);
    },
  }), { status: 200 })) as typeof fetch;
  try {
    const response = await providerFetch(
      "openrouter",
      "OpenRouter",
      "https://openrouter.ai/api/v1/chat/completions",
      {},
      new AbortController().signal,
      5,
    );
    check(
      "response bodies can stream past the connection deadline",
      await response.text() === "still streaming",
    );
  } finally {
    globalThis.fetch = fakeFetch;
  }
}

async function main(): Promise<void> {
  try {
    await compatibleAdaptersTest();
    await anthropicTest();
    await geminiTest();
    await openAiTest();
    await chatGptOAuthTest();
    await responseErrorsTest();
    await incompleteToolStreamTest();
    await rejectedToolResponseTest();
    await anthropicTruncatedStreamTest();
    await geminiJsonSchemaTest();
    await openRouterReasoningReplayTest();
    await modelDiscoveryTest();
    await requestTimeoutTest();
    await responseBodyOutlivesConnectionDeadlineTest();
    capabilityCatalogTest();
  } finally {
    globalThis.fetch = originalFetch;
  }
  console.log(`\nProvider smoke: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main();

async function responseErrorsTest(): Promise<void> {
  const adapters = [new OpenAiAdapter(config("OpenAI", "https://api.openai.com/v1")),
    new ChatGptOAuthAdapter({...config("ChatGPT", "https://chatgpt.com/backend-api/codex"),
      oauthSession: {accessToken: "fixture-token", accountId: "fixture-account"}})];
  const cases = [
    {event: {type: "error", error: {code: "context_length_exceeded", message: "Input exceeds the context window."}}, code: "context_length_exceeded", retryable: false},
    {event: {type: "error", code: "invalid_api_key", message: "Reconnect this account."}, code: "invalid_api_key", retryable: false},
    {event: {type: "response.failed", response: {error: {code: "server_error", message: "Temporarily unavailable."}}}, code: "server_error", retryable: true},
    {event: {type: "error", error: {type: "rate_limit_exceeded", message: "Try later."}}, code: "rate_limit_exceeded", retryable: true},
    {event: {type: "error", error: {code: "insufficient_quota", message: "Usage exhausted."}}, code: "insufficient_quota", retryable: false},
    {event: {type: "error"}, code: "stream_interrupted", retryable: true},
  ];
  for (const adapter of adapters) for (const fixture of cases) {
    if (adapter.id === "chatgpt" && fixture === cases[0]) {
      responses.push(jsonResponse({models: [{slug: "gpt-5.4-mini", visibility: "list", supported_in_api: true}]}));
    }
    responses.push(fragmentedResponse(`event: ${fixture.event.type}\ndata: ${JSON.stringify(fixture.event)}\n\n`,
      {"content-type": "text/event-stream", "x-request-id": "fixture-request"}));
    let error: unknown;
    try {await collect(adapter, request({model: adapter.id === "chatgpt" ? "gpt-5.4-mini" : "test-model"}));} catch (caught) {error = caught;}
    check(`${adapter.id} preserves and classifies ${fixture.code}`, error instanceof ProviderError &&
      error.code === fixture.code && error.retryable === fixture.retryable);
    const expectedMessage = fixture.event.error?.message ?? fixture.event.response?.error.message ?? fixture.event.message;
    check(`${adapter.id} keeps the upstream explanation for ${fixture.code}`, error instanceof ProviderError &&
      (expectedMessage ? error.message === expectedMessage : error.message.includes("without providing an error detail")));
    if (adapter.id === "chatgpt") check("ChatGPT stream failures retain request IDs", error instanceof ProviderError && error.requestId === "fixture-request");
  }
}
