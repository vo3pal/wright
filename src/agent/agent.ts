import { verificationReminder, type RunReport, type VerificationMode, type WorkKind } from "./evidence.js";
import { withInactivityTimeout } from "../providers/stream.js";
import { countProviderInput } from "../providers/auxiliary.js";
import { OperationTimeoutError } from "../asyncOperation.js";
import { randomUUID } from "node:crypto";
import {
  ProviderError,
  type ProviderAdapter,
  type ProviderRequest,
  type ProviderTool,
  type ProviderUsage,
} from "../providers/index.js";
import type {
  AccessMode,
  ApprovalSummary,
  CacheConfig,
  ConnectService,
  MemoryConfig,
  Message,
  ProviderKind,
  ReasoningDetail,
  ReasoningEffort,
  ResponseCacheConfig,
  ServiceTier,
  Tool,
  ToolCall,
  ToolImage,
  ToolMediaRef,
  ToolResult,
  ToolRisk,
  TurnRecord,
  TurnUsage,
  UsageTotals,
} from "./types.js";
import { ToolRunner, abortError, isAbortError, redactToolParams, throwIfAborted, type PreparedToolCall } from "./toolRunner.js";
import { imagesNotViewableNote, modelAcceptsImages, pruneHistoryImages, toolImagesMessage } from "./toolImages.js";
import type { ProviderPreferences } from "../config.js";
import { buildSystemPrompt } from "./systemPrompt.js";
import { toProviderTool } from "./toolSchema.js";
import { buildRunCheckpoint, buildTurnBudgetReminder, latestContext, repairInterruptedToolHistory, truncateToolResult } from "./memory.js";
import { modelRequestBudget } from "../host/modelBudget.js";
import { repeatedReadNote } from "./outputCache.js";
import { ReadProgressTracker } from "./readProgress.js";
import { estimateInput } from "./inputBudget.js";
import { compactContext, restoreNativeContext } from "./contextCompaction.js";

/** A conversation smaller than this has nothing worth summarising. */
const MIN_MANUAL_COMPACTION_TOKENS = 1_500;
import { projectScriptToolDraft, type ScriptToolDraft } from "./toolDraft.js";

// ── Cache strategy ────────────────────────────────────────────────────────────
/**
 * How prompt caching is reported across native providers and OpenRouter routing.
 *
 * "blocks"     — `cache_control: {type:"ephemeral"}` injected into the system
 *                message's content block. OpenRouter translates this to the
 *                provider's native caching API (Anthropic, Gemini, Qwen).
 *
 * "automatic"  — Provider caches silently with zero client configuration
 *                (OpenAI, xAI, DeepSeek, Groq, Moonshot).
 *
 * "off"        — Caching disabled by caller, unknown provider, or non-OpenRouter
 *                backend.
 */
type CacheMode = "blocks" | "automatic" | "off";

function resolveCacheMode(
  provider: ProviderKind,
  model: string,
  enabled: boolean,
): CacheMode {
  if (!enabled) return "off";
  if (provider !== "openrouter") {
    if (provider === "anthropic") return "blocks";
    return provider === "openai" || provider === "chatgpt" || provider === "deepseek" ? "automatic" : "off";
  }
  const id = model.trim().replace(/^~/, "");
  if (/^(anthropic|google|qwen)\//.test(id)) return "blocks";
  if (/^(openai|x-ai|moonshot|deepseek|groq)\//.test(id)) return "automatic";
  return "off";
}

function cacheModeLabel(mode: CacheMode, ttl: CacheConfig["ttl"]): string {
  switch (mode) {
    case "blocks":     return `explicit-blocks (ttl=${ttl})`;
    case "automatic":  return "provider-automatic (no config needed)";
    case "off":        return "off";
  }
}

// ── Misc helpers ──────────────────────────────────────────────────────────────

/** The sentence shown when a run ends unfinished without a more specific one. */
export function terminationMessage(reason: string, finalText?: string): string {
  const base: Record<string, string> = {
    length: "The model's reply hit its output limit twice in a row. Press Continue to resume in smaller steps.",
    content_filter: "The provider's content filter blocked the model's reply. Rephrase the request or switch models.",
    empty_response: "The model returned an empty reply twice. Press Retry, or switch to a model tested with Wright.",
    provider_incomplete: "The provider ended the reply without finishing it. Press Continue to pick up where it stopped.",
    indeterminate: "Studio could not confirm whether the last change was applied. Check it in Studio, then press Continue.",
    iteration_limit: "Wright reached its step limit for one run. Press Continue to keep going from the saved progress.",
    checkpoint_failed: "Wright could not save this chat's progress to disk. Check free disk space, then press Retry.",
  };
  const detail = finalText?.trim();
  return base[reason] ?? (detail ? detail : "The run ended before finishing. Press Continue to resume.");
}

function isRetryable(err: unknown): boolean {
  if (err instanceof ProviderError) return err.retryable || isEmptyProviderResponse(err);
  const name = (err as { name?: string })?.name ?? "";
  return name === "APIConnectionError" || name === "FetchError" || name === "TypeError";
}

/** A gateway may return an error event instead of a finish event when its
 * upstream model produces no message. Retrying the model request is safe:
 * tool calls are executed only after a complete model turn is received. */
function isEmptyProviderResponse(err: unknown): boolean {
  return err instanceof ProviderError &&
    (err.status === undefined || err.status >= 500) &&
    (err.code === "empty_response" || /(?:provider returned an empty response|returned no (?:message|content|output)|empty response)/i.test(err.message));
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    const detail = (err as Error & { error?: unknown; cause?: unknown }).error;
    if (typeof detail === "string") return `${err.message} ${detail}`;
    if (detail && typeof detail === "object") {
      try { return `${err.message} ${JSON.stringify(detail)}`; } catch { /* fall through */ }
    }
    return err.message;
  }
  return String(err);
}

/** A rejected encrypted/thinking replay is recoverable by dropping only that
 * opaque metadata and retrying the same request once. Keeping it would make
 * every future call fail before the model sees the last tool result. */
function isReasoningContinuityError(err: unknown): boolean {
  const text = errorText(err).toLowerCase();
  return (
    text.includes("corrupted thought signature") ||
    text.includes("invalid thought signature") ||
    text.includes("reasoning_details") ||
    text.includes("thinking block") ||
    text.includes("reasoning signature")
  );
}

function stripReasoningMetadata(messages: Message[]): boolean {
  let changed = false;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.reasoning_details === undefined && message.reasoning === undefined && message.provider_items === undefined) continue;
    const { reasoning_details: _details, reasoning: _text, provider_items: _native, ...safeMessage } = message;
    messages[index] = safeMessage;
    changed = true;
  }
  return changed;
}

function isPlanLimitText(text: string): boolean {
  return /usage_limit_reached|usage limit (?:has been )?reached/i.test(text);
}

/** A stable code for the failure card's button, so the UI never parses text. */
export function providerFailureCode(err: unknown): string | undefined {
  if (err instanceof RunCheckpointError) return "checkpoint_failed";
  if (!(err instanceof ProviderError)) return "provider_error";
  const text = `${err.code ?? ""} ${err.message}`;
  if (err.status === 401 || err.status === 403 || /invalid_api_key|authentication_error|permission_denied|unauthori[sz]ed/i.test(text)) return "auth";
  // A plan allowance that is used up. Waiting half a minute does not help, so the card must not retry by itself.
  if (isPlanLimitText(text)) return "usage_limit";
  if (err.status === 402 || /insufficient_quota|credits|afford/i.test(text)) return "credits";
  if (err.status === 429 || /rate.?limit/i.test(text)) return "rate_limit";
  if (err.code === "request_timeout") return "timeout";
  if (err.code === "context_budget_exceeded") return "context";
  if (isEmptyProviderResponse(err)) return "empty_response";
  return "provider_error";
}

function providerFailureMessage(err: unknown): string {
  if (err instanceof RunCheckpointError) return err.message;
  const status = err instanceof ProviderError && err.status ? ` (HTTP ${err.status})` : "";
  const detail = errorText(err).replace(/\s+/g, " ").trim();
  if (err instanceof ProviderError && err.code === "context_budget_exceeded") {
    return "Wright reached its local input limit before sending the next model request. " +
      "The conversation is still too large after compaction. Earlier completed Studio changes remain applied, " +
      "and no additional Studio action was started. Start a new chat with the remaining task.";
  }
  if (isEmptyProviderResponse(err)) {
    return "The model provider returned an empty response after bounded retries. " +
      "The completed Studio reads remain available, and no Studio action was started by the empty model attempts. " +
      "If this keeps happening, choose another model and try again.";
  }
  if (err instanceof ProviderError && isPlanLimitText(`${err.code ?? ""} ${err.message}`)) {
    return "This account has used up its plan's usage limit, so the provider is refusing requests until the limit resets. " +
      "The account button at the bottom of the sidebar shows the limits Wright knows about and when they reset. " +
      "To keep working now, pick another model or provider. " +
      "Earlier completed Studio actions remain saved; no new action was started by this failed response.";
  }
  if (err instanceof ProviderError && err.code === "request_timeout") {
    return `${detail || "The model provider stopped sending progress."} ` +
      "The model call stopped because the connection appeared stalled. Try again to continue. " +
      "No additional Studio action was started after the stalled attempt.";
  }
  if (isReasoningContinuityError(err)) {
    return "The model provider rejected its encrypted reasoning trace after a tool call. " +
      "Wright retried once without that trace, but the provider still would not continue. " +
      "No additional Studio action was started after this failure.";
  }
  const clipped = detail.length > 500 ? `${detail.slice(0, 497)}…` : detail;
  const reference = err instanceof ProviderError && err.requestId ? ` Request ID: ${err.requestId}.` : "";
  const action = err instanceof ProviderError && (err.status === 401 || err.status === 403 || /^(?:invalid_api_key|authentication_error|permission_denied)$/.test(err.code ?? ""))
    ? "Check the provider connection in Settings."
    : err instanceof ProviderError && (err.status === 402 || /^(?:insufficient_quota|usage_limit_reached)$/.test(err.code ?? ""))
      ? "Check this account's usage or billing limit with the provider."
      : err instanceof ProviderError && err.retryable
        ? "Try again to continue from the saved progress."
        : "Check the provider detail above; try another model if it persists.";
  return `The model request failed${status}${clipped ? `: ${clipped}` : "."} ` +
    `${action} Earlier completed Studio actions remain saved; no new action was started by this failed response.${reference}`;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError(signal.reason));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      reject(abortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Marks the synthetic repair prompt the run loop injects after a malformed
 * tool call. It is user-role on the wire but is never a real user turn, so
 * history consumers must not treat it as a turn boundary.
 */
export const TOOL_CALL_REPAIR_PREFIX =
  "SYSTEM TOOL-CALL REPAIR (not a new user request):";

/** A model-only prompt that continues a paused reasoning response in the same user turn. */
export const REASONING_CONTINUATION_PREFIX =
  "SYSTEM REASONING CONTINUATION (not a new user request):";

function parseTurnUsage(usage: ProviderUsage | null | undefined): TurnUsage {
  return usage ?? {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    costUsd: 0,
  };
}


// ── Public interfaces ─────────────────────────────────────────────────────────

export interface AgentOptions {
  adapter: ProviderAdapter;
  model: string;
  tools: Tool[];
  /** Which backend the client points at. Default: "openrouter". */
  provider?: ProviderKind;
  maxIterations?: number;
  /** Additional windows, each bounded by maxIterations and confirmed progress. */
  maxContinuationWindows?: number;
  verbose?: boolean;
  requestTimeoutMs?: number;
  /** Deadline for explicitly read-only tools. Mutations retain bridge settlement. */
  readToolTimeoutMs?: number;
  cache?: Partial<CacheConfig>;
  /** OpenRouter HTTP response caching (model-agnostic, zero-cost repeats). */
  responseCache?: Partial<ResponseCacheConfig>;
  reasoningEffort?: ReasoningEffort;
  /** False reports the model default in UI but omits an effort override on the wire. */
  configureReasoningEffort?: boolean;
  temperature?: number;
  maxTokens?: number;
  maxRetries?: number;
  sessionId?: string;
  /** The chat this agent serves; sent so a provider keeps the chat on one prompt cache. */
  conversationId?: string;
  /** OpenRouter-only provider routing preferences. */
  providerPreferences?: ProviderPreferences;
  /** OpenRouter/OpenAI service tier. */
  serviceTier?: ServiceTier;
  /** Optional domain-specific guidance appended to the base system prompt. */
  systemGuidance?: string;
  /** Optional override of the agent's role/persona opening line(s). */
  role?: string;
  /** Memory / context management configuration. */
  memory?: Partial<MemoryConfig>;
  budgetInfo?: { contextLength: number | null; source: string; limitsKnown: boolean; compactAtTokens?: number; targetTokens?: number };
  /** Shared across metadata/agent refreshes for the same route and model. */
  tokenCalibration?: {factor: number};
  modelInfo?: import("../providers/types.js").ProviderModel;
  /** Receives progress events for terminal/UI rendering. */
  onEvent?: AgentEventHandler;
  /** Read an existing script while its replacement arguments are still streaming. */
  readScriptSource?: (path: string, signal: AbortSignal) => Promise<string | { source: string; className?: string } | undefined>;
  /** Safety cleanup run after cancellation (for example, stop playtest). */
  onStopCleanup?: (context: { runId: string; reason: string }) => Promise<void>;
}

export type AgentModelOptions = Pick<AgentOptions, "model" | "modelInfo" | "reasoningEffort" | "serviceTier" | "configureReasoningEffort" | "maxTokens" | "memory" | "budgetInfo" | "tokenCalibration">;

export function providerPrefix(model: string): string {
  return model.includes("/") ? model.split("/")[0]! : model;
}

export interface AgentResult {
  finalText: string;
  messages: Message[];
  iterations: number;
  completed: boolean;
  usage: UsageTotals;
  sessionId: string;
  /** Per-turn breakdown — one entry per model call. */
  turnLog: TurnRecord[];
  /** Wall-clock ms from first model call to final response. */
  wallMs: number;
  /** Max iterations configured for this run. */
  maxIterations?: number;
  /** Stable reason the run ended; the UI must not infer this from text. */
  terminationReason:
    | "completed"
    | "stopped"
    | "indeterminate"
    | "iteration_limit"
    | "length"
    | "content_filter"
    | "empty_response"
    | "checkpoint_failed"
    | "provider_incomplete";
}

export interface AgentRunOptions {
  checkpoint?: (messages: Message[]) => Promise<void>;
  archiveContext?: (messages: Message[]) => string;
  readArchivedContext?: (ref: string) => Promise<Message[]>;
  /** External cancellation, normally owned by the desktop task controller. */
  signal?: AbortSignal;
  /** Caller-supplied stable ID used when restoring a persisted run. */
  runId?: string;
  /** How much this run may do unasked. Without it nothing is gated. */
  accessMode?: AccessMode;
  /** Ask the user about one tool call. Rejects only when the run is stopped. */
  requestApproval?: (request: ToolApprovalRequest, signal: AbortSignal) => Promise<ToolApprovalAnswer>;
  /** Keep the pictures a tool returned; events then carry references, not bytes. */
  storeImages?: (images: ToolImage[], context: { runId: string; toolCallId: string }) => Promise<ToolMediaRef[]>;
  /** How strictly the run must prove its work before finishing. Default "require" when an access mode is set, else "off". */
  verification?: VerificationMode;
}

export interface ToolApprovalRequest {
  approvalId: string;
  runId: string;
  toolCallId: string;
  name: string;
  risk: ToolRisk;
  summary: ApprovalSummary;
  /** Set when the call waits for a sign-in instead of a yes: "approve" then means the user connected it. */
  connect?: ConnectService;
}

/** `approve_run` also allows this run's later edits; never irreversible ones. */
export type ToolApprovalAnswer = "approve" | "approve_run" | "deny";

export interface AgentEventContext {
  sessionId: string;
  runId: string;
  sequence: number;
  timestamp: number;
}

export type AgentEventPayload =
  | { type: "context_budget"; inputTokens: number; maxInputTokens: number; maxOutputTokens: number; contextLength: number | null; source: string; estimated: boolean; compacted: boolean; compactAtTokens?: number; /** How long the provider keeps this prompt cached after a request; absent when it does not cache. */ cacheTtlMs?: number; routeKey?: string; model?: string; turn?: number; compactionStrategy?: "native" | "summary" | "fallback" }
  | { type: "context_compaction"; phase: "start" | "end"; outcome?: "completed" | "unchanged" | "cancelled" | "failed"; strategy?: "native" | "summary" | "fallback"; usage?: TurnUsage; calls?: number }
  | { type: "run_start"; model: string; reasoningEffort?: ReasoningEffort }
  | { type: "model_switch"; model: string; reasoningEffort?: ReasoningEffort; label?: string }
  | { type: "turn_start"; turn: number; maxTurns: number }
  | { type: "model_stream_start"; turn: number }
  | { type: "model_attempt_start"; turn: number; attempt: number; attemptId: string }
  /** Visible assistant commentary streamed before/between tool calls. */
  | { type: "assistant_delta"; turn: number; attempt: number; attemptId: string; text: string }
  /** Provider-returned reasoning text or summary, kept separate from the answer. */
  | { type: "reasoning_delta"; turn: number; attempt: number; attemptId: string; text: string }
  | { type: "tool_call_announced"; turn: number; attempt: number; attemptId: string; queueId: string; index: number }
  | {
      type: "tool_call_delta";
      turn: number;
      attempt: number;
      attemptId: string;
      queueId: string;
      index: number;
      name: string;
      argumentChars: number;
      scriptDraft?: ScriptToolDraft;
    }
  | { type: "tool_call_ready"; turn: number; attempt: number; attemptId: string; queueId: string; index: number; toolCallId: string; name: string }
  | { type: "script_before_source"; turn: number; queueId?: string; toolCallId?: string; source: string; className?: string }
  | { type: "playtest_session_bound"; turn: number; toolCallId: string; sessionId: string; mode: string }
  /** A tool call is paused until the user answers. With `connect`, it waits for that sign-in (or a cancel) instead of an approval. */
  | { type: "approval_requested"; turn: number; toolCallId: string; approvalId: string; name: string; risk: ToolRisk; summary: ApprovalSummary; connect?: ConnectService }
  | { type: "approval_resolved"; turn: number; toolCallId: string; approvalId: string; outcome: "approved" | "approved_run" | "denied" | "cancelled" }
  | { type: "model_attempt_discarded"; turn: number; attempt: number; attemptId: string; reason: string }
  | { type: "model_retry"; turn: number; nextAttempt: number; delayMs: number; reason: string }
  | { type: "model_stream_end"; turn: number; attempt: number; attemptId: string; durationMs: number; usage: TurnUsage; finishReason: string | null;
      /** `false` when the usage covers many model calls (Antigravity reports a whole prompt): it adds to the totals but is not the context size. */
      countsContext?: boolean }
  | { type: "tool_start"; turn: number; toolCallId: string; parentToolCallId?: string; ordinal: number; name: string; params: Record<string, unknown> }
  | { type: "tool_end"; turn: number; toolCallId: string; parentToolCallId?: string; ordinal: number; name: string; params: Record<string, unknown>; ok: boolean; durationMs: number; preview: string; result: ToolResult }
  | { type: "parse_error"; turn: number; message: string }
  /** A terminal provider failure, kept in the persisted transcript for a useful retry. */
  | { type: "run_failure"; turn: number; message: string; code?: string }
  /** What the run changed and what it checked afterwards; sent once, before the final answer. */
  | { type: "run_report"; report: RunReport }
  | { type: "final"; turn: number; text: string }
  | { type: "stop_cleanup_start" }
  | { type: "stop_cleanup_end"; success: boolean; error?: string }
  | { type: "run_end"; completed: boolean; reason: AgentResult["terminationReason"] }
  /** Something the user should know that did not stop the run. */
  | { type: "provider_notice"; code: string; message: string };

export type AgentEvent = AgentEventPayload & AgentEventContext;

export type AgentEventHandler = (event: AgentEvent) => void;

/** What one streamed model call produced. */
interface ModelTurn {
  content: string;
  reasoningText: string;
  toolCalls: ToolCall[];
  reasoningDetails: ReasoningDetail[];
  nativeItems: Record<string, unknown>[];
  usage: TurnUsage;
  finishReason: string | null;
  attempt: number;
  attemptId: string;
}

class RunCheckpointError extends Error {
  constructor(cause: unknown) {
    super(`Unable to save the run checkpoint: ${cause instanceof Error ? cause.message : String(cause)}. ` +
      "Confirmed changes may have applied; inspect their current state before retrying.", {cause});
    this.name = "RunCheckpointError";
  }
}

/** Thrown only when a retry backoff is skipped because a mid-generation message is waiting. */
class YieldedBeforeRetryError extends Error {
  constructor() {
    super("Yielded before retry.");
    this.name = "YieldedBeforeRetryError";
  }
}

// ── Agent class ───────────────────────────────────────────────────────────────

export class Agent {
  private readonly adapter: ProviderAdapter;
  private model!: string;
  private readonly tools: Tool[];
  private readonly toolSchemas: ProviderTool[];
  private readonly provider: ProviderKind;
  private readonly maxIterations: number;
  private readonly maxContinuationWindows: number;
  private readonly verbose: boolean;
  private readonly requestTimeoutMs: number;
  private readonly configuredRequestTimeoutMs?: number;
  private firstEventTimeoutMs!: number;
  /** Request parameters a provider rejected this session; never resent. */
  private readonly droppedParameters = new Set<"temperature" | "reasoningEffort">();
  /** Output cap lowered after a provider said the account cannot afford more. */
  private affordableMaxTokens?: number;
  private readonly readToolTimeoutMs: number;
  private readonly cache: CacheConfig;
  /** Resolved caching strategy for this model. */
  private cacheMode!: CacheMode;
  /** OpenRouter HTTP response caching config (separate from prompt caching). */
  private readonly responseCache: ResponseCacheConfig;
  private reasoningEffort?: ReasoningEffort;
  private configureReasoningEffort!: boolean;
  private readonly temperature: number | undefined;
  private maxTokens?: number;
  private readonly maxRetries: number;
  private readonly sessionId: string;
  private readonly conversationId: string | undefined;
  private readonly providerPreferences?: ProviderPreferences;
  private serviceTier?: ServiceTier;
  private readonly systemGuidance?: string;
  private readonly role?: string;
  private readonly memory: MemoryConfig;
  private budgetInfo?: AgentOptions["budgetInfo"];
  private modelInfo?: AgentOptions["modelInfo"];
  private tokenCalibration!: {factor: number};
  private pendingModel: AgentModelOptions | null = null;
  private get tokenEstimateFactor() { return this.tokenCalibration.factor; }
  private set tokenEstimateFactor(value: number) { this.tokenCalibration.factor = value; }
  private lastInputEstimate = 0;
  private countUnavailable = false;
  private failedCompactionAt = 0;
  private inputBudgetRecoverySource?: string;
  private runHooks?: AgentRunOptions;
  private compactionUsage = Agent.emptyUsage();
  private readonly onStopCleanup?: AgentOptions["onStopCleanup"];
  private readonly readScriptSource?: AgentOptions["readScriptSource"];
  private onEvent?: AgentEventHandler;
  private activeRun: { runId: string; controller: AbortController; yieldRequested?: boolean } | null = null;
  private eventState: { runId: string; sequence: number } | null = null;
  /** Validation, the access policy, approvals and tool events, shared with CLI-driven runs. */
  private readonly toolRunner: ToolRunner;

  constructor(opts: AgentOptions) {
    this.adapter = opts.adapter;
    this.tools = opts.tools;
    this.toolSchemas = opts.tools.map(toProviderTool);
    this.provider = opts.provider ?? opts.adapter.id;
    this.maxIterations = opts.maxIterations ?? 64;
    this.maxContinuationWindows = Math.max(0, Math.min(8, opts.maxContinuationWindows ?? 0));
    this.verbose = opts.verbose ?? true;
    // This is an inactivity deadline, not a total generation limit. Active
    // reasoning can continue indefinitely; two minutes without one provider
    // event is treated as a stalled connection and the request is retried.
    // The first event gets its own allowance (see firstEventTimeoutMs).
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 120_000;
    this.configuredRequestTimeoutMs = opts.requestTimeoutMs;
    this.readToolTimeoutMs = opts.readToolTimeoutMs ?? 60_000;
    this.cache = {
      enabled: opts.cache?.enabled ?? true,
      ttl: opts.cache?.ttl ?? "5m",
    };
    this.responseCache = {
      enabled: opts.responseCache?.enabled ?? false,
      ttl: opts.responseCache?.ttl,
    };
    // Send a temperature only when the user configured one: several reasoning
    // models reject the parameter outright.
    this.temperature = opts.temperature;
    this.maxRetries = opts.maxRetries ?? 4;
    this.sessionId = opts.sessionId ?? randomUUID();
    this.conversationId = opts.conversationId;
    this.toolRunner = new ToolRunner({
      tools: this.tools,
      sessionId: this.sessionId,
      readToolTimeoutMs: this.readToolTimeoutMs,
      emit: (payload) => this.emit(payload),
      log: (message) => this.log(message),
    });
    this.providerPreferences = opts.providerPreferences;
    this.systemGuidance = opts.systemGuidance;
    this.role = opts.role;
    this.memory = {
      maxToolResultLength: opts.memory?.maxToolResultLength ?? 8_000,
    };
    this.onEvent = opts.onEvent;
    this.useModel(opts);
    this.onStopCleanup = opts.onStopCleanup;
    this.readScriptSource = opts.readScriptSource;
  }

  private useModel(opts: AgentModelOptions): void {
    this.tokenCalibration = opts.tokenCalibration ?? {factor: 1};
    this.model = opts.model;
    this.modelInfo = opts.modelInfo;
    this.serviceTier = opts.serviceTier;
    this.reasoningEffort = opts.reasoningEffort;
    this.configureReasoningEffort = opts.configureReasoningEffort ?? true;
    this.firstEventTimeoutMs = this.configuredRequestTimeoutMs ??
      (opts.reasoningEffort && ["high", "xhigh", "max", "ultra"].includes(opts.reasoningEffort) ? 180_000 : 90_000);
    this.cacheMode = resolveCacheMode(
      this.provider,
      this.model,
      this.cache.enabled,
    );
    const budget = modelRequestBudget(opts.memory?.maxInputTokens, opts.maxTokens ?? 16_000, opts.modelInfo);
    this.maxTokens = budget.maxOutputTokens;
    this.memory.maxInputTokens = budget.maxInputTokens;
    this.budgetInfo = opts.budgetInfo ?? budget;
  }

  switchModel(opts: AgentModelOptions): void {
    this.pendingModel = opts;
  }

  private applyPendingModel(messages: Message[]): void {
    const next = this.pendingModel;
    this.pendingModel = null;
    if (!next) return;
    if (next.model === this.model && next.reasoningEffort === this.reasoningEffort) {
      this.serviceTier = next.serviceTier;
      return;
    }
    const previous = this.model;
    this.useModel(next);
    this.droppedParameters.clear();
    this.failedCompactionAt = 0;
    this.inputBudgetRecoverySource = undefined;
    if (providerPrefix(previous) !== providerPrefix(this.model)) stripReasoningMetadata(messages);
    if (!modelAcceptsImages(this.modelInfo)) pruneHistoryImages(messages, 0);
    this.log(`[model] switched to ${this.model} | reasoning=${this.reasoningEffort ?? "off"} | input_budget=${this.memory.maxInputTokens}`);
    this.emit({ type: "model_switch", model: this.model,
      ...(this.reasoningEffort ? { reasoningEffort: this.reasoningEffort } : {}),
      ...(this.modelInfo?.name ? { label: this.modelInfo.name } : {}) });
  }

  private async contextForRequest(messages: Message[], signal: AbortSignal, turn: number): Promise<Message[]> {
    const allowance = this.memory.maxInputTokens!;
    const measure = (items: Message[]) => Math.ceil(estimateInput(this.adapter, this.buildProviderRequest(items)) * this.tokenEstimateFactor);
    let compact = await restoreNativeContext(messages, this.adapter, this.buildProviderRequest(messages), this.runHooks?.readArchivedContext);
    let tokens = measure(compact);
    let exact = false;
    const count = async () => {
      if (this.adapter.countInputTokens && !this.countUnavailable && tokens > allowance * .6) {
        try {
          const value = await countProviderInput(this.adapter, this.buildProviderRequest(compact), signal);
          if (value !== undefined) { tokens = value; exact = true; }
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof ProviderError && [400, 403, 404, 405, 501].includes(error.status ?? 0)) this.countUnavailable = true;
          if (error instanceof OperationTimeoutError || error instanceof ProviderError && error.code === "invalid_token_count") this.countUnavailable = true;
        }
      }
    };
    await count();
    const before = tokens;
    const compactAt = Math.max(1, Math.min(Math.floor(allowance * .9), this.budgetInfo?.compactAtTokens ?? Math.floor(allowance * .8)));
    let strategy: "native" | "summary" | "fallback" | undefined;
    if (tokens >= compactAt && (tokens > allowance || !this.failedCompactionAt || tokens > this.failedCompactionAt + allowance * .05)) {
      this.emit({type: "context_compaction", phase: "start"});
      let result: Awaited<ReturnType<typeof compactContext>> | undefined;
      try {
        result = await compactContext({messages: compact, adapter: this.adapter, request: this.buildProviderRequest(compact), signal,
          allowance, target: Math.min(Math.floor(compactAt * .8), this.budgetInfo?.targetTokens ?? Infinity), measure,
          archive: this.runHooks?.archiveContext, nativeAllowed: !!this.runHooks?.readArchivedContext});
        compact = this.pinTaskMemory(result.messages); strategy = result.strategy;
        if (result.usage) this.accumulate(this.compactionUsage, result.usage);
        tokens = measure(compact); exact = false;
        await count();
        this.failedCompactionAt = tokens >= compactAt ? tokens : 0;
      } catch (error) {
        this.emit({type: "context_compaction", phase: "end", outcome: signal.aborted ? "cancelled" : "failed",
          strategy, usage: result?.usage, calls: result?.calls});
        throw error;
      }
      this.emit({type: "context_compaction", phase: "end", outcome: tokens < before ? "completed" : "unchanged",
        strategy, usage: result.usage, calls: result.calls});
    }
    this.lastInputEstimate = estimateInput(this.adapter, this.buildProviderRequest(compact));
    this.emit({type: "context_budget", inputTokens: tokens, maxInputTokens: allowance, maxOutputTokens: this.maxTokens ?? 16_000,
      contextLength: this.budgetInfo?.contextLength ?? null, source: this.inputBudgetRecoverySource ?? this.budgetInfo?.source ?? "configured fallback",
      estimated: !exact, compacted: strategy !== undefined && tokens < before, compactAtTokens: compactAt, cacheTtlMs: this.cacheTtlMs(),
      routeKey: this.modelInfo?.metadata?.routeKey, model: this.model, compactionStrategy: strategy, turn});
    if (allowance <= 0 || tokens > allowance) {
      throw new ProviderError({provider:this.provider,code:"context_budget_exceeded",retryable:false,
        message:`The request needs ${tokens.toLocaleString()} ${exact ? "" : "estimated "}input tokens; the effective input budget is ${allowance.toLocaleString()}. The latest request or system instructions alone may exceed the model's capacity. Full history was preserved.`});
    }
    messages.splice(0, messages.length, ...compact);
    await this.saveCheckpoint(messages);
    return compact;
  }

  /** The plan and checkpoint the model last wrote this run. They are kept out
   * of the history while the run works: the tool results already carry them,
   * and rewriting a message near the start would make the provider discard its
   * cached copy of everything after it on every plan update. */
  private readonly taskMemory = new Map<"task_state" | "task_checkpoint", string>();

  private unsavedTaskMemory(messages: Message[]): Message[] {
    return [...this.taskMemory].filter(([kind, content]) => latestContext(messages, kind)?.content !== content)
      .map(([kind, content]): Message => ({role: "user", internalContext: kind, runId: this.activeRun?.runId, content}));
  }

  /** The run is over: leave the latest plan at the end, where it costs nothing. */
  private appendTaskMemory(messages: Message[]): void {
    messages.push(...this.unsavedTaskMemory(messages));
  }

  /** Compaction has just rewritten the history: put one copy of the latest
   * plan and checkpoint first, where they are pinned, and drop older copies. */
  private pinTaskMemory(messages: Message[]): Message[] {
    const kinds = ["task_checkpoint", "task_state"] as const;
    const pinned = kinds.flatMap((kind): Message[] => {
      const latest = latestContext(messages, kind);
      const content = this.taskMemory.get(kind) ?? latest?.content;
      return content === undefined ? [] : [content === latest?.content ? latest! : {role: "user", internalContext: kind, runId: this.activeRun?.runId, content}];
    });
    const rest = messages.filter((message) => message.internalContext !== "task_state" && message.internalContext !== "task_checkpoint");
    rest.splice(rest[0]?.role === "system" ? 1 : 0, 0, ...pinned);
    return rest;
  }

  private async saveCheckpoint(messages: Message[]): Promise<void> {
    // What is written to disk carries the latest plan, so a run that dies
    // midway resumes with it. The live history is left as it is.
    const unsaved = this.unsavedTaskMemory(messages);
    try {await this.runHooks?.checkpoint?.(unsaved.length ? [...messages, ...unsaved] : messages);}
    catch (error) {throw new RunCheckpointError(error);}
  }

  /**
   * Summarise a chat's history because the user asked (/compact), between
   * runs. Like automatic compaction it rewrites the history, so the provider's
   * cached copy of the chat is spent on it once. It emits a short run of its
   * own, so the chat shows it and Stop cancels it. Resolves with the history
   * to keep: the very same array when nothing was saved.
   */
  async compactNow(history: Message[], options: {
    runId: string;
    /** What the summary should keep in particular. */
    instructions?: string;
    signal?: AbortSignal;
    archiveContext?: AgentRunOptions["archiveContext"];
    readArchivedContext?: AgentRunOptions["readArchivedContext"];
  }): Promise<{ messages: Message[]; outcome: "completed" | "unchanged" | "cancelled" | "failed"; before: number; after: number; error?: string }> {
    if (this.activeRun) throw new Error(`Agent run ${this.activeRun.runId} is already active.`);
    const { runId } = options;
    const controller = new AbortController();
    const relayAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) relayAbort();
      else options.signal.addEventListener("abort", relayAbort, { once: true });
    }
    this.activeRun = { runId, controller, yieldRequested: false };
    const isYieldRequested = () => this.activeRun?.runId === runId && this.activeRun.yieldRequested === true;
    this.eventState = { runId, sequence: 0 };
    this.runFailureEmitted = false;
    const measure = (items: Message[]) => Math.ceil(estimateInput(this.adapter, this.buildProviderRequest(items)) * this.tokenEstimateFactor);
    const allowance = this.memory.maxInputTokens!;
    const compactAt = Math.max(1, Math.min(Math.floor(allowance * .9), this.budgetInfo?.compactAtTokens ?? Math.floor(allowance * .8)));
    let kept = history;
    let outcome: "completed" | "unchanged" | "cancelled" | "failed" = "unchanged";
    let before = 0, after = 0;
    let error: string | undefined;
    let errorCode: string | undefined;
    let result: Awaited<ReturnType<typeof compactContext>> | undefined;
    this.emit({ type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort });
    this.emit({ type: "context_compaction", phase: "start" });
    try {
      const messages = await restoreNativeContext(repairInterruptedToolHistory(history), this.adapter, this.buildProviderRequest(history), options.readArchivedContext);
      if (!modelAcceptsImages(this.modelInfo)) pruneHistoryImages(messages, 0);
      before = after = measure(messages);
      // The instructions and tool list cannot shrink; only the conversation after them can.
      const fixed = measure(messages.filter((message) => message.role === "system"));
      const conversation = before - fixed;
      if (conversation >= MIN_MANUAL_COMPACTION_TOKENS) {
        throwIfAborted(controller.signal);
        result = await compactContext({ messages, adapter: this.adapter, request: this.buildProviderRequest(messages), signal: controller.signal,
          allowance, measure, archive: options.archiveContext, nativeAllowed: !!options.readArchivedContext,
          // Worth it only if a tenth of the conversation goes; keep just the very latest work word for word.
          target: Math.min(Math.floor(compactAt * .8), this.budgetInfo?.targetTokens ?? Infinity, fixed + Math.floor(conversation * .9)),
          keep: Math.min(8_000, Math.floor(conversation * .15)),
          instructions: options.instructions, manual: true });
        const size = measure(result.messages);
        if (size < before) { kept = result.messages; after = size; outcome = "completed"; }
      }
    } catch (err) {
      outcome = controller.signal.aborted ? "cancelled" : "failed";
      if (outcome === "failed") {
        const detail = errorText(err).replace(/\s+/g, " ").trim().slice(0, 400);
        error = err instanceof ProviderError
          ? `The summary request failed${err.status ? ` (HTTP ${err.status})` : ""}${detail ? `: ${detail}` : "."} The chat's context was left as it was.`
          : "The model did not return a usable summary, so the chat's context was left as it was. Try again, or pick another model.";
        errorCode = err instanceof ProviderError ? providerFailureCode(err) : undefined;
      }
    }
    this.emit({ type: "context_compaction", phase: "end", outcome, strategy: outcome === "completed" ? result?.strategy : undefined,
      usage: result?.usage, calls: result?.calls });
    if (before > 0) {
      this.emit({ type: "context_budget", inputTokens: after, maxInputTokens: allowance, maxOutputTokens: this.maxTokens ?? 16_000,
        contextLength: this.budgetInfo?.contextLength ?? null, source: this.budgetInfo?.source ?? "configured fallback",
        estimated: true, compacted: outcome === "completed", compactAtTokens: compactAt, cacheTtlMs: this.cacheTtlMs(),
        routeKey: this.modelInfo?.metadata?.routeKey, model: this.model, compactionStrategy: outcome === "completed" ? result?.strategy : undefined, turn: 1 });
    }
    if (outcome === "failed") this.emit({ type: "run_failure", turn: 1, message: error ?? "The context could not be compacted.", ...(errorCode ? { code: errorCode } : {}) });
    this.emit({ type: "run_end", completed: outcome === "completed" || outcome === "unchanged",
      reason: outcome === "cancelled" ? "stopped" : outcome === "failed" ? "provider_incomplete" : "completed" });
    options.signal?.removeEventListener("abort", relayAbort);
    this.activeRun = null;
    this.eventState = null;
    return { messages: kept, outcome, before, after, ...(error ? { error } : {}) };
  }

  /** Attach or replace the live event sink used by an interactive UI. */
  setEventHandler(handler?: AgentEventHandler): void {
    this.onEvent = handler;
  }

  /** Cancel the currently active run. Safe to call repeatedly. */
  stop(reason = "Stopped by user."): boolean {
    if (!this.activeRun || this.activeRun.controller.signal.aborted) return false;
    this.activeRun.controller.abort(reason);
    return true;
  }

  /**
   * Ask the active run to finish its current inner iteration (the in-flight
   * model generation and any tool calls it requested) and exit cleanly before
   * starting the next model round, without interrupting thinking or streaming.
   */
  requestYield(): boolean {
    if (!this.activeRun || this.activeRun.controller.signal.aborted) return false;
    this.activeRun.yieldRequested = true;
    return true;
  }

  private static emptyUsage(): UsageTotals {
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

  /**
   * Run the agent loop.
   *
   * @param task Either a plain user prompt (a fresh conversation is created)
   *             or a full Message[] thread to continue.
   */
  async run(
    task: string | Message[],
    options: AgentRunOptions = {},
  ): Promise<AgentResult> {
    if (this.activeRun) {
      throw new Error(`Agent run ${this.activeRun.runId} is already active.`);
    }
    const runId = options.runId ?? randomUUID();
    const controller = new AbortController();
    const relayAbort = () => controller.abort(options.signal?.reason);
    if (options.signal) {
      if (options.signal.aborted) relayAbort();
      else options.signal.addEventListener("abort", relayAbort, { once: true });
    }
    this.activeRun = { runId, controller, yieldRequested: false };
    const isYieldRequested = () => this.activeRun?.runId === runId && this.activeRun.yieldRequested === true;
    this.runHooks = options;
    this.eventState = { runId, sequence: 0 };
    this.runFailureEmitted = false;
    this.toolRunner.beginRun(options);

    const messages: Message[] =
      typeof task === "string"
        ? [
            {
              role: "system",
              content: buildSystemPrompt(this.tools, {
                role: this.role,
                guidance: this.systemGuidance,
              }),
            },
            { role: "user", content: task },
          ]
        : repairInterruptedToolHistory(task);
    // A chat can move to a model that cannot view the pictures it holds.
    if (!modelAcceptsImages(this.modelInfo)) pruneHistoryImages(messages, 0);

    const usage = Agent.emptyUsage();
    this.compactionUsage = Agent.emptyUsage();
    const turnLog: TurnRecord[] = [];
    const wallStart = Date.now();
    let stoppedToolOutcome: { body: string; indeterminate: boolean } | null = null;
    let activeTurn = 0;
    let repairedReasoningContinuity = false;
    let recoveredInputOverflow = false;
    const validationFailures = new Map<string, number>();
    const operationFailures = new Map<string, number>();
    const attemptedCalls = new Set<string>();
    this.taskMemory.clear();
    const readProgress = new ReadProgressTracker();
    let readRecoveryPending = false;
    let incompletePlanReplies = 0;
    const verificationAsked = new Set<WorkKind>();
    let roundLimit = this.maxIterations;
    let continuedWindows = 0;
    let progressInWindow = 0;

    const closeToolBatch = (skippedReason: string, turn?: number): void => {
      let lastAssistant = messages.length - 1;
      while (lastAssistant >= 0 && messages[lastAssistant]?.role !== "assistant") lastAssistant--;
      const answered = new Set(messages.slice(lastAssistant + 1)
        .filter((message) => message.role === "tool").map((message) => message.tool_call_id));
      for (const [index, call] of (messages[lastAssistant]?.tool_calls ?? []).entries()) {
        if (answered.has(call.id)) continue;
        messages.push({
          role: "tool", tool_call_id: call.id,
          tool_outcome: { ok: false, code: attemptedCalls.has(call.id) ? "indeterminate" : "tool_skipped", indeterminate: attemptedCalls.has(call.id) },
          content: attemptedCalls.has(call.id)
            ? "Execution was interrupted before an outcome was recorded. Inspect the target before retrying; it may have changed."
            : skippedReason,
        });
        if (turn !== undefined && !attemptedCalls.has(call.id)) {
          const prepared = this.prepareToolCall(call);
          this.emit({
            type: "tool_end", turn, toolCallId: call.id, ordinal: index + 1,
            name: call.function.name,
            params: redactToolParams(prepared.ok ? prepared.params : prepared.args, call.function.name),
            ok: false, durationMs: 0, preview: skippedReason,
            result: { ok: false, code: "tool_skipped", error: skippedReason },
          });
        }
      }
    };

    // The same failure three times earns one corrective note with the tool's
    // example; only a fifth identical failure ends the run.
    const repeatedOperationFailure = (call: ToolCall, params: Record<string, unknown>, error: string): boolean => {
      const key = JSON.stringify([call.function.name, params, error]);
      const count = (operationFailures.get(key) ?? 0) + 1;
      operationFailures.set(key, count);
      if (count === 3) correctiveNotes.push(correctiveNote(call.function.name, error));
      return count >= 5;
    };
    const correctiveNotes: string[] = [];
    const correctiveNote = (tool: string, error: string): string => {
      const example = this.tools.find((candidate) => candidate.name === tool)?.example;
      return `${tool} has now failed three times with the same error: ${error}\n` +
        "Do not repeat the identical call. Re-read the target to see its real current state, then change the arguments or take a different approach." +
        (example ? `\nA valid ${tool} call looks like: ${example}` : "");
    };
    const appendCorrectiveNotes = (): void => {
      if (correctiveNotes.length === 0) return;
      messages.push({ role: "user", internalContext: "summary", content: `${TOOL_CALL_REPAIR_PREFIX} ${correctiveNotes.splice(0).join("\n\n")}` });
    };
    let indeterminateRecoveries = 0;
    let lengthRecoveries = 0;
    let emptyRecoveries = 0;
    // An unconfirmed mutation is reconciled by having the model re-read the
    // target and continue from the real state; the run ends only if this keeps
    // happening.
    const recoverIndeterminate = (tool: string, params: Record<string, unknown>): boolean => {
      if (++indeterminateRecoveries > 3) return false;
      if (tool === "start_playtest" || tool === "stop_playtest") {
        correctiveNotes.push(`Studio did not confirm whether ${tool === "start_playtest" ? "the playtest started" : "the playtest stopped"}. ` +
          "Call get_studio_mode to see whether a playtest is running, then continue from that. Do not start a second playtest.");
        return true;
      }
      const target = ["path", "parentPath", "scriptPath"].map((key) => params[key]).find((value) => typeof value === "string");
      correctiveNotes.push(`Studio did not confirm the outcome of ${tool}${target ? ` on ${String(target)}` : ""}. ` +
        "It may or may not have been applied. Before anything else, re-read that target (read_script, get_properties or get_children) " +
        "to see its real state, then continue the task from what is actually there. Do not blindly repeat the change.");
      return true;
    };

    let cleanupStarted = false;
    let yielded = false;
    let terminalState: {completed: boolean; reason: AgentResult["terminationReason"]} | undefined;
    let terminalResult: AgentResult | undefined;
    const cleanupStoppedRun = async (reason: string): Promise<void> => {
      if (!this.onStopCleanup || cleanupStarted) return;
      cleanupStarted = true;
      this.emit({ type: "stop_cleanup_start" });
      try {
        await this.onStopCleanup({ runId, reason });
        this.emit({ type: "stop_cleanup_end", success: true });
      } catch (cleanupError) {
        this.emit({ type: "stop_cleanup_end", success: false,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) });
      }
    };

    const makeResult = (
      finalText: string,
      iterations: number,
      completed: boolean,
      terminationReason: AgentResult["terminationReason"],
      checkpointReason?: string,
    ): AgentResult => {
      // An early stop inside a batch must still leave a provider-valid history.
      // Preserve completed outcomes and explicitly account for skipped calls.
      closeToolBatch("Not executed: the run ended before this queued tool call started.");
      this.appendTaskMemory(messages);
      if (!completed && (terminationReason === "iteration_limit" || checkpointReason)) {
        messages.push(buildRunCheckpoint(turnLog, checkpointReason ?? terminationReason, runId));
      }
      terminalState = {completed, reason: terminationReason};
      const totalUsage = {...usage};
      this.accumulate(totalUsage, this.compactionUsage);
      terminalResult = {
        finalText,
        messages,
        iterations,
        completed,
        usage: totalUsage,
        sessionId: this.sessionId,
        turnLog,
        wallMs: Date.now() - wallStart,
        maxIterations: roundLimit,
        terminationReason,
      };
      return terminalResult;
    };

    // Repeated identical reads never end a run: the model gets the cached
    // answer and a firm note, and the iteration limit still bounds the loop.
    const observeReadProgress = (call: ToolCall, params: Record<string, unknown>, result: ToolResult): AgentResult | undefined => {
      const status = readProgress.observe(call.function.name, params, result);
      if (status === "warn") readRecoveryPending = true;
      if (status === "stop") {
        correctiveNotes.push(`You have read the same unchanged ${call.function.name} result six times. The answer above is current; ` +
          "Studio has not changed. Stop re-reading it and act on it: make the change, try a different read, or give your final answer.");
      }
      return undefined;
    };

    const appendReadRecovery = (): void => {
      if (!readRecoveryPending) return;
      const content = readProgress.takeRecoveryPrompt();
      if (content) messages.push({ role: "user", internalContext: "read_recovery", content });
      readRecoveryPending = false;
    };

    const respCacheLabel = this.responseCacheActive()
      ? `enabled(ttl=${this.responseCache.ttl ?? 300}s)`
      : "off";
    this.log(
      `session=${this.sessionId} | provider=${this.provider}` +
        ` | prompt_cache=${cacheModeLabel(this.cacheMode, this.cache.ttl)}` +
        ` | response_cache=${respCacheLabel}` +
        ` | reasoning=${this.reasoningEffort ?? "off"}` +
        ` | input_budget=${this.memory.maxInputTokens}`,
    );

    this.emit({ type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort });
    try {
    for (let i = 1; ; i++) {
      if (i > roundLimit) {
        if (continuedWindows >= this.maxContinuationWindows || progressInWindow === 0) break;
        messages.push(buildRunCheckpoint(turnLog.slice(-24), "automatic_continuation", runId));
        await this.saveCheckpoint(messages);
        continuedWindows++; roundLimit += this.maxIterations; progressInWindow = 0;
        this.log(`Continuing from checkpoint; round allowance extended to ${roundLimit}.`);
      }
      activeTurn = i;
      throwIfAborted(controller.signal);
      this.log(`\n--- Turn ${i} ---`);
      this.emit({ type: "turn_start", turn: i, maxTurns: roundLimit });
      this.applyPendingModel(messages);

      if (this.maxIterations > 4 && i === roundLimit - 3) {
        messages.push(buildTurnBudgetReminder(roundLimit - i));
      }

      // ── Apply sliding-window condensation before calling the model ──
      const turnStart = Date.now();
      this.emit({ type: "model_stream_start", turn: i });
      let turn: ModelTurn;
      try {
        turn = await this.callModel(
          await this.contextForRequest(messages, controller.signal, i),
          i,
          controller.signal,
        );
      } catch (error) {
        const inputOverflow = error instanceof ProviderError && error.code !== "context_budget_exceeded" &&
          (error.status === 413 || /context_length_exceeded|prompt_too_long|input_too_long/.test(error.code ?? "") || /(?:prompt|input|context).*(?:too long|exceeds.*(?:limit|maximum|budget)|maximum.*tokens)/i.test(error.message));
        if (inputOverflow && !recoveredInputOverflow) {
          recoveredInputOverflow = true;
          const reported = /maximum context length is\s*([\d,]+)|>\s*([\d,]+)\s*(?:maximum|tokens)|maximum(?: allowed)?(?: input)?(?: token count)?\s*[:(]\s*([\d,]+)/i.exec(error.message);
          const serverLimit = reported ? Number((reported[1] ?? reported[2] ?? reported[3])!.replaceAll(",", "")) : undefined;
          const previous = this.memory.maxInputTokens!;
          const next = Math.max(1, Math.floor(serverLimit && serverLimit > 0 ? Math.min(previous * .8, serverLimit - (this.maxTokens ?? 16_000) - 2000) : Math.min(previous * .7, this.lastInputEstimate * this.tokenEstimateFactor * .5)));
          this.memory.maxInputTokens = next;
          this.inputBudgetRecoverySource = "Provider input-overflow recovery (reduced effective allowance)";
          this.tokenEstimateFactor = Math.max(this.tokenEstimateFactor, 1.5);
          this.log(`[recovery] provider input overflow; compacting to ${next} tokens before retrying the model request.`);
          turn = await this.callModel(await this.contextForRequest(messages, controller.signal, i), i, controller.signal);
        } else
        // A provider can reject an otherwise successful tool turn because a
        // streamed encrypted-thinking block was malformed upstream. Retrying
        // with that opaque metadata removed is safe: previous tool results
        // remain in history and no Studio mutation is replayed.
        if (
          !repairedReasoningContinuity &&
          isReasoningContinuityError(error) &&
          stripReasoningMetadata(messages)
        ) {
          repairedReasoningContinuity = true;
          this.log("[recovery] provider rejected reasoning continuity; retrying without opaque reasoning metadata");
          turn = await this.callModel(
            await this.contextForRequest(messages, controller.signal, i),
            i,
            controller.signal,
          );
        } else {
          throw error;
        }
      }
      const turnDuration = Date.now() - turnStart;
      this.accumulate(usage, turn.usage);
      if (turn.usage.promptTokens > 0 && this.lastInputEstimate > 0) {
        this.tokenEstimateFactor = Math.max(.5, Math.min(4, turn.usage.promptTokens / this.lastInputEstimate * 1.15));
      }
      this.logTurnUsage(turn.usage);
      this.emit({
        type: "model_stream_end",
        turn: i,
        attempt: turn.attempt,
        attemptId: turn.attemptId,
        durationMs: turnDuration,
        usage: turn.usage,
        finishReason: turn.finishReason,
      });

      // Never execute a partial batch, even if some sibling arguments parse.
      // Missing/unknown finish reasons also mean the response is unconfirmed.
      if (turn.finishReason !== "stop" && turn.finishReason !== "tool_calls" &&
          turn.finishReason !== "reasoning_pause") {
        if (isYieldRequested()) {
          yielded = true;
          if (turn.content.trim() && turn.toolCalls.length === 0) {
            messages.push({ role: "assistant", content: turn.content.trimEnd() });
          }
          return makeResult(turn.content.trim(), i, true, "completed");
        }
        const reason = turn.finishReason === "length" || turn.finishReason === "content_filter"
          ? turn.finishReason : "provider_incomplete";
        // Cut off at the output limit (or with no finish reason): nothing in the
        // partial turn ran. Ask the model to continue in smaller pieces.
        if (reason !== "content_filter" && lengthRecoveries++ < 2) {
          turnLog.push({
            turn: i, durationMs: turnDuration, usage: turn.usage,
            action: { kind: "error", message: `Model output was cut off (${turn.finishReason ?? "no finish reason"}); asking it to continue.` },
            reasoning: turn.reasoningDetails,
          });
          if (turn.content.trim() && turn.toolCalls.length === 0) {
            messages.push({ role: "assistant", content: turn.content.trimEnd() });
          }
          messages.push({ role: "user", internalContext: "summary", content:
            `${REASONING_CONTINUATION_PREFIX} Your last response was cut off at the output limit before it finished, so no tool call in it ran. ` +
            "Continue the task. Keep each response smaller: write a large script in parts (create it with the first part, then add the rest with patch_script), " +
            "and split big batches into several calls." });
          continue;
        }
        turnLog.push({
          turn: i, durationMs: turnDuration, usage: turn.usage,
          action: { kind: "error", message: `Model ended with ${turn.finishReason ?? "no finish reason"}.` },
          reasoning: turn.reasoningDetails,
        });
        return makeResult(turn.content.trim(), i, false, reason);
      }

      // ── A malformed call must never enter provider history ────────────
      // Some compatible providers validate historical assistant tool calls
      // before reading the following tool result. If we replay bad JSON here,
      // they return HTTP 400 and the model never receives the correction.
      const preparedCalls = turn.toolCalls.map((call) => ({
        call,
        prepared: this.prepareToolCall(call),
      }));
      const rejectedCalls = preparedCalls.filter(
        (entry): entry is { call: ToolCall; prepared: Extract<PreparedToolCall, { ok: false }> } => !entry.prepared.ok,
      );
      let normalizedArguments = false;
      for (const {call, prepared} of preparedCalls) {
        if (!prepared.ok || JSON.stringify(prepared.args) === JSON.stringify(prepared.params)) continue;
        // Replay the values we actually validated and executed. Otherwise a
        // provider can reject the next request for historical schema violations.
        call.function.arguments = JSON.stringify(prepared.params);
        normalizedArguments = true;
      }

      let repeatedValidationFailure = false;
      const repairLines = rejectedCalls.map(({ call, prepared }) => {
        const example = this.tools.find((tool) => tool.name === call.function.name)?.example;
        return `- ${call.function.name}: ${prepared.result.error}` +
          (example ? `\n  Valid example arguments: ${example}` : "");
      });
      for (const {call, prepared} of rejectedCalls) {
        const issue = `${call.function.name}:${prepared.result.ok ? "" : prepared.result.error}`;
        const count = (validationFailures.get(issue) ?? 0) + 1;
        validationFailures.set(issue, count);
        if (count === 3) correctiveNotes.push(correctiveNote(call.function.name, prepared.result.ok ? "" : prepared.result.error));
        if (count >= 5) repeatedValidationFailure = true;
      }
      // Invalid calls never enter provider history. Valid calls share the
      // normal outcome/checkpoint pipeline, including during model repair.
      turn.toolCalls = preparedCalls.filter(entry => entry.prepared.ok).map(entry => entry.call);
      for (const {call, prepared} of rejectedCalls) {
        const ordinal = preparedCalls.findIndex(entry => entry.call === call) + 1;
        const {result, params} = await this.executeToolCall(call, i, ordinal, runId, controller.signal, prepared);
        turnLog.push({turn: i, durationMs: 0,
          usage: turn.toolCalls.length === 0 && call === rejectedCalls[0]?.call ? turn.usage : parseTurnUsage(null),
          action: {kind: "tool_call", name: call.function.name, params: redactToolParams(params, call.function.name)},
          toolResult: {ok: false, body: truncateToolResult(result.ok ? result.display : result.error, this.memory)}});
      }
      const appendToolRepair = () => {
        if (repairLines.length === 0) return;
        messages.push({role: "user", content:
          `${TOOL_CALL_REPAIR_PREFIX} The previous function call(s) were rejected before execution and removed from provider history. ` +
          "Mutations after a rejected call were skipped because they may depend on it. Confirmed earlier operations and independent reads remain available. " +
          "Reissue only the needed calls with valid native JSON objects and published parameter names. Do not describe calls in prose.\n" +
          repairLines.join("\n")});
      };

      // ── Store assistant message with tool calls + reasoning preserved ──
      const assistantMsg: Message = {
        role: "assistant",
        content: turn.content.trimEnd(),
      };
      if (turn.toolCalls.length > 0) assistantMsg.tool_calls = turn.toolCalls;
      if (rejectedCalls.length === 0 && turn.reasoningDetails.length > 0) {
        assistantMsg.reasoning_details = turn.reasoningDetails;
      }
      if (rejectedCalls.length === 0 && turn.reasoningText) assistantMsg.reasoning = turn.reasoningText;
      if (rejectedCalls.length === 0 && !normalizedArguments && turn.nativeItems.length) assistantMsg.provider_items = { provider: this.provider, model: this.model,
        routeKey: this.modelInfo?.metadata?.routeKey, items: turn.nativeItems };
      if (turn.finishReason === "reasoning_pause") {
        // Keep signed/native reasoning on its original channel. Copying it
        // into assistant text breaks provider semantics and duplicates tokens.
        messages.push(assistantMsg);
        if (isYieldRequested()) { yielded = true; return makeResult(turn.content.trim(), i, true, "completed"); }
        messages.push({
          role: "user",
          content: `${REASONING_CONTINUATION_PREFIX} Continue the original task from the previous step. You may think further, call a tool, or answer when ready. Do not restart the task.`,
        });
        continue;
      }
      // ── No tool calls → final answer ──
      if (turn.toolCalls.length === 0 && rejectedCalls.length === 0) {
        const finalText = turn.content.trim();
        if (isYieldRequested()) {
          yielded = true;
          if (finalText.length > 0 || assistantMsg.reasoning_details || assistantMsg.reasoning) {
            messages.push(assistantMsg);
          }
          if (finalText.length > 0) {
            turnLog.push({
              turn: i,
              durationMs: turnDuration,
              usage: turn.usage,
              action: { kind: "final", text: finalText },
              reasoning: turn.reasoningDetails,
            });
          }
          return makeResult(finalText, i, true, "completed");
        }
        const state = this.taskMemory.get("task_state") ?? latestContext(messages, "task_state")?.content;
        const pendingPlan = !!state && /"status":"(?:pending|in_progress)"/.test(state);
        // The model returned nothing: ask once more before giving up.
        if (finalText.length === 0 && emptyRecoveries++ < 1) {
          messages.push({ role: "user", internalContext: "summary", content:
            `${REASONING_CONTINUATION_PREFIX} Your last response was empty. Continue the task: call a tool or give your final answer.` });
          continue;
        }
        // Unfinished todos get one reminder; after that the answer is accepted
        // and the UI shows the open items instead of failing the run.
        if (pendingPlan && turn.finishReason === "stop" && incompletePlanReplies++ < 1) {
          messages.push(assistantMsg, {role: "user", internalContext: "summary", content: "The task list still contains unfinished deliverables. Continue those tasks and verification, or explain the concrete blocker and accurately mark the remaining work. A progress promise is not completion."});
          continue;
        }
        // The finish gate: work with no evidence after it gets one reminder per kind, then the answer is accepted.
        // Like access modes, nothing is gated unless the caller asks: the host always does.
        const verification = options.verification ?? (options.accessMode ? "require" : "off");
        if (verification === "require" && turn.finishReason === "stop" && finalText.length > 0 &&
            options.accessMode !== "read_only" && options.accessMode !== "plan" && options.accessMode !== "ask_first") {
          const reminder = verificationReminder(this.toolRunner.evidence.report(), verificationAsked);
          if (reminder) {
            for (const kind of reminder.kinds) verificationAsked.add(kind);
            messages.push(assistantMsg, { role: "user", internalContext: "summary", content: reminder.text });
            continue;
          }
        }
        if (verification !== "off" && turn.finishReason === "stop" && finalText.length > 0) {
          const report = this.toolRunner.evidence.report();
          if (report) this.emit({ type: "run_report", report });
        }
        const terminationReason: AgentResult["terminationReason"] =
          finalText.length === 0
            ? "empty_response"
            : turn.finishReason === "stop"
              ? "completed"
              : "provider_incomplete";
        const completed = terminationReason === "completed";
        turnLog.push({
          turn: i,
          durationMs: turnDuration,
          usage: turn.usage,
          action: completed
            ? { kind: "final", text: finalText }
            : {
                kind: "error",
                message: `Model ended with ${turn.finishReason ?? "no finish reason"}.`,
              },
          reasoning: turn.reasoningDetails,
        });
        if (completed) {
          messages.push(assistantMsg);
        }
        return makeResult(finalText, i, completed, terminationReason);
      }

      // ── Execute every tool call in this turn, in order ──
      messages.push(assistantMsg);
      await this.saveCheckpoint(messages);
      const parallelReads = turn.toolCalls.every((call) => this.tools.find((tool) => tool.name === call.function.name)?.readOnly === true)
        ? new Array<Awaited<ReturnType<Agent["executeToolCall"]>>>(turn.toolCalls.length) : undefined;
      let parallelFailure: unknown;
      const parallelProgress: Array<{call: ToolCall; params: Record<string, unknown>; result: ToolResult}> = [];
      const batchImages: Array<{ tool: string; images: ToolImage[] }> = [];
      if (parallelReads) {
        let next = 0;
        const workers = await Promise.allSettled(Array.from({length: Math.min(4, turn.toolCalls.length)}, async () => {
          while (next < turn.toolCalls.length) {
            if (controller.signal.aborted) break;
            const index = next++;
            const call = turn.toolCalls[index]!;
            attemptedCalls.add(call.id);
            const entry = preparedCalls.find(entry => entry.call === call)!;
            parallelReads[index] = await this.executeToolCall(call, i, preparedCalls.indexOf(entry) + 1, runId, controller.signal, entry.prepared);
          }
        }));
        const failure = workers.find((worker) => worker.status === "rejected");
        if (failure?.status === "rejected") parallelFailure = failure.reason;
      }
      let repeatedReadFailure = false;
      for (let c = 0; c < turn.toolCalls.length; c++) {
        if (!parallelReads) throwIfAborted(controller.signal);
        const call = turn.toolCalls[c]!;
        // Stop launching queued reads on cancellation, but retain every result
        // that settled. Never fall back to executing an unstarted read here.
        if (parallelReads && !parallelReads[c]) continue;
        const entry = preparedCalls.find(entry => entry.call === call)!;
        const prepared = entry.prepared;
        const ordinal = preparedCalls.indexOf(entry) + 1;
        const skipMutation = prepared.ok && prepared.tool.readOnly !== true &&
          preparedCalls.slice(0, ordinal - 1).some(entry => !entry.prepared.ok);
        if (!skipMutation) attemptedCalls.add(call.id);
        const { result, params } = parallelReads?.[c] ?? await this.executeToolCall(
          call, i, ordinal, runId, controller.signal,
          skipMutation ? {ok: false, args: prepared.args, parseError: false,
            result: {ok: false, code: "tool_skipped", error: "Not executed: another call in this batch failed validation. Correct the rejected call and reissue the needed operations."}} : prepared,
        );

        let body = result.ok ? result.display : result.error;
        body = truncateToolResult(body, this.memory);
        if (this.runHooks?.archiveContext && (result.ok ? result.display : result.error).length > (this.memory.maxToolResultLength ?? 8_000) && !body.includes("__noTruncate__") && body.includes("[TRUNCATED:")) {
          const ref = this.runHooks.archiveContext([{role: "tool", tool_call_id: call.id, content: result.ok ? result.display : result.error}]);
          body = `Full tool output: ${ref} (read_context).\n` + body;
        }
        if (result.ok && (body === result.display || result.display === "__noTruncate__" + body)) body = repeatedReadNote(messages, call.function.name, body) ?? body;
        if (result.ok && result.images?.length) {
          if (modelAcceptsImages(this.modelInfo)) batchImages.push({ tool: call.function.name, images: result.images });
          else body += imagesNotViewableNote(result.images.length);
        }

        turnLog.push({
          turn: i,
          durationMs: c === 0 ? turnDuration : 0,
          // Attribute the model-call usage to the first record only so
          // aggregate totals are not double-counted.
          usage: c === 0 ? turn.usage : parseTurnUsage(null),
          action: { kind: "tool_call", name: call.function.name, params: redactToolParams(params, call.function.name) },
          toolResult: { ok: result.ok, body },
          reasoning: c === 0 ? turn.reasoningDetails : undefined,
        });
        this.log(
          `[tool result:${result.ok ? "ok" : "error"}] ${body.slice(0, 500)}${body.length > 500 ? "…" : ""}`,
        );
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: body,
          tool_outcome: { ok: result.ok, ...(!result.ok ? { code: result.code, indeterminate: result.indeterminate } : {}) },
        });
        if (result.ok && call.function.name === "update_todos") {
          const data = result.data as {todos?: unknown} | undefined;
          if (Array.isArray(data?.todos)) this.taskMemory.set("task_state", "CURRENT TASK STATE (not a new request):\n" + JSON.stringify({todos: data.todos}));
        }
        if (result.ok && call.function.name === "update_task_checkpoint") {
          const data = result.data as {taskCheckpoint?: unknown} | undefined;
          if (data?.taskCheckpoint) this.taskMemory.set("task_checkpoint", "DURABLE TASK CHECKPOINT (model-maintained memory; original user instructions take priority):\n" + JSON.stringify(data.taskCheckpoint));
        }
        if (!parallelReads) await this.saveCheckpoint(messages);
        if (!parallelReads && controller.signal.aborted) {
          stoppedToolOutcome = { body, indeterminate: !result.ok && result.indeterminate === true };
          throw abortError(controller.signal.reason);
        }
        if (!parallelReads && !result.ok && result.indeterminate) {
          if (recoverIndeterminate(call.function.name, params)) {
            closeToolBatch("Not executed: an earlier change could not be confirmed. Re-read the target, then reissue what is still needed.", i);
            break;
          }
          const failure = `Studio could not confirm the outcome of ${call.function.name}, several times in this run. Inspect the target in Studio; the operation may have changed it.`;
          this.emit({ type: "run_failure", turn: i, message: failure });
          return makeResult(failure, i, false, "indeterminate");
        }
        if (parallelReads) parallelProgress.push({call, params, result});
        else {
          const stalled = observeReadProgress(call, params, result);
          if (stalled) return stalled;
        }
        if (skipMutation) continue;
        if (result.ok && !["update_todos", "update_task_checkpoint", "remember_project"].includes(call.function.name)) progressInWindow++;
        if (!result.ok) {
          // All independent reads have already finished; record each outcome.
          if (parallelReads) {
            repeatedReadFailure = repeatedOperationFailure(call, params, result.error) || repeatedReadFailure;
            continue;
          }
          // A confirmed failure is useful feedback, not a reason to abandon
          // the user's task. Let the model inspect/replan before the rest of
          // its queued calls run, and bound only unchanged failed operations.
          closeToolBatch("Not executed: an earlier tool failed. Revise the plan using that error before reissuing this call.", i);
          if (repeatedOperationFailure(call, params, result.error)) {
            const failure =
              `I stopped after ${call.function.name} failed five times with the same error, even after a corrective note. ` +
              "Review the failed tool card; pressing Continue will re-check Studio and try another approach.";
            this.emit({ type: "run_failure", turn: i, message: failure });
            return makeResult(failure, i, false, "provider_incomplete");
          }
          break;
        }
      }
      // Pictures follow the complete batch so call/result pairs stay contiguous.
      if (batchImages.length > 0) {
        messages.push(toolImagesMessage(batchImages));
        pruneHistoryImages(messages);
      }
      if (parallelReads || batchImages.length > 0) await this.saveCheckpoint(messages);
      if (parallelFailure) throw parallelFailure;
      throwIfAborted(controller.signal);
      // Observing progress can terminate a run, so do it only once the full
      // parallel batch has durable, ordered outcomes.
      for (const {call, params, result} of parallelProgress) {
        if (!result.ok && result.indeterminate) {
          if (recoverIndeterminate(call.function.name, params)) continue;
          const failure = `Could not confirm the outcome of ${call.function.name}, several times in this run. Inspect the target in Studio before continuing.`;
          this.emit({type: "run_failure", turn: i, message: failure});
          return makeResult(failure, i, false, "indeterminate");
        }
        const stalled = observeReadProgress(call, params, result);
        if (stalled) return stalled;
      }
      if (isYieldRequested()) {
        yielded = true;
        return makeResult("", i, true, "completed");
      }
      appendToolRepair();
      if (repeatedValidationFailure) {
        const failure = "I stopped after the model repeated the same invalid tool call five times, even after a corrective note. Nothing invalid was sent to Studio. Try Continue, or switch to a model tested with Wright.";
        this.emit({type: "run_failure", turn: i, message: failure});
        return makeResult(failure, i, false, "provider_incomplete");
      }
      if (repeatedReadFailure) {
        const failure = "I stopped after the same read failed five times with the same error. Review the failed tool card; the path may not exist.";
        this.emit({type: "run_failure", turn: i, message: failure});
        return makeResult(failure, i, false, "provider_incomplete");
      }
      appendReadRecovery();
      appendCorrectiveNotes();
    }

    this.log(`\n=== STOPPED: hit maxIterations (${roundLimit}) ===`);
    const limitMessage = `Wright stopped after ${roundLimit} model rounds without a final answer. ` +
      "The task is unfinished. Confirmed tool results were saved so a continuation can resume from them.";
    this.emit({ type: "run_failure", turn: roundLimit, message: limitMessage });
    await cleanupStoppedRun(limitMessage);
    throwIfAborted(controller.signal);
    return makeResult(
      limitMessage,
      roundLimit,
      false,
      "iteration_limit",
    );
    } catch (err) {
      if (err instanceof YieldedBeforeRetryError && !controller.signal.aborted) {
        yielded = true;
        return makeResult("", Math.max(0, activeTurn - 1), true, "completed");
      }
      if (!isAbortError(err) && !controller.signal.aborted) {
        const message = providerFailureMessage(err);
        turnLog.push({
          turn: Math.max(1, activeTurn),
          durationMs: 0,
          usage: parseTurnUsage(null),
          action: { kind: "error", message },
        });
        this.emit({ type: "run_failure", turn: Math.max(1, activeTurn), message, code: providerFailureCode(err) });
        await cleanupStoppedRun(message);
        return makeResult(
          message,
          Math.max(1, activeTurn),
          false,
          err instanceof RunCheckpointError ? "checkpoint_failed" : "provider_incomplete",
        );
      }
      const reason = stoppedToolOutcome?.body ?? (
        typeof controller.signal.reason === "string"
          ? controller.signal.reason
          : "Stopped by user."
      );
      await cleanupStoppedRun(reason);
      turnLog.push({
        turn: Math.max(1, activeTurn),
        durationMs: 0,
        usage: parseTurnUsage(null),
        action: { kind: "error", message: reason },
      });
      return makeResult(
        reason,
        Math.max(1, activeTurn),
        false,
        stoppedToolOutcome?.indeterminate ? "indeterminate" : "stopped",
      );
    } finally {
      if (!cleanupStarted) await cleanupStoppedRun("Run ended; release owned resources.");
      try { await this.saveCheckpoint(messages); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (terminalResult?.terminationReason !== "checkpoint_failed") this.emit({type: "run_failure", turn: activeTurn, message});
        if (terminalResult) {
          terminalResult.completed = false;
          terminalResult.terminationReason = "checkpoint_failed";
          terminalResult.finalText = message;
          terminalState = {completed: false, reason: "checkpoint_failed"};
          const finalRecord = turnLog.at(-1);
          if (finalRecord?.action.kind === "final") finalRecord.action = {kind: "error", message};
        }
      }
      finally { this.runHooks = undefined; }
      if (terminalResult) {
        terminalResult.wallMs = Date.now() - wallStart;
        if (terminalResult.completed && !yielded && terminalResult.finalText.trim()) {
          this.log(`\n=== DONE ===\n${terminalResult.finalText}\n`);
          this.emit({type: "final", turn: terminalResult.iterations, text: terminalResult.finalText});
        }
      }
      if (terminalState && !terminalState.completed && !this.runFailureEmitted && terminalState.reason !== "stopped") {
        this.emit({type: "run_failure", turn: Math.max(1, activeTurn), message: terminationMessage(terminalState.reason, terminalResult?.finalText)});
      }
      if (terminalState) this.emit({type: "run_end", ...terminalState});
      options.signal?.removeEventListener("abort", relayAbort);
      if (this.activeRun?.runId === runId) this.activeRun = null;
      if (this.eventState?.runId === runId) this.eventState = null;
    }
  }

  // ── Tool execution ──────────────────────────────────────────────────────────

  /** Parse and validate a tool call without executing it. This lets the run
   * loop keep malformed calls out of provider history while still rendering a
   * specific, actionable error in the transcript. */
  private prepareToolCall(call: ToolCall): PreparedToolCall {
    return this.toolRunner.prepare(call);
  }

  private executeToolCall(
    call: ToolCall,
    turn: number,
    ordinal: number,
    runId: string,
    signal: AbortSignal,
    prepared = this.prepareToolCall(call),
    parentToolCallId?: string,
  ): Promise<{ result: ToolResult; params: Record<string, unknown> }> {
    return this.toolRunner.execute(call, turn, ordinal, runId, signal, prepared, parentToolCallId);
  }

  // ── Request builder ─────────────────────────────────────────────────────────

  /** Only Anthropic honours the configured lifetime; the rest keep a prompt about five minutes. */
  private cacheTtlMs(): number | undefined {
    if (this.cacheMode === "off") return undefined;
    const anthropic = this.provider === "anthropic" || this.provider === "openrouter" && /^~?anthropic\//.test(this.model.trim());
    return this.cacheMode === "blocks" && anthropic && this.cache.ttl === "1h" ? 3_600_000 : 300_000;
  }

  private responseCacheActive(): boolean {
    return this.responseCache.enabled && this.provider === "openrouter" && this.toolSchemas.length === 0;
  }

  private buildProviderRequest(messages: Message[], reasoningEffort = this.reasoningEffort): ProviderRequest {
    const headers: Record<string, string> = {};
    if (this.responseCacheActive()) {
      headers["X-OpenRouter-Cache"] = "true";
      if (this.responseCache.ttl !== undefined) {
        headers["X-OpenRouter-Cache-TTL"] = String(this.responseCache.ttl);
      }
    }
    return {
      model: this.model,
      modelInfo: this.modelInfo,
      messages,
      tools: this.toolSchemas,
      maxOutputTokens: this.affordableMaxTokens !== undefined
        ? Math.min(this.affordableMaxTokens, this.maxTokens ?? this.affordableMaxTokens)
        : this.maxTokens,
      temperature: this.droppedParameters.has("temperature") ? undefined : this.temperature,
      timeoutMs: this.requestTimeoutMs,
      reasoningEffort: this.droppedParameters.has("reasoningEffort") ? undefined : reasoningEffort,
      configureReasoningEffort: this.configureReasoningEffort,
      sessionId: this.sessionId,
      conversationId: this.conversationId ?? this.sessionId,
      ...(this.activeRun ? { turnId: this.activeRun.runId } : {}),
      providerPreferences: this.providerPreferences,
      serviceTier: this.serviceTier,
      cache: this.cache,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    };
  }

  // ── Model call + retry ──────────────────────────────────────────────────────

  private accumulate(totals: UsageTotals, turn: TurnUsage): void {
    totals.promptTokens += turn.promptTokens;
    totals.completionTokens += turn.completionTokens;
    totals.cachedTokens += turn.cachedTokens;
    totals.cacheWriteTokens += turn.cacheWriteTokens;
    totals.reasoningTokens += turn.reasoningTokens;
    totals.totalTokens += turn.totalTokens;
    totals.costUsd += turn.costUsd;
  }

  private logTurnUsage(turn: TurnUsage): void {
    if (!this.verbose || turn.totalTokens === 0) return;
    const hitRate =
      turn.promptTokens > 0
        ? ((turn.cachedTokens / turn.promptTokens) * 100).toFixed(0)
        : "0";
    const parts = [
      `prompt=${turn.promptTokens}`,
      `cached=${turn.cachedTokens} (${hitRate}%)`,
      turn.cacheWriteTokens > 0 ? `write=${turn.cacheWriteTokens}` : null,
      `completion=${turn.completionTokens}`,
      turn.reasoningTokens > 0 ? `reasoning=${turn.reasoningTokens}` : null,
      turn.costUsd > 0 ? `cost=$${turn.costUsd.toFixed(5)}` : null,
    ].filter(Boolean);
    this.log(`[usage] ${parts.join(" | ")}`);
  }

  private async callModel(
    messages: Message[],
    turn: number,
    signal: AbortSignal,
  ): Promise<ModelTurn> {
    let attempt = 1;
    let timeoutRetries = 0;
    let emptyResponseRetries = 0;
    let healedRequests = 0;
    for (;;) {
      throwIfAborted(signal);
      const attemptId = randomUUID();
      this.emit({ type: "model_attempt_start", turn, attempt, attemptId });
      try {
        const result = await this.streamOnce(
          messages,
          turn,
          attempt,
          attemptId,
          signal,
        );
        return { ...result, attempt, attemptId };
      } catch (err) {
        const reason =
          isAbortError(err) || signal.aborted
            ? "cancelled"
            : isEmptyProviderResponse(err)
              ? "empty provider response"
            : err instanceof ProviderError && err.code === "request_timeout"
              ? "inactivity timeout"
            : err instanceof ProviderError && err.status
              ? `HTTP ${err.status}`
              : ((err as Error)?.name ?? "error");
        this.emit({
          type: "model_attempt_discarded",
          turn,
          attempt,
          attemptId,
          reason,
        });
        if (isAbortError(err) || signal.aborted) throw abortError(signal.reason);
        // Heal requests the provider was always going to reject.
        const healed = this.healProviderRequest(err);
        if (healed && healedRequests++ < 3) {
          this.emit({ type: "model_retry", turn, nextAttempt: attempt + 1, delayMs: 0, reason: healed });
          this.log(`\n[retry] ${healed}`);
          attempt++;
          continue;
        }
        const timedOut = err instanceof ProviderError && err.code === "request_timeout";
        const emptyResponse = isEmptyProviderResponse(err);
        if (timedOut && timeoutRetries >= 2) throw err;
        if (emptyResponse && emptyResponseRetries >= 2) throw err;
        if (attempt > this.maxRetries || !isRetryable(err)) throw err;
        if (timedOut) timeoutRetries++;
        if (emptyResponse) emptyResponseRetries++;
        const backoff = 1_000 * 2 ** (attempt - 1) + Math.random() * 500;
        const delay = Math.min(
          60_000,
          err instanceof ProviderError && err.retryAfterMs !== undefined
            ? Math.max(backoff, err.retryAfterMs)
            : backoff,
        );
        if (this.activeRun?.yieldRequested) throw new YieldedBeforeRetryError();
        this.emit({
          type: "model_retry",
          turn,
          nextAttempt: attempt + 1,
          delayMs: Math.round(delay),
          reason,
        });
        this.log(
          `\n[retry] ${reason}; attempt ${attempt}/${this.maxRetries} in ${Math.round(delay)}ms`,
        );
        await sleep(delay, signal);
        attempt++;
      }
    }
  }

  /**
   * Adjust the request after a provider error that names its own fix: an
   * unsupported parameter, or an output cap the account cannot afford.
   * Returns a short reason when the request changed and should be retried.
   */
  private healProviderRequest(err: unknown): string | undefined {
    if (!(err instanceof ProviderError)) return undefined;
    const text = `${err.code ?? ""} ${err.message}`;
    if (err.status === 400 || err.status === 422 || err.status === undefined) {
      if (/temperature/i.test(text) && /(unsupported|not supported|does not support|invalid|only the default|not allowed)/i.test(text) &&
          this.temperature !== undefined && !this.droppedParameters.has("temperature")) {
        this.droppedParameters.add("temperature");
        return "The model does not accept a temperature; retrying without it.";
      }
      if (/reasoning(?:[_ ]effort)?/i.test(text) && /(unsupported|not supported|does not support|invalid|not allowed)/i.test(text) &&
          this.reasoningEffort !== undefined && !this.droppedParameters.has("reasoningEffort")) {
        this.droppedParameters.add("reasoningEffort");
        return "The model does not accept a reasoning setting; retrying without it.";
      }
    }
    // OpenRouter: "This request requires more credits, or fewer max_tokens. You
    // requested up to 16000 tokens, but can only afford 3712."
    const afford = /can only afford\s+([\d,]+)/i.exec(text);
    if (afford && /(credits|max_tokens|afford)/i.test(text)) {
      const affordable = Number(afford[1]!.replaceAll(",", ""));
      const current = this.affordableMaxTokens ?? this.maxTokens ?? 16_000;
      const next = Math.floor(affordable * 0.9);
      if (next >= 256 && next < current) {
        this.affordableMaxTokens = next;
        this.emit({ type: "provider_notice", code: "low_credits",
          message: `Your provider credits are low: replies are limited to about ${next.toLocaleString("en-US")} tokens until you add credits.` });
        return `Credits are low; retrying with up to ${next} output tokens.`;
      }
    }
    return undefined;
  }

  private async streamOnce(
    messages: Message[],
    turn: number,
    attempt: number,
    attemptId: string,
    signal: AbortSignal,
  ): Promise<Omit<ModelTurn, "attempt" | "attemptId">> {
    const stream = withInactivityTimeout(
      (streamSignal) => this.adapter.stream(this.buildProviderRequest(messages), streamSignal),
      signal,
      this.requestTimeoutMs,
      this.provider,
      this.adapter.displayName,
      this.firstEventTimeoutMs,
    );

    let content = "";
    let reasoningText = "";
    let inReasoning = false;
    let lastUsage: ProviderUsage | null | undefined;
    let finishReason: string | null = null;

    // ── Index-keyed accumulation of streamed tool calls ────────────────
    const pendingCalls = new Map<
      number,
      { id: string; name: string; arguments: string }
    >();

    // ── Accumulate reasoning details with signatures intact ────────────
    const reasoningDetails: ReasoningDetail[] = [];
    let nativeItems: Record<string, unknown>[] = [];

    let assistantPrefixPrinted = false;
    const toolCallPrefixPrinted = new Set<number>();
    const minimumEchoLength = 80;
    let pendingContent = "";
    let contentChannel: "undecided" | "visible" | "reasoning_echo" = "undecided";
    let echoedReasoningChars = 0;

    const emitAssistantText = (text: string): void => {
      if (!text) return;
      if (!assistantPrefixPrinted) {
        if (this.verbose) process.stdout.write("[assistant] ");
        assistantPrefixPrinted = true;
      }
      content += text;
      this.emit({ type: "assistant_delta", turn, attempt, attemptId, text });
      if (this.verbose) process.stdout.write(text);
    };

    const consumeAssistantText = (text: string): void => {
      if (contentChannel === "visible") {
        emitAssistantText(text);
        return;
      }
      if (contentChannel === "reasoning_echo") {
        const expected = reasoningText.slice(echoedReasoningChars, echoedReasoningChars + text.length);
        let matched = 0;
        while (matched < text.length && text[matched] === expected[matched]) matched++;
        echoedReasoningChars += matched;
        if (matched < text.length) {
          contentChannel = "visible";
          emitAssistantText(text.slice(matched));
        }
        return;
      }

      pendingContent += text;
      if (!reasoningText) {
        contentChannel = "visible";
        emitAssistantText(pendingContent);
        pendingContent = "";
        return;
      }

      let matched = 0;
      const comparable = Math.min(pendingContent.length, reasoningText.length);
      while (matched < comparable && pendingContent[matched] === reasoningText[matched]) matched++;
      if (matched < comparable) {
        contentChannel = "visible";
        emitAssistantText(pendingContent);
        pendingContent = "";
        return;
      }
      if (matched >= minimumEchoLength) {
        contentChannel = "reasoning_echo";
        echoedReasoningChars = matched;
        const remainder = pendingContent.slice(matched);
        pendingContent = "";
        if (remainder) consumeAssistantText(remainder);
      }
    };

    const flushPendingContent = (): void => {
      if (!pendingContent) return;
      const duplicated = pendingContent.length >= minimumEchoLength && (
        reasoningText.startsWith(pendingContent) || pendingContent.startsWith(reasoningText)
      );
      if (!duplicated) emitAssistantText(pendingContent);
      pendingContent = "";
    };

    const beforeReads = new Map<number, Promise<void>>();
    const beforeReadController = new AbortController();
    const beforeReadSignal = AbortSignal.any([signal, beforeReadController.signal]);
    let acceptingBeforeRead = true;
    try {
    for await (const event of stream) {
      if (event.type === "activity") continue;
      if (event.type === "continuation") { nativeItems = event.items; continue; }
      throwIfAborted(signal);
      if (event.type === "usage") {
        lastUsage = event.usage;
        continue;
      }
      if (event.type === "finish") {
        finishReason = event.reason;
        continue;
      }
      if (event.type === "reasoning_detail") {
        reasoningDetails.push({ ...event.detail });
        continue;
      }
      if (event.type === "reasoning_delta") {
        // A provider can stream a space or paragraph break as its own delta.
        // Once reasoning has begun, those chunks are part of the text and
        // dropping them joins separate words and headings in the transcript.
        if (event.text && (reasoningText.length > 0 || event.text.trim().length > 0)) {
          reasoningText += event.text;
          this.emit({
            type: "reasoning_delta",
            turn,
            attempt,
            attemptId,
            text: event.text,
          });
          // Let an active stream reach its answer/tool calls and signed
          // reasoning blocks. A character estimate is not a token deadline;
          // aborting here repeatedly discarded healthy provider responses.
        }
        continue;
      }
      if (event.type === "tool_call_delta") {
        if (this.verbose && inReasoning) {
          process.stdout.write("\x1b[0m\n\x1b[90m" + "─".repeat(60) + "\x1b[0m\n");
          inReasoning = false;
        }
        const idx = event.index;
        let entry = pendingCalls.get(idx);
        if (!entry) {
          entry = { id: "", name: "", arguments: "" };
          pendingCalls.set(idx, entry);
          this.emit({
            type: "tool_call_announced",
            turn,
            attempt,
            attemptId,
            queueId: `${attemptId}:${idx}`,
            index: idx,
          });
        }
        if (event.id) entry.id = event.id;
        if (event.name) entry.name += event.name;
        if (event.arguments) entry.arguments += event.arguments;
        if (event.name || event.arguments) {
          const scriptDraft = projectScriptToolDraft(entry.name, entry.arguments);
          this.emit({
            type: "tool_call_delta",
            turn,
            attempt,
            attemptId,
            queueId: `${attemptId}:${idx}`,
            index: idx,
            name: entry.name,
            argumentChars: entry.arguments.length,
            scriptDraft,
          });
          if (
            this.readScriptSource && scriptDraft?.path &&
            (scriptDraft.operation === "write" || scriptDraft.operation === "patch") &&
            !beforeReads.has(idx)
          ) {
            const path = scriptDraft.path;
            const read = Promise.resolve()
              .then(() => this.readScriptSource!(path, beforeReadSignal))
              .then((snapshot) => {
                if (snapshot !== undefined && acceptingBeforeRead && !beforeReadSignal.aborted) {
                  this.emit({
                    type: "script_before_source",
                    turn,
                    queueId: `${attemptId}:${idx}`,
                    source: typeof snapshot === "string" ? snapshot : snapshot.source,
                    className: typeof snapshot === "string" ? undefined : snapshot.className,
                  });
                }
              })
              .catch(() => {});
            beforeReads.set(idx, read);
          }
        }
        if (this.verbose) {
          if (!toolCallPrefixPrinted.has(idx)) {
            if (!toolCallPrefixPrinted.size) process.stdout.write("\n");
            process.stdout.write(`[tool call ${idx}] ${entry.name}(`);
            toolCallPrefixPrinted.add(idx);
          } else if (event.name) {
            process.stdout.write(event.name);
          }
        }
        continue;
      }
      if (event.type === "text_delta" && event.text.length > 0) {
        if (inReasoning) {
          if (this.verbose) {
            process.stdout.write("\x1b[0m\n\x1b[90m" + "─".repeat(60) + "\x1b[0m\n");
          }
          inReasoning = false;
        }
        consumeAssistantText(event.text);
      }
    }
    flushPendingContent();
    if (beforeReads.size > 0) {
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...beforeReads.values()]),
        new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, 140); }),
      ]);
      if (graceTimer) clearTimeout(graceTimer);
    }
    } finally {
      acceptingBeforeRead = false;
      beforeReadController.abort("Model draft finished.");
    }

    if (this.verbose) {
      process.stdout.write(inReasoning ? "\x1b[0m\n" : "\n");
      if (toolCallPrefixPrinted.size > 0) process.stdout.write(")\n");
    }

    const indexedToolCalls = [...pendingCalls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, call]) => ({
        index,
        call: {
          id: call.id || `call_${index}_${randomUUID().slice(0, 8)}`,
          type: "function" as const,
          function: { name: call.name, arguments: call.arguments },
        },
      }));
    const callIds = new Set<string>();
    for (const {index, call} of indexedToolCalls) {
      if (!Number.isInteger(index) || index < 0 || !call.function.name.trim() || callIds.has(call.id)) {
        throw new ProviderError({provider: this.provider, code: "invalid_tool_stream", retryable: false,
          message: "Provider returned an incomplete tool name, invalid tool index, or duplicate tool-call ID. No operation from this response was executed."});
      }
      callIds.add(call.id);
    }
    const toolCalls: ToolCall[] = indexedToolCalls.map((entry) => entry.call);

    // Some providers exhaust the output budget before our character guard
    // fires. Their readable reasoning is still valuable continuation context.
    if (finishReason === "length" && reasoningText && pendingCalls.size === 0) {
      finishReason = "reasoning_pause";
    }

    if (toolCalls.length === 0 && !content.trim() &&
        finishReason === "stop") {
      if (reasoningText.trim()) {
        finishReason = "reasoning_pause";
      } else {
        throw new ProviderError({
          provider: this.provider,
          code: "empty_response",
          message: "Provider returned an empty response",
          retryable: true,
        });
      }
    }

    for (const { index, call } of indexedToolCalls) {
      this.emit({
        type: "tool_call_ready",
        turn,
        attempt,
        attemptId,
        queueId: `${attemptId}:${index}`,
        index,
        toolCallId: call.id,
        name: call.function.name,
      });
    }

    return {
      content,
      reasoningText,
      toolCalls,
      reasoningDetails,
      nativeItems,
      usage: parseTurnUsage(lastUsage),
      finishReason,
    };
  }

  private log(msg: string): void {
    if (this.verbose) process.stdout.write(msg + "\n");
  }

  private runFailureEmitted = false;

  private emit(payload: AgentEventPayload): void {
    try {
      if (!this.eventState) return;
      if (payload.type === "run_failure") this.runFailureEmitted = true;
      const event = {
        ...payload,
        sessionId: this.sessionId,
        runId: this.eventState.runId,
        sequence: ++this.eventState.sequence,
        timestamp: Date.now(),
      } as AgentEvent;
      this.onEvent?.(event);
    } catch {
      // Rendering telemetry must never interrupt the agent's work.
    }
  }
}
