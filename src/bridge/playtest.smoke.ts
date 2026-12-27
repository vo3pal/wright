import { randomUUID } from "node:crypto";
import { WebSocket } from "ws";
import { StudioBridge, type StudioCommandEvent } from "./studioBridge.js";
import { playtestSummary } from "./playtestLogs.js";
import { PROTOCOL_VERSION, type HelloMessage, type LauncherState, type LogEntry } from "./protocol.js";
import { createPlaytestTools } from "../tools/roblox/playtest-tools.js";
import type { ToolParams, ToolResult } from "../agent/types.js";

/**
 * Playtests the way plugin 2.14.0 runs them (rework of 2026-12-14): the edit
 * window launches the test with test args and reports when it ends, the play
 * server ends it with EndTest after replying, and the play client joins as a
 * peer that sends its own output and handles local profiling. Three small fakes stand in for Studio's
 * edit, server and client DataModels over the real WebSocket wire.
 */

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) { passed++; console.log(`  ok   - ${name}`); }
  else { failed++; console.log(`  FAIL - ${name}`); }
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Role = "edit" | "server" | "client";
type Handler = (command: string, params: Record<string, unknown>) => { success: boolean; data?: unknown; error?: string; code?: string };

const PROJECT = "place:5150";

class FakeDataModel {
  socket: WebSocket | null = null;
  epoch = "";
  welcomed: "primary" | "peer" | "standby" | null = null;
  readonly dataModelId = randomUUID();
  pendingProfile?: { id: string; operationId: string };
  readonly cancelled = new Set<string>();
  constructor(
    readonly role: Role,
    private readonly url: string,
    readonly state: { launcher: LauncherState; sessionId?: string },
    private readonly handle: Handler,
  ) {}

  connect(): Promise<void> {
    this.epoch = randomUUID();
    this.welcomed = null;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url);
      this.socket = socket;
      socket.on("open", () => {
        const hello: HelloMessage = {
          type: "hello",
          protocolVersion: PROTOCOL_VERSION,
          pluginVersion: "2.16.0",
          pluginInstanceId: `${this.role}-plugin`,
          dataModelId: this.dataModelId,
          connectionEpoch: this.epoch,
          projectId: PROJECT,
          projectIdentitySource: this.role === "edit" ? "place" : "place_attribute",
          placeId: 5150,
          universeId: 6160,
          placeName: this.role === "edit" ? "Tower Place" : "Game",
          studioMode: this.role === "edit" ? "edit" : "play",
          playtestActive: this.role !== "edit",
          ...(this.role !== "edit" && this.state.sessionId ? { playtestSessionId: this.state.sessionId } : {}),
          dataModelRole: this.role,
          ...(this.role === "edit" ? { playtest: { ...this.state.launcher } } : {}),
        };
        socket.send(JSON.stringify(hello));
        resolve();
      });
      socket.on("error", reject);
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
        if (msg.type === "welcome") this.welcomed = msg.role === "peer" ? "peer" : "primary";
        if (msg.type === "standby") this.welcomed = "standby";
        if (msg.type === "ping") socket.send(JSON.stringify({ type: "pong" }));
        if (msg.type === "cancel") this.cancelled.add(String(msg.id));
        if (msg.type !== "command") return;
        if (msg.command === "performance") {
          const target = msg.target as { dataModelId: string; connectionEpoch: string };
          if (target.dataModelId === this.dataModelId && target.connectionEpoch === this.epoch) {
            this.pendingProfile = { id: String(msg.id), operationId: String(msg.operationId) };
          }
          return;
        }
        const result = this.handle(String(msg.command), (msg.params ?? {}) as Record<string, unknown>);
        socket.send(JSON.stringify({
          type: "result", id: msg.id, operationId: msg.operationId, connectionEpoch: this.epoch,
          ...result, undo: { boundary: "none", outcome: "none" },
        }));
      });
    });
  }

  send(message: Record<string, unknown>): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify({ ...message, connectionEpoch: this.epoch }));
  }

  close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    if (!socket || socket.readyState === WebSocket.CLOSED) return Promise.resolve();
    return new Promise((resolve) => { socket.once("close", () => resolve()); socket.close(); });
  }
}

function entry(sessionId: string, source: "server" | "client", sequence: number, message: string, extra: Partial<LogEntry> = {}): LogEntry {
  return { sessionId, sequence, revision: sequence, timestamp: sequence, lastTimestamp: sequence, messageType: "MessageError", message, source, count: 1, ...extra };
}

async function waitFor(done: () => boolean, ms = 3_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await sleep(25);
  return done();
}

async function main(): Promise<void> {
  const events: StudioCommandEvent[] = [];
  const connectionEvents: Array<{ event: string; playtestTransition?: boolean; mode: string }> = [];
  const bridge = new StudioBridge({
    port: 4041,
    commandTimeoutMs: 5_000,
    minimumPluginVersion: "2.14.0",
    onCommandEvent: (event) => events.push(event),
    onConnectionChange: (event, info) => connectionEvents.push({ event, playtestTransition: info.playtestTransition, mode: info.mode }),
  });
  await bridge.start();
  const tools = new Map(createPlaytestTools(bridge).map((tool) => [tool.name, tool]));
  const run = async (name: string, params: ToolParams = {}): Promise<ToolResult> => {
    const result = await tools.get(name)!.execute(params);
    return typeof result === "string" ? { ok: true, display: result } : result;
  };

  const shared: { launcher: LauncherState; sessionId?: string } = { launcher: { studioTestRunning: false } };
  let serverStops = 0;
  // ── The three DataModels, behaving like plugin 2.14.0 ──────────────────────
  const edit = new FakeDataModel("edit", bridge.url, shared, (command, params) => {
    if (command === "start_playtest_session") {
      shared.sessionId = String(params.sessionId);
      shared.launcher = { sessionId: shared.sessionId, mode: String(params.mode), state: "running", startedAt: 1, studioTestRunning: true };
      setTimeout(() => edit.send({ type: "playtest_state", playtest: shared.launcher }), 5);
      return { success: true, data: { status: "playtest_started", mode: params.mode, sessionId: shared.sessionId, ready: false } };
    }
    if (command === "stop_playtest_session") {
      return shared.launcher.state === "running"
        ? { success: false, code: "playtest_loading", error: "The playtest has not finished loading." }
        : { success: true, data: { active: false, alreadyStopped: true, mode: "edit", sessionId: params.sessionId } };
    }
    if (command === "get_playtest_output") return { success: true, data: { sessionId: shared.launcher.sessionId, active: shared.launcher.studioTestRunning === true, loading: shared.launcher.studioTestRunning === true, mode: "edit", endedBy: shared.launcher.endedBy, logs: [] } };
    if (command === "get_studio_mode") return { success: true, data: { mode: "edit" } };
    return { success: false, error: `edit: unexpected ${command}` };
  });
  let earlyEditReconnect = false;
  const server = new FakeDataModel("server", bridge.url, shared, (command, params) => {
    if (command === "stop_playtest_session") {
      serverStops += 1;
      if (params.sessionId && params.sessionId !== shared.sessionId) return { success: false, error: "Playtest session identity changed." };
      if (earlyEditReconnect) {
        // Edit reconnects BEFORE Execute*ModeAsync returns and never pushes playtest_state;
        // the reconciliation probe (get_playtest_output) settles it instead.
        setTimeout(async () => {
          await client.close();
          await server.close();
          await sleep(20);
          await edit.close();
          await edit.connect();
          await sleep(60);
          shared.launcher = { ...shared.launcher, state: "ended", endedBy: "wright", endedAt: 3, studioTestRunning: false };
        }, 30);
      } else {
        // Reply first, then EndTest: the server goes, the edit window's
        // Execute*ModeAsync returns, and it reconnects with the end recorded.
        setTimeout(() => void endTest("wright"), 30);
      }
      return { success: true, data: { active: true, stopping: true, sessionId: shared.sessionId, mode: "play", errorCount: 3, warningCount: 0, logs: [] } };
    }
    if (command === "get_playtest_output") return { success: true, data: { active: true, mode: "play", sessionId: shared.sessionId, logs: [] } };
    if (command === "get_studio_mode") return { success: true, data: { mode: "play" } };
    return { success: false, error: `server: unexpected ${command}` };
  });
  const client = new FakeDataModel("client", bridge.url, shared, (command) => ({ success: false, error: `client: unexpected ${command}` }));

  /** The test ends: the edit window hears it first, then the server goes and the edit window takes the link back. */
  async function endTest(by: "wright" | "studio"): Promise<void> {
    shared.launcher = { ...shared.launcher, state: "ended", endedBy: by, endedAt: 2, studioTestRunning: false };
    edit.send({ type: "playtest_state", playtest: shared.launcher });
    await sleep(20);
    await client.close();
    await server.close();
    await sleep(20);
    await edit.close();
    await edit.connect();
  }

  /** The game finished loading: the client and the server connect; the edit window comes back beside them. */
  async function gameLoads(): Promise<void> {
    await client.connect();
    await server.connect();
    await sleep(30);
    await edit.close();
    await edit.connect();
  }

  await edit.connect();
  await bridge.waitForPlugin(3_000);
  check("the edit window connects", bridge.studioMode === "edit");

  // ── A slow load: more than one progress tick, and the start waits it out ──
  const starting = run("start_playtest", { mode: "play" });
  await sleep(2_300);
  check("a loading playtest reports progress while it waits", events.some((event) => event.type === "playtest_loading" && event.sessionId === shared.sessionId));
  await gameLoads();
  const started = await starting;
  check("start_playtest waits for the game to load and succeeds", started.ok);
  check("its session is the one the edit window launched", bridge.playtestSessionId === shared.sessionId);
  check("the play client joins as a peer, not turned away", client.welcomed === "peer" && bridge.hasPeer("client"));
  check("the play server owns the link", server.welcomed === "primary" && bridge.studioMode === "play");
  check("the edit window stands beside it as a helper", await waitFor(() => bridge.hasPeer("edit")));
  check("the playtest_ready event names the session", events.some((event) => event.type === "playtest_ready" && event.sessionId === shared.sessionId));

  // ── Output from both sides, with repeats replacing their entry ─────────────
  const sid = shared.sessionId!;
  const stale = new FakeDataModel("client", bridge.url, { ...shared, sessionId: randomUUID() }, () => ({ success: false }));
  await stale.connect();
  check("a stale play client cannot displace the matching peer", await waitFor(() => stale.welcomed === "standby"));
  await stale.close();
  for (const model of [client, server]) {
    const controller = new AbortController();
    const command = bridge.dispatch("performance", { target: model.role, sessionId: sid, action: "snapshot", view: "memory" },
      { signal: controller.signal }).then(() => "completed", (error: Error) => error.name);
    check(`the ${model.role} profile is pinned to its own DataModel and epoch`, await waitFor(() => !!model.pendingProfile));
    const pending = model.pendingProfile!;
    model.socket!.send(JSON.stringify({ type: "result", ...pending, connectionEpoch: "old", success: true }));
    await sleep(30);
    controller.abort("Stopped profiling");
    check(`an old epoch cannot complete the ${model.role} profile`, await command === "AbortError");
    check(`cancellation reaches the ${model.role} recorder`, await waitFor(() => model.cancelled.has(pending.id)));
    model.send({ type: "result", ...pending, success: true });
    model.pendingProfile = undefined;
  }
  server.send({ type: "log_push", sessionId: sid, entries: [entry(sid, "server", 1, "Server:1: boom")] });
  client.send({ type: "log_push", sessionId: sid, entries: [entry(sid, "client", 1, "ShopView:432: attempt to perform arithmetic", { trace: "Script 'ShopView', Line 432" })] });
  client.send({ type: "log_push", sessionId: sid, entries: [entry(sid, "client", 1, "ShopView:432: attempt to perform arithmetic", { trace: "Script 'ShopView', Line 432", count: 862, revision: 900, lastTimestamp: 31.2 })] });
  await waitFor(() => bridge.getPlaytestLogs(0, sid).some((log) => log.count === 862));
  const logs = bridge.getPlaytestLogs(0, sid);
  check("server and client entries with the same sequence are both kept", logs.length === 2);
  check("a repeat replaces its entry with the new count", logs.find((log) => log.source === "client")?.count === 862);
  check("the client's entry keeps its stack", logs.find((log) => log.source === "client")?.trace === "Script 'ShopView', Line 432");
  client.send({ type: "log_push", sessionId: sid, entries: [entry(sid, "client", 1, "ShopView:432: attempt to perform arithmetic", { count: 10, revision: 20 })] });
  await sleep(100);
  check("an older copy does not undo a newer one", bridge.getPlaytestLogs(0, sid).find((log) => log.source === "client")?.count === 862);

  const output = await run("get_playtest_output", { filter: "error+warn" });
  const outputText = output.ok ? output.display : output.error;
  check("the model reads a repeat once, with its count", /\[ERR ×862, last 31\.2s\]\[client\] ShopView:432/.test(outputText));
  check("and the top of its stack", outputText.includes("Script 'ShopView', Line 432"));
  check("the totals count every repeat", /Errors:\s+863 \(2 different\)/.test(outputText));
  const summary = playtestSummary(logs, { logs: [
    entry(sid, "server", 1, "Server:1: boom", { count: 3, revision: 3 }),
    entry(sid, "server", 2, "Late warning", { messageType: "MessageWarning", count: 7 }),
  ] });
  check("stop includes the last server revisions and the client's repeats exactly once",
    summary.errorCount === 865 && summary.warningCount === 7 && summary.logCount === 3);

  // ── Stop: the server replies, then the edit window confirms the end ───────
  const before = events.length;
  const connBeforeStop = connectionEvents.length;
  const stopped = await run("stop_playtest");
  check("stop_playtest is confirmed by the edit window", stopped.ok && (stopped.data as { confirmedBy?: string }).confirmedBy !== undefined);
  check("the server was asked once", serverStops === 1);
  check("Studio is back in edit mode", bridge.studioMode === "edit" && bridge.editTargetReady);
  check("a stop Wright made is not reported as Studio's", !events.slice(before).some((event) => event.type === "playtest_ended_externally"));
  check("its summary lists the grouped error", stopped.ok && stopped.display.includes("×862"));
  const stopDisconnects = connectionEvents.slice(connBeforeStop).filter((entry) => entry.event === "disconnected");
  check("playtest stop disconnect is flagged as a playtest transition", stopDisconnects.length > 0 && stopDisconnects.every((entry) => entry.playtestTransition === true));

  // ── Studio's own Stop button: certain at once, no probing ─────────────────
  const second = run("start_playtest", { mode: "play" });
  await sleep(50);
  await gameLoads();
  check("a second playtest starts", (await second).ok);
  const beforeStudioStop = events.length;
  const interrupted = bridge.dispatch("performance", { target: "server", sessionId: shared.sessionId, action: "heap" })
    .then(() => "", (error: { code?: string }) => error.code);
  check("a profile is in flight at external Stop", await waitFor(() => !!server.pendingProfile));
  await endTest("studio");
  check("a lost recording is not reconciled onto the edit window", await interrupted === "profile_expired");
  check("Studio's Stop is reported once as Studio's", await waitFor(() =>
    events.slice(beforeStudioStop).filter((event) => event.type === "playtest_ended_externally").length === 1));
  check("without a reconciliation probe", !events.slice(beforeStudioStop).some((event) => event.type === "playtest_reconciling"));
  check("and edits work again straight away", bridge.studioMode === "edit" && bridge.editTargetReady);

  // ── Stop while the game is still loading: wait for its server, then end it ─
  serverStops = 0;
  const third = run("start_playtest", { mode: "play" });
  await sleep(100);
  const stopping = run("stop_playtest");
  await sleep(300);
  check("a stop during loading waits instead of failing", serverStops === 0);
  await gameLoads();
  await third;
  const stoppedLoading = await stopping;
  check("then the server ends it once it connects", stoppedLoading.ok && serverStops === 1);

  // ── A test that ends while loading: the start says so, not "unconfirmed" ──
  const fourth = run("start_playtest", { mode: "play" });
  await sleep(100);
  shared.launcher = { ...shared.launcher, state: "ended", endedBy: "studio", studioTestRunning: false, error: "Studio refused" };
  edit.send({ type: "playtest_state", playtest: shared.launcher });
  const ended = await fourth;
  check("a start whose test ended while loading fails plainly", !ended.ok && ended.code === "playtest_ended" && !ended.indeterminate);
  check("and Studio is in edit mode", await waitFor(() => bridge.studioMode === "edit"));

  // ── Early edit reconnect: Execute*ModeAsync returns after hello, without playtest_state ──
  earlyEditReconnect = true;
  const fifth = run("start_playtest", { mode: "play" });
  await sleep(50);
  await gameLoads();
  check("a fifth playtest starts for early-reconnect check", (await fifth).ok);
  const stoppedEarly = await run("stop_playtest");
  earlyEditReconnect = false;
  check("stop_playtest confirms even when Edit reconnects before Execute*ModeAsync returns", stoppedEarly.ok);
  const modeAfterEarly = await run("get_studio_mode");
  check("get_studio_mode clears playtestLoading after early-reconnect stop",
    modeAfterEarly.ok && (modeAfterEarly.data as { playtestLoading?: boolean }).playtestLoading === false && !modeAfterEarly.display.includes("still loading"));
  check("bridge launcher state is marked ended and edit target is ready",
    bridge.playtestLauncher?.state === "ended" && bridge.playtestLauncher?.studioTestRunning === false && bridge.editTargetReady);

  // ── A play client with nothing to join stands by ──────────────────────────
  const connBeforeEditClose = connectionEvents.length;
  await edit.close();
  await sleep(50);
  const editCloseDisconnects = connectionEvents.slice(connBeforeEditClose).filter((entry) => entry.event === "disconnected");
  check("a normal edit close is not flagged as a playtest transition", editCloseDisconnects.length > 0 && editCloseDisconnects.every((entry) => !entry.playtestTransition));
  const lonely = new FakeDataModel("client", bridge.url, shared, () => ({ success: false }));
  await lonely.connect();
  await waitFor(() => lonely.welcomed !== null);
  check("a play client never becomes the main connection", lonely.welcomed === "standby" && !bridge.connected);
  await lonely.close();

  await bridge.close();
  console.log(`\nplaytest.smoke: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
