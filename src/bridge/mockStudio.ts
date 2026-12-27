import { randomUUID, createHash } from "node:crypto";
import { WebSocket } from "ws";
import { describeMockFrame, mockFrame, moveMockDescendant, serializeMockFrame, transformMockFrame } from "./mockSpatial.js";
import { normalizeColorPropertyName, normalizeUiPropertyValues } from "../tools/roblox/propertyValues.js";
import { MockRuntime } from "./mockRuntime.js";
import { ownerOf } from "./studioGate.js";
import {
  PROTOCOL_VERSION,
  isPluginMessage,
  type ByeMessage,
  type CommandMessage,
  type HelloMessage,
  type PlaceUpdateMessage,
  type ProfileItem,
  type ResultMessage,
  type RevertRecord,
  type RevertRow,
  type RevertTarget,
} from "./protocol.js";

/**
 * A faithful in-memory stand-in for the Roblox Studio plugin. It connects to
 * the StudioBridge as a WebSocket client and implements the same command
 * router, path resolver, and type (de)serializer as the Luau plugin.
 * This lets the full agent loop run end-to-end without Studio.
 */

const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);
const SPATIAL_CLASSES = new Set(["Model","Part","MeshPart","WedgePart","CornerWedgePart","TrussPart","UnionOperation","Seat","VehicleSeat","SpawnLocation"]);

interface MockInstance {
  debugId: string;
  className: string;
  name: string;
  parent: MockInstance | null;
  children: MockInstance[];
  properties: Record<string, unknown>;
  attributes: Record<string, unknown>;
  source?: string;
}

interface CommandResultShape {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
  cancelled?: boolean;
  undo?: ResultMessage["undo"];
}

function newInstance(className: string, name: string): MockInstance {
  const inst: MockInstance = {
    debugId: randomUUID(),
    className,
    name,
    parent: null,
    children: [],
    properties: {},
    attributes: {},
  };
  if (SCRIPT_CLASSES.has(className)) inst.source = "";
  return inst;
}

export interface MockStudioOptions {
  pluginVersion?: string;
  placeName?: string;
  resolvedPlaceName?: string;
  placeVersion?: number;
  creatorId?: number;
  placeId?: number;
  universeId?: number;
  projectId?: string;
  projectIdentitySource?: HelloMessage["projectIdentitySource"];
  /** The identity the place had before it was published (plugin 2.12.0). */
  formerProjectId?: string;
  /** What a playtest's DataModels call the place; Studio names them "Game". */
  playName?: string;
  studioMode?: string;
  pairingToken?: string;
  commandDelayMs?: number;
  autoReconnectTransitions?: boolean;
  /** Like the plugin, keep the edit DataModel connected beside a playtest. */
  editPeer?: boolean;
  /**
   * Say hello the way the real play server does: as "run", because a server
   * DataModel cannot tell a play session from Run mode. The mock still knows
   * it has a player.
   */
  helloAsServer?: boolean;
  verbose?: boolean;
}

interface ResolvedMockStudioOptions {
  pluginVersion: string;
  placeName: string;
  resolvedPlaceName?: string;
  placeVersion?: number;
  creatorId?: number;
  placeId: number;
  universeId: number;
  projectId: string;
  projectIdentitySource: HelloMessage["projectIdentitySource"];
  formerProjectId?: string;
  playName?: string;
  studioMode: string;
  pairingToken?: string;
  commandDelayMs: number;
  autoReconnectTransitions: boolean;
  editPeer: boolean;
  helloAsServer: boolean;
  verbose: boolean;
}

export class MockStudio {
  private socket: WebSocket | null = null;
  /** The edit DataModel's own connection while the mock is "in" a playtest. */
  private peerSocket: WebSocket | null = null;
  private clientSocket: WebSocket | null = null;
  private editDataModelId = randomUUID();
  /** Screenshots, playtest snippets and simulated input. */
  readonly runtime = new MockRuntime();
  /** The run that owns the newest undo step, as the plugin's Recording module tracks it. */
  private lastUndoGroup: string | null = null;
  private readonly roots = new Map<string, MockInstance>();
  private readonly opts: ResolvedMockStudioOptions;
  private readonly pluginInstanceId = randomUUID();
  private connectionEpoch = randomUUID();
  private dataModelId = randomUUID();
  private bridgeUrl = "";
  private playtestSessionId: string | undefined;
  private readonly cancelled = new Set<string>();
  private readonly operationResults = new Map<string, CommandResultShape>();
  private readonly runningOperations = new Set<string>();
  private studioMode = "edit";
  private selection: MockInstance[] = [];
  private readonly revertTokenPrefix = randomUUID().replaceAll("-", "");
  private revertTokenCounter = 0;
  private readonly revertTokenToInstance = new Map<string, MockInstance>();
  private readonly revertInstanceToToken = new Map<MockInstance, string>();
  private readonly revertHeld = new Set<MockInstance>();
  private revertApplyFailure: { after: number } | null = null;
  private revertRecordingRefused = false;

  constructor(options: MockStudioOptions = {}) {
    this.opts = {
      pluginVersion: options.pluginVersion ?? "mock-1.0.0",
      placeName: options.placeName ?? "MockPlace",
      ...(options.resolvedPlaceName ? { resolvedPlaceName: options.resolvedPlaceName } : {}),
      ...(options.placeVersion !== undefined ? { placeVersion: options.placeVersion } : {}),
      ...(options.creatorId !== undefined ? { creatorId: options.creatorId } : {}),
      placeId: options.placeId ?? 1001,
      universeId: options.universeId ?? 2001,
      projectId: options.projectId ?? `place:${options.placeId ?? 1001}`,
      projectIdentitySource: options.projectIdentitySource ?? "place",
      ...(options.formerProjectId ? { formerProjectId: options.formerProjectId } : {}),
      ...(options.playName ? { playName: options.playName } : {}),
      studioMode: options.studioMode ?? "edit",
      pairingToken: options.pairingToken,
      commandDelayMs: options.commandDelayMs ?? 0,
      autoReconnectTransitions: options.autoReconnectTransitions ?? false,
      editPeer: options.editPeer ?? false,
      helloAsServer: options.helloAsServer ?? false,
      verbose: options.verbose ?? false,
    };
    this.studioMode = this.opts.studioMode;
    for (const name of [
      "Workspace",
      "ServerScriptService",
      "ServerStorage",
      "ReplicatedStorage",
      "StarterGui",
      "StarterPack",
      "Lighting",
      "TextChatService",
      "MaterialService",
    ]) {
      this.roots.set(name, newInstance(name, name));
    }
  }

  /** Connect to the bridge and send hello. Resolves once open. */
  connect(url: string, sameDataModel = false): Promise<void> {
    this.bridgeUrl = url;
    this.connectionEpoch = randomUUID();
    if (!sameDataModel) this.dataModelId = randomUUID();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this.socket = socket;
      socket.on("open", () => {
        const hello: HelloMessage = {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          pluginVersion: this.opts.pluginVersion,
          pluginInstanceId: this.pluginInstanceId,
          dataModelId: this.dataModelId,
          connectionEpoch: this.connectionEpoch,
          projectId: this.opts.projectId,
          projectIdentitySource: this.opts.projectIdentitySource,
          ...(this.opts.formerProjectId ? { formerProjectId: this.opts.formerProjectId } : {}),
          placeId: this.opts.placeId,
          universeId: this.opts.universeId,
          placeName: this.studioMode !== "edit" ? this.opts.playName ?? this.opts.placeName : this.opts.placeName,
          ...(this.studioMode === "edit" && this.opts.resolvedPlaceName ? { resolvedPlaceName: this.opts.resolvedPlaceName } : {}),
          ...(this.opts.placeVersion !== undefined ? { placeVersion: this.opts.placeVersion } : {}),
          ...(this.opts.creatorId !== undefined ? { creatorId: this.opts.creatorId } : {}),
          studioMode: this.opts.helloAsServer && this.studioMode === "play" ? "run" : this.studioMode,
          playtestActive: this.studioMode !== "edit",
          playtestSessionId: this.playtestSessionId,
          pairingToken: this.opts.pairingToken,
        };
        socket.send(JSON.stringify(hello));
        this.log("connected + hello sent");
        resolve();
      });
      socket.on("message", (raw) => this.onMessage(raw.toString()));
      socket.on("error", (err) => reject(err));
    });
  }

  close(): void {
    this.runtime.disconnectProfile("server");
    this.socket?.close();
    this.socket = null;
    this.closeEditPeer();
    this.closeClientPeer();
  }

  /** The place in this mock, as Wright knows it. */
  get projectId(): string {
    return this.opts.projectId;
  }

  /** Send a clean protocol-8 `bye` before closing the socket (e.g. plugin.Unloading). */
  bye(reason = "unloading"): void {
    if (this.socket?.readyState === WebSocket.OPEN) {
      const msg: ByeMessage = { type: "bye", connectionEpoch: this.connectionEpoch, reason };
      try { this.socket.send(JSON.stringify(msg)); } catch { /* ignored */ }
    }
    this.close();
  }

  /**
   * Stream updated place metadata/identity over the existing open WebSocket
   * without dropping or reconnecting (protocol 8 `place_update`).
   */
  placeUpdate(changes: Partial<Pick<ResolvedMockStudioOptions, "placeId" | "universeId" | "placeName" | "resolvedPlaceName" | "placeVersion" | "creatorId" | "projectId" | "projectIdentitySource" | "formerProjectId">>): void {
    Object.assign(this.opts, changes);
    if (this.socket?.readyState !== WebSocket.OPEN) return;
    const msg: PlaceUpdateMessage = {
      type: "place_update",
      connectionEpoch: this.connectionEpoch,
      projectId: this.opts.projectId,
      projectIdentitySource: this.opts.projectIdentitySource,
      ...(this.opts.formerProjectId ? { formerProjectId: this.opts.formerProjectId } : {}),
      placeId: this.opts.placeId,
      universeId: this.opts.universeId,
      placeName: this.opts.placeName,
      ...(this.opts.resolvedPlaceName !== undefined ? { resolvedPlaceName: this.opts.resolvedPlaceName } : {}),
      ...(this.opts.placeVersion !== undefined ? { placeVersion: this.opts.placeVersion } : {}),
      ...(this.opts.creatorId !== undefined ? { creatorId: this.opts.creatorId } : {}),
    };
    this.socket.send(JSON.stringify(msg));
  }

  /**
   * "Save to Roblox", as the plugin sees it: the place gets a PlaceId while it
   * stays open, streaming `place_update` over the open socket (or rebinding if
   * disconnected).
   */
  async publish(placeId: number, universeId: number, url = this.bridgeUrl, extra: Partial<Pick<ResolvedMockStudioOptions, "placeName" | "resolvedPlaceName" | "placeVersion" | "creatorId">> = {}): Promise<void> {
    const former = this.opts.projectId;
    const changes = {
      placeId, universeId, projectId: `place:${placeId}`, projectIdentitySource: "place" as const,
      ...(former.startsWith("unpublished:") ? { formerProjectId: former } : {}),
      ...extra,
    };
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.placeUpdate(changes);
      return;
    }
    await this.rebind(changes, url);
  }

  /**
   * Simulate a DataModel reload/reconnect with updated metadata (e.g., Studio
   * closing and reloading into a cloud/Team Create session).
   */
  async rebind(changes: Partial<Pick<ResolvedMockStudioOptions, "placeId" | "universeId" | "placeName" | "resolvedPlaceName" | "placeVersion" | "creatorId" | "projectId" | "projectIdentitySource" | "formerProjectId">>, url = this.bridgeUrl): Promise<void> {
    Object.assign(this.opts, changes);
    this.socket?.close();
    this.socket = null;
    await this.connect(url, true);
  }

  get editPeerConnected(): boolean {
    return this.peerSocket?.readyState === WebSocket.OPEN;
  }

  /** For tests: the instance at a dotted path, or null. */
  findByPath(path: string): MockInstance | null {
    return this.resolvePath(path);
  }

  /** For tests: put a script into the fake place without going through a tool. */
  addScript(parentPath: string, name: string, className: string, source: string): void {
    const parent = this.resolvePath(parentPath);
    if (!parent) throw new Error(`No ${parentPath} in the mock place.`);
    const inst = newInstance(className, name);
    inst.source = source;
    this.parentTo(inst, parent);
  }

  closeEditPeer(): void {
    const peer = this.peerSocket;
    this.peerSocket = null;
    try { peer?.close(); } catch { /* ignored */ }
  }

  closeClientPeer(): void {
    this.runtime.disconnectProfile("client");
    const peer = this.clientSocket;
    this.clientSocket = null;
    try { peer?.close(); } catch { /* ignored */ }
  }

  connectEditPeer(url = this.bridgeUrl): Promise<void> {
    this.closeEditPeer();
    return this.connectPeer("edit", url);
  }

  connectClientPeer(url = this.bridgeUrl): Promise<void> {
    if (this.clientSocket) this.closeClientPeer();
    return this.connectPeer("client", url);
  }

  /** The edit helper reads screenshots; the client reports only its own profile. */
  private connectPeer(role: "edit" | "client", url: string): Promise<void> {
    const client = role === "client";
    const field = client ? "clientSocket" : "peerSocket";
    const dataModelId = client ? randomUUID() : this.editDataModelId;
    const sessionId = client ? this.playtestSessionId : undefined;
    const connectionEpoch = randomUUID();
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      this[field] = socket;
      socket.on("open", () => {
        const hello: HelloMessage = {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          pluginVersion: this.opts.pluginVersion,
          pluginInstanceId: this.pluginInstanceId,
          dataModelId,
          dataModelRole: role,
          connectionEpoch,
          projectId: this.opts.projectId,
          projectIdentitySource: this.opts.projectIdentitySource,
          placeId: this.opts.placeId,
          universeId: this.opts.universeId,
          placeName: this.opts.placeName,
          studioMode: client ? "play" : "edit",
          playtestActive: client,
          playtestSessionId: sessionId,
          pairingToken: this.opts.pairingToken,
        };
        socket.send(JSON.stringify(hello));
        resolve();
      });
      socket.on("error", (err) => reject(err));
      socket.on("close", () => {
        if (this[field] !== socket) return;
        this[field] = null;
        if (client) this.runtime.disconnectProfile("client");
      });
      socket.on("message", (raw) => {
        let msg: Omit<Partial<CommandMessage>, "type"> & { type?: string };
        try { msg = JSON.parse(raw.toString()); } catch { return; }
        if (msg.type === "ping") { socket.send(JSON.stringify({ type: "pong" })); return; }
        if (msg.type === "standby") { socket.close(); return; }
        if (msg.type !== "command" || typeof msg.id !== "string" || typeof msg.operationId !== "string") return;
        const onTarget = msg.target?.dataModelId === dataModelId && msg.target.connectionEpoch === connectionEpoch &&
          msg.target.projectId === this.opts.projectId && (!client || (this.studioMode === "play" && sessionId === this.playtestSessionId));
        const result = !onTarget
          ? { success: false, error: "Command target no longer matches this Studio DataModel." }
          : client ? msg.command === "performance"
            ? this.runtime.profile(msg.params ?? {}, "client", sessionId)
            : { success: false, code: "peer_command_refused", error: "Not a profiling command." }
          : this.runtime.handle(msg.command ?? "", msg.params ?? {}, { mode: "edit", peer: true })
            ?? { success: false, error: `Unknown command: ${msg.command}` };
        const response: ResultMessage = {
          type: "result", id: msg.id, operationId: msg.operationId, connectionEpoch,
          success: result.success, data: result.data, error: result.error, code: result.code,
          undo: { boundary: "none", outcome: "none" },
        };
        if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(response));
      });
    });
  }

  /** Simulate the developer pressing Studio's own Stop button. */
  stopPlaytestExternally(): boolean {
    if (this.studioMode === "edit") return false;
    this.playtestSessionId = undefined;
    this.scheduleReconnect("edit");
    return true;
  }

  /** Simulate a mode transition before a new hello reaches the host. */
  changeModeWithoutReconnect(mode: string): void {
    this.studioMode = mode;
  }

  private scheduleReconnect(mode: string): void {
    const old = this.socket;
    this.studioMode = mode;
    if (mode === "edit") {
      this.runtime.disconnectProfile("server");
      this.closeClientPeer();
    }
    setTimeout(() => {
      try { old?.close(); } catch { /* ignored */ }
      setTimeout(() => {
        if (!this.bridgeUrl) return;
        if (mode === "edit") this.dataModelId = this.editDataModelId;
        void this.connect(this.bridgeUrl, mode === "edit").then(() => {
          if (mode === "edit") this.closeEditPeer();
          if (mode === "play") void this.connectClientPeer().catch(() => undefined);
          // The edit DataModel reconnects about a second after the running
          // game takes the bridge; the mock does it straight away.
          if (mode !== "edit" && this.opts.editPeer) {
            const runtime = this.socket;
            setTimeout(() => {
              // A quick Studio Stop can retire this server before the helper joins.
              if (this.socket === runtime && this.studioMode === mode) void this.connectEditPeer().catch(() => undefined);
            }, 20);
          }
        }).catch(() => undefined);
      }, 25);
    }, 10);
  }

  /** Stand in for the user changing the place by hand: the next edit starts a new undo step. */
  userEdit(): void {
    this.lastUndoGroup = null;
  }

  /** What a Studio restart does to Rewind tokens and the instances they held. */
  forgetRevertTokens(): void {
    this.revertTokenToInstance.clear();
    this.revertInstanceToToken.clear();
    this.revertHeld.clear();
  }

  /** Make the next revert_changes apply fail after `after` successful rows. */
  failNextRevertApply(after = 1): void {
    this.revertApplyFailure = { after };
  }

  /** Make the next revert_changes apply fail before anything changes. */
  refuseNextRevertRecording(): void {
    this.revertRecordingRefused = true;
  }

  private revertTokenOf(inst: MockInstance): string {
    const existing = this.revertInstanceToToken.get(inst);
    if (existing) return existing;
    const token = `${this.revertTokenPrefix}:${++this.revertTokenCounter}`;
    this.revertInstanceToToken.set(inst, token);
    this.revertTokenToInstance.set(token, inst);
    return token;
  }

  private revertTarget(inst: MockInstance, path = this.fullName(inst)): RevertTarget {
    return { token: this.revertTokenOf(inst), path, className: inst.className };
  }

  private createRevertRecord(inst: MockInstance, path = this.fullName(inst)): RevertRecord {
    return { kind: "create", target: this.revertTarget(inst, path), count: this.countDescendants(inst) };
  }

  private sourceRevertRecord(inst: MockInstance): RevertRecord {
    return { kind: "source", target: this.revertTarget(inst) };
  }

  private revertHeldOrAncestor(inst: MockInstance): boolean {
    let current: MockInstance | null = inst;
    while (current) {
      if (this.revertHeld.has(current)) return true;
      current = current.parent;
    }
    return false;
  }

  private revertHold(inst: MockInstance): void {
    this.revertHeld.add(inst);
    if (this.revertHeld.size > 200) {
      const oldest = this.revertHeld.values().next().value as MockInstance | undefined;
      if (oldest) this.revertHeld.delete(oldest);
    }
  }

  private resolveRevertTarget(target: RevertTarget | undefined): MockInstance | null {
    if (!target) return null;
    if (target.token) {
      const byToken = this.revertTokenToInstance.get(target.token);
      if (byToken) return byToken;
    }
    const byPath = target.path ? this.resolvePath(target.path) : null;
    if (!byPath) return null;
    if (target.className && byPath.className !== target.className) return null;
    return byPath;
  }

  private pivotComponents(inst: MockInstance): number[] {
    const key = inst.className === "Model" ? "WorldPivot" : "CFrame";
    const frame = mockFrame(inst.properties[key], inst.properties.Position);
    return serializeMockFrame(frame).components;
  }

  private setPivotComponents(inst: MockInstance, components: number[]): void {
    const key = inst.className === "Model" ? "WorldPivot" : "CFrame";
    if (inst.className === "Model") {
      const frameOf = (target: MockInstance) => mockFrame(target.properties[target.className === "Model" ? "WorldPivot" : "CFrame"], target.properties.Position);
      const previous = frameOf(inst);
      const next = mockFrame({ __type: "CFrame", components }, undefined);
      const moveChildren = (target: MockInstance): void => {
        for (const child of target.children) {
          if (SPATIAL_CLASSES.has(child.className)) {
            const frame = moveMockDescendant(previous, next, frameOf(child));
            const childKey = child.className === "Model" ? "WorldPivot" : "CFrame";
            child.properties[childKey] = serializeMockFrame(frame);
            if (child.className !== "Model") {
              const [x, y, z] = frame.position;
              child.properties.Position = { __type: "Vector3", x, y, z };
            }
          }
          moveChildren(child);
        }
      };
      moveChildren(inst);
    }
    inst.properties[key] = { __type: "CFrame", components: [...components] };
    if (inst.className !== "Model") {
      const [x, y, z] = components;
      inst.properties.Position = { __type: "Vector3", x, y, z };
    }
  }

  private setMockParent(inst: MockInstance, parent: MockInstance | null): void {
    if (inst.parent) {
      const index = inst.parent.children.indexOf(inst);
      if (index >= 0) inst.parent.children.splice(index, 1);
    }
    inst.parent = null;
    if (parent) this.parentTo(inst, parent);
  }

  private liveInTree(inst: MockInstance): boolean {
    const roots = new Set(this.roots.values());
    let current: MockInstance | null = inst;
    const seen = new Set<MockInstance>();
    while (current && !seen.has(current)) {
      if (roots.has(current)) return true;
      seen.add(current);
      current = current.parent;
    }
    return false;
  }

  private checkRevertRecords(records: RevertRecord[]): { rows: RevertRow[]; instances: Array<MockInstance | null>; parents: Array<MockInstance | null | undefined> } {
    interface OverlayEntry {
      parentSet: boolean; parent: MockInstance | null;
      nameSet: boolean; name: string;
      props: Map<string, unknown>;
      pivot?: number[];
    }
    const rows = records.map(() => ({ status: "gone" }) as RevertRow);
    const instances: Array<MockInstance | null> = records.map(() => null);
    const parents: Array<MockInstance | null | undefined> = records.map(() => undefined);
    const overlay = new Map<MockInstance, OverlayEntry>();
    const entry = (inst: MockInstance): OverlayEntry => {
      let found = overlay.get(inst);
      if (!found) {
        found = { parentSet: false, parent: null, nameSet: false, name: inst.name, props: new Map() };
        overlay.set(inst, found);
      }
      return found;
    };
    const virtualParent = (inst: MockInstance): MockInstance | null => {
      const found = overlay.get(inst);
      return found?.parentSet ? found.parent : inst.parent;
    };
    const virtualName = (inst: MockInstance): string => {
      const found = overlay.get(inst);
      return found?.nameSet ? found.name : inst.name;
    };
    const virtualProperty = (inst: MockInstance, property: string): unknown => {
      const found = overlay.get(inst);
      if (found?.props.has(property)) return found.props.get(property);
      return this.propertyResultValue(inst, property);
    };
    const virtualPivot = (inst: MockInstance): number[] => overlay.get(inst)?.pivot ?? this.pivotComponents(inst);
    const put = (index: number, status: RevertRow["status"], inst: MockInstance | null, reason?: string): void => {
      const row: RevertRow = { status };
      if (inst && this.liveInTree(inst)) row.path = this.fullName(inst);
      if (reason) row.reason = reason;
      rows[index] = row;
    };
    const virtualInTree = (inst: MockInstance): boolean => {
      const roots = new Set(this.roots.values());
      const seen = new Set<MockInstance>();
      let current: MockInstance | null = inst;
      while (current && !seen.has(current)) {
        if (roots.has(current)) return true;
        seen.add(current);
        current = virtualParent(current);
      }
      return false;
    };
    const virtualDescendantCount = (root: MockInstance): number => {
      let count = 0;
      const walk = (node: MockInstance, visiting: Set<MockInstance>): void => {
        const candidates = new Set<MockInstance>(node.children);
        for (const inst of overlay.keys()) candidates.add(inst);
        for (const child of candidates) {
          if (child === node || virtualParent(child) !== node || visiting.has(child)) continue;
          count++;
          visiting.add(child);
          walk(child, visiting);
          visiting.delete(child);
        }
      };
      walk(root, new Set([root]));
      return count;
    };
    const isOrInsideVirtual = (inst: MockInstance, root: MockInstance): boolean => {
      if (inst === root) return true;
      const seen = new Set<MockInstance>();
      let current: MockInstance | null = inst;
      while (current && !seen.has(current)) {
        seen.add(current);
        const parent = virtualParent(current);
        if (parent === root) return true;
        current = parent;
      }
      return false;
    };
    const normalisedSource = (source: string) => source.replaceAll("\r\n", "\n").replace(/\n+$/u, "");
    const closePivot = (actual: unknown, expected: unknown): boolean => {
      if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
      return actual.every((value, index) => typeof value === "number" && typeof expected[index] === "number" && Math.abs(value - (expected[index] as number)) <= 0.001);
    };

    for (let index = records.length - 1; index >= 0; index--) {
      const record = records[index]!;
      let inst: MockInstance | null = null;
      if (record.kind === "delete") {
        inst = record.target.token ? this.revertTokenToInstance.get(record.target.token) ?? null : null;
      } else {
        inst = this.resolveRevertTarget(record.target);
      }
      instances[index] = inst;
      if (record.kind === "create") {
        if (!inst || !virtualParent(inst)) {
          put(index, "done", inst);
        } else if (typeof record.source === "string" && inst.source !== undefined && normalisedSource(inst.source) !== normalisedSource(record.source)) {
          put(index, "changed", inst, "Its text was edited since");
        } else if (typeof record.count === "number" && virtualDescendantCount(inst) > record.count) {
          put(index, "changed", inst, "Something else was added inside it");
        } else {
          const state = entry(inst);
          state.parentSet = true;
          state.parent = null;
          put(index, "ok", inst);
        }
        continue;
      }
      if (record.kind === "delete") {
        if (inst?.parent) {
          put(index, "done", inst);
        } else if (!inst || !this.revertHeld.has(inst)) {
          put(index, "gone", inst, "It is no longer held");
        } else {
          const parent = this.resolveRevertTarget(record.parent);
          if (!parent) put(index, "gone", inst, "Its old parent no longer exists");
          else {
            const state = entry(inst);
            state.parentSet = true;
            state.parent = parent;
            state.nameSet = true;
            state.name = record.name;
            parents[index] = parent;
            put(index, "ok", inst);
          }
        }
        continue;
      }
      if (!inst) {
        put(index, "gone", null, "It no longer exists");
        continue;
      }
      if ((record.kind === "property" || record.kind === "move" || record.kind === "pivot") && !virtualInTree(inst)) {
        put(index, "gone", inst, "It was deleted since");
        continue;
      }
      if (record.kind === "property") {
        const current = virtualProperty(inst, record.property);
        if (valuesEqual(current, record.after)) {
          entry(inst).props.set(record.property, record.before);
          put(index, "ok", inst);
        } else if (valuesEqual(current, record.before)) put(index, "done", inst);
        else put(index, "changed", inst, `${record.property} was changed since`);
      } else if (record.kind === "move") {
        const fromParent = this.resolveRevertTarget(record.fromParent);
        if (!fromParent) {
          put(index, "gone", inst, "Its old parent no longer exists");
          continue;
        }
        const toParent = this.resolveRevertTarget(record.toParent);
        const parent = virtualParent(inst);
        const name = virtualName(inst);
        if (toParent && parent === toParent && name === record.toName) {
          const state = entry(inst);
          state.parentSet = true;
          state.parent = fromParent;
          state.nameSet = true;
          state.name = record.fromName;
          parents[index] = fromParent;
          put(index, "ok", inst);
        } else if (parent === fromParent && name === record.fromName) put(index, "done", inst);
        else put(index, "changed", inst, "It is not where Wright left it");
      } else if (record.kind === "pivot") {
        const current = virtualPivot(inst);
        if (closePivot(current, record.after)) {
          entry(inst).pivot = [...record.before];
          put(index, "ok", inst);
        } else if (closePivot(current, record.before)) put(index, "done", inst);
        else put(index, "changed", inst, "Its position or orientation was changed since");
      } else if (record.kind === "source") {
        if (this.liveInTree(inst)) put(index, "ok", inst);
        else if (this.revertHeldOrAncestor(inst) && virtualInTree(inst)) put(index, "held", inst);
        else put(index, "gone", inst, "It no longer exists");
      }
    }

    const creates = records.map((record, index) => ({ record, index, inst: instances[index] }))
      .filter((item) => item.record.kind === "create" && rows[item.index]!.status === "ok" && item.inst);
    for (let index = 0; index < rows.length; index++) {
      const status = rows[index]!.status;
      if (status !== "ok" && status !== "done" && status !== "changed" && status !== "held") continue;
      const inst = instances[index];
      if (!inst) continue;
      if (creates.some((create) => create.index !== index && isOrInsideVirtual(inst, create.inst!))) {
        rows[index] = { ...rows[index]!, status: "covered" };
      }
    }
    return { rows, instances, parents };
  }

  private revertChanges(p: Record<string, unknown>): CommandResultShape {
    if (!Array.isArray(p.records)) return { success: false, error: "revert_changes needs records." };
    const records = p.records as RevertRecord[];
    const checked = this.checkRevertRecords(records);
    const rows = checked.rows;
    if (Array.isArray(p.expected)) {
      const mismatch = rows.some((row, index) => (p.expected as unknown[])[index] !== row.status);
      if (mismatch) return {
        success: false,
        code: "revert_conflict",
        error: "The place no longer matches what this rewind expects. Nothing was changed.",
        data: { rows, applied: 0, unmodified: true },
      };
    }
    if (p.apply !== true) return { success: true, data: { rows, applied: 0, unmodified: true } };
    const applyIndexes = rows.map((row, index) => ({ row, index })).filter((item) => item.row.status === "ok").map((item) => item.index).sort((a, b) => b - a);
    if (!applyIndexes.length) return { success: true, data: { rows, applied: 0, unmodified: true } };
    if (this.revertRecordingRefused) {
      this.revertRecordingRefused = false;
      return { success: false, code: "recording_busy", error: "Could not begin an undo recording (another may be active)." };
    }

    const rollbacks: Array<() => void> = [];
    let applied = 0;
    const failure = this.revertApplyFailure;
    this.revertApplyFailure = null;
    try {
      for (const index of applyIndexes) {
        if (failure && applied >= failure.after) throw new Error("mock rewind failure");
        const record = records[index]!;
        const inst = checked.instances[index];
        if (!inst) throw new Error("It no longer exists.");
        if (record.kind === "property") {
          const before = this.propertyResultValue(inst, record.property);
          rollbacks.push(() => {
            if (record.property === "Name") inst.name = String(before);
            else if (record.property === "Source" && inst.source !== undefined) inst.source = String(before);
            else inst.properties[record.property] = before;
          });
          if (record.property === "Name") inst.name = String(record.before);
          else if (record.property === "Source" && inst.source !== undefined) inst.source = String(record.before);
          else inst.properties[record.property] = record.before;
        } else if (record.kind === "move") {
          const parent = checked.parents[index] ?? this.resolveRevertTarget(record.fromParent);
          if (!parent) throw new Error("Its old parent no longer exists.");
          const oldParent = inst.parent;
          const oldName = inst.name;
          rollbacks.push(() => {
            inst.name = oldName;
            this.setMockParent(inst, oldParent);
          });
          inst.name = record.fromName;
          this.setMockParent(inst, parent);
        } else if (record.kind === "pivot") {
          const before = this.pivotComponents(inst);
          rollbacks.push(() => this.setPivotComponents(inst, before));
          this.setPivotComponents(inst, record.before);
        } else if (record.kind === "delete") {
          const parent = checked.parents[index] ?? this.resolveRevertTarget(record.parent);
          if (!parent) throw new Error("Its old parent no longer exists.");
          rollbacks.push(() => {
            this.setMockParent(inst, null);
            this.revertHold(inst);
          });
          inst.name = record.name;
          this.setMockParent(inst, parent);
          this.revertHeld.delete(inst);
        } else if (record.kind === "create") {
          const oldParent = inst.parent;
          rollbacks.push(() => {
            this.setMockParent(inst, oldParent);
            this.revertHeld.delete(inst);
          });
          this.setMockParent(inst, null);
          this.revertHold(inst);
        }
        applied++;
      }
    } catch (error) {
      for (const rollback of rollbacks.reverse()) {
        try { rollback(); } catch { /* ignored */ }
      }
      return {
        success: false,
        error: `Rewind failed and was rolled back: ${errMsg(error)}`,
        data: { rows, applied: 0, rolledBack: true },
      };
    }
    return { success: true, data: { rows, applied } };
  }

  /** `operationId` is passed once per executed command, so the run's undo step is tracked like the plugin does. */
  private undoOutcome(command: string, success: boolean, data?: unknown, operationId?: string): NonNullable<ResultMessage["undo"]> {
    const batch = command === "batch_ops" || command === "create_ui_tree" || command === "revert_changes";
    const single = new Set([
      "write_script", "create_script", "patch_script", "create_instance", "transform_instance",
      "set_property", "reparent_instance", "delete_instance", "run_luau", "insert_asset", "install_module",
    ]).has(command);
    if (!batch && !single) return { boundary: "none", outcome: "none" };
    if (data && typeof data === "object" && ((data as { skipped?: unknown }).skipped === true || (data as { unmodified?: unknown }).unmodified === true)) {
      return { boundary: "none", outcome: "none" };
    }
    const group = operationId === undefined ? undefined : ownerOf(operationId);
    const appended = success && group != null && this.lastUndoGroup === group;
    if (success && group !== undefined) this.lastUndoGroup = group;
    return {
      boundary: batch ? "batch" : "single",
      outcome: success ? "committed" : "cancelled",
      ...(appended ? { appended: true } : {}),
      recordingId:
        data && typeof data === "object" && "recordingId" in data
          ? String((data as { recordingId: unknown }).recordingId)
          : undefined,
    };
  }

  private async onMessage(raw: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (isPluginMessage(parsed) && parsed.type === "ping") {
      this.socket?.send(JSON.stringify({ type: "pong" }));
      return;
    }
    const cancel = parsed as { type?: unknown; id?: unknown; operationId?: unknown };
    if (cancel.type === "cancel" && typeof cancel.id === "string" && typeof cancel.operationId === "string") {
      this.cancelled.add(cancel.id);
      this.socket?.send(JSON.stringify({
        type: "cancel_ack",
        id: cancel.id,
        operationId: cancel.operationId,
        connectionEpoch: this.connectionEpoch,
        accepted: true,
      }));
      return;
    }
    const reconcile = parsed as { type?: unknown; id?: unknown; operationId?: unknown };
    if (
      reconcile.type === "reconcile_operation" &&
      typeof reconcile.id === "string" &&
      typeof reconcile.operationId === "string"
    ) {
      const cached = this.operationResults.get(reconcile.operationId);
      this.socket?.send(JSON.stringify({
        type: "operation_status",
        id: reconcile.id,
        operationId: reconcile.operationId,
        connectionEpoch: this.connectionEpoch,
        state: cached ? "completed" : this.runningOperations.has(reconcile.operationId) ? "running" : "unknown",
        success: cached?.success,
        data: cached?.data,
        error: cached?.error,
        code: cached?.code,
        cancelled: cached?.cancelled,
        undo: cached?.undo,
      }));
      return;
    }
    const msg = parsed as Partial<CommandMessage>;
    if (
      msg.type !== "command" ||
      typeof msg.id !== "string" ||
      typeof msg.operationId !== "string"
    ) return;

    const commandSocket = this.socket;
    const commandEpoch = this.connectionEpoch;
    const commandDataModelId = this.dataModelId;
    const commandMode = this.studioMode;
    // Mirrors the plugin: the target is pinned by DataModel and epoch, not by
    // mode; edit-only commands are refused while this DataModel is running.
    const editOnly = new Set([
      "write_script", "create_script", "patch_script", "create_instance",
      "set_property", "reparent_instance", "delete_instance", "transform_instance",
      "create_ui_tree", "batch_ops", "run_luau", "insert_asset", "install_module", "revert_changes",
    ]).has(msg.command ?? "");
    const editBlocked = editOnly && commandMode !== "edit";
    const targetMismatch =
      msg.protocolVersion !== PROTOCOL_VERSION ||
      msg.target?.projectId !== this.opts.projectId ||
      msg.target?.placeId !== this.opts.placeId ||
      msg.target?.universeId !== this.opts.universeId ||
      msg.target?.dataModelId !== commandDataModelId ||
      msg.target?.connectionEpoch !== commandEpoch;

    if (this.opts.commandDelayMs > 0) {
      this.runningOperations.add(msg.operationId);
      await new Promise((resolve) => setTimeout(resolve, this.opts.commandDelayMs));
    }

    let result: CommandResultShape;
    const cached = this.operationResults.get(msg.operationId);
    if (cached) {
      result = cached;
    } else if (
      targetMismatch
    ) {
      result = { success: false, error: "Command target no longer matches this Studio DataModel." };
    } else if (editBlocked) {
      result = { success: false, code: "playtest_active", error: "Studio is running a playtest, so edits are paused. Stop the playtest, then try again." };
    } else if (this.cancelled.has(msg.id)) {
      result = { success: false, error: "Command cancelled.", code: "cancelled", cancelled: true };
    } else {
      try {
        result = this.dispatch(msg.command ?? "", msg.params ?? {});
      } catch (err) {
        result = { success: false, error: errMsg(err) };
      }
      result.undo = this.undoOutcome(msg.command ?? "", result.success, result.data, msg.operationId);
      if (msg.command !== "performance") this.operationResults.set(msg.operationId, result);
    }
    this.runningOperations.delete(msg.operationId);
    const response: ResultMessage = {
      type: "result",
      id: msg.id,
      operationId: msg.operationId,
      connectionEpoch: commandEpoch,
      success: result.success,
      data: result.data,
      error: result.error,
      code: result.code,
      cancelled: result.cancelled,
      undo: result.undo ?? this.undoOutcome(msg.command ?? "", result.success, result.data),
    };
    if (commandSocket?.readyState === WebSocket.OPEN) {
      commandSocket.send(JSON.stringify(response));
    }
    this.log(`${msg.command} -> ok=${result.success}`);

    if (this.opts.autoReconnectTransitions && result.success && msg.command === "start_playtest_session") {
      this.playtestSessionId = String(msg.params?.sessionId ?? randomUUID());
      this.scheduleReconnect(String(msg.params?.mode ?? "run"));
    } else if (this.opts.autoReconnectTransitions && result.success && msg.command === "stop_playtest_session") {
      this.playtestSessionId = undefined;
      this.scheduleReconnect("edit");
    }
  }

  // ── Command router ──────────────────────────────────────────────────────
  private dispatch(
    command: string,
    p: Record<string, unknown>,
  ): CommandResultShape {
    switch (command) {
      case "get_tree": {
        const root = this.resolvePath(str(p.path) || "Workspace");
        if (!root) return notFound(str(p.path));
        const depth = typeof p.depth === "number" ? p.depth : 3;
        return { success: true, data: this.serializeTree(root, depth, 0) };
      }
      case "get_children": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        return {
          success: true,
          data: inst.children.map((c) => ({
            name: c.name,
            class: c.className,
            path: this.fullName(c),
          })),
        };
      }
      case "get_properties": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        return { success: true, data: this.getProperties(inst, p.properties, p.includeSource === true) };
      }
      case "get_properties_tree": {
        const root = this.resolvePath(str(p.path) || "Workspace");
        if (!root) return notFound(str(p.path));
        const depth = typeof p.depth === "number" ? p.depth : 3;
        return { success: true, data: this.serializePropertiesTree(root, depth, 0, p.properties) };
      }
      case "grep": {
        const query = str(p.query);
        if (!query) return { success: false, error: "Missing query." };
        const caseSensitive = p.caseSensitive === true;
        let scriptRoots: MockInstance[];
        if (p.path != null && str(p.path) !== "") {
          const root = this.resolvePath(str(p.path));
          if (!root) return notFound(str(p.path));
          scriptRoots = [root];
        } else {
          scriptRoots = [...this.roots.values()];
        }
        const needle = caseSensitive ? query : query.toLowerCase();
        const matches: Array<{ path: string; line: number; text: string }> = [];
        const maxResults = 200;
        let scanned = 0;
        let truncated = false;
        const visit = (inst: MockInstance): void => {
          if (truncated) return;
          if (inst.source !== undefined) {
            scanned++;
            const lines = inst.source.split("\n");
            for (let i = 0; i < lines.length; i++) {
              const line = lines[i]!;
              const hay = caseSensitive ? line : line.toLowerCase();
              if (hay.includes(needle)) {
                matches.push({ path: this.fullName(inst), line: i + 1, text: line });
                if (matches.length >= maxResults) {
                  truncated = true;
                  return;
                }
              }
            }
          }
          for (const child of inst.children) {
            visit(child);
            if (truncated) return;
          }
        };
        for (const root of scriptRoots) {
          visit(root);
          if (truncated) break;
        }
        return { success: true, data: { matches, truncated, scanned } };
      }
      case "read_script": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        if (inst.source === undefined)
          return { success: false, error: `${inst.name} is not a script.` };
        const lines = inst.source.split("\n");
        const sourceRevision = createHash("sha256").update(inst.debugId + "\n" + inst.source).digest("hex");
        if (p.expectedRevision && p.expectedRevision !== sourceRevision) return {success: false, error: "Script changed since the observed revision."};
        const requestedStart = Number(p.startLine);
        const requestedEnd = Number(p.endLine);
        if (Number.isFinite(requestedStart) || Number.isFinite(requestedEnd)) {
          const startLine = Math.max(1, Number.isFinite(requestedStart) ? Math.trunc(requestedStart) : 1);
          const endLine = Math.min(
            lines.length,
            Number.isFinite(requestedEnd) ? Math.trunc(requestedEnd) : lines.length,
          );
          const cap = Math.max(1, Math.min(16_000, Number(p.maxCharacters) || 16_000));
          const selected: string[] = [];
          let bytes = 0, actualEnd = startLine - 1, partialLine = false, nextChar: number | undefined;
          for (let index = startLine; index <= endLine; index++) {
            const line = lines[index - 1]!, buffer = Buffer.from(line);
            if (!selected.length && (buffer.length > cap || p.startChar)) {
              const offset = Math.max(1, Number(p.startChar) || 1);
              if (!Number.isInteger(offset) || offset > buffer.length + 1 || buffer[offset - 1]! >= 128 && buffer[offset - 1]! < 192) return {success: false, error: "startChar must be a valid UTF-8 boundary."};
              let last = Math.min(buffer.length, offset + cap - 1);
              while (last >= offset && last < buffer.length && buffer[last]! >= 128 && buffer[last]! < 192) last--;
              if (last < offset && offset <= buffer.length) return {success: false, error: "Read bound is too small for this UTF-8 character."};
              selected.push(buffer.subarray(offset - 1, last).toString("utf8"));
              partialLine = offset > 1 || last < buffer.length;
              nextChar = last < buffer.length ? last + 1 : undefined;
              actualEnd = index; break;
            }
            if (bytes + buffer.length + 1 > cap) break;
            selected.push(line); bytes += buffer.length + 1; actualEnd = index;
          }
          return {
            success: true,
            data: {
              path: this.fullName(inst),
              className: inst.className,
              source: selected.join("\n"),
              startLine,
              endLine: actualEnd, partialLine, nextChar,
              totalLines: lines.length,
              sourceRevision,
            },
          };
        }
        return {
          success: true,
          data: { path: this.fullName(inst), className: inst.className, source: inst.source, sourceRevision },
        };
      }
      case "select_instance": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        this.selection = [inst];
        return {success: true, data: {path: this.fullName(inst), selected: true}};
      }
      case "get_selection":
        return {success: true, data: {items: this.selection.map((inst) => ({path: this.fullName(inst), className: inst.className})), count: this.selection.length}};
      case "get_project_map": {
        const scripts: Array<{path: string; class: string; lines: number}> = [];
        const count = (inst: MockInstance): number => inst.children.reduce((total, child) => total + 1 + count(child), 0);
        const collect = (inst: MockInstance) => {
          if (inst.source !== undefined) scripts.push({path: this.fullName(inst), class: inst.className, lines: inst.source ? inst.source.split("\n").length : 0});
          for (const child of inst.children) collect(child);
        };
        for (const root of this.roots.values()) collect(root);
        const limit = Math.max(1, Math.min(500, Number(p.maxScripts) || 200));
        return {success: true, data: {
          placeName: "MockPlace",
          services: [...this.roots.values()].map((root) => ({name: root.name, children: root.children.length, descendants: count(root)})),
          scripts: scripts.slice(0, limit), scriptCount: scripts.length,
          selection: this.selection.map((inst) => ({path: this.fullName(inst), class: inst.className})), openScript: null,
        }};
      }
      case "run_luau": {
        // The mock cannot run Luau; it understands one test form,
        // `error("...")`, and otherwise echoes the code length.
        const code = str(p.code);
        const failure = /^\s*error\("([^"]*)"\)/.exec(code);
        if (failure) return {success: false, error: `Luau error (all changes from this snippet were undone): ${failure[1]}`, data: {output: []}};
        return {success: true, data: {output: [`ran ${code.length} characters`], returned: [], truncated: false}};
      }
      case "insert_asset": {
        const id = Number(p.assetId);
        const parent = this.resolvePath(str(p.parentPath) || "Workspace");
        if (!parent) return notFound(str(p.parentPath));
        if (!Number.isInteger(id) || id <= 0) return {success: false, error: "assetId must be a positive whole number."};
        const model = newInstance("Model", `Asset${id}`);
        this.parentTo(model, parent);
        // The stand-in asset carries one script and one package link, as free models often do.
        const kept = p.keepScripts === true;
        return {success: true, data: {assetId: id, inserted: [{path: this.fullName(model), className: "Model"}],
          revert: [this.createRevertRecord(model)],
          removed: {scripts: kept ? 0 : 1, packageLinks: 1, scriptNames: kept ? [] : ["Loader (Script)"]}, keptScripts: kept ? 1 : 0,
          // An odd asset id stands in for a free model whose script pulls in more code by id.
          suspicious: id % 2 === 1 ? {count: 1, scripts: [{name: "Loader", className: "Script", reasons: ["loads another asset's code by id (require with a number)"]}]} : {count: 0, scripts: []}}};
      }
      case "install_module": {
        // Mirrors plugin/src/ModuleTools.luau: build, refuse someone else's code, keep or replace Wright's own.
        const tree = p.tree as { name?: unknown } | undefined;
        const meta = (p.meta ?? {}) as Record<string, unknown>;
        if (!tree || typeof tree.name !== "string" || typeof meta.id !== "string") return {success: false, error: "install_module needs a tree and meta.id."};
        const path = str(p.parentPath);
        let parent = this.resolvePath(path);
        const createdParents: MockInstance[] = [];
        if (!parent && p.createMissing === true) {
          const parts = path.split(".");
          for (let count = parts.length - 1; count >= 1 && !parent; count--) {
            const found = this.resolvePath(parts.slice(0, count).join("."));
            if (!found) continue;
            let base: MockInstance = found;
            for (const name of parts.slice(count)) {
              let next: MockInstance | undefined = base.children.find((child) => child.name === name);
              if (!next) { next = newInstance("Folder", name); this.parentTo(next, base); createdParents.push(next); }
              base = next;
            }
            parent = base;
          }
        }
        if (!parent) return notFound(path);
        const existing = parent.children.find((child) => child.name === tree.name);
        if (existing) {
          const data = {path: this.fullName(existing), className: existing.className, version: existing.attributes.WrightModuleVersion, unmodified: true};
          if (p.onExisting === "keep") return {success: true, data: {...data, kept: true}};
          if (existing.attributes.WrightModule !== meta.id) return {success: false, code: "name_taken", error: `${this.fullName(existing)} already exists and Wright did not install it, so it was left alone.`};
          if (p.onExisting !== "replace") return {success: true, data: {...data, alreadyInstalled: true}};
          parent.children = parent.children.filter((child) => child !== existing);
        }
        let scripts = 0;
        const flagged: Array<{name: string; className: string; reasons: string[]}> = [];
        const build = (spec: Record<string, unknown>): MockInstance => {
          const inst = newInstance(String(spec.className), String(spec.name));
          if (typeof spec.source === "string") {
            inst.source = spec.source;
            scripts++;
            if (p.scan === true && /loadstring|require\s*\(?\s*\d{4,}/.test(spec.source)) flagged.push({name: inst.name, className: inst.className, reasons: ["runs text as code (loadstring)"]});
          }
          for (const child of Array.isArray(spec.children) ? spec.children as Array<Record<string, unknown>> : []) this.parentTo(build(child), inst);
          return inst;
        };
        const root = build(tree as Record<string, unknown>);
        root.attributes = {WrightModule: meta.id, WrightModuleVersion: String(meta.version ?? ""), WrightModuleSource: String(meta.source ?? ""), WrightModuleHash: String(meta.hash ?? "")};
        this.parentTo(root, parent);
        let licencePath: string | undefined;
        let licenceFolder: MockInstance | undefined;
        let licenceValue: MockInstance | undefined;
        const licence = p.licence as {name?: unknown; text?: unknown} | null | undefined;
        if (licence && typeof licence.name === "string" && typeof licence.text === "string") {
          let folder = parent.children.find((child) => child.name === "_Licenses");
          if (!folder) { folder = newInstance("Folder", "_Licenses"); this.parentTo(folder, parent); licenceFolder = folder; }
          let value = folder.children.find((child) => child.name === licence.name);
          if (!value) { value = newInstance("StringValue", licence.name); this.parentTo(value, folder); licenceValue = value; }
          value.properties.Value = licence.text;
          licencePath = this.fullName(value);
        }
        let revert: RevertRecord[] | undefined;
        if (!existing) {
          revert = [
            ...createdParents.map((inst) => this.createRevertRecord(inst)),
            this.createRevertRecord(root),
          ];
          const licenceRoot = licenceFolder ?? licenceValue;
          if (licenceRoot) revert.push(this.createRevertRecord(licenceRoot));
        }
        return {success: true, data: {path: this.fullName(root), className: root.className, scripts, replaced: !!existing, licencePath,
          ...(revert ? { revert } : {}),
          suspicious: {count: flagged.length, scripts: flagged}}};
      }
      case "list_modules": {
        const wanted = new Set(Array.isArray(p.names) ? (p.names as unknown[]).filter((name): name is string => typeof name === "string") : []);
        const modules: Array<Record<string, unknown>> = [];
        const byName: Array<Record<string, unknown>> = [];
        const walk = (inst: MockInstance, insideModule: boolean) => {
          const id = inst.attributes.WrightModule;
          if (typeof id === "string") modules.push({path: this.fullName(inst), id, version: inst.attributes.WrightModuleVersion, className: inst.className});
          else if (!insideModule && wanted.has(inst.name) && inst.className === "ModuleScript") byName.push({path: this.fullName(inst), name: inst.name});
          for (const child of inst.children) walk(child, insideModule || typeof id === "string");
        };
        for (const service of ["ReplicatedStorage", "ServerScriptService", "ServerStorage", "ReplicatedFirst", "StarterPlayer"]) {
          const found = this.resolvePath(service);
          if (found) for (const child of found.children) walk(child, false);
        }
        return {success: true, data: {modules, byName}};
      }
      case "resolve_decal_image": {
        const id = Number(p.assetId);
        if (!Number.isInteger(id) || id <= 0) return {success: false, error: "assetId must be a positive whole number."};
        return {success: true, data: {assetId: id, imageId: id - 1}};
      }
      case "list_scripts": {
        const rows: Array<Record<string, unknown>> = [];
        const collect = (inst: MockInstance) => {
          if (inst.source !== undefined) rows.push({path: this.fullName(inst), name: inst.name, class: inst.className,
            lines: inst.source.split("\n").length, bytes: Buffer.byteLength(inst.source), sourceRevision: createHash("sha256").update(inst.debugId + "\n" + inst.source).digest("hex")});
          for (const child of inst.children) collect(child);
        };
        if (p.path && p.path !== "game") { const root = this.resolvePath(str(p.path)); if (!root) return notFound(str(p.path)); collect(root); }
        else for (const root of this.roots.values()) collect(root);
        const offset = Math.max(0, Number(p.cursor) || 0), limit = Math.max(1, Math.min(50, Number(p.limit) || 50));
        return {success: true, data: {items: rows.slice(offset, offset + limit), total: rows.length, complete: offset + limit >= rows.length, nextCursor: offset + limit < rows.length ? String(offset + limit) : undefined}};
      }
      case "search_instances": {
        const query = str(p.query).trim().toLowerCase();
        const limit = Math.max(1, Math.min(60, Number(p.limit) || 30));
        const matches: Array<{ score: number; inst: MockInstance }> = [];
        const visit = (inst: MockInstance): void => {
          const name = inst.name.toLowerCase();
          const className = inst.className.toLowerCase();
          const path = this.fullName(inst).toLowerCase();
          let score: number | null = null;
          if (!query) score = inst.parent ? null : 0;
          else if (name === query) score = 0;
          else if (name.startsWith(query)) score = 10 + Math.min(name.length - query.length, 20);
          else if (name.includes(query)) score = 30 + name.indexOf(query);
          else if (className === query) score = 45;
          else if (className.startsWith(query)) score = 50;
          else if (className.includes(query)) score = 60;
          else if (path.includes(query)) score = 80 + Math.min(path.indexOf(query), 40);
          if (score !== null) matches.push({ score, inst });
          for (const child of inst.children) visit(child);
        };
        for (const root of this.roots.values()) visit(root);
        matches.sort((a, b) => a.score - b.score || a.inst.name.localeCompare(b.inst.name) || this.fullName(a.inst).localeCompare(this.fullName(b.inst)));
        return {
          success: true,
          data: {
            query,
            indexed: matches.length,
            items: matches.slice(0, limit).map(({ inst }) => this.referenceFor(inst)),
          },
        };
      }
      case "resolve_references": {
        const references = Array.isArray(p.references) ? p.references.slice(0, 20) : [];
        return {
          success: true,
          data: {
            items: references.map((value, index) => {
              const reference = value && typeof value === "object" ? value as Record<string, unknown> : {};
              const debugId = str(reference.debugId);
              const path = str(reference.path);
              let inst: MockInstance | null = null;
              for (const root of this.roots.values()) {
                const stack = [root];
                while (stack.length > 0) {
                  const candidate = stack.pop()!;
                  if ((debugId && candidate.debugId === debugId) || (!debugId && path && this.fullName(candidate) === path)) {
                    inst = candidate;
                    break;
                  }
                  stack.push(...candidate.children);
                }
                if (inst) break;
              }
              return inst
                ? { ...this.referenceFor(inst), index: index + 1, status: "resolved" }
                : { index: index + 1, status: "missing", path, name: str(reference.name), className: str(reference.className) };
            }),
          },
        };
      }
      case "write_script": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        if (inst.source === undefined)
          return { success: false, error: `${inst.name} is not a script.` };
        if (p.expectedSource !== undefined && p.expectedSource !== inst.source)
          return { success: false, error: "Script changed after preflight. Nothing was written; read the current source before retrying." };
        inst.source = str(p.source);
        return {
          success: true,
          data: { path: this.fullName(inst), className: inst.className, lines: lineCount(inst.source), afterSource: inst.source,
            sourceRevision: createHash("sha256").update(inst.debugId + "\n" + inst.source).digest("hex"), revert: [this.sourceRevertRecord(inst)] },
        };
      }
      case "create_script": {
        const parent = this.resolvePath(str(p.parentPath));
        if (!parent) return notFound(str(p.parentPath));
        const scriptType = str(p.scriptType) || "Script";
        if (!SCRIPT_CLASSES.has(scriptType))
          return { success: false, error: `Invalid scriptType: ${scriptType}` };
        const s = newInstance(scriptType, str(p.name) || "Script");
        s.source = str(p.source);
        this.parentTo(s, parent);
        return { success: true, data: { path: this.fullName(s), className: s.className, afterSource: s.source,
          sourceRevision: createHash("sha256").update(s.debugId + "\n" + s.source).digest("hex"), revert: [this.createRevertRecord(s)] } };
      }
      case "patch_script": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        if (inst.source === undefined)
          return { success: false, error: `${inst.name} is not a script.` };
        if (p.expectedSource !== undefined && p.expectedSource !== inst.source)
          return { success: false, error: "Script changed after preflight. Nothing was written; read the current source before retrying." };
        const patches = Array.isArray(p.patches)
          ? (p.patches as Array<{ old: string; new: string }>)
          : [];
        let working = inst.source;
        for (let i = 0; i < patches.length; i++) {
          const patch = patches[i]!;
          const idx = working.indexOf(patch.old);
          if (!patch.old || idx >= 0 && working.indexOf(patch.old, idx + 1) >= 0) return {success: false, error: `Patch ${i + 1}: target text is ambiguous. No patches were committed.`};
          if (idx === -1)
            return {
              success: false,
              error: `Patch ${i + 1}: target text not found.`,
            };
          working =
            working.slice(0, idx) +
            patch.new +
            working.slice(idx + patch.old.length);
        }
        inst.source = working;
        return {
          success: true,
          data: { path: this.fullName(inst), className: inst.className, patches: patches.length, afterSource: inst.source, revert: [this.sourceRevertRecord(inst)] },
        };
      }
      case "transform_instance": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        if (!SPATIAL_CLASSES.has(inst.className)) return {success:false,error:"transform_instance requires a Part or Model."};
        const frameOf = (target: MockInstance) => mockFrame(target.properties[target.className==="Model"?"WorldPivot":"CFrame"],target.properties.Position);
        const beforePivot = this.pivotComponents(inst);
        const previous = frameOf(inst), next = transformMockFrame(previous,p);
        const apply = (target:MockInstance,frame:ReturnType<typeof frameOf>) => {
          target.properties[target.className==="Model"?"WorldPivot":"CFrame"]=serializeMockFrame(frame);
          if(target.className!=="Model") { const [x,y,z]=frame.position; target.properties.Position={__type:"Vector3",x,y,z}; }
        };
        const moveChildren = (target:MockInstance) => { for(const child of target.children) {
          if(SPATIAL_CLASSES.has(child.className)) apply(child,moveMockDescendant(previous,next,frameOf(child)));
          moveChildren(child);
        }};
        if(inst.className==="Model") moveChildren(inst);
        apply(inst,next);
        return {success:true,data:{path:this.fullName(inst),transform:describeMockFrame(next),undo:{recordingId:"mock-transform"},
          revert:[{kind:"pivot",target:this.revertTarget(inst),before:beforePivot,after:this.pivotComponents(inst)}]}};
      }
      case "create_instance": {
        const parent = this.resolvePath(str(p.parentPath));
        if (!parent) return notFound(str(p.parentPath));
        const className = str(p.className);
        if (!className)
          return { success: false, error: "Missing className." };
        const normalized = this.normalizeProperties(className, (p.properties as Record<string, unknown>) ?? {});
        if (normalized.error) return {success: false, error: normalized.error};
        const props = normalized.props;
        const nestedAttributes = props.Attributes;
        delete props.Attributes;
        const attributes = (p.attributes as Record<string, unknown> | undefined) ??
          (nestedAttributes && typeof nestedAttributes === "object"
            ? nestedAttributes as Record<string, unknown>
            : {});
        const requestedName = String(props.Name ?? className);
        const behavior = p.existingBehavior ?? "create";
        if (!["skip", "error", "create"].includes(String(behavior))) {
          return {success: false, error: "existingBehavior must be skip, error or create."};
        }
        if (behavior !== "create") {
          const matches = parent.children.filter((child) => child.name === requestedName);
          const candidates = matches.map((child) => {
            let mismatch: string | undefined = child.className === className ? undefined : "class differs";
            if (!mismatch) {
              for (const [key, value] of Object.entries(props)) {
                if (key === "Parent") continue;
                const expected = this.deserializeValue(value, this.getPropertyContextType(className, key));
                if (!valuesEqual(this.propertyResultValue(child, key), expected)) {
                  mismatch = `${key} differs`;
                  break;
                }
              }
            }
            if (!mismatch) {
              for (const [key, value] of Object.entries(attributes)) {
                if (!valuesEqual(child.attributes[key], this.deserializeValue(value))) {
                  mismatch = `attribute ${key} differs`;
                  break;
                }
              }
            }
            return {child, mismatch};
          });
          const exactMatches = candidates.filter((item) => !item.mismatch);
          if (matches.length && (behavior === "error" || exactMatches.length !== 1)) {
            const reason = behavior === "error" ? "A child with this name already exists."
              : exactMatches.length > 1 ? "Multiple children match the requested name, class, properties and attributes."
              : "Existing children do not match the requested class, properties or attributes.";
            const paths = candidates.slice(0, 8).map(({child, mismatch}) => `${this.fullName(child)} (${child.className}${mismatch ? `; ${mismatch}` : ""})`).join(", ");
            return {success: false, code: "instance_conflict", data: {unmodified: true, candidates: candidates.slice(0, 8).map(({child}) => this.fullName(child))}, error: `${reason} No changes made. Existing: ${paths}. Use an existing path, a distinct Name, or existingBehavior='create' for intentional duplicates.`};
          }
          const existing = exactMatches[0]?.child;
          if (existing) {
            const existingPath = this.fullName(existing);
            return {
              success: true,
              data: {
                path: existingPath,
                className: existing.className,
                created: false,
                skipped: true,
                before: { exists: true, path: existingPath },
                after: {
                  exists: true,
                  path: existingPath,
                  properties: this.requestedProperties(existing, props),
                  attributes: this.requestedAttributes(existing, attributes),
                },
                verification: {
                  exists: true,
                  classMatches: existing.className === className,
                  parentMatches: existing.parent === parent,
                },
              },
            };
          }
        }
        const inst = newInstance(className, className);
        for (const [key, val] of Object.entries(props)) {
          if (key === "Parent") continue;
          if (key === "Name") inst.name = String(val);
          else {
            const contextType = this.getPropertyContextType(className, key);
            inst.properties[key] = this.deserializeValue(val, contextType);
          }
        }
        for (const [key, value] of Object.entries(attributes)) {
          inst.attributes[key] = this.deserializeValue(value);
        }
        this.parentTo(inst, parent);
        return {
          success: true,
          data: {
            path: this.fullName(inst),
            created: true,
            skipped: false,
            recordingId: `mock-recording:${randomUUID()}`,
            revert: [this.createRevertRecord(inst)],
            before: { exists: false },
            after: {
              exists: true,
              path: this.fullName(inst),
              properties: this.requestedProperties(inst, props),
              attributes: this.requestedAttributes(inst, attributes),
            },
            verification: {
              exists: inst.parent === parent,
              classMatches: inst.className === className,
              parentMatches: inst.parent === parent,
            },
          },
        };
      }
      case "set_property": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        const normalized = this.normalizeProperties(inst.className, {[str(p.property)]: p.value});
        if (normalized.error) return {success: false, error: normalized.error};
        const prop = Object.keys(normalized.props)[0]!;
        const before = this.propertyResultValue(inst, prop);
        const beforeParent = inst.parent;
        const beforeName = inst.name;
        const beforePath = this.fullName(inst);
        const contextType = this.getPropertyContextType(inst.className, prop);
        const value = this.deserializeValue(normalized.props[prop], contextType);
        if (prop === "Name") inst.name = String(value);
        else if (prop === "Parent") {
          const target = typeof value === "string" ? this.resolvePath(value) : null;
          if (!target && value != null) return {success:false,error:"Property 'Parent' expects an Instance path that was not found."};
          this.setMockParent(inst, target);
        }
        else if (prop === "Source" && inst.source !== undefined)
          inst.source = String(value);
        else inst.properties[prop] = value;
        const records: RevertRecord[] = [];
        if ((prop === "Name" || prop === "Parent") && beforeParent && inst.parent) {
          records.push({kind:"move",target:this.revertTarget(inst),fromParent:this.revertTarget(beforeParent),fromName:beforeName,fromPath:beforePath,toParent:this.revertTarget(inst.parent),toName:inst.name});
        } else if (prop !== "Name" && prop !== "Parent" && prop !== "Source") {
          records.push({kind:"property",target:this.revertTarget(inst),property:prop,before,after:this.propertyResultValue(inst,prop)});
        }
        return {
          success: true,
          data: {
            path: this.fullName(inst),
            property: prop,
            recordingId: `mock-recording:${randomUUID()}`,
            before: { [prop]: before },
            after: { [prop]: this.propertyResultValue(inst, prop) },
            verification: { readable: true },
            ...(records.length ? { revert: records } : {}),
          },
        };
      }
      case "reparent_instance": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        const newParent = this.resolvePath(str(p.newParentPath));
        if (!newParent) return notFound(str(p.newParentPath));
        // Reject self/descendant cycles
        let cursor: MockInstance | null = newParent;
        while (cursor) {
          if (cursor === inst) {
            return {
              success: false,
              error: "Cannot parent an instance to itself or one of its own descendants.",
            };
          }
          cursor = cursor.parent;
        }
        const fromParent = inst.parent;
        const fromName = inst.name;
        const fromPath = this.fullName(inst);
        if (p.newName) inst.name = String(p.newName);
        this.setMockParent(inst, newParent);
        const records: RevertRecord[] = fromParent ? [{kind:"move",target:this.revertTarget(inst),fromParent:this.revertTarget(fromParent),fromName,fromPath,toParent:this.revertTarget(newParent),toName:inst.name}] : [];
        return { success: true, data: { path: this.fullName(inst), oldPath: str(p.path), ...(records.length ? { revert: records } : {}) } };
      }
      case "delete_instance": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        const fullPath = this.fullName(inst);
        const parent = inst.parent;
        const name = inst.name;
        const target = this.revertTarget(inst, fullPath);
        const parentTarget = parent ? this.revertTarget(parent) : undefined;
        this.setMockParent(inst, null);
        this.revertHold(inst);
        const records: RevertRecord[] = parentTarget ? [{kind:"delete",target,parent:parentTarget,name}] : [];
        return { success: true, data: { path: fullPath, ...(records.length ? { revert: records } : {}) } };
      }
      case "__unsafe_run_code_removed": {
        return {
          success: true,
          data: { result: "(mock — run_code not executed)" },
        };
      }
      // ── Diagnostics (mock stubs) ──────────────────────────────────────────
      case "scan_scripts": {
        // Walk all scripts and do a basic check
        let checked = 0;
        const results: Array<{
          scriptPath: string;
          className: string;
          issues: Array<{ kind: string; line: number; message: string }>;
        }> = [];
        const visit = (inst: MockInstance): void => {
          if (inst.source !== undefined) {
            checked++;
            // In mock mode, just report empty results (no real Luau compiler)
          }
          for (const child of inst.children) visit(child);
        };
        for (const root of this.roots.values()) visit(root);
        return {
          success: true,
          data: { checked, withIssues: results.length, totalIssues: 0, results },
        };
      }
      case "scan_script": {
        const inst = this.resolvePath(str(p.path));
        if (!inst) return notFound(str(p.path));
        if (inst.source === undefined)
          return { success: false, error: `${inst.name} is not a script.` };
        return {
          success: true,
          data: {
            scriptPath: this.fullName(inst),
            className: inst.className,
            issues: [],
          },
        };
      }
      // ── Playtest lifecycle (mock stubs) ───────────────────────────────────
      case "get_studio_mode":
        return { success: true, data: { mode: this.studioMode } };
      case "performance": {
        if (this.studioMode !== "edit" || p.target !== "edit" || p.view !== "inventory") {
          return this.runtime.profile(p, this.studioMode === "edit" ? "edit" : "server", this.playtestSessionId);
        }
        const root = this.resolvePath(str(p.root));
        if (!root) return notFound(str(p.root));
        const hash = (v: unknown) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
        const items: ProfileItem[] = [];
        const queue = [root];
        for (const inst of queue) {
          if (items.length === 2000) break;
          const fields: Record<string, string> = {};
          if (inst.source !== undefined) fields.Source = hash(inst.source);
          for (const [key, value] of Object.entries(inst.properties)) if (key !== "Name") fields[key] = hash(value);
          items.push({ id: inst.debugId, parent: inst.parent?.debugId ?? "", class: inst.className,
            path: this.fullName(inst), name: hash(inst.name), fields });
          for (const child of inst.children) queue.push(child);
        }
        return { success: true, data: { kind: "inventory", target: "edit", capturedAt: Date.now(), notes: ["Mock Studio."],
          sections: {}, inventory: { root: root.debugId, items, truncated: queue.length > items.length } } };
      }
      case "start_playtest_session":
        this.editDataModelId = this.dataModelId;
        this.studioMode = str(p.mode) || "run";
        this.playtestSessionId = str(p.sessionId) || randomUUID();
        this.runtime.reset(this.playtestSessionId, p.profile);
        return {
          success: true,
          data: {
            status: "playtest_started",
            mode: this.studioMode,
            sessionId: this.playtestSessionId,
            ready: true,
          },
        };
      case "stop_playtest_session":
        this.studioMode = "edit";
        return {
          success: true,
          data: {
            duration: 0,
            mode: "edit",
            active: false,
            adopted: false,
            errorCount: 0,
            logCount: 0,
            warningCount: 0,
            errors: [],
          },
        };
      case "get_playtest_output":
        return {
          success: true,
          data: {
            errors: [],
            logs: [],
            active: this.studioMode !== "edit",
            duration: 0,
            mode: this.studioMode,
            adopted: false,
          },
        };
      case "create_ui_tree": {
        let tree = p.tree as any;
        if (typeof tree === "string") {
          try {
            tree = JSON.parse(tree);
          } catch (e) {
            return { success: false, error: "JSON parse error: " + String(e) };
          }
        }
        const parentPath = str(p.parentPath) || "StarterGui";
        const parent = this.resolvePath(parentPath);
        if (!parent) return notFound(parentPath);

        try {
          this.validateTreeProperties(tree, "tree");
          const created = this.buildTree(tree, parent);
          const count = 1 + this.countDescendants(created);
          return {
            success: true,
            data: {
              path: this.fullName(created),
              instanceCount: count,
              revert: [this.createRevertRecord(created)],
              display: `Created UI tree '${created.name}' (${count} instances) under ${this.fullName(parent)}`,
            },
          };
        } catch (err) {
          return { success: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "revert_changes":
        return this.revertChanges(p);
      case "batch_ops": {
        let ops = p.ops;
        if (typeof ops === "string") {
          try {
            ops = JSON.parse(ops);
          } catch (e) {
            return { success: false, error: "JSON parse error: " + String(e) };
          }
        }
        if (!Array.isArray(ops)) {
          return { success: false, error: "Ops must be an array." };
        }
        if (ops.some((op) => op?.tool === "performance")) return { success: false, error: "Cannot profile in an edit batch." };

        // Topo-sort ops by explicit 'after' dependencies (mirrors plugin BatchTools)
        const opById: Record<string, any> = {};
        for (const op of ops) {
          if (op.id != null) opById[String(op.id)] = op;
        }
        const sortedOps: any[] = [];
        const visitedOps = new Set<any>();
        const processingOps = new Set<any>();
        const visitOp = (op: any): void => {
          if (visitedOps.has(op)) return;
          if (processingOps.has(op)) throw new Error(`Circular dependency in batch op '${op.id}'`);
          processingOps.add(op);
          if (op.after != null) {
            const dep = opById[String(op.after)];
            if (!dep) throw new Error(`Op '${op.id}' depends on unknown op '${op.after}'`);
            visitOp(dep);
          }
          processingOps.delete(op);
          visitedOps.add(op);
          sortedOps.push(op);
        };
        try {
          for (const op of ops) visitOp(op);
        } catch (e) {
          return { success: false, error: errMsg(e) };
        }

        const results: Record<string, any> = {};
        const resolveRefs = (params: any): any => {
          if (params == null) return params;
          if (typeof params === "string" && params.startsWith("$")) {
            const dotIdx = params.indexOf(".", 1);
            const refId = dotIdx === -1 ? params.slice(1) : params.slice(1, dotIdx);
            const suffix = dotIdx === -1 ? "" : params.slice(dotIdx);
            if (results[refId]?.success && results[refId]?.data?.path) {
              return results[refId].data.path + suffix;
            }
            return params;
          }
          if (typeof params === "object") {
            if (Array.isArray(params)) {
              return params.map(resolveRefs);
            }
            const resolved: Record<string, any> = {};
            for (const [k, v] of Object.entries(params)) {
              resolved[k] = resolveRefs(v);
            }
            return resolved;
          }
          return params;
        };

        let successCount = 0;
        let failedAt: string | null = null;
        let failedError: string | null = null;
        let failedResolvedParams: any = null;
        const summaries: string[] = [];
        const operations: Array<Record<string, unknown>> = [];
        const reverts: RevertRecord[] = [];
        let incompleteRevert = false;

        for (const op of sortedOps) {
          const resolvedParams = resolveRefs(op.params || {});
          const res = this.dispatch(op.tool, resolvedParams);
          results[op.id] = res;

          if (res.success) {
            successCount++;
            const innerRevert = res.data && typeof res.data === "object" ? (res.data as {revert?: unknown}).revert : undefined;
            if (Array.isArray(innerRevert)) reverts.push(...innerRevert as RevertRecord[]);
            else if (!(res.data && typeof res.data === "object" && ((res.data as {skipped?: unknown}).skipped || (res.data as {unmodified?: unknown}).unmodified))) incompleteRevert = true;
            const resultPath = res.data && typeof res.data === "object" && "path" in res.data
              ? String(res.data.path)
              : undefined;
            const pathStr = resultPath ? ` → ${resultPath}` : "";
            summaries.push(`+ ${op.id} ${op.tool}${pathStr}`);
            operations.push({
              id: String(op.id),
              tool: String(op.tool),
              ok: true,
              path: resultPath,
              display: res.data && typeof res.data === "object" && "display" in res.data
                ? String(res.data.display)
                : undefined,
            });
          } else {
            failedAt = op.id;
            failedError = res.error || "failed";
            failedResolvedParams = resolvedParams;
            summaries.push(`- ${op.id} ${op.tool}: ${failedError}`);
            operations.push({
              id: String(op.id),
              tool: String(op.tool),
              ok: false,
              display: failedError,
              rolledBack: true,
            });
            break;
          }
        }

        let summary: string;
        if (failedAt != null) {
          const paramsStr = failedResolvedParams != null
            ? JSON.stringify(failedResolvedParams).slice(0, 200)
            : "(unavailable)";
          summary = `Batch: 0/${ops.length} applied — ALL rolled back, world is unchanged.`
            + `\nBatch halted at op '${failedAt}': ${failedError}`
            + `\nResolved params of failing op: ${paramsStr}`
            + `\n${successCount} ops completed before failure (also rolled back):\n${summaries.join("\n")}`;
        } else {
          summary = `Batch: ${successCount}/${ops.length} succeeded\n${summaries.join("\n")}`;
        }

        if (failedAt != null) {
          for (const record of reverts) {
            if (record.kind !== "delete" || !record.target.token) continue;
            const inst = this.revertTokenToInstance.get(record.target.token);
            if (inst) this.revertHeld.delete(inst);
          }
          for (const operation of operations) operation.rolledBack = true;
          return {
            success: false,
            error: summary,
            data: {
              operations,
              rolledBack: true,
              completedBeforeRollback: successCount,
              totalPlanned: ops.length,
              failedAt,
            },
          };
        }
        return {
          success: true,
          data: {
            ok: true,
            display: summary,
            successCount,
            totalCount: ops.length,
            operations,
            ...(incompleteRevert ? {} : { revert: reverts }),
            rolledBack: false,
          },
        };
      }
      default:
        return this.runtime.handle(command, p, { mode: this.studioMode, peer: false })
          ?? { success: false, error: `Unknown command: ${command}` };
    }
  }

  // ── DataModel helpers ─────────────────────────────────────────────────────
  private parentTo(inst: MockInstance, parent: MockInstance): void {
    inst.parent = parent;
    parent.children.push(inst);
  }

  private normalizeProperties(className: string, props: Record<string, unknown>): {props: Record<string, unknown>; error?: string} {
    const normalized = normalizeUiPropertyValues(props, className);
    // The mock has no engine reflection. Do not invent a generic Color3 member.
    if (!normalized.error && Object.hasOwn(normalized.props, "Color3") && !["Decal", "Texture"].includes(className)) {
      return {...normalized, error: `${className} has no Color3 property. Inspect its writable properties with get_properties.`};
    }
    return normalized;
  }

  private validateTreeProperties(node: any, path: string): void {
    if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error(`${path} must be a UI node object.`);
    const className = node.class ?? node.className ?? node.ClassName ?? node.type;
    if (typeof className !== "string" || !className) throw new Error(`${path}.class must be a Roblox class name.`);
    const props = node.props ?? node.properties ?? {};
    if (!props || typeof props !== "object" || Array.isArray(props)) throw new Error(`${path}.props must be an object.`);
    const normalized = this.normalizeProperties(className, props);
    if (normalized.error) throw new Error(`${path}.props: ${normalized.error}`);
    if (node.children != null) {
      if (typeof node.children !== "object") throw new Error(`${path}.children must contain UI nodes.`);
      for (const [key, child] of Object.entries(node.children)) this.validateTreeProperties(child, `${path}.children.${key}`);
    }
  }

  private buildTree(node: any, parent: MockInstance, keyName?: string): MockInstance {
    const className = [str(node.class), str(node.className), str(node.ClassName), str(node.type)]
      .find((candidate) => candidate.length > 0) ?? "";
    if (!className) throw new Error("Node missing 'class' field.");
    const props = this.normalizeProperties(className, node.props ?? node.properties ?? {}).props;
    const name = String(props?.Name ?? node.name ?? keyName ?? className);
    const inst = newInstance(className, name);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (k !== "Parent" && k !== "Name") {
          const contextType = this.getPropertyContextType(className, k);
          inst.properties[k] = this.deserializeValue(v, contextType);
        }
      }
    }
    this.parentTo(inst, parent);
    if (node.children) {
      for (const [childKey, childNode] of Object.entries(node.children)) {
        this.buildTree(childNode, inst, (childNode as any)?.name ?? childKey);
      }
    }
    return inst;
  }

  private countDescendants(inst: MockInstance): number {
    let count = 0;
    for (const child of inst.children) {
      count += 1 + this.countDescendants(child);
    }
    return count;
  }

  private resolvePath(path: string): MockInstance | null {
    if (!path) return null;
    if (path.startsWith("/")) {
      const segments = path.slice(1).split("/");
      const rootName = decodeURIComponent(segments[0] ?? "");
      let current = this.roots.get(rootName) ?? this.roots.get(aliasRoot(rootName)) ?? null;
      if (!current) return null;
      for (let index = 1; index < segments.length; index++) {
        const match = /^(\d+):(.*)$/u.exec(segments[index] ?? "");
        if (!match) return null;
        const ordinal = Number(match[1]);
        const name = decodeURIComponent(match[2] ?? "");
        current = current.children.filter((child) => child.name === name)[ordinal - 1] ?? null;
        if (!current) return null;
      }
      return current;
    }
    const parts = path.split(".");
    const head = parts[0]!;
    let current =
      this.roots.get(head) ?? this.roots.get(aliasRoot(head)) ?? null;
    if (!current) return null;
    for (let i = 1; i < parts.length; i++) {
      const child: MockInstance | undefined = current.children.find(
        (c) => c.name === parts[i],
      );
      if (!child) return null;
      current = child;
    }
    return current;
  }

  private fullName(inst: MockInstance): string {
    const chain: MockInstance[] = [];
    let cur: MockInstance | null = inst;
    while (cur) {
      chain.unshift(cur);
      cur = cur.parent;
    }
    const needsCanonical = chain.some((item) => {
      const duplicateCount = item.parent?.children.filter((child) => child.name === item.name).length ?? 1;
      return duplicateCount > 1 || /[./%\\]/u.test(item.name);
    });
    if (!needsCanonical) return chain.map((item) => item.name).join(".");
    const segments = [encodeURIComponent(chain[0]?.name ?? "")];
    for (let index = 1; index < chain.length; index++) {
      const item = chain[index]!;
      const siblings = item.parent?.children.filter((child) => child.name === item.name) ?? [item];
      const ordinal = Math.max(1, siblings.indexOf(item) + 1);
      segments.push(`${ordinal}:${encodeURIComponent(item.name)}`);
    }
    return `/${segments.join("/")}`;
  }

  private referenceFor(inst: MockInstance): Record<string, unknown> {
    return {
      name: inst.name,
      className: inst.className,
      path: this.fullName(inst),
      parentPath: inst.parent ? this.fullName(inst.parent) : "game",
      debugId: inst.debugId,
      selected: false,
    };
  }

  private serializeTree(
    inst: MockInstance,
    maxDepth: number,
    depth: number,
  ): unknown {
    if (depth > maxDepth)
      return { name: inst.name, class: inst.className, truncated: true };
    return {
      name: inst.name,
      class: inst.className,
      path: this.fullName(inst),
      children: inst.children.map((c) =>
        this.serializeTree(c, maxDepth, depth + 1),
      ),
    };
  }

  private serializePropertiesTree(
    inst: MockInstance,
    maxDepth: number,
    depth: number,
    properties?: unknown,
  ): unknown {
    if (depth > maxDepth) {
      return { name: inst.name, class: inst.className, path: this.fullName(inst), truncated: true };
    }
    return {
      name: inst.name,
      class: inst.className,
      path: this.fullName(inst),
      properties: this.getProperties(inst,properties),
      children: inst.children.map((child) =>
        this.serializePropertiesTree(child, maxDepth, depth + 1,properties),
      ),
    };
  }

  private getProperties(inst: MockInstance, properties?:unknown, includeSource=false): Record<string, unknown> {
    const out: Record<string, unknown> = {
      Name: inst.name,
      ClassName: inst.className,
    };
    for (const [k, v] of Object.entries(inst.properties)) {
      out[k] = v;
    }
    if (Object.keys(inst.attributes).length > 0) out.__attributes = { ...inst.attributes };
    if (includeSource && inst.source !== undefined) out.Source = inst.source;
    if(SPATIAL_CLASSES.has(inst.className)) out.__transform=describeMockFrame(mockFrame(inst.properties[inst.className==="Model"?"WorldPivot":"CFrame"],inst.properties.Position));
    return Array.isArray(properties)?Object.fromEntries(properties.filter((name)=>typeof name==="string" && name in out).map((name)=>[name,out[name]])):out;
  }

  /** Compact post-write snapshot used by structured mutation results. */
  private requestedProperties(
    inst: MockInstance,
    requested: Record<string, unknown>,
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const requestedKey of Object.keys(requested)) {
      const key = normalizeColorPropertyName(requestedKey, inst.className).property;
      if (key === "Parent") continue;
      out[key] = this.propertyResultValue(inst, key);
    }
    if (!("Name" in out)) out.Name = inst.name;
    return out;
  }

  private requestedAttributes(
    inst: MockInstance,
    requested: Record<string, unknown>,
  ): Record<string, unknown> {
    return Object.fromEntries(
      Object.keys(requested).map((key) => [key, inst.attributes[key]]),
    );
  }

  private propertyResultValue(inst: MockInstance, property: string): unknown {
    if (property === "Name") return inst.name;
    if (property === "Source" && inst.source !== undefined) {
      return { written: true, length: inst.source.length };
    }
    return inst.properties[property];
  }

  private getPropertyContextType(className: string, propName: string): string | undefined {
    if(className==="UIGradient" && propName==="Transparency") return "NumberSequence";
    if(className==="UIGradient" && propName==="Color") return "ColorSequence";
    const GUI_CLASSES = new Set([
      "ScreenGui", "BillboardGui", "SurfaceGui",
      "Frame", "ScrollingFrame",
      "TextLabel", "TextButton", "TextBox",
      "ImageLabel", "ImageButton",
      "ViewportFrame", "VideoFrame",
      "UIListLayout", "UIGridLayout", "UIPageLayout", "UITableLayout",
      "UISizeConstraint", "UIAspectRatioConstraint", "UITextSizeConstraint",
      "UIScale", "UIPadding", "UICorner", "UIGradient", "UIStroke",
    ]);
    const isGui = GUI_CLASSES.has(className);

    if (propName === "CanvasSize") return "UDim2";
    if (propName === "CornerRadius") return "UDim";
    if (propName === "AnchorPoint") return "Vector2";
    if (propName === "Size" || propName === "Position") {
      return isGui ? "UDim2" : "Vector3";
    }
    if (
      propName === "Color" ||
      propName === "Color3" ||
      propName.endsWith("Color3")
    ) {
      return "Color3";
    }
    return undefined;
  }

  /** JSON -> internal value. For the mock we keep
   * the tagged form so it round-trips through get_properties. */
  private deserializeValue(val: unknown, contextType?: string): unknown {
    if (val == null) return val;
    if (typeof val !== "object") return val;

    // If it's a tagged object, return it as-is
    if ("__type" in (val as Record<string, unknown>)) return val;

    if (Array.isArray(val)) {
      const len = val.length;
      const allNumbers = val.every((x) => typeof x === "number");
      if (allNumbers && len >= 2 && len <= 4) {
        const arr = val as [number, number, number, number];
        if (contextType === "UDim2") {
          if (len === 4) {
            return { __type: "UDim2", xs: arr[0], xo: arr[1], ys: arr[2], yo: arr[3] };
          } else if (len === 2) {
            return { __type: "UDim2", xs: 0, xo: arr[0], ys: 0, yo: arr[1] };
          }
        } else if (contextType === "Vector2") {
          if (len === 2) {
            return { __type: "Vector2", x: arr[0], y: arr[1] };
          }
        } else if (contextType === "Vector3") {
          if (len === 3) {
            return { __type: "Vector3", x: arr[0], y: arr[1], z: arr[2] };
          }
        } else if (contextType === "Color3") {
          if (len === 3) {
            const max = Math.max(arr[0], arr[1], arr[2]);
            const scale = max > 1 ? 255 : 1;
            return { __type: "Color3", r: arr[0] / scale, g: arr[1] / scale, b: arr[2] / scale };
          }
        } else if (contextType === "UDim") {
          if (len === 2) {
            return { __type: "UDim", scale: arr[0], offset: arr[1] };
          }
        }

        if (contextType==="NumberSequence") return {__type:"NumberSequence",keypoints:arr.slice(0,len).map((value,index)=>({time:index/(len-1),value,envelope:0}))};
        if (contextType) return val;
        // Fallback resolutions
        if (len === 4) {
          return { __type: "UDim2", xs: arr[0], xo: arr[1], ys: arr[2], yo: arr[3] };
        } else if (len === 3) {
          const max = Math.max(arr[0], arr[1], arr[2]);
          const scale = max > 1 ? 255 : 1;
          return { __type: "Color3", r: arr[0] / scale, g: arr[1] / scale, b: arr[2] / scale };
        } else if (len === 2) {
          return { __type: "UDim", scale: arr[0], offset: arr[1] };
        }
      }
    }

    return val;
  }

  private log(msg: string): void {
    if (this.opts.verbose) console.log(`[mock-studio] ${msg}`);
  }
}

// ── small helpers ───────────────────────────────────────────────────────────
function str(v: unknown): string {
  return v == null ? "" : String(v);
}

function valuesEqual(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (typeof actual === "number" && typeof expected === "number") return Math.abs(actual - expected) <= 0.00001;
  if (!actual || !expected || typeof actual !== "object" || typeof expected !== "object") return false;
  const a = actual as Record<string, unknown>;
  const b = expected as Record<string, unknown>;
  return Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => Object.hasOwn(b, key) && valuesEqual(a[key], b[key]));
}

function lineCount(s: string): number {
  return s.length === 0 ? 0 : s.split("\n").length;
}

function notFound(path: string): CommandResultShape {
  return { success: false, error: `Instance not found: ${path || "(empty)"}` };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function aliasRoot(head: string): string {
  if (head === "workspace") return "Workspace";
  if (head === "game") return "game";
  return head;
}
