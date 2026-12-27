/**
 * Event-sourced turn reducer.
 *
 * One user request = one Turn. The ordered AgentEvent stream is reduced into
 * an interleaved render list (prose + tool elements) with NO reordering,
 * no group collapse, and no "N steps" chrome. Tool cards are reserved at
 * `tool_call_announced`, filled at `ready`, and finalized at `tool_end`.
 * Discarded model attempts retract their prose and unstarted placeholders.
 *
 * Change tools targeting the same instance fold into ONE live card per
 * object. Until the backend provides stable instance IDs, the card follows
 * the object's path through renames and moves.
 */

import { diffLines } from "diff";
import { current, isDraft } from "immer";
import type {
  AgentEvent,
  ApprovalOutcome,
  ApprovalSummary,
  ConnectService,
  RunReport,
  ScriptToolDraft,
  TerminationReason,
  TodoItem,
  ToolResult,
  ToolRisk,
} from "@/protocol/agentEvents";
import type { LogEntry, MessageAttachment, MessageReference, QueueEntry, StudioCommandEvent } from "@/protocol/messages";
import type { ReasoningEffort } from "@/protocol/messages";
import { parseAskedAnswers, parseQuestions, type AskQuestion, type AskedAnswer } from "@/protocol/questions";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";

// ─── Render model ─────────────────────────────────────────────────────────────

export type ToolCategory =
  | "inspect"
  | "verify"
  | "change"
  | "bulk"
  | "multi"
  | "runtime"
  | "plan"
  | "ask"
  | "luau"
  | "internal"
  | "unknown";

export const TOOL_CATEGORIES: Record<string, ToolCategory> = {
  search_devforum: "inspect",
  read_devforum_topic: "inspect",
  read_devforum_post: "inspect",
  search_roblox_docs: "inspect",
  read_roblox_docs: "inspect",
  load_skill: "inspect",
  search_assets: "inspect",
  get_asset_details: "inspect",
  get_asset_thumbnail: "inspect",
  list_upload_files: "inspect",
  // Shown as their own activity rows; neither produces a change card.
  upload_asset: "inspect",
  read_analytics: "inspect",
  read_funnel: "inspect",
  read_shop: "inspect",
  read_feedback: "inspect",
  change_shop_item: "inspect",
  transform_instance: "inspect",
  search_modules: "inspect",
  install_module: "inspect",
  // Its own row with the picture under it; never folded into a group.
  generate_image: "inspect",
  find_saved_images: "inspect",
  // Roblox Studio's own generators: each its own row, never folded into a group.
  generate_mesh: "inspect",
  generate_material: "inspect",
  generate_animation: "inspect",
  get_tree: "inspect",
  get_children: "inspect",
  get_properties: "inspect",
  get_properties_tree: "inspect",
  read_script: "inspect",
  grep: "inspect",
  scan_scripts: "verify",
  scan_script: "verify",
  write_script: "change",
  create_script: "change",
  patch_script: "change",
  create_instance: "change",
  set_property: "change",
  delete_instance: "change",
  reparent_instance: "change",
  create_ui_tree: "bulk",
  batch_ops: "bulk",
  execute_dop: "bulk", // Historical saved chats; no longer a published tool.
  multi: "multi",
  get_studio_mode: "inspect",
  start_playtest: "runtime",
  stop_playtest: "runtime",
  get_playtest_output: "runtime",
  screenshot: "inspect",
  ui_snapshot: "inspect",
  ui_layout_check: "inspect",
  find_z_fighting: "inspect",
  wait: "inspect",
  send_input: "inspect",
  ui_click: "inspect",
  update_todos: "plan",
  ask_user: "ask",
  update_task_checkpoint: "internal",
  update_goal: "inspect",
  read_plan: "inspect",
  update_plan: "inspect",
  plan_step: "internal",
  finish_plan: "inspect",
  remember_project: "internal",
  read_context: "inspect",
  list_scripts: "inspect",
  run_luau: "luau",
  get_selection: "inspect",
  insert_asset: "change",
};

const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);

export type ToolStatus = "announced" | "ready" | "running" | "done" | "failed";
export type ActivityPhase =
  | "collecting"
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "unconfirmed";

export interface ToolCallState {
  /** Immutable presentation identity. It never changes when a provider call ID arrives. */
  activityId: string;
  attemptId: string;
  ordinal: number;
  toolCallId: string;
  queueId: string;
  /** Child calls live inside this grouped action, including after replay. */
  parentToolCallId?: string;
  name: string;
  category: ToolCategory;
  status: ToolStatus;
  phase: ActivityPhase;
  params: Record<string, unknown>;
  /** Transport progress while the model is still assembling arguments. */
  argumentChars?: number;
  /** UI-safe create/patch artifact; raw provider JSON never reaches a view. */
  scriptDraft?: ScriptToolDraft;
  /** Read before the edit, published while the replacement is still streaming. */
  scriptBeforeSource?: string;
  scriptClassName?: string;
  result?: ToolResult;
  /** When the call began to run (after any approval), for work that shows elapsed time. */
  startedAt?: number;
  durationMs?: number;
  progress?: { completed: number; total?: number; message?: string };
  indeterminate?: boolean;
  /** True when this call folded into an existing card (no own row). */
  folded: boolean;
}

export interface ProseItem {
  id: string;
  kind: "prose";
  attemptId: string;
  text: string;
  streaming: boolean;
}

export interface ReasoningItem {
  id: string;
  kind: "reasoning";
  attemptId: string;
  text: string;
  streaming: boolean;
  /** Timestamp of the first non-empty provider reasoning delta. */
  startedAt: number;
  /** Time from the first visible reasoning delta until this trace was sealed. */
  durationMs?: number;
  effort: ReasoningEffort;
}

export interface ToolItem {
  id: string;
  kind: "tool";
  toolCallId: string;
}

export interface NoticeItem {
  id: string;
  kind: "notice";
  tone: "muted" | "error";
  text: string;
}

export interface CompactionItem {
  id: string;
  kind: "compaction";
  status: "running" | "completed" | "unchanged" | "cancelled" | "failed";
}

export type TurnItem = ProseItem | ReasoningItem | ToolItem | NoticeItem | CompactionItem;

export interface PropSet {
  name: string;
  value: string;
}

export interface ChangeCard {
  /** Immutable operation identity; paths are labels and may change. */
  key: string;
  activityId: string;
  artifactId: string;
  /** Display path; follows rename/reparent (a label, not identity). */
  path: string;
  /** The first fully parsed script label stays stable while its source streams. */
  displayPath?: string;
  className: string;
  isScript: boolean;
  isNew: boolean;
  skipped: boolean;
  deleted: boolean;
  status: "drafting" | "active" | "done" | "failed";
  properties: PropSet[];
  attributes: PropSet[];
  reparented?: { from: string; to: string };
  beforeSource?: string;
  afterSource?: string;
  /** Explicitly separates a live draft from the last confirmed snapshots. */
  contentMode: "draft-source" | "draft-hunks" | "applying-preview" | "confirmed-diff" | "source-unavailable";
  draftRevision?: number;
  draftComplete?: boolean;
  draftSource?: string;
  sourceProvenance?: "readback" | "derived" | "submitted" | "unavailable";
  patches: { id?: string; old: string; new: string; oldComplete?: boolean; newStarted?: boolean; newComplete?: boolean }[];
  patchNotes: string[];
  warnings: string[];
  toolCallIds: string[];
  error?: string;
  /** A rewrite Wright held until the model saves it with useHeldSource. */
  held?: boolean;
  indeterminate: boolean;
}

export interface UiTreeNode {
  name: string;
  className: string;
  children: UiTreeNode[];
}

export interface BulkCard {
  key: string;
  tool: "batch_ops" | "execute_dop" | "create_ui_tree";
  status: "running" | "done" | "failed";
  label: string;
  progress?: { completed: number; total?: number; message?: string };
  instanceCount?: number;
  path?: string;
  tree?: UiTreeNode;
  ops: BulkOperation[];
  rolledBack: boolean;
  indeterminate: boolean;
  error?: string;
}

export interface BulkOperation {
  id: string;
  tool: string;
  label: string;
  detail?: string;
  path?: string;
  className?: string;
  ok?: boolean;
  rolledBack?: boolean;
}

/**
 * One `update_todos` call, rendered inline where it happened like any other
 * tool. Each call keeps its own snapshot so the transcript stays an honest
 * record of what the plan looked like at that moment instead of rewriting
 * one card at the top of the turn.
 */
export interface TodoCardState {
  toolCallId: string;
  /** Call order within the turn; 0 is the list's creation. */
  ordinal: number;
  todos: TodoItem[];
  /**
   * The model's `showToUser` argument. False means "this is a routine status
   * update" and the card renders collapsed unless it is the first or the
   * finished list, which always stay open.
   */
  showToUser: boolean;
  status: "running" | "done" | "failed";
}

/** One request for the user's approval, keyed by the tool call it gates. */
export interface ApprovalState {
  runId?: string;
  approvalId: string;
  toolCallId: string;
  name: string;
  risk: ToolRisk;
  summary: ApprovalSummary;
  /** The call waits for this sign-in, not for a yes: the card offers to connect it or cancel. */
  connect?: ConnectService;
  status: "waiting" | ApprovalOutcome;
  requestedAt: number;
}

/** One ask_user call: what Wright asked, and what the user said once they did. Keyed by the call's row in the turn. */
export interface QuestionState {
  /** The id the host knows the call by; an answer names it. */
  questionId: string;
  questions: AskQuestion[];
  /** "cancelled": the run stopped or ended before an answer. */
  status: "waiting" | "answered" | "skipped" | "cancelled";
  /** One entry per question, once answered. */
  answers?: AskedAnswer[];
  askedAt: number;
}

export type PlaytestStatus =
  | "starting"
  /** Studio started the test, but the game had not loaded when start_playtest gave up waiting. */
  | "loading"
  | "running"
  | "reconciling"
  | "stopping"
  | "failed"
  | "stopped"
  | "indeterminate";

export type PlaytestCaptureStatus =
  | "connecting"
  | "receiving"
  | "quiet"
  | "unavailable"
  | "truncated";

export interface PlaytestCard {
  activityId: string;
  toolCallId: string;
  sessionId?: string;
  mode: string;
  status: PlaytestStatus;
  captureStatus: PlaytestCaptureStatus;
  logs: LogEntry[];
  errorCount: number;
  warningCount: number;
  /** Count of get_playtest_output polls folded into this card. */
  polls: number;
  /** Why Studio's final runtime state needs user review, when applicable. */
  reconciliationMessage?: string;
  /** A direct Studio stop must never be restyled later as a passed playtest. */
  stopOrigin?: "user" | "external";
  truncated: boolean;
  /** How long the game has been loading, while it loads. */
  loadingMs?: number;
  /** Which step Studio did not confirm, when the card is indeterminate. */
  unconfirmed?: "start" | "stop";
}

/**
 * A measured context that falls below this share of the previous reading, from
 * at least this size, was compacted by the provider itself. Nothing else in a
 * run makes the next request that much smaller.
 */
const PROVIDER_COMPACTION_RATIO = 0.6;
const PROVIDER_COMPACTION_MIN = 20_000;

/**
 * Provider-measured token usage for one turn. Every number here is reported by
 * the provider in `model_stream_end`; nothing is estimated locally, so the
 * composer's context meter can state a real figure instead of a guess.
 */
export interface TurnUsageState {
  budget?: Extract<import("@/protocol/agentEvents").AgentEventPayload, {type: "context_budget"}>;
  compaction?: Extract<import("@/protocol/agentEvents").AgentEventPayload, {type: "context_compaction"}>;
  /**
   * Prompt tokens on the turn's most recent model call — exactly what the
   * model had in its context on that request. Later calls in the same turn
   * replace it, which is what makes the meter move during a long run.
   */
  contextTokens: number;
  /**
   * The latest request this turn both estimated and had counted: what Wright
   * guessed its input to be, and what the provider then measured. The meter
   * reads the next estimate through it.
   */
  calibration?: {estimated: number; measured: number};
  /** Cached share of `contextTokens` on that same call. */
  cachedTokens: number;
  /** Share of `contextTokens` that same call wrote to the provider's cache. */
  cacheWriteTokens: number;
  /** Completion tokens produced by that same call. */
  outputTokens: number;
  /** When that same call finished; the provider's cache ages from here. */
  measuredAt?: number;
  /** Prompt tokens across every call in the turn, and the share read from cache. */
  promptTokensTotal: number;
  cachedTokensTotal: number;
  /** Prompt + completion across every call in the turn. */
  totalTokens: number;
  /** Provider-reported spend across every call in the turn, in USD. */
  costUsd: number;
  /** Model calls this turn has made (retries and tool loops included). */
  calls: number;
  /**
   * Usage a provider reported once for the whole message instead of per call
   * (Antigravity): real totals over `calls` calls, known once the message ends.
   */
  messageUsage?: {input: number; cached: number; cacheWrite: number; output: number; calls: number};
  /** Text and thinking streamed this turn, for an estimate while no call has reported usage. */
  streamedChars?: number;
  /**
   * The provider shrank its own context this turn without Wright compacting
   * (Antigravity and Claude Code compact their sessions by themselves): the
   * measured size before and after.
   */
  providerCompaction?: {from: number; to: number; at: number};
}

export type TurnStatus =
  | "running"
  | "completed"
  | "stopped"
  | "failed"
  | "interrupted"
  | "indeterminate";

export interface Turn {
  runId: string;
  cloud?: QueueEntry["cloud"];
  userText: string;
  references: MessageReference[];
  /** Files sent with the message. */
  attachments: MessageAttachment[];
  /** The slash command the message was sent with: a prompt command, "compact" or "goal". `userText` is then its argument. */
  command?: string;
  /** "goal": Wright started this run itself to continue toward the chat's goal. */
  origin?: "goal";
  startedAt: number;
  status: TurnStatus;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  terminationReason?: TerminationReason;
  terminationHealth?: string;
  /** Stable failure code from run_failure (auth, credits, rate_limit, ...). */
  errorCode?: string;
  /** What the run changed and checked, sent before its final answer. */
  report?: RunReport;
  /** True when the run reached a final answer (false for mid-generation handoffs). */
  hasFinal?: boolean;
  items: TurnItem[];
  toolCalls: Record<string, ToolCallState>;
  cards: Record<string, ChangeCard>;
  bulkCards: Record<string, BulkCard>;
  /** Independent runtime sessions keyed by the immutable start activity. */
  playtests: Record<string, PlaytestCard>;
  playtestBySession: Record<string, string>;
  activePlaytestId: string | null;
  /** Latest validated list — what the persistent tracker reads. */
  todos: TodoItem[] | null;
  /** toolCallId -> the inline card for that update_todos call. */
  todoCards: Record<string, TodoCardState>;
  /** toolCallId of the most recent todo card, the tracker's scroll anchor. */
  todoItemId: string | null;
  /** Most recent successfully accepted plan; tracker navigation targets this. */
  acceptedTodoItemId: string | null;
  stats: { instances: number; additions: number; deletions: number };
  /** What this turn cost the context window and the account. */
  usage: TurnUsageState;
  error?: string;
  /** attemptId -> prose item id (retraction on discarded attempts). */
  proseByAttempt: Record<string, string>;
  /** The final event identifies a model turn, not an attempt. */
  attemptByModelTurn: Record<number, string>;
  lastSequence?: number;
  eventSessionId?: string;
  /**
   * attemptId -> the reasoning item still receiving deltas. Cleared the
   * moment anything else arrives, so a sealed trace can never re-open.
   */
  reasoningByAttempt: Record<string, string>;
  /** queueId -> tool item id, for announced→ready correlation. */
  itemByQueueId: Record<string, string>;
  /** queueId -> toolCallId once ready. */
  callByQueueId: Record<string, string>;
  /** index within the model turn -> queueId, for orphaned tool_start joins. */
  queueIdByOrdinal: Record<string, string>;
  /**
   * Set while an edit from this turn waits on another chat: its edit to finish,
   * or the playtest it started to end.
   */
  waitingFor?: { reason: "edit" | "playtest"; threadId?: string; operationId: string } | null;
  /** Places this turn changed that another running chat also changed. */
  overlaps?: Array<{ paths: string[]; otherThreadIds: string[] }>;
  /** toolCallId -> the approval that call asked for, waiting or answered. */
  approvals?: Record<string, ApprovalState>;
  /** The row of an ask_user call -> its question, waiting or settled. */
  questions?: Record<string, QuestionState>;
}

export function createTurn(
  runId: string,
  userText: string,
  startedAt: number,
  references: MessageReference[] = [],
  attachments: MessageAttachment[] = [],
  sent: { command?: string; origin?: "goal"; cloud?: QueueEntry["cloud"] } = {},
): Turn {
  return {
    runId,
    userText,
    references,
    attachments,
    ...(sent.command ? { command: sent.command } : {}),
    ...(sent.origin ? { origin: sent.origin } : {}),
    ...(sent.cloud ? { cloud: sent.cloud } : {}),
    startedAt,
    status: "running",
    items: [],
    toolCalls: {},
    cards: {},
    bulkCards: {},
    playtests: {},
    playtestBySession: {},
    activePlaytestId: null,
    todos: null,
    todoCards: {},
    todoItemId: null,
    acceptedTodoItemId: null,
    stats: { instances: 0, additions: 0, deletions: 0 },
    usage: {
      contextTokens: 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 0,
      promptTokensTotal: 0,
      cachedTokensTotal: 0,
      totalTokens: 0,
      costUsd: 0,
      calls: 0,
    },
    proseByAttempt: {},
    attemptByModelTurn: {},
    reasoningByAttempt: {},
    itemByQueueId: {},
    callByQueueId: {},
    queueIdByOrdinal: {},
  };
}

// ─── Small helpers ────────────────────────────────────────────────────────────

let itemCounter = 0;
function nextItemId(prefix: string): string {
  itemCounter += 1;
  return `${prefix}-${itemCounter}`;
}

function categoryOf(name: string): ToolCategory {
  return TOOL_CATEGORIES[name] ?? "unknown";
}

/**
 * A reasoning trace is finished the instant the model produces anything else
 * — visible prose or the first fragment of a tool call — not when the whole
 * iteration ends. Sealing here is what lets the thoughts row collapse while
 * the rest of the turn keeps streaming.
 */
function sealReasoning(turn: Turn, attemptId: string, completedAt?: number): void {
  const itemId = turn.reasoningByAttempt[attemptId];
  if (!itemId) return;
  delete turn.reasoningByAttempt[attemptId];
  const item = turn.items.find((candidate) => candidate.id === itemId);
  if (item?.kind === "reasoning") {
    item.streaming = false;
    if (completedAt !== undefined) item.durationMs = Math.max(0, completedAt - item.startedAt);
  }
}

/** Seal every open trace for events that carry no attempt (tools, run end). */
function sealAllReasoning(turn: Turn, completedAt?: number): void {
  for (const attemptId of Object.keys(turn.reasoningByAttempt)) {
    sealReasoning(turn, attemptId, completedAt);
  }
}

const MIN_REASONING_ECHO_LENGTH = 80;

export function stripReasoningEcho(text: string, traces: readonly string[]): string {
  let visible = text.trimStart();
  const candidates = traces
    .map((trace) => trace.trim())
    .filter((trace) => trace.length >= MIN_REASONING_ECHO_LENGTH)
    .sort((left, right) => right.length - left.length);

  for (const trace of candidates) {
    if (trace.startsWith(visible) && visible.length >= MIN_REASONING_ECHO_LENGTH) return "";
    if (visible.startsWith(trace)) visible = visible.slice(trace.length).trimStart();
  }
  return visible;
}

function reasoningForAttempt(turn: Turn, attemptId: string): string[] {
  return turn.items
    .filter((item): item is ReasoningItem => item.kind === "reasoning" && item.attemptId === attemptId)
    .map((item) => item.text);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Compact single-line rendering of a Roblox value for property lists. */
export function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "string") return value.length > 60 ? `${value.slice(0, 60)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `[${value.map((v) => formatValue(v)).join(", ")}]`;
  if (isRecord(value)) {
    const type = str(value.__type);
    if (type === "Vector3") return `${value.x}, ${value.y}, ${value.z}`;
    if (type === "BrickColor") return str(value.name) ?? "BrickColor";
    if (type === "CFrame") {
      const pos = Array.isArray(value.position) ? value.position.join(", ") : "";
      return `CFrame(${pos})`;
    }
    if (type === "Enum") return `${String(value.enum ?? "")}.${String(value.value ?? "")}`;
    if (type === "Color3" || "r" in value) {
      return `rgb(${String(value.r)}, ${String(value.g)}, ${String(value.b)})`;
    }
    try {
      const json = JSON.stringify(value);
      return json.length > 60 ? `${json.slice(0, 60)}…` : json;
    } catch {
      return "[value]";
    }
  }
  return String(value);
}

function lastSegment(path: string): string {
  const parts = path.split(".");
  return parts[parts.length - 1] ?? path;
}

function parentPathOf(path: string): string {
  const idx = path.lastIndexOf(".");
  return idx > 0 ? path.slice(0, idx) : path;
}

function createPlaytestCard(activityId: string, toolCallId: string, mode: string): PlaytestCard {
  return {
    activityId,
    toolCallId,
    mode,
    status: "starting",
    captureStatus: "connecting",
    logs: [],
    errorCount: 0,
    warningCount: 0,
    polls: 0,
    truncated: false,
  };
}

function activePlaytest(turn: Turn): PlaytestCard | undefined {
  return turn.activePlaytestId ? turn.playtests[turn.activePlaytestId] : undefined;
}

// ─── Inspect labels ──────────────────────────────────────────────────────────

/** "30s", "1.5s" or "2m 30s": a wait's length as the chat shows it. */
export function waitSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 10) / 10;
  if (rounded < 60) return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}s`;
  const whole = Math.round(rounded);
  return whole % 60 ? `${Math.floor(whole / 60)}m ${whole % 60}s` : `${whole / 60}m`;
}

export function inspectLabel(
  name: string,
  params: Record<string, unknown>,
  status: ToolStatus = "done",
): string {
  const path = str(params.path);
  const leaf = path ? lastSegment(path) : undefined;
  const settled = status === "done" || status === "failed";
  switch (name) {
    case "search_devforum":
      return `${settled ? "Searched" : "Searching"} DevForum${str(params.query) ? `: ${str(params.query)}` : ""}`;
    case "read_devforum_topic":
      return `${settled ? "Read" : "Reading"} DevForum topic${params.topicId ? ` #${params.topicId}` : str(params.url) ? ` #${/\/t\/(?:[^/\d][^/]*\/)?(\d+)/.exec(str(params.url) ?? "")?.[1] ?? ""}`.replace(/ #$/, "") : ""}`;
    case "read_devforum_post":
      return `${settled ? "Read" : "Reading"} DevForum post${params.postNumber ? ` #${params.postNumber}` : ""}`;
    case "search_roblox_docs":
      return `${settled ? "Searched" : "Searching"} Roblox docs${str(params.query) ? `: ${str(params.query)}` : ""}`;
    case "read_roblox_docs":
      return `${settled ? "Read" : "Reading"} Roblox docs${str(params.name) ? `: ${str(params.name)!.replace(/^guide:/, "")}` : ""}`;
    case "search_assets":
      return `${settled ? "Searched" : "Searching"} the Creator Store${str(params.query) ? `: ${str(params.query)}` : ""}`;
    case "get_asset_details":
      return `${settled ? "Read" : "Reading"} asset ${String(params.assetId ?? "")}`.trimEnd();
    case "get_asset_thumbnail":
      return `${settled ? "Looked" : "Looking"} at asset ${String(params.assetId ?? "")}`.trimEnd();
    case "list_upload_files":
      return settled ? "Checked the uploads folder" : "Checking the uploads folder";
    case "read_analytics":
    case "read_funnel":
    case "read_shop":
    case "read_feedback": {
      const subject = name === "read_analytics" ? "game analytics" : name === "read_funnel" ? "funnel steps" : name === "read_shop" ? "the shop" : "player feedback";
      return `${status === "failed" ? "Could not check" : settled ? "Checked" : "Checking"} ${subject}`;
    }
    case "change_shop_item":
      if (params.kind === "subscription") return `${status === "failed" ? "Could not verify" : settled ? "Verified" : "Updating"} subscription description ${params.subscriptionId ?? ""}`.trimEnd();
      return `${status === "failed" ? "Could not verify" : settled ? "Verified" : "Updating"} ${params.kind === "pass" ? "game pass" : "developer product"}${params.id ? ` #${params.id}` : ""}`;
    case "upload_asset": {
      const type = str(params.type);
      const as = type === "Audio" ? " as audio" : type ? ` as a ${type.toLowerCase()}` : "";
      if (status === "failed") return `Could not upload ${str(params.file) ?? "the file"} to Roblox`;
      return `${settled ? "Uploaded" : "Uploading"} ${str(params.file) ?? "a file"} to Roblox${as}`;
    }
    case "search_modules":
      return `${settled ? "Searched" : "Searching"} community modules${str(params.query) ? `: ${str(params.query)}` : ""}`;
    case "install_module": {
      const github = str(params.github);
      const what = str(params.id) ?? (github ? `${github.replace(/^https?:\/\/(www\.)?github\.com\//, "").split("/").slice(0, 2).join("/")} from GitHub` : "a module");
      if (status === "failed") return `Could not install ${what}`;
      return `${settled ? "Installed" : "Installing"} ${what}`;
    }
    case "find_saved_images":
      return `${settled ? "Looked" : "Looking"} through saved pictures${str(params.query) ? `: ${str(params.query)}` : ""}`;
    case "generate_image": {
      if (Array.isArray(params.images)) {
        const count = params.images.length;
        const what = `${count} ${params.kind === "picture" ? "picture" : "icon"}${count === 1 ? "" : "s"}`;
        if (status === "failed") return `Could not generate ${what}`;
        return `${settled ? "Generated" : "Generating"} ${what}`;
      }
      const stem = str(params.name)?.replace(/\.png$/i, "");
      const what = stem ? `${stem}.png` : params.kind === "picture" ? "a picture" : "an icon";
      if (status === "failed") return `Could not generate ${what}`;
      return `${settled ? "Generated" : "Generating"} ${what}`;
    }
    case "generate_mesh":
      return status === "failed" ? "Could not generate a mesh" : `${settled ? "Generated" : "Generating"} a mesh`;
    case "generate_material": {
      const what = str(params.name) ? `the material ${str(params.name)}` : "a material";
      return status === "failed" ? `Could not generate ${what}` : `${settled ? "Generated" : "Generating"} ${what}`;
    }
    case "generate_animation":
      return status === "failed" ? "Could not generate an animation" : `${settled ? "Generated" : "Generating"} an animation`;
    case "transform_instance":
      return status === "failed" ? `Could not move ${leaf ?? "the instance"}` : `${settled ? "Moved" : "Moving"} ${leaf ?? "an instance"}`;
    case "read_plan": {
      if (status === "failed") return "Could not read the plan";
      const verb = settled ? "Read" : "Reading";
      if (str(params.source)) return `${verb} a source from the plan`;
      if (params.open === true) return `${verb} unfinished checks in ${str(params.folder) ?? "the plan"}`;
      if (str(params.query)) return `${settled ? "Searched" : "Searching"} ${str(params.folder) ?? "the plan"} for “${str(params.query)}”`;
      if (str(params.folder)) return `${verb} the plan: ${str(params.folder)}`;
      return str(params.note) ? `${verb} the plan: ${str(params.note)}${str(params.heading) ? ` › ${str(params.heading)}` : ""}` : `${verb} the plan`;
    }
    case "update_plan": {
      const note = str(params.note) ?? "a note";
      if (status === "failed") return `Could not update the plan: ${note}`;
      const edits = Array.isArray(params.edits) ? params.edits.filter((edit): edit is Record<string, unknown> => !!edit && typeof edit === "object") : [];
      const ticks = edits.filter((edit) => edit.op === "tick");
      if (edits.length > 0 && edits.every((edit) => edit.op === "image")) {
        return `${settled ? "Added" : "Adding"} ${edits.length === 1 ? "a picture" : `${edits.length} pictures`} to the plan: ${note}`;
      }
      // One tick names its item; anything more is summed up by the note it changed.
      if (edits.length === 1 && ticks.length === 1 && typeof ticks[0]!.item === "string") {
        const state = ticks[0]!.state === "doing" ? (settled ? "Started" : "Starting") : ticks[0]!.state === "open" ? (settled ? "Reopened" : "Reopening") : settled ? "Ticked" : "Ticking";
        return `${state} “${ticks[0]!.item.slice(0, 70)}” in the plan`;
      }
      return `${settled ? "Updated" : "Updating"} the plan: ${note}`;
    }
    case "finish_plan":
      return status === "failed" ? "The plan is not ready to build yet" : settled ? "Plan ready" : "Getting the plan ready";
    case "ask_user":
      return status === "failed" ? "Question not asked" : settled ? "Asked you a question" : "Waiting for your answer";
    case "load_skill": {
      const names = Array.isArray(params.names) ? params.names.filter((item): item is string => typeof item === "string") : [];
      if (names.length > 1) return `${settled ? "Read" : "Reading"} the ${names.slice(0, -1).join(", ")} and ${names.at(-1)} skills`;
      if (names.length === 1 && !str(params.name)) params = { ...params, name: names[0] };
      const sections = Array.isArray(params.sections) ? params.sections.filter((item) => typeof item === "string" || typeof item === "number") : [];
      const what = sections.length === 0 ? "" : sections.some((item) => String(item).toLowerCase() === "all") ? " (full reference)" : ` (${sections.slice(0, 3).join(", ")}${sections.length > 3 ? ", …" : ""})`;
      return `${settled ? "Read" : "Reading"} the ${str(params.name) ?? ""} skill${what}`.replace("the  skill", "a skill");
    }
    case "get_tree":
      return leaf ? `View ${leaf}` : "View hierarchy";
    case "get_children":
      return leaf ? `View ${leaf} children` : "View children";
    case "get_properties":
      return leaf ? `Read ${leaf} properties` : "Read properties";
    case "get_properties_tree":
      return leaf ? `View ${leaf} properties` : "View instance properties";
    case "read_script": {
      const start = typeof params.startLine === "number" ? params.startLine : undefined;
      const end = typeof params.endLine === "number" ? params.endLine : undefined;
      const subject = leaf ?? "script";
      if (start !== undefined && end !== undefined) return `Read ${subject} #L${start}-L${end}`;
      return `Read ${subject}`;
    }
    case "grep":
      return str(params.query)
        ? `${settled ? "Searched" : "Searching"} for “${str(params.query)}”`
        : settled ? "Searched scripts" : "Searching scripts";
    case "get_studio_mode":
      return settled ? "Checked Studio connection" : "Checking Studio connection";
    case "screenshot":
      return `${settled ? "Took" : "Taking"} a screenshot${str(params.lookAt) ? ` of ${lastSegment(str(params.lookAt)!)}` : ""}`;
    case "ui_snapshot":
      return `${settled ? "Read" : "Reading"} the screen${str(params.filter) ? `: ${str(params.filter)}` : ""}`;
    case "ui_layout_check":
      return `${settled ? "Checked" : "Checking"} ${leaf ?? "the UI"} at other screen sizes`;
    case "find_z_fighting":
      return `${settled ? "Checked" : "Checking"} ${str(params.path) ? lastSegment(str(params.path)!) : "the place"} for z-fighting`;
    case "wait": {
      if (status === "failed") return "Could not wait";
      const seconds = typeof params.seconds === "number" && params.seconds > 0 ? ` ${waitSeconds(params.seconds)}` : "";
      return `${settled ? "Waited" : "Waiting"}${seconds}${str(params.reason) ? ` ${str(params.reason)}` : ""}`;
    }
    case "update_goal":
      // A refused report sends the agent back to check its work; the goal stays active.
      if (status === "failed") return "Goal not marked complete yet";
      return params.status === "blocked" ? (settled ? "Goal blocked" : "Reporting the goal blocked") : (settled ? "Goal reached" : "Reporting the goal reached");
    case "ui_click":
      return `${settled ? "Clicked" : "Clicking"} ${str(params.text) ? `“${str(params.text)}”` : leaf ?? "a UI element"}`;
    case "send_input":
      if (params.type === "key") {
        const hold = typeof params.hold === "number" && params.hold > 0.15 ? ` for ${params.hold}s` : "";
        return params.action === "down" ? `${settled ? "Held" : "Holding"} ${str(params.key) ?? "a key"}`
          : params.action === "up" ? `${settled ? "Released" : "Releasing"} ${str(params.key) ?? "a key"}`
          : `${settled ? "Pressed" : "Pressing"} ${str(params.key) ?? "a key"}${hold}`;
      }
      if (params.type === "text") return settled ? "Typed in the playtest" : "Typing in the playtest";
      return `${settled ? "Clicked" : "Clicking"} at (${String(params.x)}, ${String(params.y)})`;
    default:
      return `${settled ? "Ran" : "Running"} ${name.replaceAll("_", " ")}`;
  }
}

// ─── Card identity / aggregation ─────────────────────────────────────────────

function pathFromParams(name: string, params: Record<string, unknown>): string | undefined {
  const direct = str(params.path);
  if (direct) return direct;
  if (name === "create_script" || name === "create_instance") {
    const parent = str(params.parentPath);
    const nameParam = str(params.name);
    const props = isRecord(params.properties) ? params.properties : undefined;
    const propName = props ? str(props.Name) : undefined;
    const child = nameParam ?? propName;
    if (parent && child) return `${parent}.${child}`;
  }
  return undefined;
}

function classFromParams(name: string, params: Record<string, unknown>): string {
  if (name === "write_script" || name === "patch_script") return "Script";
  if (name === "create_script") return str(params.scriptType) ?? "Script";
  if (name === "create_instance") return str(params.className) ?? "Instance";
  return "Instance";
}

function getOrCreateCard(
  turn: Turn,
  name: string,
  params: Record<string, unknown>,
  activityId: string,
): ChangeCard | null {
  const path = pathFromParams(name, params);
  if (!path) return null;

  const existing = turn.cards[activityId];
  if (existing) return existing;

  const isScriptTool = name === "write_script" || name === "create_script" || name === "patch_script";
  const className = classFromParams(name, params);
  const card: ChangeCard = {
    key: activityId,
    activityId,
    artifactId: path,
    path,
    className,
    isScript: isScriptTool || SCRIPT_CLASSES.has(className),
    isNew: name === "create_instance" || name === "create_script",
    skipped: false,
    deleted: false,
    status: "active",
    properties: [],
    attributes: [],
    patches: [],
    patchNotes: [],
    warnings: [],
    toolCallIds: [],
    indeterminate: false,
    contentMode: isScriptTool ? "source-unavailable" : "confirmed-diff",
  };
  turn.cards[activityId] = card;
  return card;
}

/** Follow a rename/reparent so later calls update the SAME card. */
function moveCard(card: ChangeCard, newPath: string): void {
  if (newPath === card.path) return;
  card.path = newPath;
  card.artifactId = newPath;
}

function cardForToolCall(turn: Turn, toolCallId: string): ChangeCard | undefined {
  return Object.values(turn.cards).find((card) => card.toolCallIds.includes(toolCallId));
}

/**
 * Materialize the final Change-card surface before a tool call is executable.
 * The card is speculative while arguments stream; tool_start and tool_end
 * transition this same object to applying and confirmed states.
 */
function applyScriptDraft(
  turn: Turn,
  call: ToolCallState,
  draft: ScriptToolDraft,
): void {
  call.scriptDraft = draft;
  call.params = draft.operation === "create"
    ? {
        ...(draft.parentPath === undefined ? {} : { parentPath: draft.parentPath }),
        ...(draft.name === undefined ? {} : { name: draft.name }),
        ...(draft.scriptType === undefined ? {} : { scriptType: draft.scriptType }),
      }
    : draft.path === undefined ? {} : { path: draft.path };

  const resolvedPath = draft.operation === "create"
    ? draft.parentPath && draft.name ? `${draft.parentPath}.${draft.name}` : undefined
    : draft.path;
  // The stable title is enough to materialize the card. Source can arrive later.
  if (!resolvedPath) return;

  let card = cardForToolCall(turn, call.toolCallId);
  if (!card && resolvedPath) card = turn.cards[resolvedPath];
  if (!card) {
    const key = call.activityId;
    card = {
      key,
      activityId: call.activityId,
      artifactId: resolvedPath,
      path: resolvedPath,
      displayPath: resolvedPath,
      className: draft.scriptType ?? call.scriptClassName ?? (draft.operation === "create" ? "Script" : "Instance"),
      isScript: true,
      isNew: draft.operation === "create",
      skipped: false,
      deleted: false,
      status: "drafting",
      properties: [],
      attributes: [],
      patches: [],
      patchNotes: [],
      warnings: [],
      toolCallIds: [call.toolCallId],
      indeterminate: false,
      contentMode: draft.operation === "patch" ? "draft-hunks" : "draft-source",
      draftRevision: draft.revision,
      draftComplete: draft.complete,
      beforeSource: call.scriptBeforeSource,
    };
    turn.cards[key] = card;
  }

  if (!card.toolCallIds.includes(call.toolCallId)) card.toolCallIds.push(call.toolCallId);
  if (resolvedPath && (card.path !== resolvedPath || card.key !== resolvedPath)) {
    moveCard(card, resolvedPath);
  }
  if (draft.scriptType) card.className = draft.scriptType;
  card.status = "drafting";
  card.draftRevision = draft.revision;
  card.draftComplete = draft.complete;
  if ((draft.operation === "create" || draft.operation === "write") && draft.source !== undefined) {
    card.draftSource = draft.source;
    card.contentMode = "draft-source";
  }
  if (draft.operation === "patch" && draft.patches !== undefined) {
    card.patches = draft.patches.map((patch) => ({ ...patch }));
    card.contentMode = "draft-hunks";
  }
}

function replaceCardToolCallId(turn: Turn, previousId: string, nextId: string): void {
  for (const card of Object.values(turn.cards)) {
    const index = card.toolCallIds.indexOf(previousId);
    if (index >= 0) card.toolCallIds[index] = nextId;
  }
}

function retractDraftCard(turn: Turn, toolCallId: string): void {
  for (const card of Object.values(turn.cards)) {
    if (card.status !== "drafting" || !card.toolCallIds.includes(toolCallId)) continue;
    card.toolCallIds = card.toolCallIds.filter((id) => id !== toolCallId);
    if (card.toolCallIds.length === 0) delete turn.cards[card.key];
  }
}

// ─── Diff stats (jsdiff line counts drive the +N −N badges) ─────────────────

export function countDiffLines(before: string, after: string): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const part of diffLines(before, after)) {
    const lines = part.count ?? part.value.split("\n").length - 1;
    if (part.added) add += lines;
    else if (part.removed) del += lines;
  }
  return { add, del };
}

// ─── The reducer ──────────────────────────────────────────────────────────────

export function settleCompaction(turn: Turn, status: "cancelled" | "failed"): void {
  for (const item of turn.items) {
    if (item.kind === "compaction" && item.status === "running") item.status = status;
  }
  if (turn.usage.compaction?.phase === "start") {
    turn.usage.compaction = {...turn.usage.compaction, phase: "end", outcome: status};
  }
}

/**
 * Apply a bridge notice about sharing Studio with another chat. Returns false
 * when the event is not one of those, or changes nothing.
 */
export function applySharingEvent(turn: Turn, event: StudioCommandEvent): boolean {
  if (event.type === "waiting_for_turn") {
    turn.waitingFor = { reason: event.reason, threadId: event.heldByThreadId, operationId: event.operationId };
    return true;
  }
  if (event.type === "edit_overlap") {
    const others = event.otherThreadIds ?? [];
    const known = (turn.overlaps ??= []);
    const existing = known.find((entry) => entry.otherThreadIds.join() === others.join());
    if (!existing) {
      known.push({ paths: [...event.paths], otherThreadIds: [...others] });
      return true;
    }
    const added = event.paths.filter((path) => !existing.paths.includes(path));
    existing.paths.push(...added);
    return added.length > 0;
  }
  // The edit got its turn: it was sent, or it finished.
  if ((event.type === "sent" || event.type === "result") && turn.waitingFor?.operationId === event.operationId) {
    turn.waitingFor = null;
    return true;
  }
  return false;
}

export function applyAgentEvent(turn: Turn, event: AgentEvent): void {
  turn.lastSequence = event.sequence;
  turn.eventSessionId = event.sessionId;
  // A wait belongs to one tool call; whatever ends the call ends the wait.
  if (turn.waitingFor && (event.type === "tool_end" || event.type === "run_end")) turn.waitingFor = null;
  switch (event.type) {
    case "context_compaction": {
      if (event.phase === "start") {
        sealAllReasoning(turn, event.timestamp);
        for (const entry of turn.items) if (entry.kind === "prose") entry.streaming = false;
      }
      let item = [...turn.items].reverse().find((entry): entry is CompactionItem => entry.kind === "compaction" && entry.status === "running");
      if (!item) {
        item = {id: `compaction:${event.sessionId}:${event.sequence}`, kind: "compaction", status: "running"};
        turn.items.push(item);
      }
      turn.usage.compaction = event;
      if (event.phase === "end") {
        item.status = event.outcome ?? "completed";
        if (event.usage) {
          turn.usage.totalTokens += event.usage.totalTokens || event.usage.promptTokens + event.usage.completionTokens;
          turn.usage.promptTokensTotal += event.usage.promptTokens;
          turn.usage.cachedTokensTotal += Math.min(event.usage.cachedTokens, event.usage.promptTokens);
          turn.usage.costUsd += event.usage.costUsd;
        }
        turn.usage.calls += event.calls ?? (event.usage ? 1 : 0);
      }
      return;
    }
    case "context_budget": {
      const prior = turn.usage.budget;
      if (prior && !prior.estimated && !event.estimated && !event.compacted && !turn.usage.compaction && prior.source === event.source
        && prior.inputTokens >= PROVIDER_COMPACTION_MIN && event.inputTokens < prior.inputTokens * PROVIDER_COMPACTION_RATIO) {
        turn.usage.providerCompaction = {from: prior.inputTokens, to: event.inputTokens, at: event.timestamp};
      }
      turn.usage.budget = event;
      return;
    }
    case "run_start":
      turn.status = "running";
      turn.model = event.model;
      turn.reasoningEffort = event.reasoningEffort;
      return;
    case "model_switch": {
      const modelChanged = event.model !== turn.model;
      turn.model = event.model;
      turn.reasoningEffort = event.reasoningEffort;
      const name = event.label?.replace(/^[^:]{1,40}:\s+/, "") || event.model.slice(event.model.lastIndexOf("/") + 1);
      const effort = event.reasoningEffort && event.reasoningEffort !== "none" ? REASONING_EFFORT_LABELS[event.reasoningEffort] : null;
      turn.items.push({
        id: nextItemId("notice"),
        kind: "notice",
        tone: "muted",
        text: modelChanged ? `Switched to ${name}${effort ? ` · ${effort}` : ""}` : `Reasoning set to ${effort ?? "Off"}`,
      });
      return;
    }

    case "model_attempt_start":
      turn.attemptByModelTurn[event.turn] = event.attemptId;
      // Reasoning effort is only a request to the provider, not proof that a
      // visible trace was returned. Create the row lazily on the first
      // meaningful reasoning_delta so private/empty traces stay invisible.
      return;

    case "model_stream_start":
    case "turn_start":
    case "model_retry":
      // Ambient only — the calm design deliberately renders nothing here.
      return;

    case "reasoning_delta": {
      // Providers may send empty framing chunks (or whitespace-only summaries)
      // when reasoning is enabled. They must not create a visible row.
      let itemId = turn.reasoningByAttempt[event.attemptId];
      if (!itemId && !event.text.trim()) return;
      turn.attemptByModelTurn[event.turn] = event.attemptId;
      if (!itemId) {
        itemId = nextItemId("reasoning");
        turn.reasoningByAttempt[event.attemptId] = itemId;
        turn.items.push({
          id: itemId,
          kind: "reasoning",
          attemptId: event.attemptId,
          text: "",
          streaming: true,
          startedAt: event.timestamp,
          effort: turn.reasoningEffort ?? "medium",
        });
      }
      turn.usage.streamedChars = (turn.usage.streamedChars ?? 0) + event.text.length;
      const item = turn.items.find((candidate) => candidate.id === itemId);
      if (item?.kind === "reasoning") {
        item.text += event.text;
        item.streaming = true;
      }
      return;
    }

    case "assistant_delta": {
      if (!event.text) return;
      turn.attemptByModelTurn[event.turn] = event.attemptId;
      // Visible prose means the model has stopped thinking for this attempt.
      sealReasoning(turn, event.attemptId, event.timestamp);
      let itemId: string | undefined = turn.proseByAttempt[event.attemptId];
      const tail = turn.items.at(-1);
      // Text following a tool or resumed reasoning belongs after that item,
      // even when the provider uses the same attempt for both text segments.
      if (itemId && tail?.id !== itemId) {
        const previous = turn.items.find((item) => item.id === itemId);
        if (previous?.kind === "prose") previous.streaming = false;
        itemId = undefined;
      }
      if (!itemId) {
        itemId = nextItemId("prose");
        turn.proseByAttempt[event.attemptId] = itemId;
        turn.items.push({
          id: itemId,
          kind: "prose",
          attemptId: event.attemptId,
          text: "",
          streaming: true,
        });
      }
      turn.usage.streamedChars = (turn.usage.streamedChars ?? 0) + event.text.length;
      const item = turn.items.find((i) => i.id === itemId);
      if (item?.kind === "prose") {
        item.text += event.text;
        item.streaming = true;
      }
      return;
    }

    case "model_stream_end": {
      for (const item of turn.items) {
        if (item.kind !== "prose" || item.attemptId !== event.attemptId) continue;
        item.text = stripReasoningEcho(item.text, reasoningForAttempt(turn, event.attemptId));
        item.streaming = false;
      }
      sealReasoning(turn, event.attemptId, event.timestamp);
      // Usage is the provider's own measurement of this call. A discarded
      // attempt still consumed tokens, so totals keep it; only a call that
      // actually reported a prompt size may move the context figure.
      const usage = event.usage;
      if (usage) {
        const budget = turn.usage.budget;
        const matchesRequest = !budget || (budget.turn === undefined || budget.turn === event.turn) &&
          (!turn.attemptByModelTurn[event.turn] || turn.attemptByModelTurn[event.turn] === event.attemptId);
        // A prompt larger than the window was never one request: chats saved before `countsContext` existed.
        const oneCall = event.countsContext !== false && usage.promptTokens <= (budget?.contextLength ?? Infinity);
        if (usage.promptTokens > 0 && matchesRequest && oneCall) {
          turn.usage.contextTokens = usage.promptTokens;
          if (budget?.estimated && budget.inputTokens > 0) turn.usage.calibration = {estimated: budget.inputTokens, measured: usage.promptTokens};
          if (budget) turn.usage.budget = {...budget, inputTokens: usage.promptTokens, estimated: false};
          turn.usage.cachedTokens = usage.cachedTokens;
          turn.usage.cacheWriteTokens = usage.cacheWriteTokens ?? 0;
          turn.usage.outputTokens = usage.completionTokens;
          turn.usage.measuredAt = event.timestamp;
        }
        turn.usage.promptTokensTotal += usage.promptTokens;
        turn.usage.cachedTokensTotal += Math.min(usage.cachedTokens, usage.promptTokens);
        turn.usage.totalTokens +=
          usage.totalTokens || usage.promptTokens + usage.completionTokens;
        turn.usage.costUsd += usage.costUsd;
        turn.usage.calls += 1;
        if (usage.promptTokens > 0 && !oneCall) {
          const cached = Math.min(usage.cachedTokens, usage.promptTokens);
          const cacheWrite = Math.min(usage.cacheWriteTokens ?? 0, usage.promptTokens - cached);
          turn.usage.messageUsage = {input: usage.promptTokens - cached - cacheWrite, cached, cacheWrite, output: usage.completionTokens, calls: turn.usage.calls};
        }
      }
      return;
    }

    case "model_attempt_discarded": {
      // Retract the attempt's prose and its never-executed placeholders so a
      // retry can never appear as duplicate content. An attempt
      // can own several reasoning rows (thinking resumed after a tool call),
      // so retraction matches on the attempt itself.
      turn.items = turn.items.filter((item) => item.kind !== "prose" || item.attemptId !== event.attemptId);
      delete turn.proseByAttempt[event.attemptId];
      turn.items = turn.items.filter(
        (item) => item.kind !== "reasoning" || item.attemptId !== event.attemptId,
      );
      delete turn.reasoningByAttempt[event.attemptId];
      turn.items = turn.items.filter((i) => {
        if (i.kind !== "tool") return true;
        const call = turn.toolCalls[i.toolCallId];
        if (!call) return false;
        const keep = call.status !== "announced" && call.status !== "ready";
        if (!keep) {
          retractDraftCard(turn, call.toolCallId);
          delete turn.toolCalls[i.toolCallId];
          delete turn.itemByQueueId[call.queueId];
        }
        return keep;
      });
      return;
    }

    case "tool_call_announced": {
      // The model has moved on to acting; its thoughts for this attempt are done.
      sealReasoning(turn, event.attemptId, event.timestamp);
      const callId = `pending:${event.queueId}`;
      const itemId = nextItemId("tool");
      const call: ToolCallState = {
        activityId: `${turn.runId}:${event.attemptId}:${event.queueId}`,
        attemptId: event.attemptId,
        ordinal: event.index,
        toolCallId: callId,
        queueId: event.queueId,
        name: "",
        category: "unknown",
        status: "announced",
        phase: "collecting",
        params: {},
        folded: false,
      };
      turn.toolCalls[callId] = call;
      turn.itemByQueueId[event.queueId] = itemId;
      turn.queueIdByOrdinal[`${event.turn}:${event.index}`] = event.queueId;
      turn.items.push({ id: itemId, kind: "tool", toolCallId: callId });
      return;
    }

    case "tool_call_delta": {
      sealReasoning(turn, event.attemptId, event.timestamp);
      const call = turn.toolCalls[`pending:${event.queueId}`];
      if (!call) return;
      call.name = event.name || call.name;
      call.category = categoryOf(call.name);
      call.argumentChars = event.argumentChars;
      if (event.scriptDraft) applyScriptDraft(turn, call, event.scriptDraft);
      return;
    }

    case "script_before_source": {
      const call = event.toolCallId
        ? turn.toolCalls[event.toolCallId]
        : event.queueId
          ? turn.toolCalls[`pending:${event.queueId}`] ?? turn.toolCalls[turn.callByQueueId[event.queueId] ?? ""]
          : undefined;
      if (!call || call.status === "done" || call.status === "failed") return;
      call.scriptBeforeSource = event.source;
      if (event.className && SCRIPT_CLASSES.has(event.className)) call.scriptClassName = event.className;
      const card = cardForToolCall(turn, call.toolCallId);
      if (card) {
        card.beforeSource = event.source;
        if (call.scriptClassName) card.className = call.scriptClassName;
      }
      return;
    }

    case "tool_call_ready": {
      const itemId = turn.itemByQueueId[event.queueId];
      const pendingId = `pending:${event.queueId}`;
      const call = turn.toolCalls[pendingId];
      if (!call || !itemId) return;
      delete turn.toolCalls[pendingId];
      replaceCardToolCallId(turn, pendingId, event.toolCallId);
      call.toolCallId = event.toolCallId;
      call.name = event.name;
      call.category = categoryOf(event.name);
      call.status = "ready";
      call.phase = "queued";
      turn.toolCalls[event.toolCallId] = call;
      turn.callByQueueId[event.queueId] = event.toolCallId;
      const item = turn.items.find((i) => i.id === itemId);
      if (item?.kind === "tool") item.toolCallId = event.toolCallId;
      return;
    }

    case "playtest_session_bound": {
      const call = turn.toolCalls[event.toolCallId];
      const activityId = call?.activityId ?? event.toolCallId;
      let playtest = turn.playtests[activityId];
      if (!playtest) {
        playtest = createPlaytestCard(activityId, event.toolCallId, event.mode);
        turn.playtests[activityId] = playtest;
      }
      playtest.sessionId = event.sessionId;
      playtest.mode = event.mode;
      turn.playtestBySession[event.sessionId] = activityId;
      turn.activePlaytestId = activityId;
      return;
    }

    case "approval_requested": {
      sealAllReasoning(turn, event.timestamp);
      turn.approvals ??= {};
      turn.approvals[event.toolCallId] = {
        runId: turn.runId,
        approvalId: event.approvalId,
        toolCallId: event.toolCallId,
        name: event.name,
        risk: event.risk,
        summary: event.summary,
        ...(event.connect ? { connect: event.connect } : {}),
        status: "waiting",
        requestedAt: event.timestamp,
      };
      return;
    }

    case "approval_resolved": {
      const approval = turn.approvals?.[event.toolCallId];
      if (!approval || approval.approvalId !== event.approvalId) return;
      approval.status = event.outcome;
      // An approved call shows its own card next; a declined one leaves a note
      // here, in transcript order, so later prose reads in context.
      if (event.outcome === "denied") {
        turn.items.push({ id: nextItemId("notice"), kind: "notice", tone: "muted", text: `${approval.connect ? "You cancelled" : "You declined"}: ${approval.summary.title}` });
      }
      return;
    }

    case "tool_start": {
      sealAllReasoning(turn, event.timestamp);
      const call = event.parentToolCallId
        ? ensureMultiChild(turn, event)
        // CLI providers can start a call without announcing it. Keep actionable results on replay.
        : findCall(turn, event.toolCallId, event.turn, event.ordinal) ??
          (["ask_user", "plan_step", "update_plan", "finish_plan", "read_analytics", "read_funnel", "read_shop", "read_feedback", "change_shop_item", "upload_asset"].includes(event.name) ? adoptCall(turn, event) : undefined);
      if (!call) return;
      call.status = "running";
      call.phase = "running";
      call.startedAt = event.timestamp;
      call.params = event.params;
      if (call.name === "") {
        call.name = event.name;
        call.category = categoryOf(event.name);
      }
      const draftCard = cardForToolCall(turn, call.toolCallId);
      if (draftCard) {
        draftCard.status = "active";
        draftCard.contentMode = "applying-preview";
      }
      routeToolToSurface(turn, call);
      if (call.category === "ask" && !event.parentToolCallId) openQuestion(turn, call, event.toolCallId, event.timestamp);
      return;
    }

    case "tool_end": {
      const call = event.parentToolCallId
        ? ensureMultiChild(turn, event)
        : findCall(turn, event.toolCallId, event.turn, event.ordinal);
      if (!call) return;
      call.status = event.ok ? "done" : "failed";
      call.phase = event.ok
        ? "succeeded"
        // A skipped or declined call never ran; that is not a failure.
        : event.result.ok === false && (event.result.code === "tool_skipped" || event.result.code === "permission_denied")
          ? "cancelled"
        : event.result.ok === false && event.result.indeterminate
          ? "unconfirmed"
          : "failed";
      call.params = event.params;
      call.result = event.result;
      call.durationMs = event.durationMs;
      call.indeterminate = event.result.ok === false && event.result.indeterminate === true;
      if (call.category === "ask") settleQuestion(turn, call);
      if (event.result.ok === false && event.result.code === "permission_denied") {
        // Nothing was applied, so no change card. A call the user declined is
        // already recorded by its "You declined" note.
        retractDraftCard(turn, call.toolCallId);
        if (turn.approvals?.[call.toolCallId]?.status === "denied") call.folded = true;
        return;
      }
      finalizeTool(turn, call);
      return;
    }

    case "parse_error":
      turn.items.push({
        id: nextItemId("notice"),
        kind: "notice",
        tone: "error",
        text: event.message,
      });
      return;

    case "run_report":
      turn.report = event.report;
      return;

    case "run_failure":
      turn.error = event.message;
      turn.errorCode = event.code;
      return;

    case "provider_notice":
      turn.items.push({
        id: nextItemId("notice"),
        kind: "notice",
        tone: "muted",
        text: event.message,
      });
      return;

    case "final": {
      turn.hasFinal = true;
      // The final text usually already streamed via assistant_delta; make the
      // last prose item exact and settled. Create one if nothing streamed.
      sealAllReasoning(turn, event.timestamp);
      const attemptId = turn.attemptByModelTurn[event.turn];
      const segments = turn.items.filter((item): item is ProseItem => item.kind === "prose" && item.attemptId === attemptId);
      const last = segments.at(-1);
      const text = stripReasoningEcho(
        event.text,
        attemptId ? reasoningForAttempt(turn, attemptId) : [],
      );
      if (last?.kind === "prose") {
        // A final snapshot covers all prose in this attempt. Replacing the
        // last segment with the whole snapshot duplicated earlier segments.
        const prefix = segments.slice(0, -1).map((item) => item.text).join("");
        if (segments.length === 1) last.text = text;
        else if (text.startsWith(prefix)) last.text = text.slice(prefix.length);
        for (const segment of segments) segment.streaming = false;
        last.streaming = false;
      } else if (text.trim()) {
        turn.items.push({
          id: nextItemId("prose"),
          kind: "prose",
          attemptId: `final-${event.turn}`,
          text,
          streaming: false,
        });
      }
      return;
    }

    case "stop_cleanup_start":
      return;

    case "stop_cleanup_end":
      if (!event.success) {
        turn.items.push({
          id: nextItemId("notice"),
          kind: "notice",
          tone: "error",
          text: `Playtest cleanup may not have finished: ${event.error ?? "unknown error"}`,
        });
      }
      return;

    case "run_end": {
      // A stopped or failed run must not leave a trace shimmering forever.
      sealAllReasoning(turn, event.timestamp);
      settleCompaction(turn, event.reason === "stopped" ? "cancelled" : "failed");
      for (const item of turn.items) {
        if (item.kind === "prose") item.streaming = false;
      }
      // Nothing can answer a request once its run has ended.
      for (const approval of Object.values(turn.approvals ?? {})) {
        if (approval.status === "waiting") approval.status = "cancelled";
      }
      cancelWaitingQuestions(turn);
      for (const call of Object.values(turn.toolCalls)) {
        if (call.phase === "collecting" || call.phase === "queued") {
          call.phase = "cancelled";
          call.status = "failed";
        } else if (call.phase === "running") {
          call.phase = event.reason === "completed" ? "failed" : "unconfirmed";
          call.status = "failed";
          call.indeterminate = call.phase === "unconfirmed";
        }
      }
      for (const card of Object.values(turn.cards)) {
        if (card.status === "drafting" || card.status === "active") {
          card.status = "failed";
          card.indeterminate = event.reason !== "completed";
          card.error = event.reason === "completed"
            ? "The change did not reach an applied result."
            : "The change was interrupted before Studio confirmed it.";
        }
      }
      for (const card of Object.values(turn.bulkCards)) {
        if (card.status !== "running") continue;
        card.status = "failed";
        card.indeterminate = event.reason !== "completed";
        card.error = "The operation ended before Studio confirmed a result.";
      }
      turn.status = mapTerminal(event.reason);
      turn.terminationReason = event.reason;
      finalizeStats(turn);
      return;
    }
  }
}

function ensureMultiChild(
  turn: Turn,
  event: Extract<AgentEvent, { type: "tool_start" | "tool_end" }>,
): ToolCallState | undefined {
  const parent = turn.toolCalls[event.parentToolCallId ?? ""];
  if (!parent || parent.name !== "multi") return undefined;
  const existing = turn.toolCalls[event.toolCallId];
  if (existing) return existing;
  const child: ToolCallState = {
    activityId: event.toolCallId,
    attemptId: parent.attemptId,
    ordinal: event.ordinal,
    toolCallId: event.toolCallId,
    parentToolCallId: parent.toolCallId,
    queueId: event.toolCallId,
    name: event.name,
    category: categoryOf(event.name),
    status: "ready",
    phase: "queued",
    params: event.params,
    folded: false,
  };
  turn.toolCalls[event.toolCallId] = child;
  // Children intentionally have no root transcript item. Their cards and
  // results still use the ordinary reducer and contribute to turn statistics.
  return child;
}

/** A row for a call that arrived with no announcement before it. */
function adoptCall(turn: Turn, event: Extract<AgentEvent, { type: "tool_start" }>): ToolCallState {
  const queueId = `adopted:${event.toolCallId}`;
  const itemId = nextItemId("tool");
  const call: ToolCallState = {
    activityId: `${turn.runId}:${queueId}`,
    attemptId: "",
    ordinal: event.ordinal,
    toolCallId: event.toolCallId,
    queueId,
    name: event.name,
    category: categoryOf(event.name),
    status: "ready",
    phase: "queued",
    params: event.params,
    folded: false,
  };
  turn.toolCalls[event.toolCallId] = call;
  turn.itemByQueueId[queueId] = itemId;
  turn.items.push({ id: itemId, kind: "tool", toolCallId: event.toolCallId });
  return call;
}

/** ask_user began: the question is on screen from here until its call ends. */
function openQuestion(turn: Turn, call: ToolCallState, questionId: string, askedAt: number): void {
  const questions = parseQuestions(call.params.questions);
  // Arguments the host refuses never reach the user; the call's failure follows at once.
  if (!questions) return;
  turn.questions ??= {};
  turn.questions[call.toolCallId] = { questionId, questions, status: "waiting", askedAt };
}

/** ask_user ended: answered, skipped, or never answered (the run stopped, or the call was refused). */
function settleQuestion(turn: Turn, call: ToolCallState): void {
  const question = turn.questions?.[call.toolCallId];
  if (!question || !call.result) return;
  if (!call.result.ok) {
    question.status = "cancelled";
    return;
  }
  const { skipped, answers } = parseAskedAnswers(call.result.data);
  question.status = skipped ? "skipped" : "answered";
  if (!skipped) question.answers = answers;
}

/** Nothing can answer a question once its run has ended. */
export function cancelWaitingQuestions(turn: Turn): void {
  for (const [toolCallId, question] of Object.entries(turn.questions ?? {})) {
    if (question.status !== "waiting") continue;
    question.status = "cancelled";
    // Its call asked and never heard back: nothing in Studio is left unconfirmed by that.
    const call = turn.toolCalls[toolCallId];
    if (call?.phase === "running") {
      call.phase = "cancelled";
      call.status = "failed";
    }
  }
}

/** The question a turn is waiting on, with the row it belongs to. */
export function waitingQuestion(turn: Turn | undefined): (QuestionState & { toolCallId: string }) | undefined {
  if (!turn || turn.status !== "running" || !turn.questions) return undefined;
  for (const [toolCallId, question] of Object.entries(turn.questions)) {
    if (question.status === "waiting") return { ...question, toolCallId };
  }
  return undefined;
}

/** Tolerate imperfect correlation: toolCallId, then ordinal within the turn. */
function findCall(
  turn: Turn,
  toolCallId: string,
  turnNumber: number,
  ordinal: number,
): ToolCallState | undefined {
  const direct = turn.toolCalls[toolCallId];
  if (direct) return direct;
  const queueId = turn.queueIdByOrdinal[`${turnNumber}:${ordinal - 1}`];
  if (queueId) {
    const realId = turn.callByQueueId[queueId];
    if (realId && turn.toolCalls[realId]) return turn.toolCalls[realId];
  }
  return undefined;
}

function mapTerminal(reason: TerminationReason): TurnStatus {
  switch (reason) {
    case "completed":
      return "completed";
    case "stopped":
      return "stopped";
    case "indeterminate":
      return "indeterminate";
    default:
      return "failed";
  }
}

// ─── Routing + finalization per category ─────────────────────────────────────

/** Decide at tool_start whether this call anchors a surface or folds. */
function routeToolToSurface(turn: Turn, call: ToolCallState): void {
  const { name, params } = call;
  switch (call.category) {
    case "change": {
      if (name === "delete_instance") break; // deletions render their own card
      // Script cards become visible only after a complete name and live code
      // arrive. Providers without a draft get a confirmed card at tool_end.
      if ((name === "create_script" || name === "write_script" || name === "patch_script") &&
          !cardForToolCall(turn, call.toolCallId)) return;
      const card = getOrCreateCard(turn, name, params, call.activityId);
      if (!card) break;
      if (!card.toolCallIds.includes(call.toolCallId)) {
        card.toolCallIds.push(call.toolCallId);
      }
      if (name === "create_instance") {
        applyInstanceProps(card, params);
      } else if (name === "patch_script") {
        // Source-bearing arguments are redacted before reaching the UI. The
        // confirmed source snapshots arrive with the successful tool result.
      } else if (name === "set_property") {
        const property = str(params.property);
        if (property) {
          upsertProp(card.properties, property, formatValue(params.value));
        }
      } else if (name === "reparent_instance") {
        const from = str(params.path) ?? card.path;
        const newParent = str(params.newParentPath) ?? parentPathOf(card.path);
        const newName = str(params.newName);
        const to = `${newParent}.${newName ?? lastSegment(card.path)}`;
        card.reparented = { from, to };
        moveCard(card, to);
      }
      return;
    }

    case "bulk": {
      const batchOps = name === "batch_ops" && Array.isArray(params.ops)
        ? params.ops.map(batchOperationFromSpec)
        : [];
      const bulk: BulkCard = {
        key: call.toolCallId,
        tool: name as BulkCard["tool"],
        status: "running",
        label: bulkRunningLabel(name, params),
        ops: batchOps,
        rolledBack: false,
        indeterminate: false,
      };
      if (name === "create_ui_tree" && isRecord(params.tree)) {
        bulk.tree = uiTreeFromSpec(params.tree);
        bulk.path = str(params.parentPath) ?? "StarterGui";
      }
      if (name === "execute_dop" && isRecord(params.plan)) {
        const nodes = Array.isArray(params.plan.nodes) ? params.plan.nodes : [];
        const total = nodes.reduce((sum: number, node) => {
          if (!isRecord(node)) return sum;
          const repeat = typeof node.repeat === "number" ? node.repeat : 1;
          return sum + repeat;
        }, 0);
        if (total > 0) bulk.progress = { completed: 0, total };
        bulk.label = str(params.plan.description) ?? bulk.label;
      }
      turn.bulkCards[call.toolCallId] = bulk;
      return;
    }

    case "runtime": {
      if (name === "start_playtest") {
        const playtest = turn.playtests[call.activityId] ??
          createPlaytestCard(call.activityId, call.toolCallId, str(params.mode) ?? "run");
        const legacySessionId = str(params.sessionId);
        if (legacySessionId) {
          playtest.sessionId = legacySessionId;
          turn.playtestBySession[legacySessionId] = call.activityId;
        }
        turn.playtests[call.activityId] = playtest;
        turn.activePlaytestId = call.activityId;
      } else if (name === "get_playtest_output" || name === "stop_playtest") {
        if (activePlaytest(turn)) {
          removeToolItem(turn, call);
          call.folded = true;
        }
      }
      return;
    }

    case "plan": {
      if (name !== "update_todos") return;
      // Every call keeps its own inline card in arrival order — nothing folds
      // back into an earlier one, so the list never appears to jump upward.
      turn.todoCards[call.toolCallId] = {
        toolCallId: call.toolCallId,
        ordinal: Object.keys(turn.todoCards).length,
        // Arguments are already validated by the tool, but rendering from them
        // immediately avoids an empty beat before the result arrives.
        todos: parseTodos(params.todos),
        showToUser: params.showToUser !== false,
        status: "running",
      };
      turn.todoItemId = call.toolCallId;
      return;
    }

    case "verify":
      // verify renders as a quiet line; markers attach to cards on tool_end.
      return;

    case "inspect":
    case "unknown":
      return;
  }
}

function removeToolItem(turn: Turn, call: ToolCallState): void {
  const itemId = turn.itemByQueueId[call.queueId];
  if (itemId) {
    turn.items = turn.items.filter((i) => i.id !== itemId);
    delete turn.itemByQueueId[call.queueId];
  }
}

function applyInstanceProps(card: ChangeCard, params: Record<string, unknown>): void {
  const props = isRecord(params.properties) ? params.properties : {};
  for (const [key, value] of Object.entries(props)) {
    if (key === "Parent") continue;
    upsertProp(card.properties, key, formatValue(value));
  }
  const attributes = isRecord(params.attributes) ? params.attributes : {};
  for (const [key, value] of Object.entries(attributes)) {
    upsertProp(card.attributes, key, formatValue(value));
  }
}

/** Tolerant read of an update_todos payload (arguments or validated result). */
function parseTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((todo) => ({
    content: str(todo.content) ?? "",
    activeForm: str(todo.activeForm) ?? str(todo.content) ?? "",
    status:
      todo.status === "in_progress" || todo.status === "completed"
        ? todo.status
        : "pending",
  }));
}

function upsertProp(list: PropSet[], name: string, value: string): void {
  const existing = list.find((p) => p.name === name);
  if (existing) existing.value = value;
  else list.push({ name, value });
}

function titleCaseTool(tool: string): string {
  return tool
    .split("_")
    .filter(Boolean)
    .map((word) => word[0]?.toUpperCase() + word.slice(1))
    .join(" ");
}

function batchOperationFromSpec(value: unknown, index: number): BulkOperation {
  const op = isRecord(value) ? value : {};
  const tool = str(op.tool) ?? "operation";
  const params = isRecord(op.params) ? op.params : {};
  const id = str(op.id) ?? String(index + 1);
  const path = str(params.path);
  const parent = str(params.parentPath);
  const properties = isRecord(params.properties) ? params.properties : {};
  const name = str(params.name) ?? str(properties.Name);
  const leaf = path ? lastSegment(path) : name;
  const className = str(params.className) ?? str(params.scriptType);

  switch (tool) {
    case "create_instance":
      return {
        id, tool, className,
        label: `Create ${className ?? "instance"}${name ? ` “${name}”` : ""}`,
        detail: parent ? `in ${parent}` : undefined,
        path: parent && name ? `${parent}.${name}` : parent,
      };
    case "create_script":
      return {
        id, tool, className: className ?? "Script",
        label: `Create ${className ?? "script"}${name ? ` “${name}”` : ""}`,
        detail: parent,
        path: parent && name ? `${parent}.${name}` : parent,
      };
    case "set_property": {
      const property = str(params.property) ?? "property";
      return {
        id, tool, path,
        label: `Set ${property}${leaf ? ` on ${leaf}` : ""}`,
        detail: params.value !== undefined ? formatValue(params.value) : path,
      };
    }
    case "reparent_instance":
      return {
        id, tool, path,
        label: `Move ${leaf ?? "instance"}`,
        detail: str(params.newParentPath) ? `to ${str(params.newParentPath)}` : path,
      };
    case "delete_instance":
      return { id, tool, path, label: `Delete ${leaf ?? "instance"}`, detail: path };
    case "patch_script":
    case "write_script":
      return { id, tool, path, className: "Script", label: `Edit ${leaf ?? "script"}`, detail: path };
    case "create_ui_tree":
      return { id, tool, path: parent, label: "Create UI hierarchy", detail: parent };
    default:
      return { id, tool, path, label: titleCaseTool(tool), detail: path ?? parent };
  }
}

/** Joins an operation's label-side detail to its resolved path. Internal: never shown as-is. */
export const OP_DETAIL_SEPARATOR = " | ";

function mergeBatchOperationResults(
  ops: BulkOperation[],
  value: unknown,
  allSucceeded: boolean,
): BulkOperation[] {
  const resultRows = Array.isArray(value) ? value.filter(isRecord) : [];
  const byId = new Map(resultRows.map((row) => [str(row.id) ?? "", row]));
  return ops.map((op) => {
    const row = byId.get(op.id);
    const finalPath = row ? str(row.path) : undefined;
    const display = row ? str(row.display) : undefined;
    const resolvedDetail = display ?? (
      finalPath && op.detail && op.detail !== finalPath
        ? `${op.detail}${OP_DETAIL_SEPARATOR}${finalPath}`
        : finalPath ?? op.detail
    );
    return {
      ...op,
      path: finalPath ?? op.path,
      detail: resolvedDetail,
      ok: row ? row.ok !== false : allSucceeded ? true : op.ok,
      rolledBack: row?.rolledBack === true,
    };
  });
}

function bulkRunningLabel(tool: string, params: Record<string, unknown>): string {
  if (tool === "batch_ops") {
    const ops = Array.isArray(params.ops) ? params.ops.length : 0;
    return `Running ${ops} operation${ops === 1 ? "" : "s"}…`;
  }
  if (tool === "execute_dop") return "Building…";
  if (tool === "create_ui_tree") return "Creating UI…";
  return "Working…";
}

function uiTreeFromSpec(spec: Record<string, unknown>): UiTreeNode {
  const props = isRecord(spec.props) ? spec.props : isRecord(spec.properties) ? spec.properties : {};
  const className = str(spec.class) ?? str(spec.className) ?? str(spec.ClassName) ?? str(spec.type) ?? "Instance";
  const name = str(props.Name) ?? str(spec.name) ?? className;
  const children: UiTreeNode[] = [];
  const entries = Array.isArray(spec.children)
    ? spec.children.map((child, index) => [String(index + 1), child] as const)
    : isRecord(spec.children) ? Object.entries(spec.children) : [];
  for (const [childName, child] of entries) {
    if (isRecord(child)) {
      const node = uiTreeFromSpec(child);
      if (!str(isRecord(child.props) ? child.props.Name : undefined) && node.name === node.className) {
        node.name = str(child.name) ?? childName;
      }
      children.push(node);
    }
  }
  return { name, className, children };
}

// ─── tool_end finalization ────────────────────────────────────────────────────

function finalizeTool(turn: Turn, call: ToolCallState): void {
  const { name, params, result } = call;
  if (!result) return;
  const data = result.data;
  const record = isRecord(data) ? data : undefined;

  if (call.category === "inspect" && name === "read_script" && result.ok && record) {
    call.params = {
      ...call.params,
      ...(typeof record.startLine === "number" ? { startLine: record.startLine } : {}),
      ...(typeof record.endLine === "number" ? { endLine: record.endLine } : {}),
      ...(typeof record.totalLines === "number" ? { totalLines: record.totalLines } : {}),
    };
  }

  if (call.category === "change") {
    if (name === "delete_instance") {
      const path = str(params.path);
      if (path) {
        const card: ChangeCard = {
          key: call.activityId,
          activityId: call.activityId,
          artifactId: path,
          path,
          className: "Instance",
          isScript: false,
          isNew: false,
          skipped: false,
          deleted: result.ok && !call.indeterminate,
          status: call.status === "failed" ? "failed" : "done",
          properties: [],
          attributes: [],
          patches: [],
          patchNotes: [],
          warnings: [],
          toolCallIds: [call.toolCallId],
          error: result.ok === false ? result.error : undefined,
          indeterminate: call.indeterminate ?? false,
          contentMode: "confirmed-diff",
        };
        turn.cards[call.activityId] = card;
      }
      return;
    }

    const card = getOrCreateCard(turn, name, params, call.activityId);
    if (!card) return;
    if (!card.toolCallIds.includes(call.toolCallId)) card.toolCallIds.push(call.toolCallId);

    // A failed or unconfirmed result may still contain observed source. Keep it
    // separate from an Applied diff and preserve the verified preflight read.
    if (typeof record?.previousSource === "string") card.beforeSource = record.previousSource;
    if (typeof record?.afterSource === "string") card.afterSource = record.afterSource;
    if (result.ok === false) {
      card.status = "failed";
      // The lines after the first paragraph of a held rewrite are for the model.
      card.held = result.code === "rewrite_held";
      card.error = card.held ? result.error.split("\n\n")[0] : result.error;
      card.indeterminate = call.indeterminate ?? false;
      return;
    }

    card.status = "done";
    card.indeterminate = call.indeterminate ?? false;

    // Follow rename/reparent using the plugin's reported final path.
    const finalPath = str(record?.path);
    if (finalPath && finalPath !== card.path) {
      moveCard(card, finalPath);
    }
    // A held rewrite that is now saved leaves only the saved card.
    if (name === "write_script" && params.useHeldSource === true && !call.parentToolCallId) {
      const heldPath = str(params.path);
      for (const other of Object.values(turn.cards)) {
        if (other === card || !other.held || (other.path !== card.path && other.path !== heldPath)) continue;
        for (const id of other.toolCallIds) {
          const heldCall = turn.toolCalls[id];
          if (heldCall) { removeToolItem(turn, heldCall); heldCall.folded = true; }
        }
        delete turn.cards[other.key];
      }
    }
    const confirmedClass = str(record?.className);
    if (confirmedClass && SCRIPT_CLASSES.has(confirmedClass)) {
      card.className = confirmedClass;
      card.isScript = true;
    }
    if (record?.skipped === true) card.skipped = true;
    if (typeof record?.previousSource === "string") {
      card.beforeSource = record.previousSource;
    }
    if (typeof record?.afterSource === "string") {
      card.afterSource = record.afterSource;
    }
    if (card.beforeSource !== undefined || card.afterSource !== undefined) {
      card.contentMode = "confirmed-diff";
      card.sourceProvenance = typeof record?.sourceProvenance === "string"
        ? record.sourceProvenance as ChangeCard["sourceProvenance"]
        : "readback";
    } else if (card.isScript) {
      card.contentMode = "source-unavailable";
      card.sourceProvenance = "unavailable";
    }

    // Structured scan issues attach as the quiet ⚠ marker.
    const diagnostics = isRecord(record?.diagnostics) ? record.diagnostics : undefined;
    const issues = Array.isArray(diagnostics?.issues) ? diagnostics.issues : [];
    for (const issue of issues) {
      if (isRecord(issue)) {
        const line = typeof issue.line === "number" ? `L${issue.line}: ` : "";
        card.warnings.push(`${line}${str(issue.message) ?? "issue"}`);
      }
    }

    // set_property name renames move the card too.
    if (name === "set_property" && str(params.property) === "Name") {
      const newName = str(params.value);
      if (newName) moveCard(card, `${parentPathOf(card.path)}.${newName}`);
    }
    return;
  }

  if (call.category === "bulk") {
    const bulk = turn.bulkCards[call.toolCallId];
    if (!bulk) return;
    if (result.ok === false) {
      bulk.status = "failed";
      bulk.error = result.error;
      bulk.indeterminate = call.indeterminate ?? false;
      bulk.rolledBack = isRecord(record) && record.rolledBack === true;
      if (bulk.tool === "batch_ops") {
        bulk.ops = mergeBatchOperationResults(
          bulk.ops,
          record?.operations ?? record?.results,
          false,
        ).map((op) => ({ ...op, rolledBack: bulk.rolledBack || op.rolledBack }));
      }
      return;
    }
    bulk.status = "done";
    bulk.progress = undefined;
    if (bulk.tool === "execute_dop") {
      const count = typeof record?.instanceCount === "number" ? record.instanceCount : undefined;
      bulk.instanceCount = count;
      const display = str(record?.display);
      bulk.label = display ?? (count !== undefined ? `Built ${count} instances` : "Built");
    } else if (bulk.tool === "batch_ops") {
      const success = typeof record?.successCount === "number" ? record.successCount : 0;
      const total = typeof record?.totalCount === "number" ? record.totalCount : 0;
      bulk.label = `${success} of ${total} changes completed`;
      bulk.ops = mergeBatchOperationResults(
        bulk.ops,
        record?.operations ?? record?.results,
        true,
      );
    } else {
      const count = typeof record?.instanceCount === "number" ? record.instanceCount : undefined;
      bulk.instanceCount = count;
      bulk.path = str(record?.path) ?? bulk.path;
      bulk.label = `Created ${lastSegment(bulk.path ?? "UI")}`;
    }
    return;
  }

  if (call.category === "runtime") {
    const resultSessionId = str(record?.sessionId) ?? str(params.sessionId);
    let playtest = resultSessionId
      ? turn.playtests[turn.playtestBySession[resultSessionId] ?? ""]
      : undefined;
    playtest ??= name === "start_playtest"
      ? turn.playtests[call.activityId]
      : activePlaytest(turn);
    if (!playtest) return;
    if (resultSessionId) {
      playtest.sessionId = resultSessionId;
      turn.playtestBySession[resultSessionId] = playtest.activityId;
    }
    const returnedLogs = normalizeResultLogs(record?.logs, resultSessionId ?? playtest.sessionId);
    appendLogsToPlaytest(playtest, returnedLogs);
    const captureStatus = str(record?.captureStatus);
    if (
      captureStatus === "connecting" || captureStatus === "receiving" ||
      captureStatus === "quiet" || captureStatus === "unavailable" || captureStatus === "truncated"
    ) {
      if (captureStatus === "truncated") playtest.truncated = true;
      if (playtest.truncated) playtest.captureStatus = "truncated";
      else if (!playtest.logs.length || captureStatus === "unavailable") playtest.captureStatus = captureStatus;
    }
    if (name === "start_playtest") {
      if (result.ok) {
        playtest.status = "running";
        playtest.loadingMs = undefined;
      } else if (result.code === "playtest_loading") {
        // Studio started it and it is still loading; a ready event moves it on.
        if (playtest.status === "starting") playtest.status = "loading";
      } else if (result.code === "playtest_ended") {
        playtest.status = "stopped";
        playtest.stopOrigin = "external";
        playtest.reconciliationMessage = "The playtest ended before it finished loading.";
        if (playtest.logs.length === 0) playtest.captureStatus = "quiet";
      } else {
        playtest.status = call.indeterminate ? "indeterminate" : "failed";
        if (call.indeterminate) playtest.unconfirmed = "start";
        else playtest.captureStatus = "unavailable";
      }
      return;
    }
    if (name === "get_playtest_output") {
      playtest.polls += 1;
      return;
    }
    if (name === "stop_playtest") {
      if (playtest.stopOrigin) {
        playtest.status = "stopped";
        return;
      }
      if (result.ok) {
        const errorCount =
          typeof record?.errorCount === "number"
            ? record.errorCount
            : playtest.logs.filter((l) => l.messageType === "MessageError").length;
        playtest.errorCount = Math.max(playtest.errorCount, errorCount);
        playtest.warningCount = Math.max(
          playtest.warningCount,
          typeof record?.warningCount === "number"
            ? record.warningCount
            : playtest.logs.filter((l) => l.messageType === "MessageWarning").length,
        );
        playtest.status = playtest.errorCount > 0 ? "failed" : "stopped";
        if (playtest.logs.length === 0 && playtest.captureStatus === "connecting") {
          playtest.captureStatus = "quiet";
        }
      } else {
        playtest.status = call.indeterminate || result.code === "stop_unconfirmed" ? "indeterminate" : "failed";
        if (playtest.status === "indeterminate") playtest.unconfirmed = "stop";
      }
      return;
    }
    return;
  }

  if (call.category === "plan" && name === "update_todos") {
    const card = turn.todoCards[call.toolCallId];
    if (result.ok === false) {
      // A rejected list is not the plan: keep the last validated one for the
      // tracker and mark this card so the transcript stays honest.
      if (card) {
        card.status = "failed";
        card.todos = [];
      }
      return;
    }
    const todos = parseTodos(isRecord(record) ? record.todos : undefined);
    if (card) {
      card.todos = todos;
      card.status = "done";
      if (isRecord(record) && record.showToUser === false) card.showToUser = false;
    }
    turn.todos = todos;
    turn.acceptedTodoItemId = call.toolCallId;
    return;
  }

}

// ─── Playtest log streaming (bridge log_push) ────────────────────────────────

export function appendPlaytestLogs(turn: Turn, sessionId: string, entries: LogEntry[]): void {
  const activityId = turn.playtestBySession[sessionId];
  const playtest = activityId ? turn.playtests[activityId] : undefined;
  if (!playtest) return;
  appendLogsToPlaytest(playtest, entries);
}

/** The id of a playtest output entry: the server and the client number theirs separately. */
export function playtestLogKey(entry: Pick<LogEntry, "sessionId" | "source" | "sequence">): string {
  return `${entry.sessionId}:${entry.source ?? ""}:${entry.sequence}`;
}

/**
 * Add pushed output. Plugin 2.14.0 sends a repeated entry again with a higher
 * count, so a newer copy replaces its entry where it stands; counts add every
 * repeat up.
 */
function appendLogsToPlaytest(playtest: PlaytestCard, entries: LogEntry[]): void {
  if (!entries.length) return;
  // Scan plain rows: reading every log through Immer creates thousands of proxies per push.
  const previous = isDraft(playtest.logs) ? current(playtest.logs) : playtest.logs;
  const logs = previous.slice();
  const index = new Map<string, number>();
  let earlierErrors = playtest.errorCount;
  let earlierWarnings = playtest.warningCount;
  for (const [i, log] of logs.entries()) {
    index.set(playtestLogKey(log), i);
    if (playtest.truncated) {
      if (log.messageType === "MessageError") earlierErrors -= log.count ?? 1;
      if (log.messageType === "MessageWarning") earlierWarnings -= log.count ?? 1;
    }
  }
  let changed = false;
  for (const entry of entries) {
    const key = playtestLogKey(entry);
    const position = index.get(key);
    if (position === undefined) {
      index.set(key, logs.length);
      logs.push(entry);
      changed = true;
      continue;
    }
    const known = logs[position]!;
    const revision = (entry.revision ?? 0) - (known.revision ?? 0);
    if (revision > 0 || (revision === 0 && (entry.count ?? 1) > (known.count ?? 1))) {
      logs[position] = entry;
      changed = true;
    }
  }
  if (!changed) return;
  const firstRetained = playtest.truncated && previous.length ? logs[0] : undefined;
  if (logs.length > previous.length) logs.sort((a, b) => a.timestamp - b.timestamp || a.sequence - b.sequence);
  let errors = 0;
  let warnings = 0;
  for (const log of logs) {
    // Polls can replay the trimmed prefix. Count that prefix or its saved totals, not both.
    if (log === firstRetained) {
      errors = Math.max(errors, earlierErrors);
      warnings = Math.max(warnings, earlierWarnings);
    }
    if (log.messageType === "MessageError") errors += log.count ?? 1;
    else if (log.messageType === "MessageWarning") warnings += log.count ?? 1;
  }
  playtest.errorCount = Math.max(playtest.errorCount, errors);
  playtest.warningCount = Math.max(playtest.warningCount, warnings);
  playtest.logs = logs.length > 2_000 ? logs.slice(-2_000) : logs;
  if (logs.length > 2_000) playtest.truncated = true;
  playtest.captureStatus = playtest.truncated ? "truncated" : "receiving";
}

function normalizeResultLogs(value: unknown, sessionId?: string): LogEntry[] {
  if (!Array.isArray(value) || !sessionId) return [];
  return value.flatMap((entry, index): LogEntry[] => {
    if (!isRecord(entry)) return [];
    return [{
      sessionId: str(entry.sessionId) ?? sessionId,
      sequence: typeof entry.sequence === "number" ? entry.sequence : 1_000_000_000 + index,
      timestamp: typeof entry.timestamp === "number" ? entry.timestamp : 0,
      messageType: str(entry.messageType) ?? "MessageOutput",
      message: str(entry.message) ?? "",
      source: entry.source === "client" || entry.source === "server" || entry.source === "studio"
        ? entry.source : undefined,
      ...(typeof entry.count === "number" ? { count: entry.count } : {}),
      ...(typeof entry.lastTimestamp === "number" ? { lastTimestamp: entry.lastTimestamp } : {}),
      ...(typeof entry.trace === "string" ? { trace: entry.trace } : {}),
      ...(typeof entry.revision === "number" ? { revision: entry.revision } : {}),
    }];
  });
}

/**
 * Studio can stop a playtest outside Wright. These bridge-level signals are
 * deliberately distinct from agent tool results: they keep the card honest
 * during the Edit ↔ Play DataModel handoff without manufacturing a pass.
 */
export function applyPlaytestReconciliation(
  turn: Turn,
  event: Extract<
    StudioCommandEvent,
    | { type: "playtest_reconciling" }
    | { type: "playtest_loading" }
    | { type: "playtest_ready" }
    | { type: "playtest_ended_externally" }
    | { type: "playtest_reconciliation_unconfirmed" }
    | { type: "playtest_stopped_by_user" }
  >,
): boolean {
  const activityId = event.sessionId
    ? turn.playtestBySession[event.sessionId]
    : turn.activePlaytestId ?? undefined;
  const playtest = activityId ? turn.playtests[activityId] : undefined;
  if (!playtest) return false;
  if (event.sessionId && playtest.sessionId && event.sessionId !== playtest.sessionId) return false;

  if (event.type === "playtest_loading") {
    if (playtest.status === "starting" || playtest.status === "loading") playtest.loadingMs = event.elapsedMs;
    return true;
  }

  if (event.type === "playtest_ready") {
    // A start that gave up waiting, or went unconfirmed, is running after all.
    if (playtest.status === "starting" || playtest.status === "loading" ||
        (playtest.status === "indeterminate" && playtest.unconfirmed === "start")) {
      playtest.status = "running";
      playtest.unconfirmed = undefined;
      playtest.reconciliationMessage = undefined;
    }
    playtest.loadingMs = undefined;
    return true;
  }

  if (event.type === "playtest_reconciling") {
    if (playtest.status === "starting" || playtest.status === "running") {
      playtest.status = "reconciling";
    }
    return true;
  }

  if (event.type === "playtest_ended_externally") {
    // An external Studio stop says nothing about whether the run passed.
    playtest.status = "stopped";
    playtest.stopOrigin = "external";
    playtest.reconciliationMessage = "Studio ended this playtest outside Wright.";
    if (playtest.logs.length === 0) playtest.captureStatus = "quiet";
    if (turn.activePlaytestId === playtest.activityId) turn.activePlaytestId = null;
    return true;
  }

  if (event.type === "playtest_stopped_by_user") {
    playtest.status = "stopped";
    playtest.stopOrigin = "user";
    playtest.errorCount = Math.max(playtest.errorCount, event.errorCount);
    playtest.warningCount = Math.max(playtest.warningCount, event.warningCount);
    playtest.reconciliationMessage = "Stopped in Studio.";
    if (playtest.logs.length === 0) playtest.captureStatus = "quiet";
    if (turn.activePlaytestId === playtest.activityId) turn.activePlaytestId = null;
    return true;
  }

  playtest.status = "indeterminate";
  if (playtest.captureStatus === "connecting") playtest.captureStatus = "unavailable";
  playtest.reconciliationMessage = event.reason;
  return true;
}

// ─── Bulk progress (bridge progress events) ──────────────────────────────────

export function applyProgress(
  turn: Turn,
  operationId: string,
  completed: number,
  total?: number,
  message?: string,
): void {
  // operationId format: sessionId:runId:toolCallId (see tools dispatch).
  const toolCallId = operationId.split(":").pop() ?? "";
  const bulk = turn.bulkCards[toolCallId];
  if (!bulk || bulk.status !== "running") return;
  bulk.progress = { completed, total, message };
  const label = message && message.length > 0 ? message : "Building…";
  bulk.label =
    total !== undefined ? `${label} ${completed}/${total}` : `${label} ${completed}`;
}

// ─── Turn summary ────────────────────────────────────────────────────────────

function finalizeStats(turn: Turn): void {
  let instances = 0;
  let additions = 0;
  let deletions = 0;

  for (const card of Object.values(turn.cards)) {
    if (card.status === "failed") continue;
    instances += 1;
    if (card.isScript) {
      if (card.beforeSource !== undefined && card.afterSource !== undefined) {
        const { add, del } = countDiffLines(card.beforeSource, card.afterSource);
        additions += add;
        deletions += del;
      } else if (card.afterSource !== undefined && card.isNew) {
        additions += card.afterSource.split("\n").length;
      } else if (card.patches.length > 0) {
        for (const patch of card.patches) {
          additions += patch.new.split("\n").length;
          deletions += patch.old.split("\n").length;
        }
      }
    }
  }

  for (const bulk of Object.values(turn.bulkCards)) {
    if (bulk.status !== "done") continue;
    instances += bulk.instanceCount ?? (bulk.ops.length > 0 ? bulk.ops.length : 0);
  }

  turn.stats = { instances, additions, deletions };
}

// ─── Terminal copy ────────────────────────────────────────────────────────────

export function terminalMessage(turn: Turn): string | null {
  switch (turn.status) {
    case "completed":
    case "running":
      return null;
    case "stopped":
      return "Stopped.";
    case "interrupted":
      return "This task was interrupted before it finished.";
    case "indeterminate":
      return "Wright lost confirmation of the final state — check Studio before retrying.";
    case "failed":
      if (turn.terminationReason === "iteration_limit") {
        return "Continue when ready.";
      }
      if (turn.terminationReason === "length") {
        return "The model hit its output limit before finishing this step. Try again to continue.";
      }
      if (turn.terminationReason === "content_filter") {
        return "The provider filtered this response.";
      }
      if (turn.terminationReason === "provider_incomplete") {
        return turn.error ?? "The provider ended before finishing this task. Try again to continue.";
      }
      if (turn.terminationReason === "checkpoint_failed") {
        return turn.error ?? "Wright could not save this task. Check storage and inspect Studio before continuing.";
      }
      return turn.error ?? "This task didn't complete.";
  }
}
