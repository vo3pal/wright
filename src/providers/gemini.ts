import { providerModel } from "./catalog.js";
import {effectiveReasoningEffort} from "../host/modelReasoning.js";
import { joinUrl, parseJsonEvent, parseSse, providerFetch, providerHeaders } from "./http.js";
import {
  ProviderError,
  emptyUsage,
  type ProviderAdapter,
  type ProviderAdapterConfig,
  type ProviderModel,
  type ProviderRequest,
  type ProviderStreamEvent,
} from "./types.js";

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  [key: string]: unknown;
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { role?: string; parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  error?: { code?: number; status?: string; message?: string };
}

function mapFinish(reason: string | undefined, sawToolCall: boolean): string | null {
  if (reason === "STOP") return sawToolCall ? "tool_calls" : "stop";
  if (reason === "MAX_TOKENS") return "length";
  if (reason === "SAFETY" || reason === "RECITATION" || reason === "PROHIBITED_CONTENT") return "content_filter";
  if (reason === "MALFORMED_FUNCTION_CALL") return "error";
  return reason?.toLowerCase() ?? null;
}

function contents(request: ProviderRequest): Array<Record<string, unknown>> {
  const result: Array<{ role: "user" | "model"; parts: GeminiPart[] }> = [];
  const callNames = new Map<string, string>();
  const append = (role: "user" | "model", parts: GeminiPart[]) => {
    const previous = result[result.length - 1];
    if (previous?.role === role) previous.parts.push(...parts);
    else result.push({ role, parts });
  };

  for (const message of request.messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      append("user", [{ text: message.content },
        ...(message.images ?? []).map((image) => ({ inlineData: { mimeType: image.mediaType, data: image.data } }) as GeminiPart)]);
      continue;
    }
    if (message.role === "tool") {
      const name = callNames.get(message.tool_call_id ?? "") ?? "tool";
      const response: Record<string, unknown> = { name, response: { result: message.content } };
      if (message.tool_call_id && !message.tool_call_id.startsWith("gemini_call_")) {
        response.id = message.tool_call_id;
      }
      append("user", [{ functionResponse: response } as GeminiPart]);
      continue;
    }

    const nativeParts = (message.reasoning_details ?? []).flatMap((detail) =>
      detail.type === "gemini_part" && detail.part && typeof detail.part === "object"
        ? [{ ...(detail.part as GeminiPart) }]
        : [],
    );
    const parts = nativeParts.length > 0 ? nativeParts : [
      ...(message.content ? [{ text: message.content }] : []),
      ...(message.tool_calls ?? []).map((call) => ({
        functionCall: {
          ...(!call.id.startsWith("gemini_call_") ? { id: call.id } : {}),
          name: call.function.name,
          args: toolInput(call.function.arguments),
        },
      })),
    ];
    for (const call of message.tool_calls ?? []) callNames.set(call.id, call.function.name);
    if (parts.length > 0) append("model", parts);
  }
  return result;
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

function thinkingConfig(request: ProviderRequest): Record<string, unknown> | undefined {
  if (!request.reasoningEffort || !request.configureReasoningEffort) return undefined;
  const capabilities = request.modelInfo ?? providerModel("gemini", "Gemini", request.model);
  if (!capabilities.supportsReasoning) return undefined;
  const resolved = effectiveReasoningEffort(request.reasoningEffort, capabilities);
  // Gemini 3+ and 4+ use discrete thinkingLevel enums; Gemini 2.5 uses integer thinkingBudget.
  if (/gemini-(?:[3-9]|\d{2,})(?:\.|-|$)/i.test(request.model)) {
    const level = resolved === "minimal"
      ? "minimal"
      : resolved === "low"
        ? "low"
        : resolved === "medium"
          ? "medium"
          : resolved === "xhigh" && capabilities.reasoningEfforts.includes("xhigh")
            ? "xhigh"
            : "high";
    return { thinkingLevel: level };
  }
  const tokens = resolved === "none"
    ? 0
    : resolved === "minimal" || resolved === "low"
      ? 1_024
      : resolved === "medium"
        ? 4_096
        : resolved === "high"
          ? 8_192
          : 16_384;
  return { thinkingBudget: tokens };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = "gemini" as const;
  readonly displayName: string;

  constructor(private readonly config: ProviderAdapterConfig) {
    this.displayName = config.displayName;
  }

  private headers(extra?: Record<string, string>): Headers {
    return providerHeaders(extra, {
      "x-goog-api-key": this.config.apiKey,
      "Content-Type": "application/json",
    });
  }

  private body(request: ProviderRequest): Record<string, unknown> {
    const system = request.messages.find((message) => message.role === "system")?.content;
    const generationConfig: Record<string, unknown> = {};
    if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    const thinking = thinkingConfig(request);
    if (thinking) generationConfig.thinkingConfig = thinking;
    const body: Record<string, unknown> = {
      contents: contents(request),
      generationConfig,
    };
    if (request.tools.length > 0) {
      body.tools = [{
        functionDeclarations: request.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          // The OpenAPI `parameters` field cannot represent our arbitrary
          // JSON values or dynamic Roblox property maps without losing types.
          parametersJsonSchema: tool.parameters,
        })),
      }];
      // Gemini's validated mode still permits a final text response while
      // constraining function calls to the declared schema.
      body.toolConfig = { functionCallingConfig: { mode: "VALIDATED" } };
    }
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    return body;
  }

  async *stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent> {
    const model = request.model.replace(/^models\//, "");
    const endpoint = new URL(joinUrl(this.config.baseUrl, `models/${encodeURIComponent(model)}:streamGenerateContent`));
    endpoint.searchParams.set("alt", "sse");
    const response = await providerFetch(
      this.id,
      this.displayName,
      endpoint,
      {
        method: "POST",
        headers: this.headers(request.headers),
        body: JSON.stringify(this.body(request)),
      },
      signal,
      request.timeoutMs,
    );
    const callIndexes = new Map<string, number>();
    let nextCallIndex = 0;
    let sawToolCall = false;
    let finish: string | null = null;
    let finished = false;

    for await (const frame of parseSse(response)) {
      const chunk = parseJsonEvent<GeminiResponse>(this.id, frame.data);
      if (chunk.error) {
        throw new ProviderError({
          provider: this.id,
          status: chunk.error.code,
          code: chunk.error.status,
          message: chunk.error.message?.trim() || "Gemini ended the stream with an error.",
          retryable: chunk.error.code === 429 || (chunk.error.code !== undefined && chunk.error.code >= 500),
        });
      }
      const candidate = chunk.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        yield { type: "reasoning_detail", detail: { type: "gemini_part", part: { ...part } } };
        if (part.functionCall) {
          sawToolCall = true;
          const key = part.functionCall.id ?? `gemini_call_${nextCallIndex}`;
          let index = callIndexes.get(key);
          if (index === undefined) {
            index = nextCallIndex++;
            callIndexes.set(key, index);
          }
          yield {
            type: "tool_call_delta",
            index,
            id: part.functionCall.id ?? key,
            name: part.functionCall.name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          };
        } else if (part.text) {
          yield part.thought
            ? { type: "reasoning_delta", text: part.text }
            : { type: "text_delta", text: part.text };
        }
      }
      if (chunk.usageMetadata) {
        const raw = chunk.usageMetadata;
        yield {
          type: "usage",
          usage: {
            ...emptyUsage(),
            promptTokens: raw.promptTokenCount ?? 0,
            completionTokens: raw.candidatesTokenCount ?? 0,
            cachedTokens: raw.cachedContentTokenCount ?? 0,
            reasoningTokens: raw.thoughtsTokenCount ?? 0,
            totalTokens: raw.totalTokenCount ?? 0,
          },
        };
      }
      if (candidate?.finishReason) {
        finish = mapFinish(candidate.finishReason, sawToolCall);
        yield { type: "finish", reason: finish };
        finished = true;
      }
    }
    if (!finished) yield { type: "finish", reason: null };
  }

  async listModels(signal: AbortSignal): Promise<ProviderModel[]> {
    const models: ProviderModel[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
    const endpoint = new URL(joinUrl(this.config.baseUrl, "models"));
    endpoint.searchParams.set("pageSize", "1000");
    if (cursor) endpoint.searchParams.set("pageToken", cursor);
    const response = await providerFetch(
      this.id,
      this.displayName,
      endpoint,
      { headers: this.headers() },
      signal,
      15_000,
    );
    const body = await response.json() as {
      nextPageToken?: string;
      models?: Array<{
        name?: string;
        displayName?: string;
        inputTokenLimit?: number;
        outputTokenLimit?: number;
        supportedGenerationMethods?: string[];
      }>;
    };
    models.push(...(body.models ?? []).flatMap((raw) => {
      const id = raw.name?.replace(/^models\//, "");
      if (!id || !raw.supportedGenerationMethods?.some((method) => method === "generateContent" || method === "streamGenerateContent")) return [];
      return [providerModel(this.id, this.displayName, id, {
        name: raw.displayName,
        maxInputTokens: raw.inputTokenLimit,
        maxOutputTokens: raw.outputTokenLimit,
        metadata: {source: `${this.config.baseUrl}/models`, fetchedAt: Date.now(), status: raw.inputTokenLimit ? "verified" : "unknown"},
      })];
    }));
    cursor = body.nextPageToken;
    if (cursor && cursors.has(cursor)) throw new Error("Gemini model catalog repeated a pagination cursor.");
    if (cursor) cursors.add(cursor);
    } while (cursor);
    return models;
  }
  requestInput(request: ProviderRequest): unknown { return this.body(request); }
  async countInputTokens(request: ProviderRequest, signal: AbortSignal): Promise<number | undefined> {
    const model = request.model.replace(/^models\//, "");
    const response = await providerFetch(this.id, this.displayName, joinUrl(this.config.baseUrl, `models/${encodeURIComponent(model)}:countTokens`),
      {method: "POST", headers: this.headers(), body: JSON.stringify({generateContentRequest: {model: `models/${model}`, ...this.body(request)}})}, signal, 10_000);
    const value = await response.json() as {totalTokens?: number};
    return typeof value.totalTokens === "number" && value.totalTokens >= 0 ? value.totalTokens : undefined;
  }
}
