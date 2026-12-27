/**
 * Mirror of src/host/protocol.ts — the NDJSON contract with the host process.
 * Keep field names identical; the two copies are the type-level parity check
 * until a shared schema package exists.
 */

import type { AgentEvent } from "./agentEvents";

/** Must match src/host/protocol.ts and app/src-tauri/src/host.rs. */
export const HOST_PROTOCOL_VERSION = 35;

export type ServiceTier = "auto" | "default" | "flex" | "priority" | "ultrafast";
export type SpeedSelection = { model: string; providerId: string; routeKey: string; tier: ServiceTier };

export interface ProjectMeta {
  id: string;
  /** Optional local display label; placeName remains Studio's canonical name. */
  displayName?: string;
  placeName: string;
  /** Roblox's name for the published experience, looked up from its universe ID. */
  experienceName?: string;
  /** Roblox CDN URL of the experience icon (published places only). */
  iconUrl?: string;
  placeId: number;
  universeId: number;
  identitySource: "place" | "place_attribute" | "fallback";
  createdAt: number;
  lastConnectedAt: number;
  /** User-chosen permanence; chats under an unkept place are scratch and expire. */
  kept?: boolean;
}

export interface ThreadMeta {
  id: string;
  projectId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /** Scratch chats are purged after this passes; absent means kept. */
  expiresAt?: number;
  /**
   * The model this chat runs on, fixed when it is created or first run. Absent
   * on chats saved before per-chat models; those follow the default.
   */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  speed?: SpeedSelection;
  /** The provider `model` belongs to. Absent on older chats whose provider is not known. */
  provider?: ThreadProvider;
  /** The chat's standing objective, set with /goal. */
  goal?: ThreadGoal;
  /** Moved from another place and not run since: its next run is told once. */
  placeMoved?: { from: string; fromName: string };
}

/** The provider a chat's model belongs to. Mirrors src/host/protocol.ts. */
export interface ThreadProvider {
  /** "openrouter", "chatgpt", "claude-code", "antigravity", "compatible" and so on. */
  kind: string;
  /** The profile's display name, which the user may have chosen. */
  name: string;
}

/** A chat changed place: published, or moved by the user. Mirrors src/host/protocol.ts. */
export interface PlaceChange {
  kind: "place";
  reason: "published" | "moved";
  from: string;
  to: string;
  placeName: string;
  fromName: string;
  timestamp: number;
  /** The newest turn when it happened, or null before any. */
  afterRunId: string | null;
}

/** A chat's standing objective (/goal). Mirrors src/host/protocol.ts. */
export interface ThreadGoal {
  objective: string;
  status: "active" | "paused" | "complete" | "blocked";
  /** Why it is paused or blocked, or the agent's summary once it is complete. */
  note?: string;
  setAt: number;
  updatedAt: number;
  /** Runs that have worked toward it. */
  runs: number;
  /** Runs Wright started by itself since the user last sent a message. */
  autoRuns: number;
  /** Tokens those runs used. */
  tokens: number;
  /** Reported complete without the run's own checks supporting it. */
  unverified?: boolean;
  /** Tied to the game's plan ("Build all"): it is reached only when every checklist item of the plan is ticked. */
  plan?: boolean;
}

export const MAX_GOAL_CHARS = 4_000;
export const MAX_COMPACT_INSTRUCTIONS_CHARS = 2_000;

/** A slash command whose text is sent to the agent: a built-in prompt, a skill, or a file of the user's. */
export interface PromptCommandInfo {
  name: string;
  description: string;
  argumentHint?: string;
  source: "prompt" | "custom" | "skill";
}

export interface PromptCommandState {
  commands: PromptCommandInfo[];
  /** Command files that could not be used, each with the reason. */
  problems: string[];
  /** Where the user's own commands live. */
  userDir: string | null;
}

export interface StudioReference {
  kind?: "studio";
  id: string;
  projectId: string;
  dataModelId: string;
  path: string;
  name: string;
  className: string;
  parentPath: string;
  debugId?: string;
}

/** A vault-relative note path, or the empty path for the whole game's plan. */
export interface PlanReference extends Pick<StudioReference, "id" | "projectId" | "name" | "path" | "parentPath"> {
  kind: "plan";
}

export type MessageReference = (StudioReference | PlanReference) & {
  start: number;
  end: number;
};

/**
 * How much the agent may do unasked: Read only changes nothing, Ask first
 * confirms every change, Auto confirms only irreversible actions, and Full
 * auto confirms nothing.
 */
export type AccessMode = "read_only" | "ask_first" | "auto" | "full_auto" | "plan";

export const ACCESS_MODES: readonly AccessMode[] = ["read_only", "ask_first", "auto", "full_auto", "plan"];

/** Accept a saved mode, including the two-mode build's "ask". */
export function normalizeAccessMode(value: unknown, fallback: AccessMode = "auto"): AccessMode {
  if (value === "ask") return "read_only";
  return ACCESS_MODES.includes(value as AccessMode) ? value as AccessMode : fallback;
}

export type ApprovalDecision = "approve" | "approve_run" | "deny";

/** The user's answer to one question of an ask_user call: options by position, their own words, both, or neither. Mirrors src/host/protocol.ts. */
export interface QuestionAnswer { picked?: number[]; text?: string }

/** Non-secret settings for optional integrations; secrets stay in the OS vault. */
export interface IntegrationState {
  roblox?: { configured: boolean; link?: string; name?: string; needsReauth?: boolean };
  settings: Record<string, Record<string, unknown>>;
  /** Names of the secrets the host holds. Never the values. */
  secrets: string[];
}

/** A file sent with a message; mirrors the host's MessageAttachment. */
export interface MessageAttachment {
  id: string;
  name: string;
  kind: "image" | "text";
  mediaType: string;
  bytes: number;
  width?: number;
  height?: number;
  lines?: number;
}

export interface QueueEntry {
  cloud?: { projectId: string; universeId: number; link: string };
  queueId: string;
  access?: AccessMode;
  threadId: string;
  projectId: string;
  text: string;
  references?: MessageReference[];
  attachments?: MessageAttachment[];
  /** The prompt command the message was sent with, or "goal". */
  command?: string;
  /** "goal": Wright queued this itself to continue toward the chat's goal. */
  origin?: "goal";
  status: "queued" | "waiting_for_project";
  enqueuedAt: number;
}

export interface OpenRouterModel {
  id: string;
  name: string;
  provider: string;
  /** Unix milliseconds when the provider added the model to its catalog. */
  createdAt: number | null;
  contextLength: number | null;
  maxContextLength?: number | null;
  effectiveContextPercent?: number | null;
  autoCompactTokenLimit?: number | null;
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
  metadata?: { source: string; fetchedAt: number; status: "verified" | "unknown" | "stale"; scope?: "model" | "route"; diagnostic?: string; routeKey?: string };
  requestBudget?: { maxInputTokens: number; maxOutputTokens: number; contextLength: number | null; framingTokens: number; compactAtTokens: number; targetTokens: number; source: string };
  inputModalities: string[];
  outputModalities: string[];
  supportsReasoning: boolean;
  /** Optional while an already-running older host is upgraded. */
  reasoningEfforts?: ReasoningEffort[];
  serviceTiers?: ServiceTier[];
  defaultServiceTier?: ServiceTier;
  fastModeUnavailable?: string;
  defaultReasoningEffort?: ReasoningEffort | null;
  reasoningMandatory?: boolean;
  pricing: {
    promptPer1M: number | null;
    completionPer1M: number | null;
    cachedPromptPer1M: number | null;
  };
  /** The lab's API rates where this route has no price of its own; for comparison only. */
  listPricing?: OpenRouterModel["pricing"];
  deprecated: boolean;
}

export interface OtherStudioWaiting {
  placeId: number;
  placeName: string;
  since: number;
}

export interface ConnectionInfoPayload {
  projectId: string;
  placeId: number;
  universeId: number;
  placeName: string;
  /** Authoritative place title resolved inside Studio via AssetService/MarketplaceService. */
  resolvedPlaceName?: string;
  placeVersion?: number;
  creatorId?: number;
  pluginVersion: string;
  pluginInstanceId: string;
  dataModelId: string;
  connectionEpoch: string;
  protocolVersion: number;
  projectIdentitySource: "place" | "place_attribute" | "fallback";
  studioVersion?: string;
  playtestSessionId?: string;
  mode: string;
  targetVerified: boolean;
  rejection?: { code: string; reason: string; transient: boolean };
  /** The unpublished identity a published place had (plugin 2.12.0). */
  formerProjectId?: string;
  /** The place as Wright files chats under it: `place:<PlaceId>` once published. Compare chats' projectId with this, never `projectId`. */
  projectKey: string;
  /** Set while a second Studio window is standing by for the single-Studio slot. */
  otherStudioWaiting?: OtherStudioWaiting | null;
  /** True when Studio is handing off between Edit and Play/Run DataModels. */
  playtestTransition?: boolean;
}

export interface ConnectionState {
  status: "connected" | "disconnected" | "rejected" | "standby";
  info: ConnectionInfoPayload | null;
}

/** Credential metadata only — raw provider keys never cross this protocol. */
export interface ProviderAuthState {
  configured: boolean;
  source: "vault" | "environment" | "oauth" | "cli" | "missing";
}

export interface LogEntry {
  sessionId: string;
  sequence: number;
  timestamp: number;
  messageType: string;
  message: string;
  source?: "client" | "server" | "studio";
  /** Plugin 2.14.0: how many times this entry happened (repeats share one entry). */
  count?: number;
  lastTimestamp?: number;
  /** An error's stack. */
  trace?: string;
  /** Grows with every repeat; the newest copy of an entry replaces older ones. */
  revision?: number;
}

/** StudioCommandEvent mirror (src/bridge/studioBridge.ts). */
export type StudioCommandEvent =
  | { type: "sent"; commandId: string; operationId: string; command: string }
  | {
      type: "progress";
      commandId: string;
      operationId: string;
      command: string;
      completed: number;
      total?: number;
      message?: string;
    }
  | { type: "log_push"; sessionId: string; entries: LogEntry[] }
  | { type: "cancel_requested"; commandId: string; operationId: string; command: string; reason: string }
  | { type: "cancel_ack"; commandId: string; operationId: string; command: string; accepted: boolean }
  | { type: "result"; commandId: string; operationId: string; command: string; success: boolean }
  | { type: "late_result"; commandId: string; operationId: string; command: string; success: boolean }
  | {
      type: "reconciling";
      commandId: string;
      operationId: string;
      command: string;
      state: "running" | "completed" | "unknown";
    }
  | { type: "indeterminate"; commandId: string; operationId: string; command: string; reason: string }
  | { type: "playtest_reconciling"; sessionId?: string }
  /** A playtest Wright started is still loading. */
  | { type: "playtest_loading"; sessionId: string; elapsedMs: number }
  /** The play server of a session connected: the playtest is running. */
  | { type: "playtest_ready"; sessionId: string }
  /** An edit is waiting for another chat's edit, or for its playtest to end. */
  | { type: "waiting_for_turn"; operationId: string; command: string; reason: "edit" | "playtest"; heldByRun: string | null; heldByThreadId?: string }
  /** Two chats that were running together changed the same place. */
  | { type: "edit_overlap"; operationId: string; command: string; paths: string[]; otherRuns: string[]; otherThreadIds?: string[] }
  | { type: "playtest_ended_externally"; sessionId?: string; logCount: number }
  | { type: "playtest_reconciliation_unconfirmed"; sessionId?: string; reason: string }
  | {
      type: "playtest_stopped_by_user";
      sessionId?: string;
      logCount: number;
      errorCount: number;
      warningCount: number;
    };

export interface BootstrapState {
  protocolVersion: number;
  sessionId: string;
  model: string;
  reasoningEffort: ReasoningEffort;
  /** The provider's display name, which the user may have chosen. */
  provider: string;
  /** The saved profile the host runs. Optional for fixtures that predate it. */
  providerId?: string;
  /** Which kind of provider it is ("openrouter", "chatgpt", "compatible", ...). */
  providerKind?: string;
  providerAuth: ProviderAuthState;
  connection: ConnectionState;
  projects: ProjectMeta[];
  threads: ThreadMeta[];
  queue: QueueEntry[];
  hasConnectedOnce: boolean;
  /** Every chat with a task running right now. */
  activeThreadIds: string[];
  /** The user's own project rules (Settings → Agent). */
  projectRules?: string;
  /** Optional while an already-running older host is upgraded. */
  integrations?: IntegrationState;
  /** The active provider's last known plan limits or spend. */
  usage?: UsageSnapshot;
}

/** One plan limit. Mirrors src/providers/usage.ts. */
export interface UsageWindow {
  id: string;
  label: string;
  /** 0-100, or null when only a status is known. */
  usedPercent: number | null;
  /** Unix milliseconds. */
  resetsAt: number | null;
  status?: "allowed" | "warning" | "rejected";
}

export interface UsageSpend {
  todayUsd: number;
  monthUsd: number;
  estimated: boolean;
  limitUsd?: number | null;
  remainingUsd?: number | null;
  limitReset?: string | null;
  resetsAt?: number | null;
}

/** Plan limits (subscription) or spend (API key). Numbers only; never a credential. */
export interface UsageSnapshot {
  providerId: string;
  providerKind: string;
  providerName: string;
  kind: "subscription" | "spend";
  plan?: string;
  windows: UsageWindow[];
  spend?: UsageSpend;
  credits?: { balance?: string; unlimited?: boolean };
  source: "live" | "run" | "local" | "none";
  fetchedAt: number;
  note?: string;
}

// ─── The game plan (mirrors src/host/protocol.ts) ─────────────────────────────
// One vault of Markdown notes and reference material per game, shared by every
// chat of that game. The user and the agent both write in it.

/** The largest plan note, in characters. */
export const MAX_PLAN_NOTE_CHARS = 200_000;
export const MAX_PLAN_NOTES = 200;
export const MAX_PLAN_PATH = 200;
export const MAX_PLAN_SOURCES = 60;
/** The largest text kept as a source. */
export const MAX_PLAN_SOURCE_CHARS = 120_000;
/** The largest Markdown document that can be imported, before it is cut into notes. */
export const MAX_PLAN_IMPORT_CHARS = 1_000_000;

/** Vault-relative, extensionless path, e.g. "Systems/Diving/Oxygen/Drain". */
export interface PlanNoteInfo {
  path: string;
  updatedAt: number;
  chars: number;
  /** Checklist items in the note, and how many are ticked or being worked on. */
  total: number;
  done: number;
  doing: number;
  /** Given to the agent in full on every run. */
  pinned: boolean;
  /** Notes it links to with [[...]], as written. */
  links: string[];
}

/** Reference material: something the agent may use, never an instruction to it. */
export interface PlanSourceInfo {
  id: string;
  kind: "image" | "text" | "link" | "instance";
  title: string;
  /** The user's line about what it is for. */
  note: string;
  /** Whether the agent may use it. */
  enabled: boolean;
  addedAt: number;
  bytes?: number;
  mediaType?: string;
  width?: number;
  height?: number;
  url?: string;
  /** A Studio instance: where it is and what it is. */
  path?: string;
  className?: string;
}

/** A checklist line one chat is working on, so another does not pick it up. */
export interface PlanClaim { note: string; item: string; threadId: string; runId: string; at: number }

/** How a checklist line came to be ticked by the agent. */
export interface PlanTick { note: string; item: string; verified: boolean; at: number; threadId?: string; result?: string }

export interface PlanIndex {
  /** Which plan: "uni:<universeId>" for a published game, else the place's project id. */
  key: string;
  notes: PlanNoteInfo[];
  sources: PlanSourceInfo[];
  claims: PlanClaim[];
  ticks: PlanTick[];
}

/** One change to a note, in CodeMirror's serialised form, and who made it. */
export interface PlanUpdate { clientID: string; changes: unknown }

/** An edit the agent made to a note that can still be undone by itself. */
export interface PlanEditInfo { id: string; runId?: string; threadId?: string; at: number; summary: string; ranges?: Array<{ from: number; to: number }> }

/** An open note: its text and where it stands in the stream of changes. */
export interface PlanNoteState { path: string; text: string; version: number; epoch: string; edits: PlanEditInfo[] }

export interface PlanHistoryEntry { id: string; at: number; by: "user" | "wright" | "outside" | "restore"; chars: number }

export type PlanSourceInput =
  | { kind: "image" | "text"; title: string; note?: string; attachment: MessageAttachment }
  | { kind: "link"; title: string; note?: string; url: string }
  | { kind: "instance"; title: string; note?: string; path: string; className: string };

export type PlanAction =
  /** The plan's index. Creates nothing. */
  | { action: "open" }
  /** One note's text and version (PlanNoteState). */
  | { action: "note"; note: string }
  /** Lines in any note that contain the words, as { note, line, text }. */
  | { action: "search"; query: string }
  /** A window's changes to a note. Refused with "stale" unless it was up to date; it then pulls and sends again. */
  | { action: "push"; note: string; epoch: string; version: number; updates: PlanUpdate[] }
  /** Every change after `version`, or the whole text when that is too far back. */
  | { action: "pull"; note: string; epoch: string; version: number }
  | { action: "note_op"; op: "create"; note: string; text?: string; draft?: boolean }
  | { action: "note_op"; op: "rename" | "move_folder"; note: string; to: string }
  | { action: "note_op"; op: "delete" | "pin" | "unpin"; note: string }
  /** Move an uploaded picture (stage_attachment) into the plan. Acks its path for the note's Markdown. */
  | { action: "asset_claim"; attachment: MessageAttachment }
  /** A picture in a note, or a source's contents, by exactly one of the two. */
  | { action: "asset"; path?: string; source?: string }
  | { action: "source_op"; op: "add"; source: PlanSourceInput }
  | { action: "source_op"; op: "copy_chat"; threadId: string; mediaId: string; note?: string }
  | { action: "source_op"; op: "update"; sourceId: string; title?: string; note?: string; enabled?: boolean }
  | { action: "source_op"; op: "remove"; sourceId: string }
  /** A note's saved versions, or the text of one of them. */
  | { action: "history"; note: string; entry?: string }
  | { action: "restore"; note: string; entry: string }
  /** Undo one edit the agent made, keeping what was typed since. */
  | { action: "revert_edit"; note: string; edit: string }
  /** Show the plan's folder in the file manager. */
  | { action: "reveal" }
  | { action: "export" }
  | { action: "clear" }
  /** Turn a Markdown document into notes; `split` cuts it at its level-2 headings. */
  | { action: "import"; title: string; text: string; split: boolean }
  /** Copy another place's plan into this one, which must be empty. */
  | { action: "adopt"; from: string };

export type PersistedThreadEvent =
  | { kind: "user"; text: string; references?: MessageReference[]; attachments?: MessageAttachment[]; timestamp: number; runId: string; command?: string; origin?: "goal"; cloud?: QueueEntry["cloud"] }
  | { kind: "agent"; event: AgentEvent }
  | { kind: "studio"; runId: string; toolCallId: string; event: StudioCommandEvent }
  | PlaceChange;

export type HostEvent =
  | { type: "ready"; protocolVersion: number; sessionId: string }
  | { type: "bootstrap"; state: BootstrapState }
  | { type: "ack"; id: string; ok: boolean; error?: string; data?: unknown }
  | { type: "connection"; connection: ConnectionState }
  | { type: "place_note"; threadId: string; change: PlaceChange }
  | { type: "agent"; threadId: string; event: AgentEvent }
  | { type: "studio"; event: StudioCommandEvent; threadId?: string; runId?: string; toolCallId?: string }
  | { type: "thread"; thread: ThreadMeta }
  | { type: "thread_removed"; threadId: string }
  | { type: "turn_removed"; threadId: string; runId: string }
  | { type: "project"; project: ProjectMeta }
  | { type: "project_removed"; projectId: string }
  | { type: "queue"; entries: QueueEntry[] }
  | {
      type: "run_state";
      /** Every running chat; chats for the connected place run in parallel. */
      runs: Array<{ threadId: string; status: "running" | "idle"; runId: string | null }>;
    }
  | {
      type: "user_message";
      cloud?: QueueEntry["cloud"];
      threadId: string;
      runId: string;
      text: string;
      references?: MessageReference[];
      attachments?: MessageAttachment[];
      /** The command the message was sent with: a prompt command, "compact" or "goal". */
      command?: string;
      /** "goal": Wright started this run itself to continue toward the chat's goal. */
      origin?: "goal";
      timestamp: number;
    }
  | { type: "replay"; threadId: string; events: PersistedThreadEvent[] }
  | { type: "models"; models: OpenRouterModel[]; fetchedAt: number; error?: string }
  | { type: "model"; model: string }
  | { type: "reasoning_effort"; reasoningEffort: ReasoningEffort }
  | { type: "integrations"; state: IntegrationState }
  /** A CLI provider's sign-in window closed; this is its state now. */
  | { type: "cli_provider"; provider: CliProviderId; status: CliProviderStatus }
  /** The active provider's usage changed or was asked for. */
  | { type: "usage"; snapshot: UsageSnapshot }
  /** A game's plan changed: its index, one note's text (`edit` when the agent made the change), a note's name, or a note removed. */
  | {
      type: "plan";
      key: string;
      index?: PlanIndex;
      note?: { path: string; epoch: string; version: number; updates: PlanUpdate[]; edit?: PlanEditInfo };
      renamed?: { from: string; to: string };
      removed?: string;
    }
  | {
      type: "run_summary";
      threadId: string;
      runId: string;
      reason:
        | "completed"
        | "stopped"
        | "indeterminate"
        | "iteration_limit"
        | "length"
        | "content_filter"
        | "empty_response"
        | "checkpoint_failed"
        | "provider_incomplete";
      terminationHealth?: string;
      iterations: number;
    }
  | { type: "error"; message: string; threadId?: string };

export type RewindScope = "onward" | "turn";
export type RewindStudioState = "ready" | "closed" | "playtest" | "busy";
export type RewindItemState = "undo" | "done" | "changed" | "gone" | "unsupported" | "unknown";
export type RewindAction = "created" | "edited" | "deleted" | "moved" | "renamed" | "changed" | "other";
export interface RewindItem {
  id: string;
  state: RewindItemState;
  action: RewindAction;
  /** Where it is now when Studio answered, else where the chat recorded it. Absent for "other". */
  path?: string;
  className?: string;
  /** "changed": the property, when the row stands for one property change. "other": the tool's name. */
  detail?: string;
  /** How many of the chat's changes this row stands for, when more than one. */
  count?: number;
  /** Why it stays in Studio. Set for every state except "undo" and "done". */
  reason?: string;
}
export interface RewindPreview {
  threadId: string;
  runId: string;
  scope: RewindScope;
  /** The runs in scope, oldest first. */
  runIds: string[];
  studio: RewindStudioState;
  /** Why Studio cannot be changed now. Set unless studio is "ready". */
  studioNote?: string;
  /** Newest first. */
  items: RewindItem[];
  /** Names this exact preview; `rewind` refuses when a fresh one differs. */
  token: string;
}

export type HostCommand =
  | { id: string; type: "get_bootstrap" }
  | { id: string; type: "revert_change"; threadId?: string; change:
      | { kind: "script"; path: string; previousSource: string; afterSource: string }
      | { kind: "created_script"; path: string; afterSource: string }
      | { kind: "created_instance"; path: string } }
  | { id: string; type: "resync_studio" }
  | { id: string; type: "get_diagnostics"; logTailBytes?: number }
  /** Show the host log's folder in the file manager. */
  | { id: string; type: "open_logs_folder" }
  | { id: string; type: "set_project_rules"; rules: string }
  /** `command` names a prompt command; the host expands it, and `text` is then its argument and may be empty. */
  | { id: string; type: "run"; cloud?: QueueEntry["cloud"]; threadId: string; text: string; references?: MessageReference[]; attachments?: MessageAttachment[]; mode?: "queue" | "redirect"; access?: AccessMode; command?: string }
  | { id: string; type: "cloud_check"; projectId: string; target: "open" | "saved" }
  | { id: string; type: "cloud_preview"; runId: string; approvalId: string }
  /** Summarise the chat's context now (/compact). */
  | { id: string; type: "compact_thread"; threadId: string; instructions?: string }
  /** Set, edit, pause, resume or clear the chat's goal (/goal). Editing only rewords it; the next run is given the new words. */
  | { id: string; type: "goal"; threadId: string; action: "set" | "edit" | "pause" | "resume" | "clear"; objective?: string; access?: AccessMode; /** With "set": tie the goal to the game's plan. */ plan?: boolean }
  /** The prompt commands on offer. Returned in the ack as PromptCommandState. */
  | { id: string; type: "get_commands" }
  | { id: string; type: "open_commands_folder" }
  | { id: string; type: "stage_attachment"; name: string; mediaType: string; data: string; width?: number; height?: number }
  | { id: string; type: "get_studio_references"; projectId: string; query: string; limit?: number }
  | { id: string; type: "stop"; threadId: string }
  | { id: string; type: "cancel_queued"; queueId: string }
  | { id: string; type: "send_queued_now"; queueId: string }
  | { id: string; type: "new_thread"; projectId: string; speed?: SpeedSelection }
  | { id: string; type: "set_speed"; threadId: string; speed: SpeedSelection }
  | { id: string; type: "move_thread"; threadId: string; projectId: string }
  | { id: string; type: "keep_project"; projectId: string }
  | { id: string; type: "keep_thread"; threadId: string }
  | { id: string; type: "rename_project"; projectId: string; name: string }
  | { id: string; type: "delete_project"; projectId: string }
  | { id: string; type: "rename_thread"; threadId: string; title: string }
  | { id: string; type: "delete_thread"; threadId: string }
  /** Delete one turn from a chat — transcript and provider history alike. */
  | { id: string; type: "delete_turn"; threadId: string; runId: string }
  | { id: string; type: "rewind_preview"; threadId: string; runId: string; scope: RewindScope }
  | { id: string; type: "rewind"; threadId: string; runId: string; scope: RewindScope; token: string; studio: boolean; removeChat: boolean }
  | { id: string; type: "archive_thread"; threadId: string; archived: boolean }
  | { id: string; type: "select_instance"; path: string; dataModelId?: string; debugId?: string; projectId?: string }
  | { id: string; type: "stop_playtest"; sessionId?: string }
  | {
      id: string;
      type: "set_model";
      model: string;
      /** The conversation whose provider history should be retained or reset. */
      threadId?: string;
      /** False starts the selected conversation's next turn without prior provider history. */
      startWithHistory?: boolean;
    }
  | { id: string; type: "set_reasoning_effort"; reasoningEffort: ReasoningEffort; /** The chat to change; without it, the default for new chats. */ threadId?: string }
  | { id: string; type: "get_models"; refresh?: boolean }
  | { id: string; type: "check_provider" }
  | { id: string; type: "replay_thread"; threadId: string }
  /** Search inside chat messages. Returned in the ack as `ThreadSearchMatch[]`. */
  | { id: string; type: "search_threads"; query: string; limit?: number }
  /** Answer one waiting approval card. */
  | { id: string; type: "resolve_approval"; threadId: string; approvalId: string; decision: ApprovalDecision }
  /** Answer the question a run is waiting on (ask_user). `questionId` is that tool call's id; `skip` leaves every choice to Wright. */
  | { id: string; type: "answer_question"; threadId: string; questionId: string; answers?: QuestionAnswer[]; skip?: boolean }
  /** One stored picture, returned as base64 in the ack. */
  | { id: string; type: "get_media"; threadId: string; mediaId: string }
  | { id: string; type: "get_integrations" }
  | { id: string; type: "set_integration"; name: string; settings: Record<string, unknown> }
  /** Every skill found, with whether it is switched on. Returned in the ack. */
  | { id: string; type: "get_skills" }
  /** Create the user's skills folder if needed and show it in the file manager. */
  | { id: string; type: "open_skills_folder" }
  /** Create the uploads folder if needed and show it in the file manager. */
  | { id: string; type: "open_uploads_folder" }
  /** The files waiting in the uploads folder, by name and size. Returned in the ack. */
  | { id: string; type: "get_upload_files" }
  /** Whether Roblox Studio's own MCP server reaches the connected place, for its generators. Returned in the ack; it can take 20 s. */
  | { id: string; type: "studio_mcp_status" }
  /** Whether a CLI provider's program is installed and signed in. Returned in the ack. */
  | { id: string; type: "cli_provider_status"; provider: CliProviderId }
  /** Open the program's own sign-in window. A `cli_provider` event follows when it closes. */
  | { id: string; type: "cli_provider_login"; provider: CliProviderId }
  /** Cancel an in-progress CLI sign-in. */
  | { id: string; type: "cli_provider_cancel_login"; provider: CliProviderId }
  | { id: string; type: "cli_provider_logout"; provider: CliProviderId }
  /** Run the CLI's own updater in place, then return the fresh status. */
  | { id: string; type: "cli_provider_update"; provider: CliProviderId }
  /** The active provider's usage; `refresh` asks the provider again. A `usage` event follows. */
  | { id: string; type: "get_usage"; refresh?: boolean }
  /** Read or change the plan of the game a place belongs to. */
  | ({ id: string; type: "plan"; projectId: string } & PlanAction)
  | { id: string; type: "shutdown" };

/** What Settings shows about Roblox Studio's MCP server. Mirrors src/tools/studiomcp/index.ts. */
export interface StudioMcpStatus {
  state: "connected" | "off" | "not_set_up" | "other_place" | "no_place" | "unavailable" | "error";
  /** One sentence saying what that means here. */
  detail: string;
  /** The Studio windows the server reaches, by name. */
  studios: string[];
}

/** Providers that are a program on this computer running its own agent loop. */
export type CliProviderId = "claude-code" | "antigravity";

/** What Settings shows for a CLI provider. No credential is ever in it. Mirrors src/host/protocol.ts. */
export interface CliProviderStatus {
  installed: boolean;
  path?: string;
  version?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  tooOld?: boolean;
  outdated?: boolean;
  installMethod?: "native" | "npm" | "winget" | "scoop" | "other";
  updateCommand?: string;
  loggedIn: boolean;
  authMethod?: string;
  email?: string;
  plan?: string;
  problem?: string;
  /** The program's sign-in window is open. */
  signingIn: boolean;
  /** An in-app CLI update is currently running. */
  updating?: boolean;
  /** Models the sign-in offers, when the program lists them without a run (Antigravity). */
  models?: Array<{ value: string; displayName: string; efforts: ReasoningEffort[]; defaultEffort: ReasoningEffort | null }>;
}

/** One skill as Settings lists it. Mirrors src/host/protocol.ts. */
export interface SkillInfo {
  name: string;
  description: string;
  source: "wright" | "vendored" | "user";
  group: string;
  chars: number;
  referenceChars: number;
  enabled: boolean;
}

export interface SkillState {
  skills: SkillInfo[];
  /** Skill folders that could not be used, each with the reason. */
  problems: string[];
  /** Where the user's own skills live. */
  userDir: string | null;
}

/** One chat whose message text matched a quick-switcher search. Mirrors src/host/protocol.ts. */
export interface ThreadSearchMatch {
  threadId: string;
  /** The turn that matched, so opening the hit can jump straight to it. */
  runId: string;
  role: "user" | "assistant";
  /** Single-line excerpt around the match, with `…` where text was trimmed. */
  snippet: string;
  /** `[start, end)` highlight spans inside `snippet`. */
  highlights: Array<[number, number]>;
  /** How many messages in this chat matched. */
  matchCount: number;
  timestamp?: number;
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
