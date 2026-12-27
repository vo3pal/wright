import { providerModel } from "./catalog.js";
import { joinUrl, parseJsonEvent, parseSse, providerFetch, providerHeaders } from "./http.js";
import { claudeReasoningCapabilities, effectiveReasoningEffort } from "../host/modelReasoning.js";
import { advertisedLimits, advertisedModelDetails, advertisedReasoning } from "./modelMetadata.js";
import {
  ProviderError,
  emptyUsage,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type ProviderModel,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ProviderUsage,
} from "./types.js";

function modelHints(raw: Record<string, unknown>, source: string) {
  const limits = advertisedLimits(raw, source);
  const capabilities = raw.capabilities as {effort?: {supported?: boolean}; thinking?: {supported?: boolean; types?: {adaptive?: {supported?: boolean}}}} | undefined;
  const reasoning = advertisedReasoning(raw);
  return {...limits, contextLength: limits.contextLength ?? limits.maxInputTokens,
    ...advertisedModelDetails(raw), reasoning: reasoning ? {...reasoning,
      default_effort: reasoning.default_effort ?? claudeReasoningCapabilities(String(raw.id)).defaultReasoningEffort} : undefined,
    thinkingMode: capabilities?.thinking?.types?.adaptive?.supported === true ? "adaptive" as const : capabilities?.thinking?.supported === true ? "enabled" as const : capabilities?.thinking?.supported === false ? "disabled" as const : undefined,
    supportsEffortControl: capabilities?.effort?.supported,
    name: typeof raw.display_name === "string" ? raw.display_name : undefined,
    createdAt: typeof raw.created_at === "string" ? Date.parse(raw.created_at) : null,
    deprecated: raw.lifecycle === "retired" || raw.lifecycle === "deprecated"};
}

interface AnthropicEvent {
  type?: string;
  index?: number;
  message?: { usage?: AnthropicUsage };
  content_block?: Record<string, unknown>;
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: AnthropicUsage;
  error?: { type?: string; message?: string };
}

interface AnthropicUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

function toolInput(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function messages(request: ProviderRequest): Array<Record<string, unknown>> {
  const result: Array<{ role: "user" | "assistant"; content: Array<Record<string, unknown>> }> = [];
  const append = (role: "user" | "assistant", blocks: Array<Record<string, unknown>>) => {
    const previous = result[result.length - 1];
    if (previous?.role === role) previous.content.push(...blocks);
    else result.push({ role, content: blocks });
  };

  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      // Pictures follow the text; after a tool batch they share its user turn.
      append("user", [{ type: "text", text: message.content },
        ...(message.images ?? []).map((image) => ({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } }))]);
      continue;
    }
    if (message.role === "tool") {
      append("user", [{
        type: "tool_result",
        tool_use_id: message.tool_call_id ?? "",
        content: message.content,
        ...(message.tool_outcome?.ok === false ? { is_error: true } : {}),
      }]);
      continue;
    }
    if (message.provider_items?.provider === "anthropic" && message.provider_items.model === request.model) {
      append("assistant", message.provider_items.items.map((item) => ({ ...item })));
      continue;
    }
    const blocks: Array<Record<string, unknown>> = [];
    for (const detail of message.reasoning_details ?? []) {
      if (detail.type === "anthropic_block" && detail.block && typeof detail.block === "object") {
        blocks.push(detail.block as Record<string, unknown>);
      }
    }
    if (message.content) blocks.push({ type: "text", text: message.content });
    for (const call of message.tool_calls ?? []) {
      blocks.push({
        type: "tool_use",
        id: call.id,
        name: call.function.name,
        input: toolInput(call.function.arguments),
      });
    }
    if (blocks.length > 0) append("assistant", blocks);
  }
  return result;
}

function budget(request: ProviderRequest, maxTokens: number): number {
  const desired = request.reasoningEffort === "low"
    ? 1_024
    : request.reasoningEffort === "medium"
      ? 4_096
      : request.reasoningEffort === "high"
        ? 8_192
        : 12_288;
  return Math.max(1_024, Math.min(desired, maxTokens - 1_024));
}

function usesAdaptiveThinking(model: string): boolean {
  const id = model.toLowerCase();
  if (/claude-mythos-preview/.test(id)) return true;
  const parsed = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?(?:-|$)/.exec(id);
  if (!parsed) return false;
  const family = parsed[1]!;
  const major = Number(parsed[2]);
  const minor = parsed[3] ? Number(parsed[3]) : 0;
  return major >= 6
    || (major === 5 && (family !== "haiku" || minor >= 5))
    || (major === 4 && minor >= 6 && (family === "opus" || family === "sonnet"));
}

function adaptiveEffort(value: ProviderRequest["reasoningEffort"]): "low" | "medium" | "high" | "xhigh" | "max" {
  if (value === "max" || value === "xhigh" || value === "high" || value === "medium" || value === "low") {
    return value;
  }
  return "low";
}

function mapStopReason(reason: string | null | undefined): string | null {
  if (reason === "pause_turn") return "reasoning_pause";
  if (reason === "end_turn" || reason === "stop_sequence") return "stop";
  if (reason === "max_tokens" || reason === "model_context_window_exceeded") return "length";
  if (reason === "tool_use") return "tool_calls";
  if (reason === "refusal") return "content_filter";
  return reason ?? null;
}

function normalizedUsage(value: AnthropicUsage): ProviderUsage {
  const promptTokens = (value.input_tokens ?? 0) + (value.cache_read_input_tokens ?? 0) + (value.cache_creation_input_tokens ?? 0);
  const completionTokens = value.output_tokens ?? 0;
  return {
    ...emptyUsage(),
    promptTokens,
    completionTokens,
    cachedTokens: value.cache_read_input_tokens ?? 0,
    cacheWriteTokens: value.cache_creation_input_tokens ?? 0,
    totalTokens: promptTokens + completionTokens,
  };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = "anthropic" as const;
  readonly displayName: string;

  constructor(private readonly config: ProviderAdapterConfig) {
    this.displayName = config.displayName;
  }

  private headers(extra?: Record<string, string>): Headers {
    return providerHeaders(extra, {
      "x-api-key": this.config.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json",
    });
  }

  private body(request: ProviderRequest): Record<string, unknown> {
    const maxTokens = Math.max(1, request.maxOutputTokens ?? 16_000);
    const system = request.messages.find((message) => message.role === "system")?.content;
    const body: Record<string, unknown> = {
      model: request.model,
      max_tokens: maxTokens,
      messages: messages(request),
      tools: request.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        eager_input_streaming: true,
      })),
      stream: true,
    };
    if (system) {
      body.system = request.cache?.enabled
        ? [{ type: "text", text: system, cache_control: { type: "ephemeral", ttl: request.cache.ttl } }]
        : system;
    }
    // Automatic caching moves the history breakpoint forward after tool results.
    // The explicit system marker keeps the static instructions reusable too.
    if (request.cache?.enabled) body.cache_control = { type: "ephemeral", ttl: request.cache.ttl };
    const resolvedEffort = effectiveReasoningEffort(request.reasoningEffort, request.modelInfo ?? claudeReasoningCapabilities(request.model));
    const reasoning = resolvedEffort !== "none";
    if (request.modelInfo?.thinkingMode === "adaptive" || (!request.modelInfo?.thinkingMode && usesAdaptiveThinking(request.model))) {
      body.thinking = reasoning
        ? { type: "adaptive", display: "summarized" }
        : { type: "disabled" };
      if (reasoning && request.configureReasoningEffort && request.modelInfo?.supportsEffortControl !== false) {
        body.output_config = { effort: adaptiveEffort(resolvedEffort) };
      }
    } else if (reasoning && request.modelInfo?.thinkingMode !== "disabled") {
      const thinkingBudget = budget(request, Math.max(maxTokens, 2_048));
      // Anthropic rejects requests where max_tokens <= thinking.budget_tokens.
      body.max_tokens = Math.max(maxTokens, thinkingBudget + 1_024);
      body.thinking = { type: "enabled", budget_tokens: thinkingBudget };
    } else if (request.temperature !== undefined) {
      body.temperature = Math.min(1, Math.max(0, request.temperature));
    }
    // Effort also applies to enabled (budget-based) thinking, e.g. Opus 4.5.
    if (reasoning && request.configureReasoningEffort &&
      (request.modelInfo?.supportsEffortControl === true || /claude-opus-4-5(?:-|$)/i.test(request.model))) {
      body.output_config = {effort: adaptiveEffort(resolvedEffort)};
    }
    return body;
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    const response = await providerFetch(
      this.id,
      this.displayName,
      joinUrl(this.config.baseUrl, "messages"),
      {
        method: "POST",
        headers: this.headers(request.headers),
        body: JSON.stringify(this.body(request)),
      },
      signal,
      request.timeoutMs,
    );
    const blocks = new Map<number, Record<string, unknown>>();
    const toolJson = new Map<number, string>();
    let currentUsage: AnthropicUsage = {};
    let finish: string | null = null;
    let stopped = false;

    for await (const frame of parseSse(response)) {
      const event = parseJsonEvent<AnthropicEvent>(this.id, frame.data);
      const type = event.type ?? frame.event;
      yield { type: "activity" };
      if (type === "error") {
        throw new ProviderError({
          provider: this.id,
          code: event.error?.type,
          message: event.error?.message?.trim() || "Anthropic ended the stream with an error.",
          retryable: event.error?.type === "overloaded_error",
        });
      }
      if (type === "message_start") {
        currentUsage = { ...currentUsage, ...event.message?.usage };
      } else if (type === "content_block_start") {
        const index = event.index ?? 0;
        const block = { ...event.content_block };
        blocks.set(index, block);
        if (block.type === "tool_use") {
          yield {
            type: "tool_call_delta",
            index,
            id: typeof block.id === "string" ? block.id : undefined,
            name: typeof block.name === "string" ? block.name : undefined,
          };
        }
      } else if (type === "content_block_delta") {
        const index = event.index ?? 0;
        const block = blocks.get(index);
        if (event.delta?.type === "text_delta" && event.delta.text) {
          if (block) block.text = `${typeof block.text === "string" ? block.text : ""}${event.delta.text}`;
          yield { type: "text_delta", text: event.delta.text };
        } else if (event.delta?.type === "thinking_delta" && event.delta.thinking) {
          if (block) block.thinking = `${typeof block.thinking === "string" ? block.thinking : ""}${event.delta.thinking}`;
          yield { type: "reasoning_delta", text: event.delta.thinking };
        } else if (event.delta?.type === "signature_delta" && event.delta.signature && block) {
          block.signature = `${typeof block.signature === "string" ? block.signature : ""}${event.delta.signature}`;
        } else if (event.delta?.type === "input_json_delta" && event.delta.partial_json) {
          toolJson.set(index, (toolJson.get(index) ?? "") + event.delta.partial_json);
          yield { type: "tool_call_delta", index, arguments: event.delta.partial_json };
        }
      } else if (type === "content_block_stop") {
        const block = blocks.get(event.index ?? 0);
        if (block?.type === "thinking" || block?.type === "redacted_thinking") {
          yield { type: "reasoning_detail", detail: { type: "anthropic_block", block } };
        }
      } else if (type === "message_delta") {
        currentUsage = { ...currentUsage, ...event.usage };
        if (event.delta?.stop_reason !== undefined) finish = mapStopReason(event.delta.stop_reason);
      } else if (type === "message_stop") {
        for (const [index, json] of toolJson) {
          const block = blocks.get(index);
          if (block) block.input = toolInput(json);
        }
        yield { type: "continuation", items: [...blocks.entries()].sort(([a], [b]) => a - b).map(([, block]) => block) };
        yield { type: "usage", usage: normalizedUsage(currentUsage) };
        yield { type: "finish", reason: finish };
        stopped = true;
      }
    }
    if (!stopped) yield { type: "finish", reason: null };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const models: ProviderModel[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
    const endpoint = new URL(joinUrl(this.config.baseUrl, "models"));
    endpoint.searchParams.set("limit", "1000");
    if (cursor) endpoint.searchParams.set("after_id", cursor);
    const response = await providerFetch(
      this.id,
      this.displayName,
      endpoint,
      { headers: this.headers() },
      signal,
      15_000,
    );
    const body = await response.json() as {
      data?: Array<Record<string, unknown> & { id?: string; display_name?: string; created_at?: string }>;
      has_more?: boolean; last_id?: string;
    };
    models.push(...(body.data ?? []).flatMap((raw) => raw.id
      ? [providerModel(this.id, this.displayName, raw.id, modelHints(raw, endpoint.toString()))]
      : []));
    cursor = body.has_more ? body.last_id : undefined;
    if (body.has_more && !cursor) throw new Error("Anthropic model catalog omitted its next pagination cursor.");
    if (cursor && cursors.has(cursor)) throw new Error("Anthropic model catalog repeated a pagination cursor.");
    if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  }
  requestInput(request: ProviderRequest): unknown { return this.body(request); }
  async getModel(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
    const endpoint = joinUrl(this.config.baseUrl, `models/${encodeURIComponent(model.id)}`);
    const response = await providerFetch(this.id, this.displayName, endpoint, {headers: this.headers()}, signal, 8_000);
    const raw = await response.json() as Record<string, unknown>;
    return {...model, ...providerModel(this.id, this.displayName, model.id, modelHints(raw, endpoint))};
  }
  async countInputTokens(request: ProviderRequest, signal: AbortSignal): Promise<number | undefined> {
    const body = this.body(request);
    const response = await providerFetch(this.id, this.displayName, joinUrl(this.config.baseUrl, "messages/count_tokens"),
      {method: "POST", headers: this.headers(), body: JSON.stringify({model: request.model, system: body.system, messages: body.messages, tools: body.tools, thinking: body.thinking})}, signal, 10_000);
    const value = await response.json() as {input_tokens?: number};
    return typeof value.input_tokens === "number" && value.input_tokens >= 0 ? value.input_tokens : undefined;
  }
}
