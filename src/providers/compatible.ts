import { isOpenRouterCodingModel, isTextGenerationModel, providerModel } from "./catalog.js";
import {effectiveReasoningEffort} from "../host/modelReasoning.js";
import { joinUrl, parseJsonEvent, parseSse, providerFetch, providerHeaders } from "./http.js";
import { advertisedLimits, advertisedModelDetails, advertisedReasoning, compatibleCatalogMetadata, compatibleModelMetadata, zaiModelMetadata } from "./modelMetadata.js";
import { parseOpenRouterKey, type UsageReport } from "./usage.js";
import {
  ProviderError,
  emptyUsage,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type ProviderId,
  type ProviderModel,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ProviderUsage,
} from "./types.js";

interface CompatibleModel {
  [key: string]: unknown;
  id?: string;
  name?: string;
  owned_by?: string;
  created?: number;
  context_length?: number;
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
  reasoning?: {
    supported_efforts?: unknown;
    default_effort?: unknown;
    default_enabled?: unknown;
    mandatory?: unknown;
  };
  pricing?: { prompt?: string; completion?: string; input_cache_read?: string };
  expiration_date?: string;
}

interface CompatibleChunk {
  choices?: Array<{
    delta?: {
      content?: string;
      reasoning?: string;
      reasoning_content?: string;
      reasoning_details?: Array<Record<string, unknown>>;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  };
  error?: { code?: string | number; message?: string };
}

type CompatibleKind = "openrouter" | "zai" | "kimi" | "deepseek" | "compatible";

function usage(raw: CompatibleChunk["usage"]): ProviderUsage {
  return {
    ...emptyUsage(),
    promptTokens: raw?.prompt_tokens ?? 0,
    completionTokens: raw?.completion_tokens ?? 0,
    cachedTokens: raw?.prompt_tokens_details?.cached_tokens ?? 0,
    cacheWriteTokens: raw?.prompt_tokens_details?.cache_write_tokens ?? 0,
    reasoningTokens: raw?.completion_tokens_details?.reasoning_tokens ?? 0,
    totalTokens: raw?.total_tokens ?? 0,
    costUsd: raw?.cost ?? 0,
  };
}

function effort(value: ProviderRequest["reasoningEffort"]): "low" | "high" | "max" {
  if (value === "max") return "max";
  if (value === "none" || value === "minimal" || value === "low") return "low";
  return "high";
}

function wireTools(request: ProviderRequest) {
  return request.tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function wireMessages(request: ProviderRequest, kind: CompatibleKind): Array<Record<string, unknown>> {
  const result = request.messages.map((message) => {
    if (message.role === "system") {
      const cacheable = kind === "openrouter" && request.cache?.enabled && /^(?:anthropic|google|qwen)\//.test(request.model);
      return cacheable
        ? { role: "system", content: [{ type: "text", text: message.content, cache_control: { type: "ephemeral", ...(request.model.startsWith("anthropic/") ? { ttl: request.cache?.ttl } : {}) } }] }
        : { role: "system", content: message.content };
    }
    if (message.role === "assistant") {
      const result: Record<string, unknown> = { role: "assistant", content: message.content };
      if (message.tool_calls?.length) result.tool_calls = message.tool_calls;
      if (kind === "openrouter" && message.reasoning_details?.length) {
        result.reasoning_details = message.reasoning_details;
      }
      if (kind === "openrouter" && message.reasoning) result.reasoning = message.reasoning;
      if (kind === "zai" && message.reasoning) result.reasoning_content = message.reasoning;
      if (kind === "kimi" && message.reasoning) result.reasoning_content = message.reasoning;
      if (kind === "deepseek" && message.reasoning && message.tool_calls?.length) {
        result.reasoning_content = message.reasoning;
      }
      return result;
    }
    if (message.role === "tool") {
      return { role: "tool", tool_call_id: message.tool_call_id ?? "", content: message.content };
    }
    return { role: "user", content: message.images?.length
      ? [{ type: "text", text: message.content },
        ...message.images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.mediaType};base64,${image.data}` } }))]
      : message.content };
  });
  if (kind === "openrouter" && request.cache?.enabled && request.model.startsWith("anthropic/")) {
    const last = result.at(-1);
    if (last && typeof last.content === "string" && last.content.length > 0 && (last.role === "user" || last.role === "tool")) {
      last.content = [{type: "text", text: last.content, cache_control: {type: "ephemeral", ttl: request.cache.ttl}}] as unknown as typeof last.content;
    }
  }
  return result;
}

function appendReasoningDetail(details: Array<Record<string, unknown>>, delta: Record<string, unknown>): void {
  const previous = details.at(-1);
  const field = delta.type === "reasoning.text" ? "text"
    : delta.type === "reasoning.summary" ? "summary" : undefined;
  // A logical text/summary block arrives in many SSE fragments. Replaying
  // each as its own block breaks upstream thinking/signature validation.
  // Encrypted blocks remain discrete opaque values, even with equal indexes.
  if (field && previous && previous.type === delta.type &&
      (!previous.id || !delta.id || previous.id === delta.id) &&
      (!previous.format || !delta.format || previous.format === delta.format)) {
    previous[field] = `${typeof previous[field] === "string" ? previous[field] : ""}${typeof delta[field] === "string" ? delta[field] : ""}`;
    if (!previous.signature && delta.signature) previous.signature = delta.signature;
    for (const [key, value] of Object.entries(delta)) {
      if (previous[key] === undefined || previous[key] === null) previous[key] = value;
    }
  } else {
    details.push({ ...delta });
  }
}

abstract class CompatibleAdapter implements ProviderAdapter {
  abstract readonly id: ProviderId;
  abstract readonly kind: CompatibleKind;
  readonly displayName: string;

  constructor(protected readonly config: ProviderAdapterConfig) {
    this.displayName = config.displayName;
  }

  protected headers(requestHeaders?: Record<string, string>): Headers {
    return providerHeaders(requestHeaders, {
      ...(this.config.apiKey && this.config.apiKey !== "wright-not-configured" ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
      "Content-Type": "application/json",
    });
  }

  protected body(request: ProviderRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model,
      messages: wireMessages(request, this.kind),
      stream: true,
    };
    if (request.tools.length > 0) body.tools = wireTools(request);
    if (request.maxOutputTokens !== undefined) body.max_tokens = request.maxOutputTokens;
    return body;
  }

  protected chatUrl(): string {
    return joinUrl(this.config.baseUrl, "chat/completions");
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    const response = await providerFetch(
      this.id,
      this.displayName,
      this.chatUrl(),
      {
        method: "POST",
        headers: this.headers(request.headers),
        body: JSON.stringify(this.body(request)),
      },
      signal,
      request.timeoutMs,
    );
    const reasoningDetails: Array<Record<string, unknown>> = [];
    for await (const frame of parseSse(response)) {
      if (frame.data.trim() === "[DONE]") break;
      const chunk = parseJsonEvent<CompatibleChunk>(this.id, frame.data);
      yield { type: "activity" };
      if (chunk.error) {
        throw new ProviderError({
          provider: this.id,
          code: chunk.error.code === undefined ? undefined : String(chunk.error.code),
          message: chunk.error.message?.trim() || `${this.displayName} ended the stream with an error.`,
          retryable: false,
        });
      }
      if (chunk.usage) yield { type: "usage", usage: usage(chunk.usage) };
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      if (delta?.reasoning_details) {
        for (const detail of delta.reasoning_details) appendReasoningDetail(reasoningDetails, detail);
      }
      const reasoning = delta?.reasoning_content ?? delta?.reasoning ?? delta?.reasoning_details
        ?.map((detail) => detail.summary ?? detail.text ?? detail.thinking)
        .filter((value): value is string => typeof value === "string")
        .join("");
      if (reasoning) yield { type: "reasoning_delta", text: reasoning };
      if (delta?.tool_calls) {
        for (const call of delta.tool_calls) {
          yield {
            type: "tool_call_delta",
            index: call.index ?? 0,
            id: call.id,
            name: call.function?.name,
            arguments: call.function?.arguments,
          };
        }
      }
      if (delta?.content) yield { type: "text_delta", text: delta.content };
      if (choice?.finish_reason != null) yield { type: "finish", reason: choice.finish_reason };
    }
    for (const detail of reasoningDetails) yield { type: "reasoning_detail", detail };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const endpoint = new URL(joinUrl(this.config.baseUrl, "models"));
    if (this.id === "openrouter") {
      endpoint.searchParams.set("sort", "most-popular");
      endpoint.searchParams.set("output_modalities", "text");
      // Category rankings can omit new releases and general-purpose coding
      // models. Fetch the full catalog and validate agent capabilities locally.
      // Omit limit/offset so OpenRouter returns every matching model.
    }
    const response = await providerFetch(
      this.id,
      this.displayName,
      endpoint,
      { headers: this.headers(), ...(this.id === "openrouter" ? { cache: "no-store" as const } : {}) },
      signal,
      15_000,
    );
    const body = await response.json() as { data?: CompatibleModel[]; models?: CompatibleModel[] };
    const rows = body.data ?? body.models ?? [];
    const models = rows.flatMap((raw) => {
      if (!raw.id) return [];
      if (this.id === "openrouter" ? !isOpenRouterCodingModel(raw) : !isTextGenerationModel(raw.id)) return [];
      const expired = raw.expiration_date ? Date.parse(raw.expiration_date) < Date.now() : false;
      return [providerModel(this.id, this.displayName, raw.id, {
        name: raw.name,
        createdAt: typeof raw.created === "number" ? raw.created * 1_000 : null,
        ...advertisedLimits(raw, endpoint.toString()),
        ...advertisedModelDetails(raw),
        supportedParameters: raw.supported_parameters,
        reasoning: advertisedReasoning(raw),
        deprecated: expired,
      })];
    });
    const catalog = models.filter((model) => !model.deprecated);
    return this.id === "compatible" ? compatibleCatalogMetadata(catalog, this.config, signal) : catalog;
  }
  requestInput(request: ProviderRequest): unknown { return this.body(request); }
  async getModel(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
    if (this.id === "compatible") return compatibleModelMetadata(model, this.config, signal);
    return this.id === "zai" && model.metadata?.status !== "verified" ? zaiModelMetadata(model, signal) : model;
  }
}

export class GenericCompatibleAdapter extends CompatibleAdapter {
  readonly id = "compatible" as const;
  readonly kind = "compatible" as const;
  protected override body(request: ProviderRequest): Record<string, unknown> {
    const body = super.body(request);
    if (request.reasoningEffort && request.configureReasoningEffort) body.reasoning_effort = request.reasoningEffort;
    return body;
  }
  override async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    try { return await super.listModels(signal); }
    catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof ProviderError && [404, 405, 501].includes(error.status ?? 0)) return [];
      throw error;
    }
  }
}

export class OpenRouterAdapter extends CompatibleAdapter {
  readonly id = "openrouter" as const;
  readonly kind = "openrouter" as const;

  protected override headers(requestHeaders?: Record<string, string>): Headers {
    const headers = super.headers(requestHeaders);
    if (this.config.siteUrl) headers.set("HTTP-Referer", this.config.siteUrl);
    if (this.config.appTitle) headers.set("X-OpenRouter-Title", this.config.appTitle);
    return headers;
  }

  protected override body(request: ProviderRequest): Record<string, unknown> {
    const body = super.body(request);
    body.stream_options = { include_usage: true };
    body.session_id = request.sessionId;
    if (
      request.temperature !== undefined &&
      !request.reasoningEffort &&
      !request.modelInfo?.supportsReasoning &&
      !/^anthropic\//.test(request.model)
    ) body.temperature = request.temperature;
    body.provider = { ...request.providerPreferences, ...(request.tools.length ? { require_parameters: true } : {}) };
    if (request.serviceTier) body.service_tier = request.serviceTier;
    if (request.reasoningEffort && request.configureReasoningEffort) {
      body.reasoning = { effort: request.reasoningEffort, exclude: false };
    }
    return body;
  }

  /** The key's own spend and limit. Asked of openrouter.ai only, never a custom base URL. */
  async usage(signal: AbortSignal): Promise<UsageReport | null> {
    let base: URL;
    try { base = new URL(this.config.baseUrl); } catch { return null; }
    if (base.hostname !== "openrouter.ai" || !this.config.apiKey || this.config.apiKey === "wright-not-configured") return null;
    try {
      const response = await fetch("https://openrouter.ai/api/v1/key", {
        headers: this.headers(), redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok) return { windows: [], source: "live", note: `OpenRouter's key page answered ${response.status}.` };
      return parseOpenRouterKey(await response.json());
    } catch (error) {
      if (signal.aborted) throw error;
      return { windows: [], source: "live", note: "OpenRouter's key page could not be reached." };
    }
  }
}

export class ZaiAdapter extends CompatibleAdapter {
  readonly id = "zai" as const;
  readonly kind = "zai" as const;

  protected override headers(requestHeaders?: Record<string, string>): Headers {
    const headers = super.headers(requestHeaders);
    headers.set("Accept-Language", "en-US,en");
    return headers;
  }

  protected override body(request: ProviderRequest): Record<string, unknown> {
    const body = super.body(request);
    body.tool_stream = true;
    const capabilities = request.modelInfo ?? providerModel(this.id, this.displayName, request.model);
    const resolved = effectiveReasoningEffort(request.reasoningEffort, capabilities);
    const enabled = resolved !== "none";
    body.thinking = { type: enabled ? "enabled" : "disabled", clear_thinking: !enabled };
    if (enabled && request.configureReasoningEffort && capabilities.reasoningEfforts.some((value) => value === "low" || value === "max")) {
      body.reasoning_effort = effort(resolved);
    }
    if (!enabled && request.temperature !== undefined) body.temperature = Math.min(1, Math.max(0, request.temperature));
    return body;
  }
}

export class KimiAdapter extends CompatibleAdapter {
  readonly id = "kimi" as const;
  readonly kind = "kimi" as const;

  protected override body(request: ProviderRequest): Record<string, unknown> {
    const body = super.body(request);
    if (request.tools.length > 0) {
      body.tools = (body.tools as Array<{ type: string; function: Record<string, unknown> }>).map((tool) => ({
        ...tool,
        function: { ...tool.function, strict: false },
      }));
    }
    const model = request.model.toLowerCase();
    const capabilities = request.modelInfo ?? providerModel(this.id, this.displayName, request.model);
    if (/^kimi-k(?:[3-9]|\d{2,})(?:\.|-|$)/.test(model) || (capabilities.reasoningMandatory && capabilities.reasoningEfforts.length > 0)) {
      if (request.reasoningEffort && request.configureReasoningEffort) {
        body.reasoning_effort = effort(effectiveReasoningEffort(request.reasoningEffort, capabilities));
      }
    } else if (/^kimi-k2\.[7-9](?:\.|-|$)/.test(model)) {
      body.thinking = { type: "enabled", keep: "all" };
    } else if (/^kimi-k2\.[56](?:\.|-|$)/.test(model)) {
      body.thinking = request.reasoningEffort === "none"
        ? { type: "disabled" }
        : { type: "enabled", keep: "all" };
    }
    return body;
  }
}

export class DeepSeekAdapter extends CompatibleAdapter {
  readonly id = "deepseek" as const;
  readonly kind = "deepseek" as const;

  protected override body(request: ProviderRequest): Record<string, unknown> {
    const body = super.body(request);
    const capabilities = request.modelInfo ?? providerModel(this.id, this.displayName, request.model);
    if (!capabilities.supportsReasoning) {
      if (request.temperature !== undefined) body.temperature = request.temperature;
      return body;
    }
    const resolved = effectiveReasoningEffort(request.reasoningEffort, capabilities);
    const enabled = resolved !== "none";
    body.thinking = { type: enabled ? "enabled" : "disabled" };
    if (enabled && request.configureReasoningEffort && capabilities.reasoningEfforts.some((value) => value === "low" || value === "max")) {
      body.reasoning_effort = effort(resolved);
    }
    if (!enabled && request.temperature !== undefined) body.temperature = request.temperature;
    return body;
  }
}
