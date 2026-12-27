import OpenAI from "openai";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses";
import { resolveReasoningCapabilities } from "../host/modelReasoning.js";
import { isTextGenerationModel, providerModel } from "./catalog.js";
import { providerFetch, providerHeaders, responseStreamError } from "./http.js";
import { advertisedLimits, advertisedModelDetails, advertisedReasoning, compatibleCatalogMetadata, compatibleModelMetadata, enrichModelCatalog, openAiModelMetadata } from "./modelMetadata.js";
import { nativeCompactionResult } from "./nativeCompaction.js";
import { openAiPricingTiers, openAiSpeeds } from "./serviceTiers.js";
import {
  ProviderError,
  emptyUsage,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type ProviderModel,
  type ProviderRequest,
  type ProviderStreamEvent,
  type ProviderId,
} from "./types.js";

async function* responseEvents<T>(stream: AsyncIterable<T>, provider: ProviderId, displayName: string): AsyncGenerator<T> {
  try { yield* stream; }
  catch (error) {
    // The SDK throws nested SSE errors before our event parser sees them.
    if (error instanceof OpenAI.APIError && error.status === undefined) {
      throw responseStreamError(provider, displayName, error, error.headers ? {headers: error.headers} : undefined);
    }
    throw error;
  }
}

interface ResponseEvent {
  type?: string;
  delta?: string;
  output_index?: number;
  item_id?: string;
  summary_index?: number;
  item?: Record<string, unknown>;
  response?: {
    status?: string;
    error?: { code?: string; message?: string } | null;
    incomplete_details?: { reason?: string } | null;
    output?: Array<Record<string, unknown>>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
      output_tokens_details?: { reasoning_tokens?: number };
    };
  };
  code?: string;
  message?: string;
}

function tools(request: ProviderRequest) {
  return request.tools.map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    strict: false,
  }));
}

function input(request: ProviderRequest, provider = "openai"): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      items.push({ role: "user", content: message.images?.length
        ? [{ type: "input_text", text: message.content },
          ...message.images.map((image) => ({ type: "input_image", image_url: `data:${image.mediaType};base64,${image.data}` }))]
        : message.content });
      continue;
    }
    if (message.role === "tool") {
      items.push({
        type: "function_call_output",
        call_id: message.tool_call_id ?? "",
        output: message.content,
      });
      continue;
    }
    if (message.provider_items?.provider === provider && message.provider_items.model === request.model) {
      items.push(...message.provider_items.items);
      continue;
    }
    for (const detail of message.reasoning_details ?? []) {
      if (detail.type === "openai_reasoning" && detail.item && typeof detail.item === "object") {
        items.push(detail.item as Record<string, unknown>);
      }
    }
    if (message.content) {
      items.push({
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: message.content }],
      });
    }
    for (const call of message.tool_calls ?? []) {
      items.push({
        type: "function_call",
        call_id: call.id,
        name: call.function.name,
        arguments: call.function.arguments,
      });
    }
  }
  return items;
}

function finishReason(event: ResponseEvent, sawToolCall: boolean): string {
  const reason = event.response?.incomplete_details?.reason;
  if (reason === "max_output_tokens") return "length";
  if (reason === "content_filter") return "content_filter";
  if (event.response?.status !== "completed") return "error";
  return sawToolCall ? "tool_calls" : "stop";
}

export class OpenAiAdapter implements ProviderAdapter {
  private readonly compactionUnavailable = new Set<string>();
  readonly id: "openai" | "compatible";
  readonly displayName: string;

  constructor(private readonly config: ProviderAdapterConfig, id: "openai" | "compatible" = "openai") {
    this.id = id;
    this.displayName = config.displayName;
  }

  private headers(extra?: Record<string, string>): Headers {
    return providerHeaders(extra, {
      Authorization: `Bearer ${this.config.apiKey}`,
      "Content-Type": "application/json",
    });
  }

  private client(signal: AbortSignal, timeoutMs: number): OpenAI {
    return new OpenAI({
      // The SDK requires a nonempty key even for unauthenticated local servers.
      // The transport below removes Authorization before anything is sent.
      apiKey: this.id === "compatible" && !this.config.apiKey ? "wright-not-configured" : this.config.apiKey,
      baseURL: this.config.baseUrl,
      defaultHeaders: this.headers(),
      // The agent owns retries and attempt retraction. SDK retries would
      // otherwise hide a second request from the turn lifecycle.
      maxRetries: 0,
      fetch: async (url, init) => {
        if (this.id === "compatible" && (!this.config.apiKey || this.config.apiKey === "wright-not-configured")) {
          const headers = new Headers(init?.headers); headers.delete("Authorization");
          init = { ...init, headers };
        }
        return providerFetch(this.id, this.displayName, String(url), init as RequestInit, signal, timeoutMs);
      },
    });
  }

  private async sdkRequest<T>(request: () => PromiseLike<T>): Promise<T> {
    try { return await request(); }
    catch (error) {
      // The SDK wraps custom transport errors; retain actionable status,
      // retry-after and cancellation details for the agent.
      if (error instanceof Error && error.cause instanceof Error) throw error.cause;
      throw error;
    }
  }

  private body(request: ProviderRequest): Record<string, unknown> {
    const system = request.messages.find((message) => message.role === "system")?.content;
    const body: Record<string, unknown> = {
      model: request.model,
      input: input(request, this.id),
      tools: tools(request),
      stream: true,
      store: false,
      ...(this.id === "openai" ? { include: ["reasoning.encrypted_content"] } : {}),
    };
    if (system) body.instructions = system;
    if (request.maxOutputTokens !== undefined) body.max_output_tokens = request.maxOutputTokens;
    if (request.reasoningEffort && request.configureReasoningEffort) {
      body.reasoning = {
        effort: request.reasoningEffort,
        ...(this.id === "openai" && request.reasoningEffort !== "none" ? { summary: "auto" } : {}),
      };
    } else if (
      this.id === "openai" &&
      request.temperature !== undefined &&
      !(request.modelInfo ?? resolveReasoningCapabilities(request.model, undefined, false)).supportsReasoning
    ) {
      body.temperature = request.temperature;
    }
    if (request.cache?.enabled && this.id === "openai") {
      body.prompt_cache_key = `wright:${request.conversationId ?? request.sessionId}:${request.model}`;
      if (/^gpt-(?:5\.[6-9]|5\.\d{2,}|[6-9]|\d{2,})/.test(request.model)) body.prompt_cache_options = { mode: "implicit", ttl: "30m" };
    }
    if (request.serviceTier && this.id === "openai") body.service_tier = request.serviceTier;
    return body;
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    const client = this.client(signal, request.timeoutMs);
    const response = await this.sdkRequest(() => client.responses.create(
      this.body(request) as unknown as ResponseCreateParamsStreaming,
      { signal, headers: this.headers(request.headers) },
    ));
    const argumentIndexes = new Set<number>();
    const reasoningItems = new Set<string>();
    const outputItems = new Map<number, Record<string, unknown>>();
    let reasoningSection: string | null = null;
    let sawToolCall = false;
    let finished = false;

    for await (const frame of responseEvents(response, this.id, this.displayName)) {
      const event = frame as unknown as ResponseEvent;
      const type = event.type;
      yield { type: "activity" };
      if (type === "response.output_item.done" && event.item) outputItems.set(event.output_index ?? outputItems.size, event.item);
      if (type === "error" || type === "response.failed") {
        throw responseStreamError(this.id, "OpenAI", event);
      }
      if (type === "response.output_text.delta" && event.delta) {
        yield { type: "text_delta", text: event.delta };
      } else if ((type === "response.reasoning_summary_text.delta" || type === "response.reasoning_text.delta") && event.delta) {
        const section = `${type}:${event.item_id ?? event.output_index ?? 0}:${event.summary_index ?? 0}`;
        const separator = reasoningSection !== null && reasoningSection !== section ? "\n\n" : "";
        reasoningSection = section;
        yield { type: "reasoning_delta", text: separator + event.delta };
      } else if (type === "response.output_item.added" && event.item?.type === "function_call") {
        sawToolCall = true;
        yield {
          type: "tool_call_delta",
          index: event.output_index ?? 0,
          id: typeof event.item.call_id === "string" ? event.item.call_id : undefined,
          name: typeof event.item.name === "string" ? event.item.name : undefined,
        };
      } else if (type === "response.function_call_arguments.delta" && event.delta) {
        const index = event.output_index ?? 0;
        argumentIndexes.add(index);
        yield { type: "tool_call_delta", index, arguments: event.delta };
      } else if (type === "response.output_item.done" && event.item?.type === "function_call") {
        sawToolCall = true;
        const index = event.output_index ?? 0;
        if (!argumentIndexes.has(index) && typeof event.item.arguments === "string") {
          yield { type: "tool_call_delta", index, arguments: event.item.arguments };
        }
      } else if (type === "response.output_item.done" && event.item?.type === "reasoning") {
        const itemId = typeof event.item.id === "string" ? event.item.id : JSON.stringify(event.item);
        if (!reasoningItems.has(itemId)) {
          reasoningItems.add(itemId);
          yield { type: "reasoning_detail", detail: { type: "openai_reasoning", item: event.item } };
        }
      } else if (type === "response.completed" || type === "response.incomplete") {
        yield { type: "continuation", items: event.response?.output ?? [...outputItems.entries()].sort(([a], [b]) => a - b).map(([, item]) => item) };
        const raw = event.response?.usage;
        if (raw) {
          yield {
            type: "usage",
            usage: {
              ...emptyUsage(),
              promptTokens: raw.input_tokens ?? 0,
              completionTokens: raw.output_tokens ?? 0,
              cachedTokens: raw.input_tokens_details?.cached_tokens ?? 0,
              cacheWriteTokens: raw.input_tokens_details?.cache_write_tokens ?? 0,
              reasoningTokens: raw.output_tokens_details?.reasoning_tokens ?? 0,
              totalTokens: raw.total_tokens ?? 0,
            },
          };
        }
        for (const item of event.response?.output ?? []) {
          if (item.type !== "reasoning") continue;
          const itemId = typeof item.id === "string" ? item.id : JSON.stringify(item);
          if (!reasoningItems.has(itemId)) {
            reasoningItems.add(itemId);
            yield { type: "reasoning_detail", detail: { type: "openai_reasoning", item } };
          }
        }
        yield { type: "finish", reason: finishReason(event, sawToolCall) };
        finished = true;
      }
    }
    if (!finished) yield { type: "finish", reason: null };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const client = this.client(signal, 15_000);
    let body;
    try { body = await this.sdkRequest(() => client.models.list({ signal })); }
    catch (error) {
      if (this.id === "compatible" && !signal.aborted && error instanceof ProviderError && [404, 405, 501].includes(error.status ?? 0)) return [];
      throw error;
    }
    const rows = (body.data ?? []).filter((row) => row.id && isTextGenerationModel(row.id))
      .map((row) => row as typeof row & Record<string, unknown>);
    const models = rows.map((raw) => providerModel(this.id, this.displayName, raw.id, {
      ...advertisedLimits(raw, `${this.config.baseUrl}/models`),
      ...advertisedModelDetails(raw),
      reasoning: advertisedReasoning(raw),
      createdAt: typeof raw.created === "number" ? raw.created * 1_000 : null,
    }));
    if (this.id === "compatible") return compatibleCatalogMetadata(models, this.config, signal);
    const needsPricing = rows.some((row) => row.service_tiers === undefined && row.additional_speed_tiers === undefined);
    const [catalog, pricing] = await Promise.all([
      enrichModelCatalog(models, openAiModelMetadata, signal),
      needsPricing ? openAiPricingTiers(signal) : new Map(),
    ]);
    return catalog.map((model, index) => ({ ...model, ...openAiSpeeds(rows[index]!, pricing) }));
  }

  async getModel(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel> {
    return this.id === "openai" ? openAiModelMetadata(model, signal) : compatibleModelMetadata(model, this.config, signal);
  }

  requestInput(request: ProviderRequest): unknown { return this.body(request); }

  async compact(request: ProviderRequest, signal: AbortSignal) {
    if (this.id !== "openai" || this.compactionUnavailable.has(request.model)) return undefined;
    const body = this.body(request);
    try {
      const response = await providerFetch(this.id, this.displayName, `${this.config.baseUrl.replace(/\/$/, "")}/responses/compact`,
        {method: "POST", headers: this.headers(), body: JSON.stringify({model: request.model, input: body.input, instructions: body.instructions})}, signal, 60_000);
      return nativeCompactionResult(await response.json());
    } catch (error) {
      if (error instanceof ProviderError && [403, 404, 405, 501].includes(error.status ?? 0)) { this.compactionUnavailable.add(request.model); return undefined; }
      throw error;
    }
  }

  async countInputTokens(request: ProviderRequest, signal: AbortSignal): Promise<number | undefined> {
    if (this.id !== "openai") return undefined;
    const body = this.body(request);
    const response = await providerFetch(this.id, this.displayName, `${this.config.baseUrl.replace(/\/$/, "")}/responses/input_tokens`,
      { method: "POST", headers: this.headers(), body: JSON.stringify({ model: request.model, input: body.input, instructions: body.instructions, tools: body.tools }) }, signal, 10_000);
    const result = await response.json() as { input_tokens?: number };
    return typeof result.input_tokens === "number" && result.input_tokens >= 0 ? result.input_tokens : undefined;
  }
}
