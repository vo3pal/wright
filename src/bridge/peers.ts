/**
 * Secondary Studio connections.
 *
 * The bridge has one primary socket, and during a playtest the running game
 * owns it. Two other DataModels still have a part to play at the same moment,
 * so instead of standing by they are kept here as peers:
 *   * the edit window: only it may read the pixels of a screenshot the play
 *     client took, and it reports when the test it launched ends;
 *   * the play client (plugin 2.14.0): it sends the client's output, which the
 *     play server's LogService never hears. Only its own session's diagnostics
 *     can run here; no game-side RemoteFunction gets plugin profiler access.
 *
 * Peers are deliberately outside the primary state machine: they never change
 * the Studio mode, the verified target or playtest tracking, and they are
 * dropped when the primary goes away so the edit DataModel reconnects through
 * the normal path.
 */
import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  isPluginMessage,
  type CommandMessage,
  type CommandResult,
  type HelloMessage,
  type LogPushMessage,
  type PlaytestStateMessage,
} from "./protocol.js";

export type PeerRole = "edit" | "client";

/** What a peer may tell the bridge without being asked. */
export type PeerReport = LogPushMessage | PlaytestStateMessage;

/** The edit helper reads screenshots; the client has a separate, narrower role. */
export const PEER_COMMANDS: ReadonlySet<string> = new Set(["capture_read", "capture_chunk", "capture_release"]);

/** A peer the plugin has not pinged for this long is assumed gone. */
const PEER_SILENCE_MS = 40_000;

export class PeerError extends Error {
  readonly code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = "PeerError";
    this.code = code;
  }
}

interface PendingPeerCommand {
  resolve: (result: CommandResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  operationId: string;
  cleanup: () => void;
}

interface Peer {
  role: PeerRole;
  socket: WebSocket;
  hello: HelloMessage;
  lastMessageAt: number;
  pending: Map<string, PendingPeerCommand>;
}

interface PeerWaiter {
  role: PeerRole;
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
}

export interface PeerDispatchOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  operationId?: string;
}

function abortError(reason?: unknown): Error {
  const error = new Error(typeof reason === "string" ? reason : "Cancelled.");
  error.name = "AbortError";
  return error;
}

export class PeerSet {
  private readonly peers = new Map<PeerRole, Peer>();
  private readonly waiters: PeerWaiter[] = [];
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly log: (event: string, detail?: string) => void = () => {},
    private readonly onReport: (role: PeerRole, hello: HelloMessage, report: PeerReport) => void = () => {},
  ) {}

  has(role: PeerRole): boolean {
    return this.identity(role) !== null;
  }

  identity(role: PeerRole): Pick<HelloMessage, "dataModelId" | "connectionEpoch"> | null {
    const peer = this.peers.get(role);
    if (!peer || peer.socket.readyState !== WebSocket.OPEN) return null;
    const { dataModelId, connectionEpoch } = peer.hello;
    return { dataModelId, connectionEpoch };
  }

  describe(): Array<{ role: PeerRole; dataModelId: string; pluginVersion: string; pending: number }> {
    return [...this.peers.values()].map((peer) => ({
      role: peer.role,
      dataModelId: peer.hello.dataModelId,
      pluginVersion: peer.hello.pluginVersion,
      pending: peer.pending.size,
    }));
  }

  /** Keep a socket as the peer for `role`, replacing any earlier one. */
  adopt(role: PeerRole, socket: WebSocket, hello: HelloMessage): void {
    const previous = this.peers.get(role);
    if (previous && previous.socket !== socket) this.drop(previous, "replaced by a newer connection", false);
    const peer: Peer = { role, socket, hello, lastMessageAt: Date.now(), pending: new Map() };
    this.peers.set(role, peer);
    socket.on("message", (raw) => this.onMessage(peer, raw.toString()));
    socket.on("close", () => this.forget(peer, "closed"));
    socket.on("error", () => { /* the close handler runs */ });
    try {
      socket.send(JSON.stringify({ type: "welcome", role: "peer", placeLabel: hello.placeName, mode: hello.studioMode }));
    } catch { /* the close handler runs */ }
    this.log("peer_connected", `${role} DataModel beside the playtest`);
    this.startSweep();
    for (const waiter of this.waiters.filter((entry) => entry.role === role)) {
      waiter.cleanup();
      waiter.resolve();
    }
  }

  /** Resolve once a peer for `role` is connected. */
  wait(role: PeerRole, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.has(role)) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    return new Promise<void>((resolve, reject) => {
      const waiter: PeerWaiter = {
        role,
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
        },
      };
      const onAbort = () => { waiter.cleanup(); reject(abortError(signal?.reason)); };
      const timer = setTimeout(() => {
        waiter.cleanup();
        reject(new PeerError(`Studio's ${role} window did not connect within ${Math.round(timeoutMs / 1000)} seconds.`, "peer_unavailable"));
      }, timeoutMs);
      timer.unref?.();
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  dispatch(role: PeerRole, command: string, params: Record<string, unknown>, options: PeerDispatchOptions = {}): Promise<CommandResult> {
    if (role === "client" ? command !== "performance" : !PEER_COMMANDS.has(command)) {
      return Promise.reject(new PeerError(`"${command}" cannot be sent to a secondary Studio connection.`, "peer_command_refused"));
    }
    if (options.signal?.aborted) return Promise.reject(abortError(options.signal.reason));
    const peer = this.peers.get(role);
    if (!peer || peer.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new PeerError(`Studio's ${role} window is not connected.`, "peer_unavailable"));
    }
    if (role === "client" && (!peer.hello.playtestActive || peer.hello.projectIdentitySource === "fallback" ||
        !peer.hello.playtestSessionId || peer.hello.playtestSessionId !== params.sessionId ||
        peer.hello.projectId !== params.projectId || params.target !== "client")) {
      return Promise.reject(new PeerError("No client matches this playtest. Use a Wright-started Play test.", "target_mismatch"));
    }
    const id = randomUUID();
    const operationId = options.operationId ?? id;
    const message: CommandMessage = {
      type: "command",
      id,
      operationId,
      protocolVersion: PROTOCOL_VERSION,
      command,
      params,
      target: {
        projectId: peer.hello.projectId,
        placeId: peer.hello.placeId,
        universeId: peer.hello.universeId,
        dataModelId: peer.hello.dataModelId,
        connectionEpoch: peer.hello.connectionEpoch,
        studioMode: peer.hello.studioMode,
      },
    };
    return new Promise<CommandResult>((resolve, reject) => {
      const timeoutMs = options.timeoutMs ?? 30_000;
      const onAbort = () => {
        entry.cleanup();
        try { peer.socket.send(JSON.stringify({ type: "cancel", id, operationId, reason: "Cancelled." })); } catch { /* ignored */ }
        reject(abortError(options.signal?.reason));
      };
      const entry: PendingPeerCommand = {
        resolve,
        reject,
        operationId,
        timer: setTimeout(() => {
          entry.cleanup();
          try { peer.socket.send(JSON.stringify({ type: "cancel", id, operationId, reason: "Timed out." })); } catch { /* disconnected */ }
          reject(new PeerError(`"${command}" timed out after ${timeoutMs}ms in Studio's ${role} window.`, "peer_timeout"));
        }, timeoutMs),
        cleanup: () => {
          clearTimeout(entry.timer);
          options.signal?.removeEventListener("abort", onAbort);
          peer.pending.delete(id);
        },
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      peer.pending.set(id, entry);
      try {
        peer.socket.send(JSON.stringify(message));
      } catch (error) {
        entry.cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /**
   * Let every peer go. `reconnect` tells the plugin to come straight back
   * through the normal path, which is how the edit DataModel takes the bridge
   * again when a playtest ends.
   */
  releaseAll(reason: string, reconnect = true): void {
    for (const peer of [...this.peers.values()]) this.drop(peer, reason, reconnect);
    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.reject(new PeerError(`Studio's ${waiter.role} window is not available: ${reason}.`, "peer_unavailable"));
    }
    this.stopSweep();
  }

  private drop(peer: Peer, reason: string, reconnect: boolean): void {
    this.forget(peer, reason);
    try {
      peer.socket.send(JSON.stringify(reconnect
        ? { type: "standby", reason, retry: 0.25, code: "peer_released" }
        : { type: "standby", reason, retry: 3, code: "standby_data_model" }));
    } catch { /* ignored */ }
    const timer = setTimeout(() => { try { peer.socket.close(); } catch { /* ignored */ } }, 50);
    timer.unref?.();
  }

  private forget(peer: Peer, reason: string): void {
    if (this.peers.get(peer.role) === peer) {
      this.peers.delete(peer.role);
      this.log("peer_disconnected", `${peer.role}: ${reason}`);
    }
    for (const entry of [...peer.pending.values()]) {
      entry.cleanup();
      entry.reject(new PeerError(`Studio's ${peer.role} window disconnected (${reason}).`, "peer_unavailable"));
    }
    if (this.peers.size === 0) this.stopSweep();
  }

  private onMessage(peer: Peer, raw: string): void {
    if (this.peers.get(peer.role) !== peer) return;
    peer.lastMessageAt = Date.now();
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    if (!isPluginMessage(parsed)) return;
    if (parsed.type === "ping") {
      try { peer.socket.send(JSON.stringify({ type: "pong" })); } catch { /* the close handler runs */ }
      return;
    }
    if (parsed.type === "log_push" || parsed.type === "playtest_state") {
      if (parsed.connectionEpoch === peer.hello.connectionEpoch) this.onReport(peer.role, peer.hello, parsed);
      return;
    }
    if (parsed.type !== "result") return;
    const entry = peer.pending.get(parsed.id);
    if (!entry || entry.operationId !== parsed.operationId || parsed.connectionEpoch !== peer.hello.connectionEpoch) return;
    entry.cleanup();
    entry.resolve({
      success: parsed.success,
      commandId: parsed.id,
      operationId: parsed.operationId,
      data: parsed.data,
      error: parsed.error,
      code: parsed.code,
      cancelled: parsed.cancelled,
    });
  }

  private startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const peer of [...this.peers.values()]) {
        if (now - peer.lastMessageAt > PEER_SILENCE_MS) this.drop(peer, "no contact", false);
      }
    }, 10_000);
    this.sweepTimer.unref?.();
  }

  private stopSweep(): void {
    if (!this.sweepTimer) return;
    clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }
}
