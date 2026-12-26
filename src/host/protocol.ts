/**
 * Host protocol — the typed, newline-delimited JSON contract between the
 * Wright desktop shell (Tauri/Rust) and this Node host process.
 *
 * Transport: one JSON value per line over stdin (commands) and stdout
 * (events). stderr is reserved for redacted diagnostics.
 * The UI never opens its own localhost server;
 * Rust owns this process's lifecycle.
 *
 * The agent's own event vocabulary (AgentEvent in src/agent/agent.ts) and the
 * bridge's StudioCommandEvent are forwarded verbatim inside the envelopes
 * below so the frontend consumes one ordered, event-sourced stream per turn.
 */

import type { AgentEvent } from "../agent/agent.js";
import { ACCESS_MODES, normalizeAccessMode } from "../agent/policy.js";
import type {
  ConnectionInfo,
  StudioCommandEvent,
} from "../bridge/studioBridge.js";

import type { UsageSnapshot } from "../providers/usage.js";
import { isSpeedSelection, type SpeedSelection } from "../providers/serviceTiers.js";

export type { UsageSnapshot, UsageWindow, UsageSpend } from "../providers/usage.js";

// Increment whenever the event envelope or nested agent-event contract
// changes. The native shell rejects older sidecars instead of silently
// dropping fields the UI depends on.
export const HOST_PROTOCOL_VERSION = 35;

// ─── Shared metadata shapes ───────────────────────────────────────────────────

export interface ProjectMeta {
  /** Stable project key: Roblox place ID when published, Wright UUID otherwise. */
  id: string;
  /** Optional local label. The Studio-reported placeName remains authoritative. */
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
  /**
   * User-chosen permanence. Kept places pin their chats and make every new
   * chat permanent; chats under an unkept place carry `expiresAt` instead.
   */
  kept?: boolean;
}

export interface ThreadMeta {
  id: string;
  projectId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  /**
   * Scratch chats under an unkept place are removed from local history once
   * this passes; activity renews it and `keep_thread` clears it permanently.
   * Absent means the chat is kept.
   */
  expiresAt?: number;
  /**
   * The model this chat runs on, fixed when it is created or first run so that
   * changing another chat's model never changes this one. Absent on chats
   * saved before per-chat models; those follow the default until they run.
   */
  model?: string;
  reasoningEffort?: import("../agent/types.js").ReasoningEffort;
  speed?: SpeedSelection;
  /**
   * The provider `model` belongs to, recorded with it: the one the chat last
   * ran on, or whose model was last chosen for it. Absent on a chat saved
   * before this was recorded when nothing saved beside it tells which it was.
   */
  provider?: ThreadProvider;
  /** The chat's standing objective, set with /goal. */
  goal?: ThreadGoal;
  /**
   * The chat was moved to another place and has not run there yet. Its next
   * run is told once, so it does not trust paths from the other place.
   */
  placeMoved?: { from: string; fromName: string };
}

/** The provider a chat's model belongs to. A profile's id is not kept: the app shows the kind's mark and this name. */
export interface ThreadProvider {
  /** "openrouter", "chatgpt", "claude-code", "antigravity", "compatible" and so on. */
  kind: string;
  /** The profile's display name, which the user may have chosen. */
  name: string;
}

/** A chat changed place: its place was published, or the user moved it to another open place. */
export interface PlaceChange {
  kind: "place";
  reason: "published" | "moved";
  from: string;
  to: string;
  /** The name of the place the chat is in now. */
  placeName: string;
  /** The name of the place it came from. */
  fromName: string;
  timestamp: number;
  /** The newest turn when it happened, or null before any. */
  afterRunId: string | null;
}

/**
 * A chat's standing objective (/goal). While it is active, Wright starts the
 * next run itself each time one ends without the agent reporting it reached.
 */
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

const COMMAND_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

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
 * A file sent with a message. The composer uploads it first with
 * `stage_attachment`; messages, queue entries and saved chats then carry only
 * this reference. Images go to the model as pictures, text files as text.
 */
export interface MessageAttachment {
  /** The stored file's id (24 hex characters). */
  id: string;
  name: string;
  kind: "image" | "text";
  mediaType: string;
  bytes: number;
  width?: number;
  height?: number;
  /** Line count of a text file. */
  lines?: number;
}

export const MAX_ATTACHMENTS = 8;
/** The largest image the composer may upload, after it has downscaled it. */
export const MAX_ATTACHMENT_IMAGE_BYTES = 8 * 1024 * 1024;
/** The largest text file (roughly 60k tokens). */
export const MAX_ATTACHMENT_TEXT_BYTES = 256 * 1024;
export const ATTACHMENT_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;

export type QueueEntryStatus = "queued" | "waiting_for_project";

/**
 * How much the agent may do unasked: Read only changes nothing, Ask first
 * confirms every change, Auto confirms only irreversible actions, and Full
 * auto confirms nothing. Saved "ask" entries from the two-mode build read as
 * Read only.
 */
export type AccessMode = import("../agent/types.js").AccessMode;

export type ApprovalDecision = "approve" | "approve_run" | "deny";

/**
 * The user's answer to one question of an ask_user call: options by their
 * position, words of their own, both, or neither (that choice is left to Wright).
 */
export interface QuestionAnswer { picked?: number[]; text?: string }

/** Non-secret settings for optional integrations; secrets stay in the OS vault. */
export interface IntegrationState {
  roblox?: { configured: boolean; link?: string; name?: string; needsReauth?: boolean };
  /** Integration name → its settings object. */
  settings: Record<string, Record<string, unknown>>;
  /** Names of the secrets the host currently holds. Never the values. */
  secrets: string[];
}

/** Providers that are a program on this computer running its own agent loop. */
export type CliProviderId = "claude-code" | "antigravity";

/** What Settings shows for a CLI provider. No credential is ever in it. */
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
  models?: Array<{ value: string; displayName: string; efforts: import("../agent/types.js").ReasoningEffort[]; defaultEffort: import("../agent/types.js").ReasoningEffort | null }>;
}

/** One skill as Settings lists it. */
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

export function validCloudTarget(value: unknown): value is NonNullable<QueueEntry["cloud"]> {
  const target = value as QueueEntry["cloud"];
  return !!target && Object.keys(target).length === 3 && typeof target.projectId === "string" && target.projectId.length > 0 && target.projectId.length <= 160 &&
    Number.isSafeInteger(target.universeId) && target.universeId > 0 &&
    typeof target.link === "string" && /^[\w-]{32,64}$/.test(target.link);
}

export interface QueueEntry {
  cloud?: { projectId: string; universeId: number; link: string };
  queueId: string;
  threadId: string;
  projectId: string;
  text: string;
  references?: MessageReference[];
  attachments?: MessageAttachment[];
  access?: AccessMode;
  /** The prompt command the message was sent with ("playtest", a skill's name), or "goal". */
  command?: string;
  /** "goal": Wright queued this itself to continue toward the chat's goal. */
  origin?: "goal";
  status: QueueEntryStatus;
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
  metadata?: import("../providers/types.js").ProviderModel["metadata"];
  requestBudget?: import("../providers/types.js").ProviderModel["requestBudget"];
  /** Input modalities normalized to e.g. ["text", "image", "file"]. */
  inputModalities: string[];
  /** Output modalities, usually ["text"]. */
  outputModalities: string[];
  /** Whether the provider advertises an adjustable reasoning budget. */
  supportsReasoning: boolean;
  serviceTiers?: import("../agent/types.js").ServiceTier[];
  defaultServiceTier?: import("../agent/types.js").ServiceTier;
  fastModeUnavailable?: string;
  /** Exact effort values accepted by this model, ordered from least to most. */
  reasoningEfforts: import("../agent/types.js").ReasoningEffort[];
  /** Provider-selected effort for a model that has no saved user preference. */
  defaultReasoningEffort: import("../agent/types.js").ReasoningEffort | null;
  /** True when the provider rejects attempts to disable reasoning. */
  reasoningMandatory: boolean;
  pricing: {
    promptPer1M: number | null;
    completionPer1M: number | null;
    cachedPromptPer1M: number | null;
  };
  /** The lab's API rates where this route has no price of its own; for comparison only. */
  listPricing?: OpenRouterModel["pricing"];
  deprecated: boolean;
}

/** Serializable view of the bridge connection for the UI. */
export interface ConnectionState {
  status: "connected" | "disconnected" | "rejected" | "standby";
  info: ConnectionInfo | null;
}

/** Credential metadata only — raw provider keys never cross this protocol. */
export interface ProviderAuthState {
  configured: boolean;
  /** "cli" means a program on this computer (Claude Code, the Antigravity CLI) holds the sign-in, not Wright. */
  source: "vault" | "environment" | "oauth" | "cli" | "missing";
}

export interface BootstrapState {
  protocolVersion: number;
  sessionId: string;
  model: string;
  reasoningEffort: import("../agent/types.js").ReasoningEffort;
  /** The provider's display name, which the user may have chosen. */
  provider: string;
  /** The saved profile this host runs: stable across renames. */
  providerId: string;
  /** Which kind of provider it is ("openrouter", "chatgpt", "compatible", ...). */
  providerKind: string;
  providerAuth: ProviderAuthState;
  connection: ConnectionState;
  projects: ProjectMeta[];
  threads: ThreadMeta[];
  queue: QueueEntry[];
  /** True once a real Studio plugin has connected at least once (persisted). */
  hasConnectedOnce: boolean;
  /** Every chat with a task running right now. */
  activeThreadIds: string[];
  /** The user's own project rules, appended to the system prompt. */
  projectRules?: string;
  integrations: IntegrationState;
  /** The active provider's last known plan limits or spend. */
  usage?: UsageSnapshot;
}

// ─── The game plan ────────────────────────────────────────────────────────────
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

/** One chat whose message text matched a quick-switcher search. */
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

// ─── Commands: UI → host (stdin) ──────────────────────────────────────────────

interface CommandBase {
  /** Caller-chosen ID echoed by the matching `ack` event. */
  id: string;
}

export type HostCommand =
  | (CommandBase & { type: "get_bootstrap" })
  /** `command` names a prompt command; the host expands it, and `text` is then its argument and may be empty. */
  | (CommandBase & { type: "run"; cloud?: QueueEntry["cloud"]; threadId: string; text: string; references?: MessageReference[]; attachments?: MessageAttachment[]; mode?: "queue" | "redirect"; access?: AccessMode; command?: string })
  | (CommandBase & { type: "cloud_check"; projectId: string; target: "open" | "saved" })
  | (CommandBase & { type: "cloud_preview"; runId: string; approvalId: string })
  /** Summarise the chat's context now (/compact). `instructions` says what the summary should keep. */
  | (CommandBase & { type: "compact_thread"; threadId: string; instructions?: string })
  /** Set, edit, pause, resume or clear the chat's goal (/goal). Setting or resuming starts work when the chat is idle; editing only rewords it. */
  | (CommandBase & { type: "goal"; threadId: string; action: "set" | "edit" | "pause" | "resume" | "clear"; objective?: string; access?: AccessMode; /** With "set": tie the goal to the game's plan. */ plan?: boolean })
  /** The prompt commands on offer: built-in ones, enabled skills and the user's own files. Returned in the ack. */
  | (CommandBase & { type: "get_commands" })
  /** Create the user's commands folder if needed and show it in the file manager. */
  | (CommandBase & { type: "open_commands_folder" })
  /** Upload one file ahead of sending: base64 for an image, UTF-8 for text. Acks a MessageAttachment. */
  | (CommandBase & { type: "stage_attachment"; name: string; mediaType: string; data: string; width?: number; height?: number })
  | (CommandBase & { type: "get_studio_references"; projectId: string; query: string; limit?: number })
  | (CommandBase & { type: "stop"; threadId: string })
  | (CommandBase & { type: "cancel_queued"; queueId: string })
  | (CommandBase & { type: "send_queued_now"; queueId: string })
  | (CommandBase & { type: "new_thread"; projectId: string; speed?: SpeedSelection })
  | (CommandBase & { type: "set_speed"; threadId: string; speed: SpeedSelection })
  /** Move an idle chat, and the messages it has waiting, to another place. */
  | (CommandBase & { type: "move_thread"; threadId: string; projectId: string })
  /** Pin a place: future chats are permanent and existing scratch chats are kept. */
  | (CommandBase & { type: "keep_project"; projectId: string })
  /** Make one scratch chat permanent. */
  | (CommandBase & { type: "keep_thread"; threadId: string })
  | (CommandBase & { type: "rename_project"; projectId: string; name: string })
  /** Forget a place and delete its local chats. Never touches the Roblox place. */
  | (CommandBase & { type: "delete_project"; projectId: string })
  | (CommandBase & { type: "rename_thread"; threadId: string; title: string })
  | (CommandBase & { type: "delete_thread"; threadId: string })
  /**
   * Delete the turn's events and provider history together. A live run would
   * write the deleted history back, so reject deletion while the chat is busy.
   */
  | (CommandBase & { type: "delete_turn"; threadId: string; runId: string })
  | (CommandBase & { type: "rewind_preview"; threadId: string; runId: string; scope: RewindScope })
  | (CommandBase & { type: "rewind"; threadId: string; runId: string; scope: RewindScope; token: string; studio: boolean; removeChat: boolean })
  | (CommandBase & { type: "archive_thread"; threadId: string; archived: boolean })
  /** Select directly in Studio. A supplied projectId must match the connected place. */
  | (CommandBase & { type: "select_instance"; path: string; dataModelId?: string; debugId?: string; projectId?: string })
  /** Stop the active playtest outside the agent loop. Reject a stale sessionId. */
  | (CommandBase & { type: "stop_playtest"; sessionId?: string })
  | (CommandBase & {
      type: "set_model";
      model: string;
      /** The conversation whose provider history should be retained or reset. */
      threadId?: string;
      /** False starts the selected conversation's next turn without prior provider history. */
      startWithHistory?: boolean;
    })
  | (CommandBase & {
      type: "set_reasoning_effort";
      reasoningEffort: import("../agent/types.js").ReasoningEffort;
      /** The chat to change. Without it, only the default for new chats changes. */
      threadId?: string;
    })
  | (CommandBase & { type: "get_models"; refresh?: boolean })
  | (CommandBase & { type: "check_provider" })
  /** Re-ask Studio for its real mode and clear stale read-only states: in one place, or in every open one. */
  | (CommandBase & { type: "resync_studio" })
  /** Bridge state, the last 50 bridge events, host versions and the host log path. `logTailBytes` asks for the end of the host log as well (capped). */
  | (CommandBase & { type: "get_diagnostics"; logTailBytes?: number })
  /** Show the host log's folder in the file manager. */
  | (CommandBase & { type: "open_logs_folder" })
  | (CommandBase & { type: "set_project_rules"; rules: string })
  /**
   * Undo one change Wright made: restore a script's previous source, or
   * delete a script/instance this chat created. Refused if Studio changed
   * since, so a later edit is never overwritten.
   */
  | (CommandBase & { type: "revert_change"; threadId?: string; change:
      | { kind: "script"; path: string; previousSource: string; afterSource: string }
      | { kind: "created_script"; path: string; afterSource: string }
      | { kind: "created_instance"; path: string } })
  /** Full event replay for one thread (crash-safe UI rehydration). */
  | (CommandBase & { type: "replay_thread"; threadId: string })
  /** Search inside saved and in-memory chat messages. Returned in the ack as `ThreadSearchMatch[]`. */
  | (CommandBase & { type: "search_threads"; query: string; limit?: number })
  /** Answer one waiting approval card. Ignored unless it is still waiting. */
  | (CommandBase & { type: "resolve_approval"; threadId: string; approvalId: string; decision: ApprovalDecision })
  /**
   * Answer the question a run is waiting on (ask_user). `questionId` is that tool call's id; `answers` has one entry per
   * question, in order; `skip` leaves every choice to Wright. Refused unless the question is still waiting.
   */
  | (CommandBase & { type: "answer_question"; threadId: string; questionId: string; answers?: QuestionAnswer[]; skip?: boolean })
  /** One stored picture, returned as base64 in the ack. */
  | (CommandBase & { type: "get_media"; threadId: string; mediaId: string })
  | (CommandBase & { type: "get_integrations" })
  /** Replace one integration's non-secret settings. */
  | (CommandBase & { type: "set_integration"; name: string; settings: Record<string, unknown> })
  /** Every skill found, with whether it is switched on. Returned in the ack. */
  | (CommandBase & { type: "get_skills" })
  /** Create the user's skills folder if needed and show it in the file manager. */
  | (CommandBase & { type: "open_skills_folder" })
  /** Create the uploads folder if needed and show it in the file manager. */
  | (CommandBase & { type: "open_uploads_folder" })
  /** The files waiting in the uploads folder, by name and size. Returned in the ack. */
  | (CommandBase & { type: "get_upload_files" })
  /** Whether Roblox Studio's own MCP server reaches the connected place, for its generators. Returned in the ack; it can take 20 s. */
  | (CommandBase & { type: "studio_mcp_status" })
  /** Whether a CLI provider's program is installed and signed in. Returned in the ack. */
  | (CommandBase & { type: "cli_provider_status"; provider: CliProviderId })
  /** Open the program's own sign-in window. A `cli_provider` event follows when it closes. */
  | (CommandBase & { type: "cli_provider_login"; provider: CliProviderId })
  /** Cancel an in-progress CLI sign-in window/session. */
  | (CommandBase & { type: "cli_provider_cancel_login"; provider: CliProviderId })
  | (CommandBase & { type: "cli_provider_logout"; provider: CliProviderId })
  /** Run the CLI's own updater in place, then return the fresh status. */
  | (CommandBase & { type: "cli_provider_update"; provider: CliProviderId })
  /** The active provider's plan limits or spend. A `usage` event follows; the ack carries it too. */
  | (CommandBase & { type: "get_usage"; refresh?: boolean })
  /** Read or change the plan of the game a place belongs to. */
  | (CommandBase & { type: "plan"; projectId: string } & PlanAction)
  | (CommandBase & { type: "shutdown" });

// ─── Events: host → UI (stdout) ───────────────────────────────────────────────

export interface ThreadRunState {
  threadId: string;
  status: "running" | "idle";
  runId: string | null;
}

export type HostEvent =
  | { type: "ready"; protocolVersion: number; sessionId: string }
  | { type: "bootstrap"; state: BootstrapState }
  | { type: "ack"; id: string; ok: boolean; error?: string; data?: unknown }
  /** Every open Studio window, sent whenever one connects, leaves, changes mode or is turned away. */
  | { type: "connection"; connection: ConnectionState }
  /** A chat changed place; the same record is in its replay. */
  | { type: "place_note"; threadId: string; change: PlaceChange }
  | {
      type: "agent";
      threadId: string;
      event: AgentEvent;
    }
  | {
      type: "studio";
      /** Progress/log_push/reconciliation signal from the bridge. */
      event: StudioCommandEvent;
      threadId?: string;
      runId?: string;
      toolCallId?: string;
    }
  | { type: "thread"; thread: ThreadMeta }
  | { type: "thread_removed"; threadId: string }
  /** One turn was deleted from a chat; the UI drops it from the transcript. */
  | { type: "turn_removed"; threadId: string; runId: string }
  | { type: "project"; project: ProjectMeta }
  /** A place and every chat under it were removed from local history. */
  | { type: "project_removed"; projectId: string }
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
  | { type: "queue"; entries: QueueEntry[] }
  | {
      type: "run_state";
      /** Chats for the connected place can run in parallel. */
      runs: ThreadRunState[];
    }
  | {
      type: "replay";
      threadId: string;
      /** Ordered persisted events; replaying them rebuilds identical UI. */
      events: PersistedThreadEvent[];
    }
  | {
      type: "models";
      models: OpenRouterModel[];
      fetchedAt: number;
      error?: string;
    }
  | { type: "model"; model: string }
  | { type: "reasoning_effort"; reasoningEffort: import("../agent/types.js").ReasoningEffort }
  | { type: "integrations"; state: IntegrationState }
  /** A CLI provider's sign-in window closed; this is its state now. */
  | { type: "cli_provider"; provider: CliProviderId; status: CliProviderStatus }
  /** The active provider's usage changed or was asked for. */
  | { type: "usage"; snapshot: UsageSnapshot }
  /**
   * A game's plan changed: its index, one note's text (`edit` when the agent made the change), a note's name, or a note removed.
   * Every window hears it, as with chats.
   */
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
      /** Backend-computed health for iteration-limit endings. */
      terminationHealth?: string;
      iterations: number;
    }
  | { type: "error"; message: string; threadId?: string };

/**
 * The persisted, replayable record for a thread. User messages and ordered
 * agent events are the whole story; everything the UI renders derives from
 * replaying these in order.
 */
export type PersistedThreadEvent =
  | { kind: "user"; text: string; references?: MessageReference[]; attachments?: MessageAttachment[]; timestamp: number; runId: string; command?: string; origin?: "goal"; cloud?: QueueEntry["cloud"] }
  | { kind: "agent"; event: AgentEvent }
  | { kind: "studio"; runId: string; toolCallId: string; event: StudioCommandEvent }
  | PlaceChange;

function validReferences(value: unknown): value is MessageReference[] {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 20) return false;
  return value.every((reference) => {
    if (!reference || typeof reference !== "object") return false;
    const item = reference as Record<string, unknown>;
    return (
      typeof item.id === "string" && item.id.length <= 512 &&
      typeof item.projectId === "string" && item.projectId.length <= 256 &&
      typeof item.path === "string" && item.path.length <= 4_096 &&
      typeof item.name === "string" && item.name.length <= 256 &&
      typeof item.parentPath === "string" && item.parentPath.length <= 4_096 &&
      (item.kind === "plan" ? item.path.length <= MAX_PLAN_PATH :
        (item.kind === undefined || item.kind === "studio") &&
        typeof item.dataModelId === "string" && item.dataModelId.length <= 256 &&
        typeof item.className === "string" && item.className.length <= 256 &&
        (item.debugId === undefined || (typeof item.debugId === "string" && item.debugId.length <= 256))) &&
      Number.isInteger(item.start) && Number.isInteger(item.end) &&
      (item.start as number) >= 0 && (item.end as number) > (item.start as number)
    );
  });
}

const ATTACHMENT_ID = /^[a-f0-9]{24}$/;

export function validAttachments(value: unknown): value is MessageAttachment[] {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_ATTACHMENTS) return false;
  return value.every((attachment) => {
    if (!attachment || typeof attachment !== "object") return false;
    const item = attachment as Record<string, unknown>;
    const dimension = (field: unknown) => field === undefined || (Number.isInteger(field) && (field as number) > 0 && (field as number) <= 16_384);
    return (
      typeof item.id === "string" && ATTACHMENT_ID.test(item.id) &&
      typeof item.name === "string" && item.name.length > 0 && item.name.length <= 255 &&
      (item.kind === "image" || item.kind === "text") &&
      typeof item.mediaType === "string" && item.mediaType.length <= 128 &&
      Number.isInteger(item.bytes) && (item.bytes as number) >= 0 &&
      dimension(item.width) && dimension(item.height) &&
      (item.lines === undefined || (Number.isInteger(item.lines) && (item.lines as number) >= 0))
    );
  });
}

/** Whether a `plan` command has the fields its action needs. Names and ids are checked again where they are used. */
function validPlanCommand(obj: Record<string, unknown>): boolean {
  if (typeof obj.projectId !== "string" || obj.projectId.length > 256) return false;
  const text = (value: unknown, max: number, min = 0): value is string => typeof value === "string" && value.length >= min && value.length <= max;
  const optional = (value: unknown, max: number) => value === undefined || text(value, max);
  const note = (value: unknown) => text(value, MAX_PLAN_PATH, 1);
  const version = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
  const attachment = (value: unknown, kind: unknown) => validAttachments([value]) && (value as MessageAttachment).kind === kind;
  switch (obj.action) {
    case "clear":
    case "export":
      return Object.keys(obj).every((key) => ["action", "type", "projectId", "id"].includes(key));
    case "open":
    case "reveal":
      return true;
    case "note":
      return note(obj.note);
    case "search":
      return text(obj.query, 200);
    case "push":
      return note(obj.note) && text(obj.epoch, 64, 1) && version(obj.version) && Array.isArray(obj.updates) && obj.updates.length <= 200 &&
        obj.updates.every((update) => !!update && typeof update === "object" &&
          text((update as { clientID?: unknown }).clientID, 80, 1) && Array.isArray((update as { changes?: unknown }).changes));
    case "pull":
      return note(obj.note) && text(obj.epoch, 64, 1) && version(obj.version);
    case "note_op":
      if (!note(obj.note)) return false;
      if (obj.op === "create") return obj.draft === true ? obj.text === undefined : obj.draft === undefined && optional(obj.text, MAX_PLAN_NOTE_CHARS);
      if (obj.op === "rename" || obj.op === "move_folder") return note(obj.to);
      return obj.op === "delete" || obj.op === "pin" || obj.op === "unpin";
    case "asset_claim":
      return attachment(obj.attachment, "image");
    case "asset":
      return (text(obj.path, 80, 1) && obj.source === undefined) || (text(obj.source, 32, 1) && obj.path === undefined);
    case "source_op": {
      if (obj.op === "copy_chat") return text(obj.threadId, 256, 1) && text(obj.mediaId, 24, 24) && /^[a-f0-9]+$/.test(obj.mediaId) && optional(obj.note, 300);
      if (obj.op === "remove") return text(obj.sourceId, 32, 1);
      if (obj.op === "update") {
        return text(obj.sourceId, 32, 1) && optional(obj.title, 120) && optional(obj.note, 300) && (obj.enabled === undefined || typeof obj.enabled === "boolean");
      }
      if (obj.op !== "add" || !obj.source || typeof obj.source !== "object") return false;
      const source = obj.source as Record<string, unknown>;
      if (!text(source.title, 120, 1) || !optional(source.note, 300)) return false;
      if (source.kind === "image" || source.kind === "text") return attachment(source.attachment, source.kind);
      if (source.kind === "link") return text(source.url, 2_000, 1);
      return source.kind === "instance" && text(source.path, 4_096, 1) && text(source.className, 256, 1);
    }
    case "history":
      return note(obj.note) && optional(obj.entry, 40);
    case "restore":
      return note(obj.note) && text(obj.entry, 40, 1);
    case "revert_edit":
      return note(obj.note) && text(obj.edit, 64, 1);
    case "import":
      return text(obj.title, 255, 1) && text(obj.text, MAX_PLAN_IMPORT_CHARS, 1) && typeof obj.split === "boolean";
    case "adopt":
      return text(obj.from, 256, 1);
    default:
      return false;
  }
}

/** Narrowing guard for inbound command frames. */
export function parseHostCommand(line: string): HostCommand | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const obj = value as Record<string, unknown>;
  if (typeof obj.id !== "string" || typeof obj.type !== "string") return null;
  switch (obj.type) {
    case "get_bootstrap":
    case "shutdown":
      return obj as unknown as HostCommand;
    case "cloud_preview":
      return typeof obj.runId === "string" && typeof obj.approvalId === "string" ? obj as unknown as HostCommand : null;
    case "cloud_check":
      return typeof obj.projectId === "string" && (obj.target === "open" || obj.target === "saved") ? obj as unknown as HostCommand : null;
    case "run":
      if (
        (obj.cloud === undefined || validCloudTarget(obj.cloud)) &&
        typeof obj.threadId === "string" &&
        typeof obj.text === "string" &&
        validReferences(obj.references) &&
        validAttachments(obj.attachments) &&
        obj.planAfter === undefined &&
        (obj.mode === undefined || obj.mode === "queue" || obj.mode === "redirect") &&
        (obj.access === undefined || obj.access === "ask" || ACCESS_MODES.includes(obj.access as AccessMode)) &&
        (obj.command === undefined || (typeof obj.command === "string" && COMMAND_NAME.test(obj.command)))
      ) {
        // An older window may still send the two-mode build's "ask".
        return { ...obj, ...(obj.access === undefined ? {} : { access: normalizeAccessMode(obj.access) }) } as unknown as HostCommand;
      }
      return null;
    case "get_studio_references":
      if (
        typeof obj.projectId === "string" &&
        typeof obj.query === "string" &&
        obj.query.length <= 256 &&
        (obj.limit === undefined || (typeof obj.limit === "number" && Number.isInteger(obj.limit)))
      ) {
        return obj as unknown as HostCommand;
      }
      return null;
    case "stop":
    case "replay_thread":
    case "delete_thread":
      if (typeof obj.threadId === "string") return obj as unknown as HostCommand;
      return null;
    case "search_threads":
      if (
        typeof obj.query === "string" &&
        obj.query.length <= 200 &&
        (obj.limit === undefined || (typeof obj.limit === "number" && Number.isInteger(obj.limit) && obj.limit >= 1 && obj.limit <= 200))
      ) {
        return obj as unknown as HostCommand;
      }
      return null;
    case "cancel_queued":
    case "send_queued_now":
      if (typeof obj.queueId === "string") return obj as unknown as HostCommand;
      return null;
    case "set_speed":
      return typeof obj.threadId === "string" && isSpeedSelection(obj.speed) ? obj as unknown as HostCommand : null;
    case "new_thread":
      return typeof obj.projectId === "string" && (obj.speed === undefined || isSpeedSelection(obj.speed)) ? obj as unknown as HostCommand : null;
    case "delete_project":
    case "keep_project":
      if (typeof obj.projectId === "string") return obj as unknown as HostCommand;
      return null;
    case "move_thread":
      if (typeof obj.threadId === "string" && typeof obj.projectId === "string" && obj.projectId.length <= 256) return obj as unknown as HostCommand;
      return null;
    case "keep_thread":
      if (typeof obj.threadId === "string") return obj as unknown as HostCommand;
      return null;
    case "rename_project":
      if (typeof obj.projectId === "string" && typeof obj.name === "string") {
        return obj as unknown as HostCommand;
      }
      return null;
    case "rename_thread":
      if (typeof obj.threadId === "string" && typeof obj.title === "string") {
        return obj as unknown as HostCommand;
      }
      return null;
    case "delete_turn":
      if (typeof obj.threadId === "string" && typeof obj.runId === "string") {
        return obj as unknown as HostCommand;
      }
      return null;
    case "rewind_preview":
      return typeof obj.threadId === "string" && obj.threadId.length <= 256 &&
        typeof obj.runId === "string" && obj.runId.length <= 256 &&
        (obj.scope === "onward" || obj.scope === "turn")
        ? obj as unknown as HostCommand : null;
    case "rewind":
      return typeof obj.threadId === "string" && obj.threadId.length <= 256 &&
        typeof obj.runId === "string" && obj.runId.length <= 256 &&
        (obj.scope === "onward" || obj.scope === "turn") &&
        typeof obj.token === "string" && obj.token.length <= 128 &&
        typeof obj.studio === "boolean" && typeof obj.removeChat === "boolean" &&
        (obj.studio || obj.removeChat)
        ? obj as unknown as HostCommand : null;
    case "archive_thread":
      if (typeof obj.threadId === "string" && typeof obj.archived === "boolean") {
        return obj as unknown as HostCommand;
      }
      return null;
    case "select_instance":
      if (
        typeof obj.path === "string" &&
        (obj.dataModelId === undefined || typeof obj.dataModelId === "string") &&
        (obj.debugId === undefined || typeof obj.debugId === "string") &&
        (obj.projectId === undefined || typeof obj.projectId === "string")
      ) return obj as unknown as HostCommand;
      return null;
    case "stop_playtest":
      return obj.sessionId === undefined || typeof obj.sessionId === "string"
        ? obj as unknown as HostCommand
        : null;
    case "set_model":
      if (
        typeof obj.model === "string" &&
        (obj.threadId === undefined || typeof obj.threadId === "string") &&
        (obj.startWithHistory === undefined || typeof obj.startWithHistory === "boolean")
      ) {
        return obj as unknown as HostCommand;
      }
      return null;
    case "set_reasoning_effort":
      if (
        obj.reasoningEffort === "none" ||
        obj.reasoningEffort === "minimal" ||
        obj.reasoningEffort === "low" ||
        obj.reasoningEffort === "medium" ||
        obj.reasoningEffort === "high" ||
        obj.reasoningEffort === "xhigh" ||
        obj.reasoningEffort === "max" ||
        obj.reasoningEffort === "ultra"
      ) {
        return obj as unknown as HostCommand;
      }
      return null;
    case "resync_studio":
    case "check_provider":
      return obj as unknown as HostCommand;
    case "get_diagnostics":
      return obj.logTailBytes === undefined ||
        (Number.isInteger(obj.logTailBytes) && (obj.logTailBytes as number) > 0 && (obj.logTailBytes as number) <= 512 * 1024)
        ? obj as unknown as HostCommand : null;
    case "revert_change": {
      const change = obj.change as Record<string, unknown> | undefined;
      if (!change || typeof change.path !== "string" || change.path.length > 4_096) return null;
      if (change.kind === "script" && typeof change.previousSource === "string" && typeof change.afterSource === "string") return obj as unknown as HostCommand;
      if (change.kind === "created_script" && typeof change.afterSource === "string") return obj as unknown as HostCommand;
      if (change.kind === "created_instance") return obj as unknown as HostCommand;
      return null;
    }
    case "set_project_rules":
      return typeof obj.rules === "string" && obj.rules.length <= 8_000 ? obj as unknown as HostCommand : null;
    case "get_models":
    case "get_integrations":
    case "get_skills":
    case "open_skills_folder":
    case "open_uploads_folder":
    case "open_logs_folder":
    case "get_upload_files":
    case "studio_mcp_status":
    case "get_commands":
    case "open_commands_folder":
      return obj as unknown as HostCommand;
    case "compact_thread":
      return typeof obj.threadId === "string" &&
        (obj.instructions === undefined || (typeof obj.instructions === "string" && obj.instructions.length <= MAX_COMPACT_INSTRUCTIONS_CHARS))
        ? obj as unknown as HostCommand : null;
    case "goal": {
      if (typeof obj.threadId !== "string") return null;
      if (obj.access !== undefined && !ACCESS_MODES.includes(obj.access as AccessMode)) return null;
      if (obj.plan !== undefined && typeof obj.plan !== "boolean") return null;
      if (obj.action === "set" || obj.action === "edit") {
        return typeof obj.objective === "string" && obj.objective.trim().length > 0 && obj.objective.length <= MAX_GOAL_CHARS
          ? obj as unknown as HostCommand : null;
      }
      return obj.action === "pause" || obj.action === "resume" || obj.action === "clear" ? obj as unknown as HostCommand : null;
    }
    case "cli_provider_status":
    case "cli_provider_login":
    case "cli_provider_cancel_login":
    case "cli_provider_logout":
    case "cli_provider_update":
      return obj.provider === "claude-code" || obj.provider === "antigravity" ? obj as unknown as HostCommand : null;
    case "get_usage":
      return obj.refresh === undefined || typeof obj.refresh === "boolean" ? obj as unknown as HostCommand : null;
    case "resolve_approval":
      return typeof obj.threadId === "string" && typeof obj.approvalId === "string" && obj.approvalId.length <= 64 &&
        (obj.decision === "approve" || obj.decision === "approve_run" || obj.decision === "deny")
        ? obj as unknown as HostCommand : null;
    case "answer_question": {
      if (typeof obj.threadId !== "string" || typeof obj.questionId !== "string" || !obj.questionId || obj.questionId.length > 200) return null;
      if (obj.skip !== undefined && typeof obj.skip !== "boolean") return null;
      if (obj.answers === undefined) return obj.skip === true ? obj as unknown as HostCommand : null;
      // The shape only; whether the answers fit the question is checked where the question is held.
      const valid = Array.isArray(obj.answers) && obj.answers.length >= 1 && obj.answers.length <= 4 && obj.answers.every((answer) => {
        if (!answer || typeof answer !== "object" || Array.isArray(answer)) return false;
        const { picked, text } = answer as { picked?: unknown; text?: unknown };
        return (picked === undefined || (Array.isArray(picked) && picked.length <= 4 && picked.every((choice) => Number.isInteger(choice) && choice >= 0 && choice < 4))) &&
          (text === undefined || (typeof text === "string" && text.length <= 4_000));
      });
      return valid ? obj as unknown as HostCommand : null;
    }
    case "get_media":
      return typeof obj.threadId === "string" && typeof obj.mediaId === "string" && /^[a-f0-9]{24}$/.test(obj.mediaId)
        ? obj as unknown as HostCommand : null;
    case "stage_attachment": {
      const dimension = (field: unknown) => field === undefined || (Number.isInteger(field) && (field as number) > 0 && (field as number) <= 16_384);
      const image = (ATTACHMENT_IMAGE_TYPES as readonly unknown[]).includes(obj.mediaType);
      return typeof obj.name === "string" && obj.name.trim().length > 0 && obj.name.length <= 255 &&
        typeof obj.mediaType === "string" && (image || obj.mediaType === "text/plain") &&
        typeof obj.data === "string" && obj.data.length > 0 &&
        obj.data.length <= (image ? Math.ceil(MAX_ATTACHMENT_IMAGE_BYTES * 4 / 3) + 4 : MAX_ATTACHMENT_TEXT_BYTES) &&
        dimension(obj.width) && dimension(obj.height)
        ? obj as unknown as HostCommand : null;
    }
    case "plan":
      return validPlanCommand(obj) ? obj as unknown as HostCommand : null;
    case "set_integration":
      return typeof obj.name === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(obj.name) &&
        !!obj.settings && typeof obj.settings === "object" && !Array.isArray(obj.settings) &&
        JSON.stringify(obj.settings).length <= 64_000
        ? obj as unknown as HostCommand : null;
    default:
      return null;
  }
}
