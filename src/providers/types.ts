import type { Message, ReasoningEffort, ServiceTier } from "../agent/types.js";
import type { OpenAIOAuthSession } from "@openai-oauth/core";

export interface ChatGptSession extends OpenAIOAuthSession {
  flow?: "direct";
  clientId?: string;
  subject?: string;
  email?: string;
  hostId?: string;
  expiresAtMs?: number;
  scope?: string;
}

export type ProviderId =
  | "gemini"
  | "anthropic"
  | "openrouter"
  | "openai"
  | "chatgpt"
  | "compatible"
  | "zai"
  | "kimi"
  | "deepseek"
  /** The user's Claude subscription, driven through the Claude Code program. */
  | "claude-code"
  /** The user's Google AI subscription, driven through the Antigravity CLI (`agy acp`). */
  | "antigravity";

export interface ProviderTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderRequest {
  modelInfo?: ProviderModel;
  model: string;
  messages: Message[];
  tools: ProviderTool[];
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs: number;
  reasoningEffort?: ReasoningEffort;
  configureReasoningEffort: boolean;
  sessionId: string;
  /** The chat this request belongs to, stable across runs and restarts. Providers that route by it keep the chat on one prompt cache. */
  conversationId?: string;
  /** The run this request belongs to; one user message and every model call it leads to. */
  turnId?: string;
  providerPreferences?: { sort?: "price" | "throughput" | "latency" };
  serviceTier?: ServiceTier;
  cache?: { enabled: boolean; ttl: "5m" | "1h" };
  headers?: Record<string, string>;
}

export interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
}

export type ProviderStreamEvent =
  | { type: "activity" }
  | { type: "continuation"; items: Record<string, unknown>[] }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "reasoning_detail"; detail: Record<string, unknown> }
  | {
      type: "tool_call_delta";
      index: number;
      id?: string;
      name?: string;
      arguments?: string;
    }
  | { type: "usage"; usage: ProviderUsage }
  | { type: "finish"; reason: string | null };

export interface ProviderModel {
  id: string;
  name: string;
  provider: string;
  createdAt: number | null;
  contextLength: number | null;
  /** Largest window advertised by this route; distinct from its default. */
  maxContextLength?: number | null;
  effectiveContextPercent?: number | null;
  autoCompactTokenLimit?: number | null;
  /** Input-only limit, distinct from a joint input/output context window. */
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
  thinkingMode?: "adaptive" | "enabled" | "disabled";
  /** Native Anthropic effort is independent of its thinking mode/budget. */
  supportsEffortControl?: boolean;
  metadata?: { source: string; fetchedAt: number; status: "verified" | "unknown" | "stale"; scope?: "model" | "route"; diagnostic?: string; routeKey?: string };
  requestBudget?: { maxInputTokens: number; maxOutputTokens: number; contextLength: number | null; framingTokens: number; compactAtTokens: number; targetTokens: number; source: string };
  inputModalities: string[];
  outputModalities: string[];
  supportsReasoning: boolean;
  serviceTiers?: ServiceTier[];
  defaultServiceTier?: ServiceTier;
  fastModeUnavailable?: string;
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  reasoningMandatory: boolean;
  pricing: {
    promptPer1M: number | null;
    completionPer1M: number | null;
    cachedPromptPer1M: number | null;
  };
  /**
   * The lab's published API rates, for a route that has no per-token price of
   * its own (a subscription). Shown for comparison only: it is never what a
   * request cost, so nothing may add it up.
   */
  listPricing?: ProviderModel["pricing"];
  deprecated: boolean;
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  readonly displayName: string;
  stream(request: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderStreamEvent>;
  listModels(signal: AbortSignal): Promise<ProviderModel[]>;
  /** Enrich a selected model without fetching documentation for the entire catalog. */
  getModel?(model: ProviderModel, signal: AbortSignal): Promise<ProviderModel>;
  /** The exact canonical request representation, excluding host-only history fields. */
  requestInput?(request: ProviderRequest): unknown;
  countInputTokens?(request: ProviderRequest, signal: AbortSignal): Promise<number | undefined>;
  /** Canonical replacement window. Opaque items must remain unmodified. */
  compact?(request: ProviderRequest, signal: AbortSignal): Promise<{ items: Record<string, unknown>[]; usage?: ProviderUsage } | undefined>;
  /** The account's plan limits or spend, when the provider reports them. Never throws for a missing answer. */
  usage?(signal: AbortSignal): Promise<import("./usage.js").UsageReport | null>;
  /** True when this sign-in can make pictures (a ChatGPT subscription can; a key cannot). */
  canGenerateImages?(): boolean;
  /** One picture from a prompt, on the account's own allowance. Throws a ProviderError when refused. */
  generateImage?(request: ImageRequest, signal: AbortSignal): Promise<GeneratedImage>;
}

export interface ImageRequest {
  prompt: string;
  /** Width by height, e.g. "1024x1024". The service may answer with another size. */
  size: string;
  background: "transparent" | "opaque";
  /** Ordered visual inputs; the prompt describes what to borrow from each. */
  references?: Array<{ name: string; mediaType: "image/png" | "image/jpeg" | "image/webp"; bytes: Buffer }>;
}

export interface GeneratedImage {
  bytes: Buffer;
  /** The account's picture allowance after this one, when the service reported it. */
  limit?: { usedPercent: number | null; resetsAt: number | null };
}

export interface ProviderAdapterConfig {
  apiKey: string;
  baseUrl: string;
  displayName: string;
  siteUrl?: string;
  appTitle?: string;
  apiStyle?: "chat" | "responses";
  model?: string;
  reasoningEfforts?: ReasoningEffort[];
  /** Native-only persistence hook; never exposed to React. */
  persistOAuthSession?: (session: ChatGptSession, previousAccessToken: string) => Promise<void>;
  /** Session obtained through the ChatGPT OAuth flow. Never sent to the UI. */
  oauthSession?: ChatGptSession;
}

export class ProviderError extends Error {
  readonly provider: ProviderId;
  readonly status?: number;
  readonly code?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(options: {
    provider: ProviderId;
    message: string;
    status?: number;
    code?: string;
    retryable?: boolean;
    retryAfterMs?: number;
    requestId?: string;
  }) {
    super(options.message);
    this.name = "ProviderError";
    this.provider = options.provider;
    this.status = options.status;
    this.code = options.code;
    this.retryable = options.retryable ?? (options.status === 429 || (options.status !== undefined && options.status >= 500));
    this.retryAfterMs = options.retryAfterMs;
    this.requestId = options.requestId;
  }
}

export function emptyUsage(): ProviderUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}
