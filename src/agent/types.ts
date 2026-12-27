/**
 * `json` accepts any native JSON value. Use it for genuinely polymorphic
 * inputs such as a Roblox property value; do not pretend those are strings in
 * the provider schema, because that makes otherwise valid tool calls fail
 * schema validation upstream.
 */
export type ParamType = "string" | "number" | "integer" | "boolean" | "enum" | "array" | "object" | "json";

/**
 * Values passed to a tool after schema validation.  Tool calls are native JSON,
 * so preserving objects and arrays here is essential for Roblox datatypes such
 * as Vector3, CFrame, UI trees, patches, and declarative build plans.
 */
export type ParamValue = string | number | boolean | null | JsonObject | JsonArray;
export interface JsonObject { [key: string]: ParamValue }
export interface JsonArray extends Array<ParamValue> {}
export type ToolParams = Record<string, ParamValue>;

export interface ToolParameter {
  name: string;
  description: string;
  required: boolean;
  type?: ParamType;
  enumValues?: string[];
  /** A more precise provider-facing schema for structured object/array inputs. */
  schema?: Record<string, unknown>;
  /** If true, this param is hidden from the system prompt (used for internal plumbing). */
  internal?: boolean;
  /** For optional string params: "" is a real value (e.g. replacement text
   * that deletes lines). Otherwise an empty string counts as omitted. */
  allowEmpty?: boolean;
}

/**
 * How much one tool call can do. `read` inspects, `edit` changes the place in
 * a way Studio's undo can reverse, and `irreversible` leaves the undo stack or
 * this computer (an upload, a paid request, a local program).
 */
export type ToolRisk = "read" | "edit" | "irreversible";

/** How much the agent may do without asking. Chosen per chat in the composer. */
export type AccessMode = "read_only" | "ask_first" | "auto" | "full_auto" | "plan";

export type ToolImageMediaType = "image/png" | "image/jpeg" | "image/webp";

/** A picture a tool produced, as base64 without a data-URL prefix. */
export interface ToolImage {
  mediaType: ToolImageMediaType;
  data: string;
  width?: number;
  height?: number;
  label?: string;
}

/** A stored picture. Events carry this instead of the bytes. */
export interface ToolMediaRef {
  id: string;
  mediaType: ToolImageMediaType;
  bytes: number;
  width?: number;
  height?: number;
  label?: string;
}

/** What an approval card shows before a tool call runs. */
export interface ApprovalSummary {
  image?: { file: string; hash: string };
  title: string;
  detail?: string;
  preview?: { language: string; text: string; truncated?: boolean };
}

/** A sign-in the app can make for the user while a run waits. */
export type ConnectService = "chatgpt";

/**
 * A sign-in one tool call cannot run without. The user is asked to connect it
 * or cancel, where the approval would be; connecting is their yes to the call.
 */
export interface ConnectionNeed {
  service: ConnectService;
  /** What the card says, in the approval card's terms. */
  summary: ApprovalSummary;
  /** What the model is told when the user cancels. */
  declined: string;
}

export interface ToolSuccess {
  ok: true;
  display: string;
  data?: unknown;
  operation?: ToolOperationMetadata;
  /** Pictures for the model and the user. Stored once; events carry `media`. */
  images?: ToolImage[];
  media?: ToolMediaRef[];
}

export interface ToolError {
  ok: false;
  error: string;
  /** Stable machine-readable failure category for the desktop UI. */
  code?: string;
  /** A timed-out/disconnected mutation may already have changed Studio. */
  indeterminate?: boolean;
  data?: unknown;
  operation?: ToolOperationMetadata;
}

export interface ToolOperationMetadata {
  commandId: string;
  operationId: string;
  undo?: unknown;
}

export type ToolResult = ToolSuccess | ToolError;

export interface Tool {
  name: string;
  /** Explicit opt-in: independent batches may run concurrently. */
  readOnly?: boolean;
  /** Defaults to `read` for a readOnly tool and `edit` for any other. */
  risk?: ToolRisk | ((params: ToolParams) => ToolRisk);
  /** What the approval card says; a generic summary is built when omitted. */
  describeApproval?: (params: ToolParams) => ApprovalSummary;
  /** Pin a live preview and its one-use execution together, even in Full auto. */
  prepareApproval?: (params: ToolParams, runId: string, signal: AbortSignal) => Promise<
    { summary: ApprovalSummary; execute: Tool["execute"] } | ToolError
  >;
  /** The sign-in this call needs and does not have, or null when it can run as it is. Asked on every call, so it must be cheap. */
  connection?: (params: ToolParams) => ConnectionNeed | null;
  description: string;
  parameters: ToolParameter[];
  example?: string;
  /** Deterministic preflight. Rejected calls never reach Studio or provider tool history. */
  validate?: (params: ToolParams) => string | null;
  execute: (
    params: ToolParams,
    context?: ToolExecutionContext,
  ) => Promise<ToolResult | string> | ToolResult | string;
}

/** Execution metadata passed to tools without exposing it to the model. */
export interface ToolExecutionContext {
  signal: AbortSignal;
  sessionId: string;
  runId: string;
  turn: number;
  toolCallId: string;
  ordinal: number;
  /** Bind runtime output before Studio can emit the first frame. */
  bindPlaytestSession?: (sessionId: string, mode: string) => void;
  /** Publish the exact source read immediately before a script mutation. */
  reportScriptBeforeSource?: (source: string) => void;
  /** What this run has changed and checked so far; null when it has changed nothing. */
  evidenceReport?: () => import("./evidence.js").RunReport | null;
  /** Run a composed call through the agent's normal validation and events. */
  executeTool?: (name: string, params: Record<string, unknown>, toolCallId: string, ordinal: number, signal: AbortSignal) => Promise<ToolResult>;
}

export type Role = "system" | "user" | "assistant" | "tool";

/** A native (OpenAI-style) tool call emitted by the assistant. */
export interface ToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    /** JSON arguments; accepted coercions are normalized before history replay. */
    arguments: string;
  };
}

export interface Message {
  role: Role;
  /**
   * Plain text content. For assistant messages this is commentary or the
   * final answer; tool invocations live in `tool_calls`, not here.
   */
  content: string;
  /** Native tool calls (assistant messages only). */
  tool_calls?: ToolCall[];
  /** Links a `role: "tool"` result message to the call that produced it. */
  tool_call_id?: string;
  /** Kept through persistence/compaction so adapters can represent failures correctly. */
  tool_outcome?: { ok: boolean; code?: string; indeterminate?: boolean };
  /** Ordered native output, scoped to the exact provider/model that produced it. */
  provider_items?: { provider: string; model: string; routeKey?: string; items: Record<string, unknown>[] };
  /** Original context for a native checkpoint; restored before changing route/model. */
  contextArchive?: string;
  /**
   * Internal reasoning / thinking process from extended-thinking models
   * (Claude 3.7 Sonnet+, OpenAI o4-mini, etc.). This is separate from
   * content and is NOT parsed for tool calls. It is stored for continuity
   * but does not affect the agent's actions.
   *
   * These MUST be stored and replayed byte-for-byte (including the opaque
   * `signature` string) to satisfy the upstream API's cryptographic
   * continuity validation.  If a model switch occurs mid-session or
   * validation fails, the agent should strip these fields rather than
   * mutate them.
   */
  reasoning_details?: ReasoningDetail[];
  /** Plain reasoning returned by providers that do not use structured blocks. */
  reasoning?: string;
  /**
   * Host-only marker: the run that produced this message. It never reaches a
   * provider (every wire message is rebuilt from role/content/tool_calls), and
   * it exists so deleting one turn can remove exactly that turn's messages
   * from the continuation history instead of guessing at text boundaries.
   */
  runId?: string;
  /** Provenance of a summary; deleting a contributing turn invalidates it. */
  sourceRunIds?: string[];
  /** Model-only context; never a genuine user turn or a visible assistant reply. */
  internalContext?: "summary" | "native_compaction" | "read_recovery" | "task_state" | "task_checkpoint" | "project_state" | "tool_images";
  /** Pictures sent with a user-role message. Adapters attach them natively. */
  images?: ToolImage[];
}

/** The explicit provider adapter selected for this agent run. */
export type ProviderKind =
  | "gemini"
  | "anthropic"
  | "openrouter"
  | "openai"
  | "chatgpt"
  | "compatible"
  | "zai"
  | "kimi"
  | "deepseek"
  | "claude-code"
  | "antigravity";

export type ReasoningEffort =
  | "ultra"
  | "max"
  | "xhigh"
  | "high"
  | "medium"
  | "low"
  | "minimal"
  | "none";

export type ServiceTier = "auto" | "default" | "flex" | "priority" | "ultrafast";

export type CacheTtl = "5m" | "1h";

export interface CacheConfig {
  enabled: boolean;
  ttl: CacheTtl;
}

/**
 * OpenRouter HTTP response caching configuration.
 * When enabled, identical requests return cached responses with zero billing.
 * Headers: X-OpenRouter-Cache, X-OpenRouter-Cache-TTL
 */
export interface ResponseCacheConfig {
  enabled: boolean;
  /** TTL in seconds (1-86400, default 300 if not specified) */
  ttl?: number;
}

/** Snapshot of a single agent turn — what the model did, what it cost, how long it took. */
export interface TurnRecord {
  turn: number;
  durationMs: number;
  usage: TurnUsage;
  action:
    | { kind: "tool_call"; name: string; params: Record<string, unknown> }
    | { kind: "final"; text: string }
    | { kind: "error"; message: string };
  toolResult?: { ok: boolean; body: string };
  /** Reasoning / thinking process from extended-thinking models (optional). */
  reasoning?: ReasoningDetail[];
}

export interface UsageTotals {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface TurnUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  costUsd: number;
}

// ─── Extended thinking / reasoning ──────────────────────────────────────────

/**
 * A single reasoning detail block returned by Anthropic extended-thinking
 * models (Claude 3.7 Sonnet+).  The `signature` field is an opaque,
 * cryptographically signed token that proves the thinking block has not
 * been tampered with.  It MUST be preserved byte-for-byte across turns.
 */
export interface ReasoningDetail {
  /** Provider-defined discriminator. Unknown values must be preserved. */
  type?: string;
  /** Known fields are documented for consumers, but are never rewritten. */
  thinking?: string;
  text?: string;
  summary?: string;
  signature?: string;
  [key: string]: unknown;
}

// ─── Memory / context management config ─────────────────────────────────────

export interface MemoryConfig {
  /** Input budget after reserving model output; native call/result groups stay intact. */
  maxInputTokens?: number;
  /**
   * @deprecated Used only by the legacy condenseHistory utility. Live agents
   * compact on token pressure and ignore this setting.
   */
  maxDetailedTurns?: number;

  /**
   * Maximum character length for a single tool-result message body.
   * Tool outputs exceeding this limit are truncated with a sentinel
   * note, preventing context-window bloat and cache invalidation.
   *
   * Default: 8 000.
   */
  maxToolResultLength?: number;
}
