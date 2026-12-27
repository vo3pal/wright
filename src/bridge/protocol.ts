/**
 * Shared wire protocol between the Node orchestrator (StudioBridge) and the
 * Roblox Studio plugin (or the Node mock that stands in for it during tests).
 *
 * Transport: a single WebSocket connection. The orchestrator runs the server;
 * the plugin connects as a client (CreateWebStreamClient, Studio-only).
 *
 * Message flow:
 *   plugin  -> server : { type: "hello", ... }          (once, on connect)
 *   server  -> plugin : { type: "command", id, ... }    (one per tool call)
 *   plugin  -> server : { type: "result", id, ... }     (one per command)
 *   either        ↔   : { type: "ping" } / { type: "pong" } (optional keepalive)
 *
 * Every command carries a unique `id`; the matching result echoes it so the
 * bridge can resolve the correct pending promise.
 */

export const PROTOCOL_VERSION = 8;
export const PROTOCOL_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/** Runtime command list used by protocol/plugin parity tests. */
export const COMMAND_NAMES = [
  "get_tree", "get_children", "get_properties", "get_properties_tree",
  "grep", "read_script", "list_scripts", "write_script", "create_script", "patch_script",
  "create_instance", "set_property", "reparent_instance", "delete_instance",
  "transform_instance",
  "create_ui_tree", "batch_ops", "scan_scripts", "scan_script",
  "get_studio_mode", "start_playtest_session", "stop_playtest_session",
  "get_playtest_output", "select_instance", "search_instances", "resolve_references",
  "run_luau", "insert_asset", "get_selection", "get_project_map", "resolve_decal_image",
  "capture_screenshot", "capture_begin", "capture_read", "capture_chunk", "capture_release",
  "runtime_eval", "send_input", "ui_snapshot", "ui_click", "ui_layout_check",
  "performance",
  "install_module", "list_modules", "revert_changes",
] as const;

export type CommandName = (typeof COMMAND_NAMES)[number];

export interface RevertTarget { token?: string; path: string; className?: string }
export type RevertRecord =
  | { kind: "create"; target: RevertTarget; count?: number; source?: string }
  | { kind: "property"; target: RevertTarget; property: string; before: unknown; after: unknown }
  | { kind: "move"; target: RevertTarget; fromParent: RevertTarget; fromName: string; fromPath: string; toParent: RevertTarget; toName: string }
  | { kind: "pivot"; target: RevertTarget; before: number[]; after: number[] }
  | { kind: "delete"; target: RevertTarget; parent: RevertTarget; name: string }
  | { kind: "source"; target: RevertTarget };
export type RevertStatus = "ok" | "done" | "changed" | "gone" | "covered" | "held";
export interface RevertRow { status: RevertStatus; path?: string; reason?: string }
export interface RevertChangesData { rows: RevertRow[]; applied: number; unmodified?: boolean; rolledBack?: boolean }

/** Plugin-local diagnostics. No profiler binaries, heap contents or script
 * source travel over the wire. Empty Luau dictionaries may arrive as []. */
export type ProfileTarget = "edit" | "client" | "server";
export type ProfileKind = "stats" | "scene" | "memory" | "heap" | "microprofiler" | "inventory" | "recording";

export interface ProfileRow { name: string; value: number; detail?: string; ambiguous?: boolean }
export interface ProfileSection {
  unit: string;
  total?: number;
  matched: number;
  truncated?: boolean;
  rows: ProfileRow[];
}

export interface ProfileItem {
  id: string;
  parent: string;
  path: string;
  class: string;
  /** Hash of the actual name, independent of sibling ordinals. */
  name: string;
  fields: Record<string, string>;
}

export interface ProfileReading {
  atMs: number;
  stats: Record<string, number>;
  memory: Record<string, number>;
  memoryTracking?: boolean;
}
export interface ProfileMark { label: string; atMs: number; frame: number }
/** Milliseconds. -1 is an unavailable timing, not zero work. */
export type ProfileFrame = [at: number, interval: number, heartbeat: number, physics: number, cpu?: number, gpu?: number];

export interface ProfileReport {
  target: ProfileTarget;
  kind: ProfileKind;
  capturedAt: number;
  notes: string[];
  sections: Record<string, ProfileSection>;
  readings?: ProfileReading[];
  inventory?: { root: string; items: ProfileItem[]; truncated?: boolean };
  frames?: ProfileFrame[];
  marks?: ProfileMark[];
  elapsedMs?: number;
  budgetMs?: number;
  scripts?: boolean;
  microprofiler?: boolean;
  scriptWindow?: { startMs: number; endMs: number; frequencyHz: number };
  microWindow?: {
    complete: number; paused: number; skipped: number; medianMs: number;
    worstFrame: number; worstMs: number; scopeFrame: number; mainFrame?: number;
  };
  reason?: string;
}

export interface ProfileStatus {
  id: string;
  target: ProfileTarget;
  state: "recording" | "finishing" | "ready" | "cancelled";
  frames?: number;
  elapsedMs?: number;
  scripts?: boolean;
  microprofiler?: boolean;
  microFrozen?: boolean;
  reason?: string;
  notes?: string[];
}

/** server -> plugin: execute a single command. */
export interface CommandMessage {
  type: "command";
  id: string;
  operationId: string;
  protocolVersion: number;
  command: CommandName | string;
  params: Record<string, unknown>;
  target: CommandTarget;
}

export interface CommandTarget {
  projectId: string;
  placeId: number;
  universeId: number;
  dataModelId: string;
  connectionEpoch: string;
  studioMode: string;
}

/** server -> plugin: cooperative cancellation for an in-flight command. */
export interface CancelMessage {
  type: "cancel";
  id: string;
  operationId: string;
  reason?: string;
}

/** server -> plugin: ask for the outcome of an operation after reconnect. */
export interface ReconcileOperationMessage {
  type: "reconcile_operation";
  id: string;
  operationId: string;
}

/** plugin -> server: the structured outcome of a command. */
export interface ResultMessage {
  type: "result";
  id: string;
  operationId: string;
  connectionEpoch: string;
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  cancelled?: boolean;
  undo?: UndoOutcome;
}

export interface ProgressMessage {
  type: "progress";
  id: string;
  operationId: string;
  connectionEpoch: string;
  completed: number;
  total?: number;
  message?: string;
}

export interface CancelAckMessage {
  type: "cancel_ack";
  id: string;
  operationId: string;
  connectionEpoch: string;
  accepted: boolean;
}

export interface UndoOutcome {
  boundary: "none" | "single" | "batch";
  outcome: "none" | "committed" | "cancelled" | "indeterminate";
  /** Identifier returned by ChangeHistoryService:TryBeginRecording. */
  recordingId?: string;
  /** The change joined the run's previous undo step instead of starting a new one (plugin 2.11.0). */
  appended?: boolean;
}

/** plugin -> server: cached/running/unknown state for a reconnected operation. */
export interface OperationStatusMessage {
  type: "operation_status";
  id: string;
  operationId: string;
  connectionEpoch: string;
  state: "running" | "completed" | "unknown";
  success?: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  cancelled?: boolean;
  undo?: UndoOutcome;
}

/** plugin -> server: sent once when the plugin connects. */
export interface HelloMessage {
  type: "hello";
  protocolVersion: number;
  pluginVersion: string;
  pluginInstanceId: string;
  dataModelId: string;
  connectionEpoch: string;
  projectId: string;
  projectIdentitySource: "place" | "place_attribute" | "fallback";
  /**
   * The identity this place had before it was published (plugin 2.12.0): the
   * `unpublished:<guid>` the place still carries, so its chats can follow it.
   */
  formerProjectId?: string;
  placeId: number;
  universeId: number;
  studioVersion?: string;
  placeName: string;
  /** Real place title resolved inside Studio via AssetService/MarketplaceService (protocol 8). */
  resolvedPlaceName?: string;
  /** Published place version (`0` when unpublished or mid-initial-publish, protocol 8). */
  placeVersion?: number;
  /** Place owner user/group ID (`0` when unpublished or mid-initial-publish, protocol 8). */
  creatorId?: number;
  studioMode: string;
  playtestActive: boolean;
  playtestSessionId?: string;
  /** Which of Studio's DataModels this plugin copy runs in (plugin 2.14.0). */
  dataModelRole?: "edit" | "server" | "client";
  /** The edit window's own record of the test it launched (plugin 2.14.0). */
  playtest?: LauncherState;
  pairingToken?: string;
}

/**
 * What the edit window knows about a playtest (plugin 2.14.0). It launched the
 * test with StudioTestService:Execute*ModeAsync, which returns only when the
 * test ends, so `state: "ended"` is certain. `studioTestRunning` is true while
 * any test runs, including one started with Studio's own Play button.
 */
export interface LauncherState {
  sessionId?: string;
  mode?: string;
  state?: "running" | "ended";
  startedAt?: number;
  endedAt?: number;
  /** "wright": ended through Wright's EndTest; "studio": anything else (Stop button, the game). */
  endedBy?: "wright" | "studio";
  error?: string;
  studioTestRunning?: boolean;
}

/** plugin -> server: the edit window's launcher state changed (plugin 2.14.0). */
export interface PlaytestStateMessage {
  type: "playtest_state";
  connectionEpoch: string;
  playtest: LauncherState;
}

/**
 * plugin -> server: in-place metadata/identity update over an open Edit Mode
 * WebSocket (protocol 8). Sent when Studio finishes populating PlaceId/GameId,
 * when the user publishes the place, or when AssetService resolves the real
 * place name — without tearing down or reconnecting the socket.
 */
export interface PlaceUpdateMessage {
  type: "place_update";
  connectionEpoch: string;
  projectId: string;
  projectIdentitySource: "place" | "place_attribute" | "fallback";
  formerProjectId?: string;
  placeId: number;
  universeId: number;
  placeName: string;
  resolvedPlaceName?: string;
  placeVersion?: number;
  creatorId?: number;
}

/**
 * plugin -> server: explicit clean-close notification (protocol 8). Sent on
 * plugin.Unloading (closing a place or Team Create reload) or manual
 * disconnect so the bridge frees the single-Studio slot immediately.
 */
export interface ByeMessage {
  type: "bye";
  connectionEpoch: string;
  reason?: string;
}

/** server -> plugin: acknowledges an accepted hello (or refreshes the widget's place label). */
export interface WelcomeMessage {
  type: "welcome";
  placeLabel?: string;
  mode?: string;
  role?: "peer";
}

/** A former identity is only ever the one an unpublished place carried. */
export function isFormerProjectId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && value.startsWith("unpublished:") && value.length > "unpublished:".length;
}

/** Optional keepalive in either direction. */
export interface PingMessage {
  type: "ping";
}
export interface PongMessage {
  type: "pong";
}

/**
 * server -> plugin: tells a freshly-connected plugin instance that another
 * DataModel currently owns the bridge slot, so it should stand down and retry
 * slowly instead of immediately reconnecting. This prevents the edit/play/run
 * DataModels from storming the single connection during a playtest.
 */
export interface StandbyMessage {
  type: "standby";
  reason?: string;
  /** Suggested seconds to wait before attempting to reconnect. */
  retry?: number;
  code?: string;
}

/** A single captured log/output entry from a playtest session. */
export interface LogEntry {
  sessionId: string;
  sequence: number;
  timestamp: number;
  messageType: string;
  message: string;
  source?: "client" | "server" | "studio";
  /**
   * Plugin 2.14.0 groups repeats: an error or warning seen again anywhere, or
   * a print repeated back to back, is this one entry with a count. `sequence`
   * stays its id; `revision` grows with every repeat, so the newest copy of an
   * entry replaces the older one.
   */
  count?: number;
  lastTimestamp?: number;
  /** An error's stack, folded in from LogService's Stack Begin/End lines. */
  trace?: string;
  revision?: number;
}

/**
 * plugin -> server: proactive log push during an active playtest.
 * Sent periodically so the server accumulates output even if the connection
 * changes mid-session (e.g. DataModel switch during play mode).
 */
export interface LogPushMessage {
  type: "log_push";
  connectionEpoch: string;
  sessionId: string;
  entries: LogEntry[];
}

/** Anything the server may send to the plugin. */
export type ServerMessage =
  | WelcomeMessage
  | CommandMessage
  | CancelMessage
  | ReconcileOperationMessage
  | PingMessage
  | PongMessage
  | StandbyMessage;

/** Anything the plugin may send to the server. */
export type PluginMessage =
  | ResultMessage
  | ProgressMessage
  | CancelAckMessage
  | OperationStatusMessage
  | HelloMessage
  | PlaceUpdateMessage
  | ByeMessage
  | PingMessage
  | PongMessage
  | LogPushMessage
  | PlaytestStateMessage;

/**
 * The normalized result the bridge hands back to a tool. Mirrors the plugin's
 * CommandResult shape and maps cleanly onto the agent's ToolResult.
 */
export interface CommandResult {
  success: boolean;
  commandId: string;
  operationId: string;
  data?: unknown;
  error?: string;
  code?: string;
  cancelled?: boolean;
  indeterminate?: boolean;
  undo?: UndoOutcome;
}

/** Default bridge endpoint. The plugin connects to ws://127.0.0.1:<port><path>. */
// A Wright-specific localhost port. Keeping this stable lets the downloaded
// Studio plugin connect automatically with zero user configuration.
export const DEFAULT_BRIDGE_PORT = 48271;
export const DEFAULT_BRIDGE_PATH = "/ws";

/** Narrowing helper for inbound plugin messages. */
export function isPluginMessage(value: unknown): value is PluginMessage {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  const t = obj.type;
  if (t === "ping" || t === "pong") return true;
  if (t === "hello") {
    return (
      obj.protocolVersion === PROTOCOL_VERSION &&
      typeof obj.pluginVersion === "string" &&
      typeof obj.pluginInstanceId === "string" &&
      typeof obj.dataModelId === "string" &&
      typeof obj.connectionEpoch === "string" &&
      typeof obj.projectId === "string" &&
      (obj.projectIdentitySource === "place" ||
        obj.projectIdentitySource === "place_attribute" ||
        obj.projectIdentitySource === "fallback") &&
      (obj.formerProjectId === undefined || isFormerProjectId(obj.formerProjectId)) &&
      typeof obj.placeId === "number" &&
      typeof obj.universeId === "number" &&
      typeof obj.placeName === "string" &&
      (obj.resolvedPlaceName === undefined || typeof obj.resolvedPlaceName === "string") &&
      (obj.placeVersion === undefined || typeof obj.placeVersion === "number") &&
      (obj.creatorId === undefined || typeof obj.creatorId === "number") &&
      typeof obj.studioMode === "string" &&
      typeof obj.playtestActive === "boolean"
    );
  }
  if (t === "place_update") {
    return (
      typeof obj.connectionEpoch === "string" &&
      typeof obj.projectId === "string" &&
      (obj.projectIdentitySource === "place" ||
        obj.projectIdentitySource === "place_attribute" ||
        obj.projectIdentitySource === "fallback") &&
      (obj.formerProjectId === undefined || isFormerProjectId(obj.formerProjectId)) &&
      typeof obj.placeId === "number" &&
      typeof obj.universeId === "number" &&
      typeof obj.placeName === "string" &&
      (obj.resolvedPlaceName === undefined || typeof obj.resolvedPlaceName === "string") &&
      (obj.placeVersion === undefined || typeof obj.placeVersion === "number") &&
      (obj.creatorId === undefined || typeof obj.creatorId === "number")
    );
  }
  if (t === "bye") {
    return (
      typeof obj.connectionEpoch === "string" &&
      (obj.reason === undefined || typeof obj.reason === "string")
    );
  }
  if (t === "result") {
    return (
      typeof obj.id === "string" &&
      typeof obj.operationId === "string" &&
      typeof obj.connectionEpoch === "string" &&
      typeof obj.success === "boolean"
    );
  }
  if (t === "progress") {
    return (
      typeof obj.id === "string" &&
      typeof obj.operationId === "string" &&
      typeof obj.connectionEpoch === "string" &&
      typeof obj.completed === "number"
    );
  }
  if (t === "cancel_ack") {
    return (
      typeof obj.id === "string" &&
      typeof obj.operationId === "string" &&
      typeof obj.connectionEpoch === "string" &&
      typeof obj.accepted === "boolean"
    );
  }
  if (t === "operation_status") {
    return (
      typeof obj.id === "string" &&
      typeof obj.operationId === "string" &&
      typeof obj.connectionEpoch === "string" &&
      (obj.state === "running" || obj.state === "completed" || obj.state === "unknown") &&
      (obj.state !== "completed" || typeof obj.success === "boolean")
    );
  }
  if (t === "playtest_state") {
    return typeof obj.connectionEpoch === "string" && typeof obj.playtest === "object" && obj.playtest !== null;
  }
  if (t === "log_push") {
    return (
      typeof obj.connectionEpoch === "string" &&
      typeof obj.sessionId === "string" &&
      Array.isArray(obj.entries) &&
      obj.entries.length <= 2_000
    );
  }
  return false;
}
