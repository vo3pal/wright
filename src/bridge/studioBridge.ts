import { randomUUID } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { EditLane, EditTrail, TouchLedger, ownerOf, touchesOf, type Overlap, type Touch } from "./studioGate.js";
import { PeerSet, type PeerDispatchOptions, type PeerReport, type PeerRole } from "./peers.js";
import { newerLog, playtestCounts } from "./playtestLogs.js";
import {
  DEFAULT_BRIDGE_PATH,
  DEFAULT_BRIDGE_PORT,
  PROTOCOL_MAX_PAYLOAD_BYTES,
  PROTOCOL_VERSION,
  isFormerProjectId,
  isPluginMessage,
  type ByeMessage,
  type CancelMessage,
  type CommandMessage,
  type CommandResult,
  type CommandTarget,
  type HelloMessage,
  type LauncherState,
  type LogEntry,
  type OperationStatusMessage,
  type PlaceUpdateMessage,
  type ReconcileOperationMessage,
  type ResultMessage,
} from "./protocol.js";

export interface OtherStudioWaiting {
  placeId: number;
  placeName: string;
  since: number;
}

export type ConnectionInfo = Pick<
  HelloMessage,
  | "projectId"
  | "placeId"
  | "universeId"
  | "placeName"
  | "resolvedPlaceName"
  | "placeVersion"
  | "creatorId"
  | "pluginVersion"
  | "pluginInstanceId"
  | "dataModelId"
  | "connectionEpoch"
  | "protocolVersion"
  | "projectIdentitySource"
  | "studioVersion"
  | "playtestSessionId"
  | "formerProjectId"
> & {
  mode: string;
  targetVerified: boolean;
  rejection?: { code: string; reason: string; transient: boolean };
  /** The place as Wright files chats under it (`placeKeyOf`). */
  projectKey: string;
  /** Set while a second Studio window is standing by for the single-Studio slot. */
  otherStudioWaiting?: OtherStudioWaiting | null;
  /** True on a disconnect emitted while Studio hands off between Edit and Play/Run DataModels. */
  playtestTransition?: boolean;
};

/** The members of the bridge that tools use. */
export type StudioTarget = Pick<
  StudioBridge,
  | "connected"
  | "pluginInfo"
  | "studioMode"
  | "targetVerified"
  | "playtestMayBeActive"
  | "playtestSessionId"
  | "editTargetReady"
  | "ensureEditTarget"
  | "dispatch"
  | "waitForPlugin"
  | "waitForPlaytestSession"
  | "stopPlaytest"
  | "playtestLauncher"
  | "hasPeer"
  | "playClientInfo"
  | "waitForPeer"
  | "dispatchPeer"
  | "getPlaytestLogs"
  | "clearPlaytestLogs"
  | "resync"
  | "takeOverlaps"
  | "editTrail"
>;

/**
 * The key Wright files a place's chats under. A published place is always
 * `place:<PlaceId>`, whatever identity the plugin worked out: a plugin that
 * looked before Studio had set PlaceId still says `unpublished:<guid>`, and
 * its hello's live PlaceId tells the truth.
 */
export function placeKeyOf(hello: Pick<HelloMessage, "projectId" | "placeId">): string {
  return hello.placeId > 0 ? `place:${hello.placeId}` : hello.projectId;
}

export type StudioCommandEvent =
  | { type: "sent"; commandId: string; operationId: string; command: string }
  | { type: "progress"; commandId: string; operationId: string; command: string; completed: number; total?: number; message?: string }
  /** Runtime output is intentionally separate from command completion so an
   * interactive client can update its playtest console while the command runs. */
  | { type: "log_push"; sessionId: string; entries: LogEntry[] }
  | { type: "cancel_requested"; commandId: string; operationId: string; command: string; reason: string }
  | { type: "cancel_ack"; commandId: string; operationId: string; command: string; accepted: boolean }
  | { type: "result"; commandId: string; operationId: string; command: string; success: boolean }
  | { type: "late_result"; commandId: string; operationId: string; command: string; success: boolean }
  | { type: "reconciling"; commandId: string; operationId: string; command: string; state: "running" | "completed" | "unknown" }
  | { type: "indeterminate"; commandId: string; operationId: string; command: string; reason: string }
  /** Studio returned to edit mode without an agent-issued stop. The bridge
   * checks the live edit DataModel once before treating the run as ended. */
  | { type: "playtest_reconciling"; sessionId?: string }
  | { type: "playtest_ended_externally"; sessionId?: string; logCount: number }
  /** A playtest Wright started is still loading; sent every few seconds until its server connects. */
  | { type: "playtest_loading"; sessionId: string; elapsedMs: number }
  /** The play server of a session connected: the playtest is running. */
  | { type: "playtest_ready"; sessionId: string }
  /** A command is paused until Studio reconnects. */
  | { type: "waiting_for_studio"; command: string; timeoutMs: number }
  /**
   * An edit is waiting for another chat: either its edit to finish, or the
   * playtest it started to end. `heldByRun` names that chat's run.
   */
  | { type: "waiting_for_turn"; operationId: string; command: string; reason: "edit" | "playtest"; heldByRun: string | null; heldByThreadId?: string }
  /** Two concurrent chats changed the same place. */
  | { type: "edit_overlap"; operationId: string; command: string; paths: string[]; otherRuns: string[]; otherThreadIds?: string[] }
  | { type: "playtest_reconciliation_unconfirmed"; sessionId?: string; reason: string }
  /** A direct UI stop received Studio's explicit inactive confirmation. */
  | {
      type: "playtest_stopped_by_user";
      sessionId?: string;
      logCount: number;
      errorCount: number;
      warningCount: number;
    };

export interface StudioBridgeOptions {
  port?: number;
  path?: string;
  commandTimeoutMs?: number;
  verbose?: boolean;
  maxPlaytestLogs?: number;
  pairingToken?: string;
  requirePairing?: boolean;
  minimumPluginVersion?: string;
  expectedProjectId?: string;
  /** How long a command waits for Studio to reconnect before failing. */
  reconnectWaitMs?: number;
  /** How long an edit waits for another chat's playtest to end before failing. */
  playtestWaitMs?: number;
  onConnectionChange?: (
    event: "connected" | "disconnected" | "rejected" | "standby",
    info: ConnectionInfo,
  ) => void;
  onCommandEvent?: (event: StudioCommandEvent) => void;
  /** Formats the clean place label echoed back to Studio's plugin status widget. */
  welcomeLabelFor?: (hello: HelloMessage) => string;
}

export interface DispatchOptions {
  signal?: AbortSignal;
  operationId?: string;
  timeoutMs?: number;
}

interface PendingCommand {
  id: string;
  operationId: string;
  resolve: (result: CommandResult) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  /** Silence allowance: each progress message from Studio restarts it. */
  timeoutMs: number;
  onTimeout: () => void;
  command: string;
  target: CommandTarget;
  signal?: AbortSignal;
  onAbort?: () => void;
  awaitingStopReconnect: boolean;
  awaitingReconnect: boolean;
  playtestSessionId?: string;
  cancelSettleTimer?: NodeJS.Timeout;
  reconcileTimer?: NodeJS.Timeout;
}

interface LateCommand {
  operationId: string;
  command: string;
  connectionEpoch: string;
  timer: NodeJS.Timeout;
}

interface PluginWaiter {
  resolve: (value: HelloMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout | null;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface PlaytestWaiter extends PluginWaiter {
  sessionId: string;
}

const MUTATING_COMMANDS = new Set([
  "transform_instance",
  "write_script",
  "create_script",
  "patch_script",
  "create_instance",
  "set_property",
  "reparent_instance",
  "delete_instance",
  "create_ui_tree",
  "batch_ops",
  "start_playtest_session",
  "stop_playtest_session",
  "run_luau",
  "insert_asset",
  "install_module",
]);

const EDIT_MUTATING_COMMANDS = new Set([
  "transform_instance",
  "write_script", "create_script", "patch_script", "create_instance",
  "set_property", "reparent_instance", "delete_instance", "create_ui_tree",
  "batch_ops", "run_luau", "insert_asset", "install_module",
]);

/** Commands that begin or change the edit DataModel. Stop remains allowed
 * during a transition so it can obtain the acknowledgement that makes the
 * target editable again. */
const VERIFIED_EDIT_TARGET_COMMANDS = new Set([
  ...EDIT_MUTATING_COMMANDS,
  "start_playtest_session",
]);

/** A hello from any plugin version, filled out enough to report on. */
function versionedHello(value: unknown): HelloMessage | null {
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;
  if (obj.type !== "hello" || typeof obj.protocolVersion !== "number") return null;
  const text = (key: string, fallback: string) => typeof obj[key] === "string" ? obj[key] as string : fallback;
  const num = (key: string) => typeof obj[key] === "number" ? obj[key] as number : 0;
  return {
    type: "hello",
    protocolVersion: obj.protocolVersion,
    pluginVersion: text("pluginVersion", "unknown"),
    pluginInstanceId: text("pluginInstanceId", "unknown"),
    dataModelId: text("dataModelId", "unknown"),
    connectionEpoch: text("connectionEpoch", ""),
    projectId: text("projectId", "unknown"),
    projectIdentitySource: obj.projectIdentitySource === "place" || obj.projectIdentitySource === "place_attribute"
      ? obj.projectIdentitySource : "fallback",
    ...(isFormerProjectId(obj.formerProjectId) ? { formerProjectId: obj.formerProjectId } : {}),
    placeId: num("placeId"),
    universeId: num("universeId"),
    placeName: text("placeName", "Studio"),
    studioMode: text("studioMode", "edit"),
    playtestActive: obj.playtestActive === true,
  };
}

function pluginVersionIsOlder(actual: string, minimum: string): boolean {
  const parse = (value: string): number[] | null => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(value);
    return match ? match.slice(1).map(Number) : null;
  };
  const found = parse(actual);
  const required = parse(minimum);
  if (!found || !required) return true;
  for (let index = 0; index < 3; index++) {
    if (found[index] !== required[index]) return found[index]! < required[index]!;
  }
  return false;
}

/** Commands whose work scales with their input get extra time per item. */
function countUiNodes(tree: unknown, depth = 0): number {
  if (!tree || typeof tree !== "object" || depth > 64) return 0;
  const node = tree as Record<string, unknown>;
  const children = node.children;
  let count = 1;
  if (Array.isArray(children)) {
    for (const child of children) count += countUiNodes(child, depth + 1);
  } else if (children && typeof children === "object") {
    for (const child of Object.values(children)) count += countUiNodes(child, depth + 1);
  }
  return count;
}

export function commandTimeoutFor(command: string, params: Record<string, unknown>, base: number): number {
  let items = 0;
  if (command === "batch_ops" && Array.isArray(params.ops)) items = params.ops.length;
  else if (command === "create_ui_tree") {
    let tree = params.tree;
    if (typeof tree === "string") { try { tree = JSON.parse(tree); } catch { tree = undefined; } }
    items = countUiNodes(tree);
  }
  // 100 ms per item on top of the base, capped at three minutes. Progress
  // messages extend this further while Studio is still working.
  return items > 0 ? Math.min(180_000, base + items * 100) : base;
}

/** Keepalive: ping every 5 s; a socket silent for 12 s is dropped. */
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_TIMEOUT_MS = 12_000;
/** How long a waiting second Studio window stays surfaced after its last standby retry. */
const OTHER_STUDIO_TTL_MS = 8_000;

function abortError(reason?: unknown): Error {
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Operation cancelled.",
  );
  error.name = "AbortError";
  return error;
}

export class StudioBridgeError extends Error {
  readonly code: string;
  readonly indeterminate: boolean;
  readonly data?: unknown;

  constructor(
    message: string,
    options: { code: string; indeterminate?: boolean; data?: unknown },
  ) {
    super(message);
    this.name = "StudioBridgeError";
    this.code = options.code;
    this.indeterminate = options.indeterminate ?? false;
    this.data = options.data;
  }
}

/**
 * How long a playtest may take to load before its server says hello. Measured
 * 2.3-3.7 s on a large place (Plane Tower Defense, 2026-12-14); the margin is
 * for slow machines and first loads.
 */
export const PLAYTEST_LOAD_TIMEOUT_MS = 120_000;

function playtestBlocked(bridge: StudioBridge): boolean {
  const mode = bridge.studioMode;
  return mode === "play" || mode === "run" || mode === "transitioning" || bridge.playtestMayBeActive;
}

export class StudioBridge {
  private readonly port: number;
  private readonly path: string;
  private readonly commandTimeoutMs: number;
  private readonly verbose: boolean;
  private readonly maxPlaytestLogs: number;
  private readonly pairingToken?: string;
  private readonly requirePairing: boolean;
  private readonly minimumPluginVersion?: string;
  private readonly reconnectWaitMs: number;
  private readonly playtestWaitMs: number;
  /** Edits from different chats take turns here; reads never wait. */
  private readonly editLane = new EditLane();
  private readonly touchLedger = new TouchLedger();
  readonly editTrail = new EditTrail();
  /** Per run: changes Studio committed, and how many Ctrl+Z steps they make. */
  private readonly undoByRun = new Map<string, { changes: number; steps: number }>();
  /** Which run started each playtest session. */
  private readonly playtestStartedBy = new Map<string, string>();
  /** Overlaps found for a tool call, waiting to be added to its result. */
  private readonly overlapNotes = new Map<string, Overlap[]>();
  private readonly onConnectionChange?: StudioBridgeOptions["onConnectionChange"];
  private readonly onCommandEvent?: StudioBridgeOptions["onCommandEvent"];
  private readonly welcomeLabelFor?: StudioBridgeOptions["welcomeLabelFor"];

  private wss: WebSocketServer | null = null;
  private socket: WebSocket | null = null;
  private hello: HelloMessage | null = null;
  private otherStudioWaiting: OtherStudioWaiting | null = null;
  private otherStudioTimer: NodeJS.Timeout | null = null;
  private _studioMode = "disconnected";
  private currentPlaytestActive = false;
  private playtestPossiblyActive = false;
  private activePlaytestSessionId: string | null = null;
  private activePlaytestStartedAt: number | null = null;
  private expectedProjectId: string | null;
  private closing = false;
  /**
   * The key each plugin identity was last filed under by its edit window. A
   * playtest's DataModels carry the edit window's identity but not always its
   * PlaceId (a play client reads 0), so they take the edit window's key.
   */
  private readonly placeKeys = new Map<string, string>();

  /** Playtest output by `sessionId:source:sequence`; a repeat replaces its entry (plugin 2.14.0). */
  private playtestLogs = new Map<string, LogEntry>();
  /** The edit window's record of the test it launched (plugin 2.14.0). */
  private launcher: LauncherState | null = null;
  /** Sessions the edit window has reported ended. */
  private readonly endedSessions = new Set<string>();
  /** Sessions Wright is stopping, so their end is not reported as Studio's. */
  private readonly stoppingSessions = new Set<string>();
  private readonly pending = new Map<string, PendingCommand>();
  private readonly late = new Map<string, LateCommand>();
  private readonly pluginWaiters: PluginWaiter[] = [];
  private readonly playtestWaiters: PlaytestWaiter[] = [];
  private lastStandbyReason: string | null = null;
  private externalPlaytestReconcileEpoch: string | null = null;
  private externalPlaytestReconcileTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  /** Recent bridge events for diagnostics. */
  private readonly eventLog: { at: number; event: string; detail?: string }[] = [];
  /** The edit DataModel, kept beside a playtest for work only it can do. */
  private readonly peers = new PeerSet(
    (event, detail) => this.record(event, detail),
    (role, hello, report) => this.onPeerReport(role, hello, report),
  );

  constructor(options: StudioBridgeOptions = {}) {
    this.port = options.port ?? DEFAULT_BRIDGE_PORT;
    this.path = options.path ?? DEFAULT_BRIDGE_PATH;
    this.commandTimeoutMs = options.commandTimeoutMs ?? 30_000;
    this.verbose = options.verbose ?? false;
    this.maxPlaytestLogs = options.maxPlaytestLogs ?? 5_000;
    this.pairingToken = options.pairingToken;
    this.requirePairing = options.requirePairing ?? false;
    this.minimumPluginVersion = options.minimumPluginVersion;
    this.reconnectWaitMs = options.reconnectWaitMs ?? 60_000;
    this.playtestWaitMs = options.playtestWaitMs ?? 45_000;
    this.expectedProjectId = options.expectedProjectId ?? null;
    this.onConnectionChange = options.onConnectionChange;
    this.onCommandEvent = options.onCommandEvent;
    this.welcomeLabelFor = options.welcomeLabelFor;
  }

  /** Push an updated human-readable place label to the connected Studio plugin widget. */
  notifyPlaceLabel(label: string): void {
    const trimmed = label.trim();
    if (!trimmed || !this.connected || !this.socket || !this.hello) return;
    try {
      this.socket.send(JSON.stringify({ type: "welcome", placeLabel: trimmed, mode: this._studioMode }));
    } catch { /* close handler runs */ }
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}${this.path}`;
  }

  /** The connected place as Wright files chats under it, or null while none is. */
  get placeKey(): string | null {
    return this.connected && this.hello ? this.keyOf(this.hello) : null;
  }

  private keyOf(hello: HelloMessage): string {
    if (!hello.playtestActive && hello.studioMode === "edit") return placeKeyOf(hello);
    return this.placeKeys.get(hello.projectId) ?? placeKeyOf(hello);
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  get pluginInfo(): HelloMessage | null {
    return this.hello ? { ...this.hello } : null;
  }

  get studioMode(): string {
    return this._studioMode;
  }

  get activeProjectId(): string | null {
    return this.hello?.projectId ?? this.expectedProjectId;
  }

  /** The last 50 bridge events, oldest first. */
  get recentEvents(): { at: number; event: string; detail?: string }[] {
    return this.eventLog.map((entry) => ({ ...entry }));
  }

  get diagnostics(): Record<string, unknown> {
    return {
      connected: this.connected,
      mode: this._studioMode,
      targetVerified: this.targetVerified,
      playtestPossiblyActive: this.playtestPossiblyActive,
      projectIdentitySource: this.hello?.projectIdentitySource ?? null,
      projectId: this.hello?.projectId ?? null,
      expectedProjectId: this.expectedProjectId,
      pluginVersion: this.hello?.pluginVersion ?? null,
      placeName: this.hello?.placeName ?? null,
      pendingCommands: this.pending.size,
      peers: this.peers.describe(),
      lastMessageAgoMs: this.connected && this.lastMessageAt ? Date.now() - this.lastMessageAt : null,
      port: this.port,
    };
  }

  get playtestMayBeActive(): boolean {
    return this.playtestPossiblyActive;
  }

  get playtestSessionId(): string | null {
    return this.activePlaytestSessionId ?? this.hello?.playtestSessionId ?? null;
  }

  get targetVerified(): boolean {
    return this.connected && !!this.hello && this.hello.protocolVersion === PROTOCOL_VERSION &&
      (!this.expectedProjectId || this.hello.projectId === this.expectedProjectId) &&
      this.hello.projectIdentitySource !== "fallback" &&
      this._studioMode !== "transitioning";
  }

  /** Explicitly switch the only project allowed to own the bridge slot. */
  selectProject(projectId: string | null): void {
    if (projectId === this.expectedProjectId) return;
    this.expectedProjectId = projectId;
    if (this.hello && projectId && this.hello.projectId !== projectId) {
      const previousHello = this.hello;
      const old = this.socket;
      this.socket = null;
      this.hello = null;
      this._studioMode = "disconnected";
      this.currentPlaytestActive = false;
      this.failAllPending("project_switched", "The selected Studio project changed.");
      this.peers.releaseAll("switched Studio project", false);
      this.clearOtherStudioWaiting(false);
      // Clearing the owner before closing prevents the old socket's close
      // handler from emitting a duplicate event. Emit the one real state
      // transition now so callers do not continue to show it as connected.
      this.onConnectionChange?.(
        "disconnected",
        this.connectionInfo(previousHello, "disconnected"),
      );
      try { old?.close(); } catch { /* ignored */ }
    }
  }

  /** Distinct output entries, in the order first seen; `since` keeps entries seen again after it. */
  getPlaytestLogs(since = 0, sessionId?: string): LogEntry[] {
    return [...this.playtestLogs.values()].filter(
      (entry) => (entry.lastTimestamp ?? entry.timestamp) >= since && (!sessionId || entry.sessionId === sessionId),
    );
  }

  clearPlaytestLogs(sessionId?: string): void {
    if (!sessionId) {
      this.playtestLogs.clear();
      return;
    }
    for (const [key, entry] of this.playtestLogs) if (entry.sessionId === sessionId) this.playtestLogs.delete(key);
  }

  /** The edit window's record of the test it launched, when its plugin reports one. */
  get playtestLauncher(): LauncherState | null {
    return this.launcher ? { ...this.launcher } : null;
  }

  /**
   * Keep pushed output. The play server and the play client number their
   * entries separately, so an entry is known by session, source and sequence;
   * a newer revision of it (a repeat with a higher count) replaces the old.
   * The client's own session id can differ in a test Studio started itself,
   * so its lines are filed under the session the server reported.
   */
  private ingestLogs(sessionId: string, entries: unknown[], fromClient: boolean): void {
    const accepted: LogEntry[] = [];
    const session = fromClient ? this.playtestSessionId ?? sessionId : sessionId;
    for (const value of entries) {
      if (!value || typeof value !== "object") continue;
      const entry = value as LogEntry;
      if (
        entry.sessionId !== sessionId ||
        typeof entry.sequence !== "number" ||
        typeof entry.timestamp !== "number" ||
        typeof entry.messageType !== "string" ||
        typeof entry.message !== "string"
      ) continue;
      const source = fromClient ? "client" : entry.source;
      const normalized: LogEntry = { ...entry, sessionId: session, ...(source ? { source } : {}) };
      const key = `${session}:${source ?? ""}:${entry.sequence}`;
      const known = this.playtestLogs.get(key);
      if (known && !newerLog(normalized, known)) continue;
      this.playtestLogs.set(key, normalized);
      accepted.push(normalized);
    }
    while (this.playtestLogs.size > this.maxPlaytestLogs) this.playtestLogs.delete(this.playtestLogs.keys().next().value!);
    if (accepted.length > 0) this.emitCommand({ type: "log_push", sessionId: session, entries: accepted });
  }

  private onPeerReport(role: PeerRole, _hello: HelloMessage, report: PeerReport): void {
    if (report.type === "log_push") {
      if (role === "client") this.ingestLogs(report.sessionId, report.entries, true);
      return;
    }
    if (role === "edit") this.onLauncherState(report.playtest);
  }

  /**
   * The edit window says how the test it launched stands. Its Execute*ModeAsync
   * returned, so an "ended" is certain: waiters for that session give up, and
   * an end Wright did not ask for is reported as Studio's.
   */
  private onLauncherState(state: LauncherState): void {
    this.launcher = state;
    if (state.state !== "ended" || !state.sessionId) return;
    const sessionId = state.sessionId;
    if (this.endedSessions.has(sessionId)) return;
    this.endedSessions.add(sessionId);
    while (this.endedSessions.size > 16) this.endedSessions.delete(this.endedSessions.keys().next().value!);
    this.record("playtest_ended", `${sessionId} by ${state.endedBy ?? "unknown"}${state.error ? `: ${state.error}` : ""}`);
    this.rejectPlaytestWaiters(sessionId, new Error(state.error
      ? `Studio ended the playtest before it finished loading: ${state.error}`
      : "The playtest ended before its server connected."));
    if (sessionId !== this.activePlaytestSessionId || this.stoppingSessions.has(sessionId)) return;
    if (this.hello && !this.hello.playtestActive && this.connected) {
      // The edit window is the main connection: nothing is left to wait for.
      this.finishPlaytest(sessionId, true);
    }
  }

  /** Record that the edit DataModel proved a playtest is no longer running. */
  private markLauncherEnded(sessionId?: string, endedBy?: string): void {
    const resolvedId = sessionId || this.activePlaytestSessionId || this.launcher?.sessionId;
    if (resolvedId && !this.endedSessions.has(resolvedId)) {
      this.endedSessions.add(resolvedId);
      while (this.endedSessions.size > 16) this.endedSessions.delete(this.endedSessions.keys().next().value!);
    }
    if (this.launcher && (!resolvedId || !this.launcher.sessionId || this.launcher.sessionId === resolvedId)) {
      const normalizedEndedBy = endedBy === "wright" || endedBy === "studio" ? endedBy : undefined;
      this.launcher = {
        ...this.launcher,
        state: "ended",
        studioTestRunning: false,
        ...(normalizedEndedBy && !this.launcher.endedBy ? { endedBy: normalizedEndedBy } : {}),
      };
    }
  }

  /**
   * A playtest is over. Clear its state and, unless Wright stopped it, tell
   * the chat Studio ended it.
   */
  private finishPlaytest(sessionId: string | undefined, external: boolean, knownActive = false): void {
    const wasActive = knownActive || this.playtestPossiblyActive || this.currentPlaytestActive || this._studioMode === "transitioning";
    if (this.hello && !this.hello.playtestActive) {
      this._studioMode = "edit";
      this.markLauncherEnded(sessionId);
    }
    this.currentPlaytestActive = false;
    this.playtestPossiblyActive = false;
    if (!sessionId || this.activePlaytestSessionId === sessionId) {
      this.activePlaytestSessionId = null;
      this.activePlaytestStartedAt = null;
    }
    if (external && wasActive && !(sessionId && this.stoppingSessions.has(sessionId))) {
      this.emitCommand({
        type: "playtest_ended_externally",
        sessionId,
        logCount: this.getPlaytestLogs(0, sessionId).length,
      });
    }
    if (this.hello && this.connected) this.onConnectionChange?.("connected", this.connectionInfo(this.hello, this._studioMode));
  }

  /** True when the edit window launched `sessionId` (or any test) and it has not ended. */
  private launcherRunning(sessionId?: string): boolean {
    const launcher = this.launcher;
    if (!launcher) return false;
    if (launcher.state === "running" && (!sessionId || launcher.sessionId === sessionId)) return true;
    return launcher.studioTestRunning === true && !(sessionId && this.endedSessions.has(sessionId));
  }

  private async waitUntil(done: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!done()) {
      if (signal?.aborted) throw abortError(signal.reason);
      if (Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => { setTimeout(resolve, 100).unref?.(); });
    }
    return true;
  }

  /** How Studio confirmed `sessionId` ended, or null while it has not. */
  private playtestEndProof(sessionId: string | undefined): string | null {
    if (sessionId && this.endedSessions.has(sessionId)) return "edit_window";
    const hello = this.connected ? this.hello : null;
    if (!hello || hello.playtestActive || hello.studioMode !== "edit" || this.currentPlaytestActive) return null;
    const launcher = this.launcher ?? hello.playtest;
    if (!launcher) return "edit_reconnect";
    const ended = !!sessionId && launcher.sessionId === sessionId && launcher.state === "ended";
    return launcher.studioTestRunning !== true || ended ? "edit_reconnect" : null;
  }

  /**
   * End the playtest and wait until Studio confirms it ended.
   *
   * Only the play server may call EndTest, so a test still loading is waited
   * for until its server connects. Plugin 2.14.0's server replies first and
   * ends the test a moment later (EndTest destroys it); the end is confirmed by
   * the edit window, whose Execute*ModeAsync then returns. Older plugins reply
   * after the end, and their reply is returned as it is.
   */
  async stopPlaytest(
    sessionId?: string,
    options: { operationId?: string; signal?: AbortSignal; timeoutMs?: number; loadTimeoutMs?: number } = {},
  ): Promise<CommandResult> {
    const id = sessionId ?? this.playtestSessionId ?? undefined;
    if (!this.currentPlaytestActive && this.launcherRunning(id)) {
      this.record("stop_waits_for_server", id);
      await this.waitUntil(() => this.currentPlaytestActive || !this.launcherRunning(id), options.loadTimeoutMs ?? PLAYTEST_LOAD_TIMEOUT_MS, options.signal);
    }
    if (id && this.playtestSessionId && this.playtestSessionId !== id) {
      throw new StudioBridgeError("The playtest changed before it could be stopped.", { code: "target_mismatch" });
    }
    if (id) this.stoppingSessions.add(id);
    try {
      const result = await this.dispatch("stop_playtest_session", { sessionId: id }, {
        operationId: options.operationId, signal: options.signal, timeoutMs: options.timeoutMs,
      });
      const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
      if (!result.success || data.stopping !== true) return result;
      const stopped = typeof data.sessionId === "string" ? data.sessionId : id;
      let proof: string | null = null;
      await this.waitUntil(() => (proof = this.playtestEndProof(stopped)) !== null, options.timeoutMs ?? 20_000, options.signal);
      if (!proof) {
        return {
          ...result,
          success: false,
          code: "stop_unconfirmed",
          error: "The play server was told to end the playtest, but Studio has not confirmed it ended. If Studio still shows the playtest, press Stop there (Shift+F5).",
          data: { ...data, active: true },
        };
      }
      this.finishPlaytest(stopped, false);
      const { stopping: _stopping, ...rest } = data;
      return { ...result, data: { ...rest, active: false, confirmedBy: proof } };
    } finally {
      if (id) setTimeout(() => this.stoppingSessions.delete(id), 5_000).unref?.();
    }
  }

  start(): Promise<void> {
    if (this.wss) return Promise.resolve();
    this.closing = false;
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: "127.0.0.1",
        port: this.port,
        path: this.path,
        maxPayload: PROTOCOL_MAX_PAYLOAD_BYTES,
      });
      this.wss = wss;
      let started = false;
      wss.on("listening", () => {
        started = true;
        this.log(`listening on ${this.url}`);
        this.startHeartbeat();
        resolve();
      });
      wss.on("error", (err) => {
        if (!started) {
          this.wss = null;
          const code = (err as NodeJS.ErrnoException).code;
          reject(code === "EADDRINUSE"
            ? new StudioBridgeError(
              `Another Wright is already running (port ${this.port} is in use). Close the other Wright window or any leftover wright-host process, then reopen Wright.`,
              { code: "port_in_use" },
            )
            : err);
          return;
        }
        else this.failAllPending("bridge_error", `Bridge server error: ${String(err)}`);
      });
      wss.on("connection", (socket) => this.onConnection(socket));
    });
  }

  waitForPlugin(timeoutMs = 0, signal?: AbortSignal): Promise<HelloMessage> {
    if (this.connected && this.hello) return Promise.resolve(this.hello);
    return this.createWaiter(this.pluginWaiters, timeoutMs, signal, "Studio plugin");
  }

  waitForPlaytestSession(
    sessionId: string,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<HelloMessage> {
    if (
      this.connected &&
      this.hello?.playtestActive &&
      this.hello.playtestSessionId === sessionId
    ) {
      return Promise.resolve(this.hello);
    }
    const started = Date.now();
    const loading = setInterval(() => {
      this.emitCommand({ type: "playtest_loading", sessionId, elapsedMs: Date.now() - started });
    }, 2_000);
    loading.unref?.();
    return this.createWaiter(
      this.playtestWaiters,
      timeoutMs,
      signal,
      `playtest session ${sessionId}`,
      sessionId,
    ).finally(() => clearInterval(loading));
  }

  private rejectPlaytestWaiters(sessionId: string, error: Error): void {
    for (const waiter of [...this.playtestWaiters]) {
      if (waiter.sessionId !== sessionId) continue;
      this.playtestWaiters.splice(this.playtestWaiters.indexOf(waiter), 1);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(error);
    }
  }

  /**
   * Send a command to Studio. Reads go straight through. Edits from different
   * chats take turns, wait out a playtest another chat started, and are
   * checked for overlap with what other running chats changed.
   */
  async dispatch(
    command: string,
    params: Record<string, unknown> = {},
    options: DispatchOptions = {},
  ): Promise<CommandResult> {
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    const owner = ownerOf(options.operationId);
    if (owner) this.touchLedger.begin(owner);
    if (command === "performance") {
      const hello = this.hello;
      if (!this.targetVerified || !hello || (params.target === "edit" ? !this.editTargetReady :
          (params.target !== "client" && params.target !== "server") || !this.currentPlaytestActive ||
          !hello.playtestActive || !hello.playtestSessionId || params.sessionId !== hello.playtestSessionId ||
          this.endedSessions.has(hello.playtestSessionId))) {
        throw new StudioBridgeError("No matching verified Studio DataModel for profiling.", { code: "target_mismatch" });
      }
      if (this.foreignPlaytestOwner(owner)) {
        throw new StudioBridgeError("Another chat owns this playtest. Profile your own test instead.", { code: "playtest_owned_elsewhere" });
      }
      if (params.target === "client") {
        return this.peers.dispatch("client", command, { ...params, projectId: hello.projectId }, options);
      }
    }
    if (!VERIFIED_EDIT_TARGET_COMMANDS.has(command)) {
      if (command === "stop_playtest_session" && owner) this.refuseForeignPlaytestStop(command, params, owner);
      return this.noteUndo(owner, await this.dispatchNow(command, params, options));
    }

    const laneToken = options.operationId ?? randomUUID();
    if (owner) await this.waitOutForeignPlaytest(command, laneToken, owner, options.signal);
    let notice: NodeJS.Timeout | undefined;
    const release = await this.editLane.acquire(laneToken, options.signal, (heldBy) => {
      // Most waits are a few milliseconds; only say so when one is noticeable.
      notice = setTimeout(() => {
        this.emitCommand({ type: "waiting_for_turn", operationId: laneToken, command, reason: "edit", heldByRun: ownerOf(heldBy) });
      }, 800);
      notice.unref?.();
    }).finally(() => clearTimeout(notice));
    const startingSession = command === "start_playtest_session" && owner && typeof params.sessionId === "string"
      ? params.sessionId : null;
    try {
      // A playtest may have started while this edit waited for the lane.
      if (owner) await this.waitOutForeignPlaytest(command, laneToken, owner, options.signal);
      if (startingSession && owner) {
        this.playtestStartedBy.set(startingSession, owner);
        while (this.playtestStartedBy.size > 8) this.playtestStartedBy.delete(this.playtestStartedBy.keys().next().value!);
      }
      const project = this.activeProjectId;
      const result = await this.dispatchNow(command, params, options);
      if (startingSession && !result.success) this.playtestStartedBy.delete(startingSession);
      this.noteUndo(owner, result);
      if (project && result.success && result.undo?.outcome !== "cancelled" && EDIT_MUTATING_COMMANDS.has(command)) {
        this.editTrail.record(project, result.operationId, command, result.data);
      }
      if (owner && result.success && EDIT_MUTATING_COMMANDS.has(command)) {
        this.noteOverlaps(owner, laneToken, command, touchesOf(command, params, result.data));
      }
      return result;
    } catch (error) {
      if (startingSession) this.playtestStartedBy.delete(startingSession);
      throw error;
    } finally {
      release();
    }
  }

  /** The client can reconnect independently of the primary (server) socket. */
  get playClientInfo() {
    return this.peers.identity("client");
  }

  /** True while this DataModel is connected beside a running playtest. */
  hasPeer(role: PeerRole): boolean {
    return this.peers.has(role);
  }

  /** Wait for a secondary DataModel to connect beside a playtest. */
  waitForPeer(role: PeerRole, timeoutMs = 8_000, signal?: AbortSignal): Promise<void> {
    return this.peers.wait(role, timeoutMs, signal);
  }

  /** Send one of the few commands a secondary connection accepts. */
  dispatchPeer(role: PeerRole, command: string, params: Record<string, unknown> = {}, options: PeerDispatchOptions = {}): Promise<CommandResult> {
    if (role === "client" && command === "performance") {
      return this.dispatch(command, { ...params, target: role }, options);
    }
    return this.peers.dispatch(role, command, params, options);
  }

  /**
   * A run finished: stop comparing later edits against it once nothing
   * overlaps, and give up any playtest it started. A run the user stopped can
   * leave its playtest open; the chat's next run, or any other, may stop it.
   */
  endRun(runId: string): void {
    this.touchLedger.end(runId);
    this.undoByRun.delete(runId);
    for (const [sessionId, owner] of this.playtestStartedBy) if (owner === runId) this.playtestStartedBy.delete(sessionId);
  }

  private noteUndo(owner: string | null, result: CommandResult): CommandResult {
    if (owner && result.undo?.outcome === "committed") {
      const tally = this.undoByRun.get(owner) ?? { changes: 0, steps: 0 };
      this.undoByRun.set(owner, { changes: tally.changes + 1, steps: tally.steps + (result.undo.appended ? 0 : 1) });
    }
    return result;
  }

  /** How many changes a run has made in Studio, and how many Ctrl+Z steps take them back. Null before its first change. */
  undoOf(runId: string): { changes: number; steps: number } | null {
    return this.undoByRun.get(runId) ?? null;
  }

  /**
   * Overlaps found while a tool call ran, keyed by its `session:run:toolCall`
   * operation prefix. Returned once, so the note is added to one result.
   */
  takeOverlaps(operationPrefix: string): Overlap[] {
    const found = this.overlapNotes.get(operationPrefix);
    if (found) this.overlapNotes.delete(operationPrefix);
    return found ?? [];
  }

  private noteOverlaps(owner: string, operationId: string, command: string, touches: Touch[]): void {
    const overlaps = this.touchLedger.record(owner, touches);
    if (overlaps.length === 0) return;
    const prefix = operationId.split(":").slice(0, 3).join(":");
    this.overlapNotes.set(prefix, [...(this.overlapNotes.get(prefix) ?? []), ...overlaps]);
    while (this.overlapNotes.size > 200) this.overlapNotes.delete(this.overlapNotes.keys().next().value!);
    this.record("edit_overlap", `${command} ${overlaps.map((overlap) => overlap.path).join(", ")}`);
    this.emitCommand({
      type: "edit_overlap",
      operationId,
      command,
      paths: [...new Set(overlaps.map((overlap) => overlap.path))],
      otherRuns: [...new Set(overlaps.map((overlap) => overlap.otherOwner))],
    });
  }

  /** The run whose playtest is live, when it is not `owner`'s own. */
  private foreignPlaytestOwner(owner: string | null): string | null {
    if (!playtestBlocked(this)) return null;
    const sessionId = this.playtestSessionId;
    const startedBy = sessionId ? this.playtestStartedBy.get(sessionId) : undefined;
    return startedBy && startedBy !== owner ? startedBy : null;
  }

  /**
   * Another chat's playtest pauses edits. Wait for it rather than telling this
   * chat to stop a playtest it did not start; give up with a clear reason.
   */
  private async waitOutForeignPlaytest(command: string, operationId: string, owner: string, signal?: AbortSignal): Promise<void> {
    const startedBy = this.foreignPlaytestOwner(owner);
    if (!startedBy) return;
    this.emitCommand({ type: "waiting_for_turn", operationId, command, reason: "playtest", heldByRun: startedBy });
    const deadline = Date.now() + this.playtestWaitMs;
    while (this.foreignPlaytestOwner(owner)) {
      if (signal?.aborted) throw abortError(signal.reason);
      if (Date.now() >= deadline) {
        throw new StudioBridgeError(
          `Command "${command}" was not sent: another chat is running a playtest, so edits are paused. It is not this chat's playtest, so do not stop it. Carry on with reading and planning, then try the edit again.`,
          { code: "playtest_active", data: { mode: this._studioMode, foreignPlaytest: true } },
        );
      }
      await new Promise<void>((resolve) => { setTimeout(resolve, 150).unref?.(); });
    }
  }

  private refuseForeignPlaytestStop(command: string, params: Record<string, unknown>, owner: string): void {
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : this.playtestSessionId;
    const startedBy = sessionId ? this.playtestStartedBy.get(sessionId) : undefined;
    if (!startedBy || startedBy === owner) return;
    throw new StudioBridgeError(
      `Command "${command}" was not sent: this playtest was started by another chat, so this chat cannot stop it. Wait for it to end, or carry on with work that does not need the playtest.`,
      { code: "playtest_owned_elsewhere", data: { sessionId } },
    );
  }

  private async dispatchNow(
    command: string,
    params: Record<string, unknown>,
    options: DispatchOptions,
  ): Promise<CommandResult> {
    if (options.signal?.aborted) throw abortError(options.signal.reason);
    if (!this.connected || !this.socket || !this.hello) {
      // Studio went away (closed, crashed, or mid-playtest switch). Pause the
      // command for up to a minute and resume it when the plugin reconnects
      // instead of failing the run.
      this.emitCommand({ type: "waiting_for_studio", command, timeoutMs: this.reconnectWaitMs });
      await this.waitForPlugin(this.reconnectWaitMs, options.signal).catch((err) => {
        if ((err as { name?: string }).name === "AbortError") throw err;
        throw new StudioBridgeError(
          `Command "${command}" failed: Studio has been disconnected for ${Math.round(this.reconnectWaitMs / 1000)} seconds. Open the place in Studio and make sure the Wright plugin is on, then press Continue.`,
          { code: "not_connected" },
        );
      });
    }

    const hello = this.hello;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !hello) {
      throw new StudioBridgeError(
        `Command "${command}" failed: Studio disconnected before dispatch.`,
        { code: "disconnected" },
      );
    }

    const editBlocked = () => VERIFIED_EDIT_TARGET_COMMANDS.has(command) && (
      !this.targetVerified ||
      this._studioMode !== "edit" ||
      this.playtestPossiblyActive
    );
    // Before refusing an edit over a possibly stale playtest state, ask the
    // edit DataModel once and believe it.
    if (editBlocked() && hello.studioMode === "edit" && !hello.playtestActive &&
        (this._studioMode === "transitioning" || this.playtestPossiblyActive)) {
      await this.resync(options.signal);
    }
    if (editBlocked()) {
      const playtest = this._studioMode === "play" || this._studioMode === "run" ||
        this._studioMode === "transitioning" || this.playtestPossiblyActive;
      throw new StudioBridgeError(
        playtest
          ? `Command "${command}" was not sent: a Studio playtest is running, so edits are paused. Stop the playtest (stop_playtest) and the edit will work.`
          : hello.projectIdentitySource === "fallback"
            ? `Command "${command}" was not sent: Studio could not give this place a stable identity. Save or publish the place, then reconnect.`
            : `Command "${command}" was not sent: the connected Studio place is not the one this chat belongs to.`,
        {
          code: playtestBlocked(this) ? "playtest_active" : "target_not_verified",
          data: {
            mode: this._studioMode,
            playtestPossiblyActive: this.playtestPossiblyActive,
            targetVerified: this.targetVerified,
            projectId: hello.projectId,
            expectedProjectId: this.expectedProjectId,
            projectIdentitySource: hello.projectIdentitySource,
          },
        },
      );
    }

    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN || this.hello !== hello) {
      throw new StudioBridgeError(
        `Command "${command}" failed: Studio disconnected before dispatch.`,
        { code: "disconnected" },
      );
    }
    const id = randomUUID();
    const operationId = options.operationId ?? id;
    const target = this.targetFromHello(hello, command);
    const message: CommandMessage = {
      type: "command",
      id,
      operationId,
      protocolVersion: PROTOCOL_VERSION,
      command,
      params,
      target,
    };

    return new Promise<CommandResult>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? commandTimeoutFor(command, params, this.commandTimeoutMs);
      const onTimeout = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.requestCancel(entry, "Command timed out.");
        this.moveToLate(entry);
        const indeterminate = MUTATING_COMMANDS.has(command);
        if (indeterminate) {
          this.emitCommand({
            type: "indeterminate",
            commandId: id,
            operationId,
            command,
            reason: "timeout",
          });
        }
        reject(new StudioBridgeError(
          `Command "${command}" timed out after ${timeoutMs}ms${indeterminate ? "; Studio may already have applied it" : ""}.`,
          { code: "timeout", indeterminate, data: { commandId: id, operationId } },
        ));
      };
      const timer = setTimeout(onTimeout, timeoutMs);

      const entry: PendingCommand = {
        id,
        operationId,
        resolve,
        reject,
        timer,
        timeoutMs,
        onTimeout,
        command,
        target,
        signal: options.signal,
        awaitingStopReconnect: false,
        awaitingReconnect: false,
        playtestSessionId:
          (command === "start_playtest_session" || command === "stop_playtest_session") &&
          typeof params.sessionId === "string"
            ? params.sessionId
            : undefined,
      };
      if (options.signal) {
        entry.onAbort = () => {
          if (!this.pending.has(id)) return;
          this.requestCancel(entry, String(options.signal?.reason ?? "Cancelled."));
          if (!MUTATING_COMMANDS.has(command)) {
            this.moveToLate(entry);
            reject(abortError(options.signal?.reason));
            return;
          }
          clearTimeout(entry.timer);
          entry.cancelSettleTimer = setTimeout(() => {
            if (!this.pending.has(id)) return;
            this.moveToLate(entry);
            this.emitCommand({
              type: "indeterminate",
              commandId: id,
              operationId,
              command,
              reason: "cancel_unconfirmed",
            });
            reject(new StudioBridgeError(
              `Cancellation of "${command}" was not confirmed by Studio; the final mutation state is indeterminate.`,
              {
                code: "cancel_unconfirmed",
                indeterminate: true,
                data: { commandId: id, operationId },
              },
            ));
          }, 10_000);
        };
        options.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      this.pending.set(id, entry);

      try {
        socket.send(JSON.stringify(message));
        this.emitCommand({ type: "sent", commandId: id, operationId, command });
        this.log(`-> ${command} (${id}; op=${operationId})`);
      } catch (err) {
        this.cleanupPending(entry);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      const socket = this.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      if (this.lastMessageAt && Date.now() - this.lastMessageAt > HEARTBEAT_TIMEOUT_MS) {
        this.record("heartbeat_timeout", `${Math.round((Date.now() - this.lastMessageAt) / 1000)} s silent`);
        try { socket.terminate(); } catch { /* ignored */ }
        return;
      }
      try { socket.send(JSON.stringify({ type: "ping" })); } catch { /* close handler runs */ }
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref?.();
  }

  /**
   * Ask Studio for its real playtest state and believe the answer. Clears the
   * read-only "transitioning" state left behind when a playtest is stopped with
   * Studio's own button. Safe to call at any time.
   */
  async resync(signal?: AbortSignal): Promise<{ mode: string; targetVerified: boolean }> {
    if (!this.connected || !this.hello) {
      return { mode: this._studioMode, targetVerified: false };
    }
    const hello = this.hello;
    this.record("resync");
    try {
      const result = await this.dispatch("get_playtest_output", { limit: 1 }, {
        timeoutMs: 5_000, signal, operationId: `resync:${randomUUID()}`,
      });
      const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
      if (result.success && data.active === false && hello.studioMode === "edit" && this.hello === hello) {
        this.believeEditMode(
          typeof data.sessionId === "string" ? data.sessionId : undefined,
          typeof data.endedBy === "string" ? data.endedBy : undefined,
        );
      }
    } catch (error) {
      this.record("resync_failed", error instanceof Error ? error.message : String(error));
    }
    return { mode: this._studioMode, targetVerified: this.targetVerified };
  }

  /** Connected to a verified edit DataModel with no playtest in doubt. */
  get editTargetReady(): boolean {
    return this.targetVerified && this._studioMode === "edit" && !this.playtestPossiblyActive;
  }

  /**
   * Get to an editable target without making the agent poll. Clears a stale
   * `transitioning`/play state by asking the edit DataModel once, and after a
   * confirmed stop waits briefly for the edit DataModel to take the bridge
   * back. Returns at once when a playtest is really running or the target is
   * wrong for a reason waiting cannot fix.
   */
  async ensureEditTarget(timeoutMs = 10_000, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let resynced = false;
    while (!this.editTargetReady) {
      if (signal?.aborted) throw abortError(signal.reason);
      const hello = this.connected ? this.hello : null;
      if (hello && !hello.playtestActive && hello.studioMode === "edit") {
        // The edit DataModel owns the bridge. If a playtest is only suspected,
        // its answer settles it; otherwise nothing will change by waiting.
        const doubtful = this._studioMode !== "edit" || this.playtestPossiblyActive;
        if (!doubtful || resynced) return this.editTargetReady;
        resynced = true;
        await this.resync(signal);
        continue;
      }
      // A runtime DataModel that has not confirmed a stop is a live playtest.
      if (hello && this.currentPlaytestActive) return false;
      // Disconnected, or a runtime owner that already confirmed its stop:
      // Studio is handing the bridge back to the edit DataModel.
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(200, remaining));
        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
    }
    return true;
  }

  /** The connected edit DataModel reported no running playtest. */
  private believeEditMode(sessionId?: string, endedBy?: string): void {
    this.markLauncherEnded(sessionId, endedBy);
    if (this._studioMode === "transitioning") {
      this.confirmExternalPlaytestStop(sessionId, endedBy);
      return;
    }
    if (this._studioMode !== "edit" || this.playtestPossiblyActive) {
      this._studioMode = "edit";
      this.currentPlaytestActive = false;
      this.playtestPossiblyActive = false;
      this.activePlaytestSessionId = null;
      this.activePlaytestStartedAt = null;
      if (this.hello) this.onConnectionChange?.("connected", this.connectionInfo(this.hello, "edit"));
    }
  }

  private record(event: string, detail?: string): void {
    this.eventLog.push({ at: Date.now(), event, ...(detail ? { detail } : {}) });
    if (this.eventLog.length > 50) this.eventLog.splice(0, this.eventLog.length - 50);
    if (process.env.WRIGHT_BRIDGE_LOG === "1") {
      process.stderr.write(`[bridge] ${event}${detail ? `: ${detail}` : ""}\n`);
    }
  }

  async close(): Promise<void> {
    this.closing = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.externalPlaytestReconcileTimer) {
      clearTimeout(this.externalPlaytestReconcileTimer);
      this.externalPlaytestReconcileTimer = null;
    }
    this.clearOtherStudioWaiting(false);
    this._studioMode = "disconnected";
    this.currentPlaytestActive = false;
    this.failAllPending("bridge_closed", "Bridge closed.");
    this.rejectWaiters(new Error("Bridge closed."));
    this.peers.releaseAll("Wright is closing", false);
    const socket = this.socket;
    this.socket = null;
    this.hello = null;
    try { socket?.close(); } catch { /* ignored */ }
    const wss = this.wss;
    this.wss = null;
    if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
    for (const item of this.late.values()) clearTimeout(item.timer);
    this.late.clear();
  }

  private createWaiter<T extends PluginWaiter>(
    collection: T[],
    timeoutMs: number,
    signal: AbortSignal | undefined,
    label: string,
    sessionId?: string,
  ): Promise<HelloMessage> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortError(signal.reason));
        return;
      }
      const waiter = {
        resolve,
        reject,
        timer: null,
        signal,
        ...(sessionId ? { sessionId } : {}),
      } as T;
      collection.push(waiter);
      const remove = () => {
        const index = collection.indexOf(waiter);
        if (index >= 0) collection.splice(index, 1);
      };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          waiter.timer = null;
          remove();
          reject(new Error(`No ${label} connected within ${timeoutMs}ms.`));
        }, timeoutMs);
      }
      if (signal) {
        waiter.onAbort = () => {
          if (waiter.timer) clearTimeout(waiter.timer);
          remove();
          reject(abortError(signal.reason));
        };
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
    });
  }

  private onConnection(socket: WebSocket): void {
    const onFirst = (raw: Buffer | ArrayBuffer | Buffer[]): void => {
      socket.off("message", onFirst);
      let parsed: unknown;
      try { parsed = JSON.parse(raw.toString()); }
      catch {
        this.rejectConnection(socket, "invalid JSON handshake");
        return;
      }
      this.acceptHandshake(socket, parsed);
    };
    socket.on("message", onFirst);
    socket.once("close", () => socket.off("message", onFirst));
    socket.once("error", () => socket.off("message", onFirst));
  }

  /** The first message of a new Studio connection: its versions are checked, then its hello. */
  private acceptHandshake(socket: WebSocket, parsed: unknown): void {
    const versioned = versionedHello(parsed);
    if (versioned && versioned.protocolVersion !== PROTOCOL_VERSION) {
      const pluginOlder = versioned.protocolVersion < PROTOCOL_VERSION;
      this.rejectConnection(
        socket,
        pluginOlder
          ? `Studio plugin v${versioned.pluginVersion} speaks protocol ${versioned.protocolVersion}; this Wright needs protocol ${PROTOCOL_VERSION}. Install the Wright plugin from the app.`
          : `Studio plugin v${versioned.pluginVersion} is newer than this Wright app. Update Wright.`,
        versioned,
        pluginOlder ? "plugin_update_required" : "host_update_required",
      );
      return;
    }
    if (!isPluginMessage(parsed) || parsed.type !== "hello") {
      this.rejectConnection(socket, "incompatible or missing hello");
      return;
    }
    this.onHello(socket, parsed);
  }

  /**
   * The place this bridge serves was published: from now on it is the
   * identity `to`. Commands in flight keep going under the new name.
   */
  renameProject(from: string, to: string): void {
    if (from === to) return;
    if (this.expectedProjectId === from) this.expectedProjectId = to;
    if (this.hello?.projectId === from) this.hello = { ...this.hello, projectId: to };
    const cachedKey = this.placeKeys.get(from);
    if (cachedKey) {
      this.placeKeys.delete(from);
      this.placeKeys.set(to, to.startsWith("place:") ? to : cachedKey);
    }
    for (const entry of this.pending.values()) {
      if (entry.target.projectId === from) entry.target = { ...entry.target, projectId: to };
    }
    this.record("renamed", `${from} -> ${to}`);
  }

  /**
   * True when `hello` is this bridge's place under the identity publishing gave
   * it: it names the place's earlier unpublished identity.
   *
   * Note: Studio's Publish-to-Roblox flow often reloads the DataModel into a
   * fresh cloud/Team Create session with a brand-new `pluginInstanceId`, so
   * unpublished -> published handoff must allow a new `pluginInstanceId` when
   * `live` is still unpublished (`placeId === 0`).
   */
  private followPublish(hello: HelloMessage): boolean {
    const former = hello.formerProjectId;
    if (!former || former === hello.projectId) return false;
    const live = this.connected && this.hello?.projectId === former ? this.hello : null;
    if (live && live.placeId > 0 && live.pluginInstanceId !== hello.pluginInstanceId) return false;
    if (!live && this.expectedProjectId !== former) return false;
    this.renameProject(former, hello.projectId);
    return true;
  }

  private clearOtherStudioWaiting(emit: boolean): void {
    if (this.otherStudioTimer) {
      clearTimeout(this.otherStudioTimer);
      this.otherStudioTimer = null;
    }
    if (!this.otherStudioWaiting) return;
    this.otherStudioWaiting = null;
    if (emit && this.connected && this.hello) {
      this.onConnectionChange?.("connected", this.connectionInfo(this.hello, this._studioMode));
    }
  }

  private noteOtherStudioWaiting(hello: HelloMessage): void {
    const name = (hello.resolvedPlaceName?.trim() || hello.placeName || "").trim();
    const prev = this.otherStudioWaiting;
    const changed = !prev || prev.placeId !== hello.placeId || prev.placeName !== name;
    this.otherStudioWaiting = { placeId: hello.placeId, placeName: name, since: prev?.since ?? Date.now() };
    if (this.otherStudioTimer) clearTimeout(this.otherStudioTimer);
    this.otherStudioTimer = setTimeout(() => this.clearOtherStudioWaiting(true), OTHER_STUDIO_TTL_MS);
    this.otherStudioTimer.unref?.();
    if (changed && this.connected && this.hello) {
      this.onConnectionChange?.("connected", this.connectionInfo(this.hello, this._studioMode));
    }
  }

  private onHello(socket: WebSocket, hello: HelloMessage): void {
    const incomingMode = hello.studioMode;
    const isPlaytestMode = hello.playtestActive;
    const haveLiveConnection = this.connected;

    if (
      this.requirePairing &&
      (!this.pairingToken || hello.pairingToken !== this.pairingToken)
    ) {
      this.rejectConnection(socket, "pairing token rejected", hello);
      return;
    }
    if (this.minimumPluginVersion && pluginVersionIsOlder(hello.pluginVersion, this.minimumPluginVersion)) {
      this.rejectConnection(socket,
        `Studio plugin v${hello.pluginVersion} is outdated. Install Wright Studio plugin v${this.minimumPluginVersion} or newer.`,
        hello,
        "plugin_update_required");
      return;
    }
    // The same window, its place just published, takes its own connection back.
    const published = this.followPublish(hello);
    if (this.expectedProjectId && hello.projectId !== this.expectedProjectId) {
      this.rejectConnection(socket, `project mismatch (expected ${this.expectedProjectId})`, hello);
      return;
    }
    // No lock is taken here: the host pins the place only while a run uses it
    // (selectProject), so once a window closes with nothing running, whichever
    // place connects next is accepted. While one is connected, others stand by.

    // A stale client from the previous test must not evict a live recorder.
    // Tests started with Studio's own Play button have no shared launch ID.
    if (hello.dataModelRole === "client") {
      const current = this.playtestSessionId;
      const launched = current && (this.playtestStartedBy.has(current) ||
        (this.launcher?.sessionId === current && this.launcher.state === "running"));
      if (launched && hello.playtestSessionId !== current) {
        this.rejectConnection(socket, "the client belongs to another playtest", hello, "standby_data_model", true);
      } else if (haveLiveConnection && this.hello && this.hello.projectId === hello.projectId) {
        this.peers.adopt("client", socket, hello);
      } else if (haveLiveConnection && this.hello && this.currentPlaytestActive && !launched && hello.placeId === 0) {
        // Under single-Studio, a manual Studio Play client always reads PlaceId 0
        // and has no Wright launch args; bind it cleanly to the active playtest's place.
        this.peers.adopt("client", socket, { ...hello, projectId: this.hello.projectId });
      } else {
        this.rejectConnection(socket, "the play client waits for its place to connect", hello, "standby_data_model", true);
      }
      return;
    }

    if (haveLiveConnection && this.hello) {
      if (this.hello.projectId !== hello.projectId) {
        this.noteOtherStudioWaiting(hello);
        this.rejectConnection(socket, "another Studio window is already connected", hello, "project_mismatch");
        return;
      }
      if (published) {
        // Its earlier socket is on its way out; this one replaces it below.
      } else if (this.currentPlaytestActive) {
        const serverUpgrade =
          isPlaytestMode && incomingMode === "run" && this._studioMode === "play";
        if (!serverUpgrade && !isPlaytestMode && incomingMode === "edit") {
          // The edit DataModel of the place being playtested. It stays
          // connected as a helper instead of standing by, because only it can
          // read a screenshot the running game took.
          this.peers.adopt("edit", socket, hello);
          return;
        }
        if (!serverUpgrade) {
          this.rejectConnection(
            socket,
            `another ${this._studioMode} session owns the bridge`,
            hello,
            "standby_data_model",
            true,
          );
          return;
        }
      } else {
        const ownerIsRuntime = this.hello.playtestActive;
        // A runtime DataModel for this exact project proves a playtest is
        // running, whether Wright launched it or the user pressed Play in
        // Studio. It takes the bridge so the agent sees play/run mode and can
        // stop it, instead of editing a hidden edit DataModel and guessing.
        const runtimeTakeover = isPlaytestMode && !ownerIsRuntime;
        // The runtime owner already confirmed its playtest stopped: the edit
        // DataModel is the only valid target again.
        const editReturn = !isPlaytestMode && incomingMode === "edit" && ownerIsRuntime;
        if (runtimeTakeover && !this.playtestPossiblyActive) {
          this.record("playtest_detected", `${incomingMode} DataModel started outside Wright`);
        }
        if (!runtimeTakeover && !editReturn) {
          this.rejectConnection(
            socket,
            "the verified edit connection is still active",
            hello,
            "standby_data_model",
            true,
          );
          return;
        }
      }
    }

    const previousSocket = this.socket;
    const previousEpoch = this.hello?.connectionEpoch;
    const stillRunning = !isPlaytestMode && hello.playtest?.studioTestRunning === true &&
      !(hello.playtest.state === "ended" && hello.playtest.sessionId === this.activePlaytestSessionId);
    const hasAwaitingStop = !stillRunning && [...this.pending.values()].some((entry) =>
      entry.command === "stop_playtest_session" &&
      entry.awaitingStopReconnect &&
      entry.target.projectId === hello.projectId
    );
    // Plugin 2.14.0's edit window knows whether a test is still running, so
    // its hello settles what older plugins needed a probe for.
    const launcher = !isPlaytestMode ? hello.playtest : undefined;
    const launcherSaysEnded = !!launcher && (
      launcher.studioTestRunning !== true ||
      (launcher.state === "ended" && !!launcher.sessionId && launcher.sessionId === this.activePlaytestSessionId)
    );
    const endedSession = this.activePlaytestSessionId ?? undefined;
    const endedByEditHello = !isPlaytestMode && incomingMode === "edit" &&
      this.playtestPossiblyActive && !hasAwaitingStop && launcherSaysEnded;
    const uncertainEditReconnect =
      !isPlaytestMode && incomingMode === "edit" &&
      this.playtestPossiblyActive && !hasAwaitingStop && !launcherSaysEnded;
    if (!isPlaytestMode && incomingMode === "edit") this.placeKeys.set(hello.projectId, placeKeyOf(hello));
    if (launcher) this.launcher = launcher;
    this.socket = socket;
    this.hello = hello;
    this._studioMode = uncertainEditReconnect
      ? "transitioning"
      : isPlaytestMode ? incomingMode : "edit";
    this.currentPlaytestActive = isPlaytestMode;
    if (isPlaytestMode) {
      this.playtestPossiblyActive = true;
      this.activePlaytestSessionId = hello.playtestSessionId ?? this.activePlaytestSessionId;
      this.activePlaytestStartedAt ??= Date.now();
    } else if (!uncertainEditReconnect && !hasAwaitingStop) {
      this.playtestPossiblyActive = false;
    }
    this.lastStandbyReason = null;
    if (isPlaytestMode) this.confirmStartedCommands(hello);

    if (previousSocket && previousSocket !== socket) {
      this.markPendingForReconnect(previousEpoch);
      try { previousSocket.close(); } catch { /* ignored */ }
    }
    // An edit DataModel as the primary means no playtest needs a helper.
    if (!isPlaytestMode) this.peers.releaseAll("the edit window took the connection back", false);

    if (this.otherStudioWaiting && (this.otherStudioWaiting.placeId === hello.placeId && hello.placeId > 0 || !previousSocket)) {
      this.clearOtherStudioWaiting(false);
    }
    this.log(
      `hello plugin=${hello.pluginVersion} project=${hello.projectId} mode=${this._studioMode} epoch=${hello.connectionEpoch}`,
    );
    const info = this.connectionInfo(hello, this._studioMode);
    this.onConnectionChange?.("connected", info);
    this.resolvePluginWaiters(hello);
    this.resolvePlaytestWaiters(hello);

    socket.on("message", (raw) => this.onMessage(socket, raw.toString()));
    socket.on("close", () => this.onSocketClosed(socket, hello));
    socket.on("error", (err) => this.log(`socket error: ${String(err)}`));
    this.lastMessageAt = Date.now();
    this.record("connected", `${hello.resolvedPlaceName || hello.placeName} (${this._studioMode}, plugin ${hello.pluginVersion})`);
    // Acknowledge the hello so the plugin only shows Connected once the host
    // has accepted it.
    const placeLabel = this.welcomeLabelFor?.(hello) || hello.resolvedPlaceName || hello.placeName;
    try {
      socket.send(JSON.stringify({ type: "welcome", placeLabel, mode: this._studioMode }));
    } catch { /* close handler runs */ }
    if (!isPlaytestMode && incomingMode === "edit" && hasAwaitingStop) {
      this.confirmStoppedCommands(hello);
    }
    this.reconcilePending(hello);
    if (isPlaytestMode && hello.playtestSessionId) this.emitCommand({ type: "playtest_ready", sessionId: hello.playtestSessionId });
    if (launcher?.state === "ended") this.onLauncherState(launcher);
    if (endedByEditHello) {
      this.activePlaytestSessionId = endedSession ?? null;
      this.finishPlaytest(endedSession, true, true);
    }
    if (uncertainEditReconnect) this.scheduleExternalPlaytestReconciliation(hello);
  }

  private onSocketClosed(socket: WebSocket, hello: HelloMessage): void {
    if (this.socket !== socket) return;
    const latestHello = this.hello ?? hello;
    const hadEditPeer = this.peers.has("edit");
    const playtestTransition = latestHello.playtestActive
      || this.playtestPossiblyActive
      || this._studioMode === "transitioning"
      || hadEditPeer;
    this.socket = null;
    this.hello = null;
    this.currentPlaytestActive = false;
    this._studioMode = "disconnected";
    this.clearOtherStudioWaiting(false);
    this.markPendingForReconnect(latestHello.connectionEpoch);
    // The playtest's connection is gone, so let the edit DataModel reconnect
    // as the primary through the normal path.
    this.peers.releaseAll("the playtest connection closed");
    this.log("plugin disconnected");
    this.record("disconnected", latestHello.resolvedPlaceName || latestHello.placeName);
    this.onConnectionChange?.(
      "disconnected",
      this.connectionInfo(latestHello, "disconnected", undefined, playtestTransition),
    );
  }

  private onPlaceUpdate(parsed: PlaceUpdateMessage): void {
    if (!this.hello || parsed.connectionEpoch !== this.hello.connectionEpoch || this.hello.playtestActive) return;
    const prevProjectId = this.hello.projectId;
    if (parsed.projectId !== prevProjectId) {
      this.renameProject(prevProjectId, parsed.projectId);
    }
    const former = parsed.formerProjectId
      ?? (prevProjectId !== parsed.projectId && isFormerProjectId(prevProjectId) ? prevProjectId : this.hello.formerProjectId);
    const updated: HelloMessage = {
      ...this.hello,
      projectId: parsed.projectId,
      projectIdentitySource: parsed.projectIdentitySource,
      ...(former ? { formerProjectId: former } : {}),
      placeId: parsed.placeId,
      universeId: parsed.universeId,
      placeName: parsed.placeName,
      ...(parsed.resolvedPlaceName !== undefined ? { resolvedPlaceName: parsed.resolvedPlaceName } : {}),
      ...(parsed.placeVersion !== undefined ? { placeVersion: parsed.placeVersion } : {}),
      ...(parsed.creatorId !== undefined ? { creatorId: parsed.creatorId } : {}),
    };
    this.hello = updated;
    if (!updated.playtestActive && updated.studioMode === "edit") {
      this.placeKeys.set(updated.projectId, placeKeyOf(updated));
    }
    for (const entry of this.pending.values()) {
      if (entry.target.connectionEpoch === updated.connectionEpoch) {
        entry.target = {
          ...entry.target,
          projectId: updated.projectId,
          placeId: updated.placeId,
          universeId: updated.universeId,
        };
      }
    }
    this.record("place_updated", `${updated.resolvedPlaceName || updated.placeName} (placeId=${updated.placeId}, universeId=${updated.universeId})`);
    this.onConnectionChange?.("connected", this.connectionInfo(updated, this._studioMode));
  }

  private onBye(socket: WebSocket, parsed: ByeMessage): void {
    if (!this.hello || parsed.connectionEpoch !== this.hello.connectionEpoch) return;
    const hello = this.hello;
    this.record("bye", parsed.reason || "closed");
    this.onSocketClosed(socket, hello);
    try { socket.close(); } catch { /* ignored */ }
  }

  private rejectConnection(
    socket: WebSocket,
    reason: string,
    hello?: HelloMessage,
    code = "connection_rejected",
    transient = false,
  ): void {
    if (this.lastStandbyReason !== reason) {
      this.lastStandbyReason = reason;
      this.log(`rejecting plugin: ${reason}`);
      this.record(transient ? "standby" : "rejected", `${code}: ${reason}`);
    }
    if (hello) {
      const info = this.connectionInfo(hello, hello.studioMode, {
        code,
        reason,
        transient,
      });
      this.onConnectionChange?.(transient ? "standby" : "rejected", info);
    }
    const retry = code === "plugin_update_required" || code === "host_update_required" ? 10 : 2;
    try { socket.send(JSON.stringify({ type: "standby", reason, retry, code })); }
    catch { /* ignored */ }
    setTimeout(() => {
      try { socket.close(); } catch { /* ignored */ }
    }, 50);
  }

  private onMessage(socket: WebSocket, raw: string): void {
    if (socket !== this.socket || !this.hello) return;
    this.lastMessageAt = Date.now();
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch {
      this.log(`dropping non-JSON message: ${raw.slice(0, 120)}`);
      return;
    }
    if (!isPluginMessage(parsed)) {
      this.log("dropping invalid plugin message");
      return;
    }

    switch (parsed.type) {
      case "hello":
        return;
      case "place_update":
        this.onPlaceUpdate(parsed);
        return;
      case "bye":
        this.onBye(socket, parsed);
        return;
      case "ping":
        socket.send(JSON.stringify({ type: "pong" }));
        return;
      case "pong":
        return;
      case "log_push":
        if (parsed.connectionEpoch !== this.hello.connectionEpoch) return;
        this.ingestLogs(parsed.sessionId, parsed.entries, false);
        return;
      case "playtest_state":
        if (parsed.connectionEpoch !== this.hello.connectionEpoch || this.hello.playtestActive) return;
        this.onLauncherState(parsed.playtest);
        return;
      case "progress": {
        const entry = this.pending.get(parsed.id);
        if (!this.matches(entry, parsed.operationId, parsed.connectionEpoch)) return;
        // Studio is still working: restart the silence allowance.
        if (!entry.cancelSettleTimer) {
          clearTimeout(entry.timer);
          entry.timer = setTimeout(entry.onTimeout, entry.timeoutMs);
        }
        this.emitCommand({
          type: "progress",
          commandId: entry.id,
          operationId: entry.operationId,
          command: entry.command,
          completed: parsed.completed,
          total: parsed.total,
          message: parsed.message,
        });
        return;
      }
      case "cancel_ack": {
        const entry = this.pending.get(parsed.id);
        if (!this.matches(entry, parsed.operationId, parsed.connectionEpoch)) return;
        this.emitCommand({
          type: "cancel_ack",
          commandId: entry.id,
          operationId: entry.operationId,
          command: entry.command,
          accepted: parsed.accepted,
        });
        return;
      }
      case "operation_status":
        this.onOperationStatus(parsed);
        return;
      case "result":
        this.onResult(parsed);
        return;
    }
  }

  private onResult(result: ResultMessage): void {
    const entry = this.pending.get(result.id);
    if (!entry) {
      const late = this.late.get(result.id);
      if (
        late &&
        late.operationId === result.operationId &&
        late.connectionEpoch === result.connectionEpoch
      ) {
        clearTimeout(late.timer);
        this.late.delete(result.id);
        this.emitCommand({
          type: "late_result",
          commandId: result.id,
          operationId: result.operationId,
          command: late.command,
          success: result.success,
        });
      }
      return;
    }
    if (!this.matches(entry, result.operationId, result.connectionEpoch)) {
      this.log(`dropping mismatched result for ${result.id}`);
      return;
    }
    this.completePending(entry, result);
  }

  private completePending(
    entry: PendingCommand,
    result: Pick<ResultMessage, "success" | "data" | "error" | "code" | "cancelled" | "undo">,
  ): void {
    this.cleanupPending(entry);
    if (result.success) this.updateStudioModeFromResult(entry.command, result.data);
    this.emitCommand({
      type: "result",
      commandId: entry.id,
      operationId: entry.operationId,
      command: entry.command,
      success: result.success,
    });
    entry.resolve({
      success: result.success,
      commandId: entry.id,
      operationId: entry.operationId,
      data: result.data,
      error: result.error,
      code: result.code,
      cancelled: result.cancelled,
      undo: result.undo,
    });
  }

  private onOperationStatus(status: OperationStatusMessage): void {
    const entry = this.pending.get(status.id);
    if (!entry || entry.operationId !== status.operationId || !entry.awaitingReconnect) return;
    if (!this.hello || status.connectionEpoch !== this.hello.connectionEpoch) return;
    this.emitCommand({
      type: "reconciling",
      commandId: entry.id,
      operationId: entry.operationId,
      command: entry.command,
      state: status.state,
    });
    if (status.state === "running") {
      if (entry.reconcileTimer) clearTimeout(entry.reconcileTimer);
      entry.reconcileTimer = setTimeout(() => this.sendReconcile(entry), 250);
      return;
    }
    if (status.state === "completed") {
      this.completePending(entry, {
        success: status.success === true,
        data: status.data,
        error: status.error,
        code: status.code,
        cancelled: status.cancelled,
        undo: status.undo,
      });
      return;
    }
    this.rejectPending(
      entry,
      "operation_unknown",
      MUTATING_COMMANDS.has(entry.command)
        ? `Studio reconnected but could not prove the outcome of "${entry.command}"; the final mutation state is indeterminate.`
        : `Studio reconnected but no longer knows the in-flight "${entry.command}" operation.`,
    );
  }

  private reconcilePending(hello: HelloMessage): void {
    for (const entry of this.pending.values()) {
      if (!entry.awaitingReconnect) continue;
      if (entry.target.projectId !== hello.projectId) {
        this.rejectPending(
          entry,
          "project_changed",
          `Studio reconnected to a different project while "${entry.command}" was unresolved.`,
        );
        continue;
      }
      this.sendReconcile(entry);
    }
  }

  private sendReconcile(entry: PendingCommand): void {
    if (!this.pending.has(entry.id) || !entry.awaitingReconnect) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.hello) return;
    const message: ReconcileOperationMessage = {
      type: "reconcile_operation",
      id: entry.id,
      operationId: entry.operationId,
    };
    try {
      this.socket.send(JSON.stringify(message));
    } catch {
      // The normal close/reconnect path will retry without dispatching the command again.
    }
  }

  private markPendingForReconnect(epoch: string | undefined): void {
    if (!epoch) return;
    for (const entry of this.pending.values()) {
      if (entry.target.connectionEpoch !== epoch) continue;
      if (entry.command === "performance") {
        // The plugin cancels recordings on disconnect and never replays report payloads.
        this.rejectPending(entry, "profile_expired", "Studio disconnected during profiling. Start a fresh capture.");
      } else if (entry.command === "stop_playtest_session") {
        entry.awaitingStopReconnect = true;
      } else if (entry.command !== "start_playtest_session" || !entry.playtestSessionId) {
        entry.awaitingReconnect = true;
      }
    }
  }

  private requestCancel(entry: PendingCommand, reason: string): void {
    if (
      this.socket?.readyState === WebSocket.OPEN &&
      this.hello?.connectionEpoch === entry.target.connectionEpoch
    ) {
      const message: CancelMessage = {
        type: "cancel",
        id: entry.id,
        operationId: entry.operationId,
        reason,
      };
      try { this.socket.send(JSON.stringify(message)); } catch { /* ignored */ }
    }
    this.emitCommand({
      type: "cancel_requested",
      commandId: entry.id,
      operationId: entry.operationId,
      command: entry.command,
      reason,
    });
  }

  private moveToLate(entry: PendingCommand): void {
    this.cleanupPending(entry);
    const timer = setTimeout(() => this.late.delete(entry.id), 120_000);
    this.late.set(entry.id, {
      operationId: entry.operationId,
      command: entry.command,
      connectionEpoch: entry.target.connectionEpoch,
      timer,
    });
  }

  private cleanupPending(entry: PendingCommand): void {
    this.pending.delete(entry.id);
    clearTimeout(entry.timer);
    if (entry.cancelSettleTimer) clearTimeout(entry.cancelSettleTimer);
    if (entry.reconcileTimer) clearTimeout(entry.reconcileTimer);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener("abort", entry.onAbort);
    }
  }

  private rejectPending(entry: PendingCommand, code: string, message: string): void {
    this.cleanupPending(entry);
    const indeterminate = MUTATING_COMMANDS.has(entry.command);
    if (indeterminate) {
      this.emitCommand({
        type: "indeterminate",
        commandId: entry.id,
        operationId: entry.operationId,
        command: entry.command,
        reason: code,
      });
    }
    entry.reject(new StudioBridgeError(message, {
      code,
      indeterminate,
      data: { commandId: entry.id, operationId: entry.operationId },
    }));
  }

  private failAllPending(code: string, message: string): void {
    for (const entry of [...this.pending.values()]) {
      this.rejectPending(entry, code, message);
    }
  }

  private confirmStoppedCommands(hello: HelloMessage): void {
    for (const entry of [...this.pending.values()]) {
      if (
        !entry.awaitingStopReconnect ||
        entry.command !== "stop_playtest_session" ||
        entry.target.projectId !== hello.projectId
      ) continue;
      this.cleanupPending(entry);
      this._studioMode = "edit";
      this.currentPlaytestActive = false;
      this.playtestPossiblyActive = false;
      const sessionId = entry.playtestSessionId ?? this.activePlaytestSessionId ?? undefined;
      const logs = this.getPlaytestLogs(0, sessionId);
      const counts = playtestCounts(logs);
      const duration = this.activePlaytestStartedAt
        ? Math.max(0, (Date.now() - this.activePlaytestStartedAt) / 1000)
        : 0;
      this.activePlaytestSessionId = null;
      this.activePlaytestStartedAt = null;
      entry.resolve({
        success: true,
        commandId: entry.id,
        operationId: entry.operationId,
        data: {
          active: false,
          mode: "edit",
          sessionId,
          duration,
          confirmedByEditReconnect: true,
          logCount: logs.length,
          errorCount: counts.errors,
          warningCount: counts.warnings,
          errors: [],
        },
        undo: { boundary: "none", outcome: "none" },
      });
    }
  }

  private confirmStartedCommands(hello: HelloMessage): void {
    if (!hello.playtestActive || !hello.playtestSessionId) return;
    this.activePlaytestSessionId = hello.playtestSessionId;
    this.activePlaytestStartedAt ??= Date.now();
    for (const entry of [...this.pending.values()]) {
      if (
        entry.command !== "start_playtest_session" ||
        entry.playtestSessionId !== hello.playtestSessionId ||
        entry.target.projectId !== hello.projectId
      ) continue;
      this.cleanupPending(entry);
      entry.resolve({
        success: true,
        commandId: entry.id,
        operationId: entry.operationId,
        data: {
          status: "playtest_ready",
          active: true,
          ready: true,
          mode: hello.studioMode,
          sessionId: hello.playtestSessionId,
          confirmedByRuntimeHello: true,
        },
        undo: { boundary: "none", outcome: "none" },
      });
    }
  }

  /**
   * A user can stop Studio with its own Play/Stop controls. That destroys the
   * runtime DataModel before this process receives a stop command, so an edit
   * reconnect is evidence of a transition but not, on its own, proof that the
   * old session ended. Probe exactly once with a read-only command; never
   * retry automatically or dispatch a mutation during this reconciliation.
   */
  private scheduleExternalPlaytestReconciliation(hello: HelloMessage): void {
    if (
      this.closing ||
      this.externalPlaytestReconcileEpoch === hello.connectionEpoch ||
      this.externalPlaytestReconcileTimer
    ) return;
    this.externalPlaytestReconcileEpoch = hello.connectionEpoch;
    const sessionId = this.activePlaytestSessionId ?? undefined;
    this.emitCommand({ type: "playtest_reconciling", sessionId });
    this.externalPlaytestReconcileTimer = setTimeout(() => {
      this.externalPlaytestReconcileTimer = null;
      void this.probeExternalPlaytestStop(hello.connectionEpoch, sessionId);
    }, 100);
  }

  private async probeExternalPlaytestStop(
    connectionEpoch: string,
    sessionId: string | undefined,
    attempt = 0,
  ): Promise<void> {
    if (
      this.closing ||
      !this.hello ||
      this.hello.connectionEpoch !== connectionEpoch ||
      this._studioMode !== "transitioning" ||
      !this.playtestPossiblyActive
    ) return;
    try {
      const result = await this.dispatch(
        "get_playtest_output",
        { limit: 1 },
        {
          timeoutMs: 5_000,
          operationId: `external-playtest-reconcile:${connectionEpoch}`,
        },
      );
      const data = result.data && typeof result.data === "object"
        ? result.data as Record<string, unknown>
        : {};
      if (!result.success || data.active !== false) {
        if (attempt === 0) {
          this.emitCommand({
            type: "playtest_reconciliation_unconfirmed",
            sessionId,
            reason: result.error ?? "The edit DataModel did not confirm that the playtest ended.",
          });
        }
        this.retryExternalPlaytestProbe(connectionEpoch, sessionId, attempt);
      }
    } catch (error) {
      if (attempt === 0) {
        this.emitCommand({
          type: "playtest_reconciliation_unconfirmed",
          sessionId,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      this.retryExternalPlaytestProbe(connectionEpoch, sessionId, attempt);
    }
  }

  /** Keep probing with backoff (0.5 s doubling to 15 s) until the state resolves. */
  private retryExternalPlaytestProbe(connectionEpoch: string, sessionId: string | undefined, attempt: number): void {
    if (this.closing || this.externalPlaytestReconcileTimer) return;
    const delay = Math.min(15_000, 500 * 2 ** attempt);
    this.externalPlaytestReconcileTimer = setTimeout(() => {
      this.externalPlaytestReconcileTimer = null;
      void this.probeExternalPlaytestStop(connectionEpoch, sessionId, attempt + 1);
    }, delay);
    this.externalPlaytestReconcileTimer.unref?.();
  }

  private confirmExternalPlaytestStop(reportedSessionId?: string, endedBy?: string): void {
    const hello = this.hello;
    if (!hello || this._studioMode !== "transitioning") return;
    const sessionId = reportedSessionId ?? this.activePlaytestSessionId ?? undefined;
    this.markLauncherEnded(sessionId, endedBy);
    this._studioMode = "edit";
    this.currentPlaytestActive = false;
    this.playtestPossiblyActive = false;
    this.activePlaytestSessionId = null;
    this.activePlaytestStartedAt = null;
    if (!(sessionId && this.stoppingSessions.has(sessionId))) {
      this.emitCommand({
        type: "playtest_ended_externally",
        sessionId,
        logCount: this.getPlaytestLogs(0, sessionId).length,
      });
    }
    this.onConnectionChange?.("connected", this.connectionInfo(hello, "edit"));
  }

  private resolvePluginWaiters(hello: HelloMessage): void {
    for (const waiter of this.pluginWaiters.splice(0)) this.resolveWaiter(waiter, hello);
  }

  private resolvePlaytestWaiters(hello: HelloMessage): void {
    if (!hello.playtestActive || !hello.playtestSessionId) return;
    for (const waiter of [...this.playtestWaiters]) {
      if (waiter.sessionId !== hello.playtestSessionId) continue;
      const index = this.playtestWaiters.indexOf(waiter);
      if (index >= 0) this.playtestWaiters.splice(index, 1);
      this.resolveWaiter(waiter, hello);
    }
  }

  private resolveWaiter(waiter: PluginWaiter, hello: HelloMessage): void {
    if (waiter.timer) clearTimeout(waiter.timer);
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    waiter.resolve(hello);
  }

  private rejectWaiters(error: Error): void {
    const all = [...this.pluginWaiters.splice(0), ...this.playtestWaiters.splice(0)];
    for (const waiter of all) {
      if (waiter.timer) clearTimeout(waiter.timer);
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      waiter.reject(error);
    }
  }

  private matches(
    entry: PendingCommand | undefined,
    operationId: string,
    connectionEpoch: string,
  ): entry is PendingCommand {
    return !!entry &&
      entry.operationId === operationId &&
      entry.target.connectionEpoch === connectionEpoch;
  }

  private targetFromHello(hello: HelloMessage, command?: string): CommandTarget {
    return {
      projectId: hello.projectId,
      placeId: hello.placeId,
      universeId: hello.universeId,
      dataModelId: hello.dataModelId,
      connectionEpoch: hello.connectionEpoch,
      // During an uncertain runtime-to-edit reconnect, the bridge deliberately
      // reports `transitioning` to block normal mutations. The safe lifecycle
      // reads and stop probe must still target the actual edit DataModel so
      // they can explicitly confirm that the prior session is inactive.
      studioMode:
        this._studioMode === "transitioning" &&
        (command === "stop_playtest_session" ||
          command === "get_playtest_output" ||
          command === "get_studio_mode")
          ? hello.studioMode
          : this._studioMode,
    };
  }

  private connectionInfo(
    hello: HelloMessage,
    mode: string,
    rejection?: ConnectionInfo["rejection"],
    playtestTransition = false,
  ): ConnectionInfo {
    return {
      mode,
      targetVerified:
        !rejection && hello.protocolVersion === PROTOCOL_VERSION &&
        (!this.expectedProjectId || hello.projectId === this.expectedProjectId) &&
        mode !== "transitioning" &&
        mode !== "disconnected" && hello.projectIdentitySource !== "fallback",
      rejection,
      protocolVersion: hello.protocolVersion,
      projectId: hello.projectId,
      projectIdentitySource: hello.projectIdentitySource,
      placeId: hello.placeId,
      universeId: hello.universeId,
      placeName: hello.placeName,
      ...(hello.resolvedPlaceName ? { resolvedPlaceName: hello.resolvedPlaceName } : {}),
      ...(hello.placeVersion !== undefined ? { placeVersion: hello.placeVersion } : {}),
      ...(hello.creatorId !== undefined ? { creatorId: hello.creatorId } : {}),
      pluginVersion: hello.pluginVersion,
      pluginInstanceId: hello.pluginInstanceId,
      dataModelId: hello.dataModelId,
      connectionEpoch: hello.connectionEpoch,
      studioVersion: hello.studioVersion,
      playtestSessionId: hello.playtestSessionId,
      ...(hello.formerProjectId ? { formerProjectId: hello.formerProjectId } : {}),
      projectKey: this.keyOf(hello),
      ...(this.otherStudioWaiting && mode !== "disconnected" && !rejection ? { otherStudioWaiting: { ...this.otherStudioWaiting } } : {}),
      ...(playtestTransition ? { playtestTransition: true } : {}),
    };
  }

  private updateStudioModeFromResult(command: string, data: unknown): void {
    const obj = data && typeof data === "object" ? data as Record<string, unknown> : {};
    if (command === "get_studio_mode" && typeof obj.mode === "string") {
      if (obj.mode === "edit" && this.playtestPossiblyActive) {
        this._studioMode = "transitioning";
      } else {
        this._studioMode = obj.mode;
      }
    } else if (command === "start_playtest_session") {
      this._studioMode = typeof obj.mode === "string" ? obj.mode : "transitioning";
      this.playtestPossiblyActive = true;
      if (typeof obj.sessionId === "string") {
        this.activePlaytestSessionId = obj.sessionId;
        // The edit window launched it; its playtest_state says the same a moment later.
        this.launcher = { sessionId: obj.sessionId, mode: typeof obj.mode === "string" ? obj.mode : undefined, state: "running", studioTestRunning: true };
      }
      this.activePlaytestStartedAt ??= Date.now();
    } else if (command === "get_playtest_output") {
      if (obj.active === true && obj.loading === true) {
        // The edit window answered for a test still loading: nothing to learn.
      } else if (obj.active === true) {
        this._studioMode = typeof obj.mode === "string" ? obj.mode : "playtest";
      } else if (obj.active === false && typeof obj.mode === "string") {
        const reportedSession = typeof obj.sessionId === "string" ? obj.sessionId : undefined;
        const reportedEndedBy = typeof obj.endedBy === "string" ? obj.endedBy : undefined;
        if (obj.mode === "edit" && this.hello?.studioMode === "edit") {
          this.markLauncherEnded(reportedSession, reportedEndedBy);
        }
        if (
          obj.mode === "edit" &&
          this.playtestPossiblyActive &&
          this.hello?.studioMode === "edit" &&
          this._studioMode === "transitioning"
        ) {
          this.confirmExternalPlaytestStop(reportedSession, reportedEndedBy);
        } else {
          this._studioMode = this.playtestPossiblyActive ? "transitioning" : obj.mode;
        }
      }
    } else if (command === "stop_playtest_session" && obj.active === false) {
      // A runtime owner that confirmed the stop is about to disappear; edits
      // must wait for the edit DataModel to take the bridge back.
      const reportedSession = typeof obj.sessionId === "string" ? obj.sessionId : undefined;
      const reportedEndedBy = typeof obj.endedBy === "string" ? obj.endedBy : undefined;
      if (!this.hello?.playtestActive) {
        this.markLauncherEnded(reportedSession, reportedEndedBy);
      }
      this._studioMode = this.hello?.playtestActive ? "transitioning" : "edit";
      this.currentPlaytestActive = false;
      this.playtestPossiblyActive = false;
      this.activePlaytestSessionId = null;
      this.activePlaytestStartedAt = null;
    }
  }

  private emitCommand(event: StudioCommandEvent): void {
    try { this.onCommandEvent?.(event); } catch { /* telemetry cannot interrupt work */ }
  }

  private log(message: string): void {
    if (this.verbose) console.log(`[bridge] ${message}`);
  }
}
