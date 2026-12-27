import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MockStudio } from "./mockStudio.js";
import { StudioBridge, StudioBridgeError, commandTimeoutFor, type StudioCommandEvent } from "./studioBridge.js";
import { WebSocket } from "ws";
import { COMMAND_NAMES, PROTOCOL_VERSION, isPluginMessage } from "./protocol.js";
import { createPlaytestTools } from "../tools/roblox/playtest-tools.js";
import { parseHostCommand } from "../host/protocol.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed++;
    console.log(`  ok   - ${name}`);
  } else {
    failed++;
    console.log(`  FAIL - ${name}`);
  }
}

const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));

async function identityPathAndIdempotencyTest(): Promise<void> {
  const bridge = new StudioBridge({ port: 4000, commandTimeoutMs: 2_000 });
  await bridge.start();
  const mock = new MockStudio({ placeId: 700, universeId: 800, projectId: "place:700" });
  await mock.connect(bridge.url);
  const hello = await bridge.waitForPlugin(1_000);
  check("hello includes protocol and project identity", hello.protocolVersion === PROTOCOL_VERSION && hello.projectId === "place:700" && hello.connectionEpoch.length > 0);

  const dotted = await bridge.dispatch("create_instance", {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "Folder.With.Dot" },
  });
  const dottedPath = String((dotted.data as { path?: string }).path);
  check("ambiguous dot names return canonical paths", dottedPath.startsWith("/Workspace/"));
  const dottedRead = await bridge.dispatch("get_properties", { path: dottedPath });
  check("canonical dot-name path resolves", dottedRead.success && (dottedRead.data as { Name?: string }).Name === "Folder.With.Dot");
  const referenceSearch = await bridge.dispatch("search_instances", { query: "folder.with", limit: 20 });
  const referenceItem = (referenceSearch.data as { items?: Array<{ path: string; debugId?: string }> }).items?.[0];
  check("reference search returns exact canonical instance identity", referenceSearch.success && referenceItem?.path === dottedPath && !!referenceItem.debugId);
  const referenceResolve = await bridge.dispatch("resolve_references", {
    references: [{ path: dottedPath, debugId: referenceItem?.debugId, name: "Folder.With.Dot", className: "Folder" }],
  });
  const resolvedItem = (referenceResolve.data as { items?: Array<{ status?: string; path?: string }> }).items?.[0];
  check("reference identity resolves back to the same live instance", referenceResolve.success && resolvedItem?.status === "resolved" && resolvedItem.path === dottedPath);
  const wrongIdentity = await bridge.dispatch("resolve_references", {
    references: [{ path: dottedPath, debugId: "not-the-same-instance", name: "Folder.With.Dot", className: "Folder" }],
  });
  check("reference resolution never falls back to a same-path identity mismatch", (wrongIdentity.data as { items?: Array<{ status?: string }> }).items?.[0]?.status === "missing");

  const operationId = "idempotent-create";
  const first = await bridge.dispatch("create_instance", {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "SameName" },
  }, { operationId });
  const replay = await bridge.dispatch("create_instance", {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "SameName" },
  }, { operationId });
  const children = await bridge.dispatch("get_children", { path: "Workspace" });
  const sameNames = (children.data as Array<{ name?: string }>).filter((item) => item.name === "SameName");
  check("operation IDs make plugin commands idempotent", first.success && replay.success && sameNames.length === 1);
  check("replayed result retains the original operation", replay.operationId === operationId);

  await bridge.dispatch("create_instance", {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "Duplicate" },
  });
  const duplicateTwo = await bridge.dispatch("create_instance", {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "Duplicate" },
    existingBehavior: "create",
  });
  const duplicatePath = String((duplicateTwo.data as { path?: string }).path);
  check("duplicate siblings receive ordinal paths", duplicatePath.includes("/2:Duplicate"));
  check("ordinal duplicate path resolves", (await bridge.dispatch("get_properties", { path: duplicatePath })).success);

  const intruder = new MockStudio({ placeId: 701, universeId: 800, projectId: "place:701" });
  await intruder.connect(bridge.url);
  await delay(100);
  check("a different place cannot steal the active slot", bridge.pluginInfo?.projectId === "place:700");
  intruder.close();
  mock.close();
  await bridge.close();
}

async function timeoutAndLateResultTest(): Promise<void> {
  const events: StudioCommandEvent[] = [];
  const bridge = new StudioBridge({
    port: 4001,
    commandTimeoutMs: 25,
    onCommandEvent: (event) => events.push(event),
  });
  await bridge.start();
  const slow = new MockStudio({ commandDelayMs: 100 });
  await slow.connect(bridge.url);
  await bridge.waitForPlugin(1_000);
  let timeout: unknown;
  try {
    await bridge.dispatch("create_instance", {
      className: "Part",
      parentPath: "Workspace",
      properties: { Name: "TooLate" },
    });
  } catch (error) {
    timeout = error;
  }
  check("mutation timeout is explicitly indeterminate", timeout instanceof StudioBridgeError && timeout.code === "timeout" && timeout.indeterminate);
  check("timeout sends cooperative cancellation", events.some((event) => event.type === "cancel_requested"));
  await delay(150);
  check("late plugin outcome is retained as an event", events.some((event) => event.type === "late_result"));
  slow.close();
  await bridge.close();
}

async function semanticIdempotencyAndStructuredWriteTest(): Promise<void> {
  const bridge = new StudioBridge({ port: 4004, commandTimeoutMs: 2_000 });
  await bridge.start();
  const mock = new MockStudio();
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(1_000);

  const request = {
    className: "Folder",
    parentPath: "Workspace",
    properties: { Name: "WrightIdempotencyTest" },
    attributes: { TestRunId: "wright-idempotency-001" },
    existingBehavior: "skip",
  };
  const created = await bridge.dispatch("create_instance", request);
  const skipped = await bridge.dispatch("create_instance", request);
  const createdData = created.data as Record<string, unknown>;
  const skippedData = skipped.data as Record<string, unknown>;
  const inspected = await bridge.dispatch("get_properties", { path: "Workspace.WrightIdempotencyTest" });
  const attributes = (inspected.data as { __attributes?: Record<string, unknown> }).__attributes;
  check(
    "semantic idempotency creates once and skips a matching child",
    created.success && createdData.created === true && skipped.success && skippedData.skipped === true,
  );
  check(
    "idempotency persists requested attributes",
    attributes?.TestRunId === "wright-idempotency-001",
  );
  check(
    "idempotent skip creates no undo recording",
    skipped.undo?.boundary === "none" && skipped.undo?.outcome === "none",
  );

  const write = await bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace.WrightIdempotencyTest",
    properties: { Name: "ResultPart", Anchored: true, Size: [4, 1, 4], Position: [0, 5, 0] },
  });
  const writeData = write.data as {
    before?: { exists?: boolean };
    after?: { properties?: Record<string, unknown> };
    verification?: { exists?: boolean; classMatches?: boolean };
    recordingId?: string;
  };
  check(
    "structured write reports before/after, verification, and recording ID",
    write.success && writeData.before?.exists === false &&
    writeData.after?.properties?.Anchored === true &&
    writeData.verification?.exists === true &&
    writeData.verification?.classMatches === true &&
    typeof writeData.recordingId === "string" &&
    write.operationId.length > 0,
  );

  const partRequest = {className: "Part", parentPath: "Workspace.WrightIdempotencyTest",
    properties: {Name: "RetryPart", Anchored: true, Size: [8, 1, 8]},
    attributes: {Offset: {__type: "Vector3", x: 1, y: 2, z: 3}}, existingBehavior: "skip"};
  const defaultCreate = await bridge.dispatch("create_instance", {className: "Folder", parentPath: "Workspace.WrightIdempotencyTest", properties: {Name: "Twin"}});
  const defaultTwin = await bridge.dispatch("create_instance", {className: "Folder", parentPath: "Workspace.WrightIdempotencyTest", properties: {Name: "Twin"}});
  check("create_instance creates by default, even with a same-name sibling", defaultCreate.success && defaultTwin.success &&
    (defaultTwin.data as {created?: boolean}).created === true);
  const partCreated = await bridge.dispatch("create_instance", partRequest);
  const partReused = await bridge.dispatch("create_instance", {...partRequest, properties: {
    ...partRequest.properties, Size: {__type: "Vector3", x: 8, y: 1, z: 8}}});
  check("skip behavior reuses matching native property and attribute values", partCreated.success && partReused.success &&
    (partReused.data as {created?: boolean}).created === false && partReused.undo?.boundary === "none");
  const conflict = await bridge.dispatch("create_instance", {...partRequest, properties: {...partRequest.properties, Size: [99, 1, 8]}});
  check("same-name property conflicts are rejected before mutation", !conflict.success && !!conflict.error?.includes("Size differs") && conflict.undo?.boundary === "none");
  const strict = await bridge.dispatch("create_instance", {...partRequest, existingBehavior: "error"});
  check("explicit error behavior rejects even a matching child", !strict.success);
  await bridge.dispatch("create_instance", {className: "Folder", parentPath: partRequest.parentPath, properties: {Name: "RetryPart"}, existingBehavior: "create"});
  const unique = await bridge.dispatch("create_instance", partRequest);
  check("duplicate names can be resolved by class and properties", unique.success && String((unique.data as {path?: string}).path).includes("/1:RetryPart"));
  await bridge.dispatch("create_instance", {...partRequest, properties: {...partRequest.properties, Size: [99, 1, 8]}, existingBehavior: "create"});
  const uniqueProperties = await bridge.dispatch("create_instance", partRequest);
  check("requested values identify the right same-class duplicate", uniqueProperties.success && String((uniqueProperties.data as {path?: string}).path).includes("/1:RetryPart"));
  await bridge.dispatch("create_instance", {...partRequest, existingBehavior: "create"});
  const ambiguous = await bridge.dispatch("create_instance", partRequest);
  check("ambiguous matches include canonical candidate paths", !ambiguous.success && !!ambiguous.error?.includes("Multiple children match") && !!ambiguous.error?.includes("/4:RetryPart"));
  const afterConflict = await bridge.dispatch("get_children", {path: partRequest.parentPath});
  check("skips and conflicts never add extra siblings", (afterConflict.data as Array<{name?: string}>).filter((item) => item.name === "RetryPart").length === 4);

  const retired = await bridge.dispatch("execute_dop", {plan: {nodes: []}});
  check("retired DOP command cannot mutate Studio", !retired.success);

  mock.close();
  await bridge.close();
}

async function reconnectReconciliationAndCancellationTest(): Promise<void> {
  const events: StudioCommandEvent[] = [];
  const bridge = new StudioBridge({
    port: 4005,
    commandTimeoutMs: 2_000,
    onCommandEvent: (event) => events.push(event),
  });
  await bridge.start();
  const mock = new MockStudio({ commandDelayMs: 100 });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(1_000);

  const operationId = "reconnect-reconcile-once";
  const pending = bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace",
    properties: { Name: "ReconciledOnlyOnce" },
  }, { operationId });
  await delay(20);
  mock.close();
  await delay(20);
  await mock.connect(bridge.url);
  const reconciled = await pending;
  const children = await bridge.dispatch("get_children", { path: "Workspace" });
  const reconciledChildren = (children.data as Array<{ name?: string }>).filter(
    (child) => child.name === "ReconciledOnlyOnce",
  );
  check(
    "reconnect reconciles an in-flight operation without retrying it",
    reconciled.success && reconciled.operationId === operationId && reconciledChildren.length === 1,
  );
  check(
    "reconnect reconciliation reports its explicit operation state",
    events.some((event) => event.type === "reconciling" && event.operationId === operationId),
  );

  const cancellation = new AbortController();
  const cancelledPromise = bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace",
    properties: { Name: "CancelledBeforeWrite" },
  }, { signal: cancellation.signal, operationId: "cancel-settle" });
  await delay(15);
  cancellation.abort("test cancellation");
  const cancelled = await cancelledPromise;
  check(
    "cancellation waits for the plugin's confirmed result",
    !cancelled.success && cancelled.code === "cancelled" && cancelled.cancelled === true &&
    cancelled.undo?.outcome === "cancelled",
  );
  check(
    "cancellation emits a request before the terminal plugin result",
    events.some((event) => event.type === "cancel_requested" && event.operationId === "cancel-settle"),
  );

  mock.close();
  await bridge.close();
}

async function uncertainEditReconnectTest(): Promise<void> {
  const bridge = new StudioBridge({ port: 4006, commandTimeoutMs: 2_000 });
  await bridge.start();
  const runtime = new MockStudio();
  await runtime.connect(bridge.url);
  await bridge.waitForPlugin(1_000);
  const sessionId = "uncertain-edit-session";
  const start = await bridge.dispatch("start_playtest_session", { mode: "run", sessionId });
  runtime.close();
  await delay(25);

  const edit = new MockStudio({ studioMode: "edit" });
  await edit.connect(bridge.url);
  await delay(25);
  let blocked: unknown;
  try {
    await bridge.dispatch("create_instance", {
      className: "Part",
      parentPath: "Workspace",
      properties: { Name: "WriteAfterResync" },
    });
  } catch (error) {
    blocked = error;
  }
  // The edit DataModel reports no running playtest, so the bridge believes it
  // and lets the edit through instead of staying read-only.
  check(
    "edit reconnect after runtime loss self-heals when the edit DataModel confirms no playtest",
    start.success && blocked === undefined && bridge.studioMode === "edit" && bridge.targetVerified,
  );

  const stopped = await bridge.dispatch("stop_playtest_session", { sessionId });
  const safeWrite = await bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace",
    properties: { Name: "SafeAfterExplicitInactive" },
  });
  check(
    "explicit inactive stop clears uncertainty before mutations resume",
    stopped.success && bridge.studioMode === "edit" && bridge.targetVerified && safeWrite.success,
  );

  edit.close();
  await bridge.close();
}

async function verifiedTargetGateTest(): Promise<void> {
  const bridge = new StudioBridge({ port: 4007, commandTimeoutMs: 2_000 });
  await bridge.start();
  const fallback = new MockStudio({
    placeId: 0,
    universeId: 0,
    projectId: "unpublished:fallback-only",
    projectIdentitySource: "fallback",
  });
  await fallback.connect(bridge.url);
  await bridge.waitForPlugin(1_000);

  const read = await bridge.dispatch("get_studio_mode", {});
  let writeFailure: unknown;
  let startFailure: unknown;
  try {
    await bridge.dispatch("create_instance", {
      className: "Part",
      parentPath: "Workspace",
      properties: { Name: "MustNotExist" },
    });
  } catch (error) {
    writeFailure = error;
  }
  try {
    await bridge.dispatch("start_playtest_session", { mode: "run", sessionId: "fallback-must-not-start" });
  } catch (error) {
    startFailure = error;
  }

  check(
    "fallback project identity permits reads but never edit mutations",
    read.success && !bridge.targetVerified &&
    writeFailure instanceof StudioBridgeError && writeFailure.code === "target_not_verified" &&
    startFailure instanceof StudioBridgeError && startFailure.code === "target_not_verified",
  );

  fallback.close();
  await bridge.close();
}

async function pairingAndValidationTest(): Promise<void> {
  const bridge = new StudioBridge({
    port: 4002,
    requirePairing: true,
    pairingToken: "correct-token",
  });
  await bridge.start();
  const wrong = new MockStudio({ pairingToken: "wrong-token" });
  await wrong.connect(bridge.url);
  await delay(100);
  check("wrong pairing token is rejected", !bridge.connected);
  wrong.close();
  const right = new MockStudio({ pairingToken: "correct-token" });
  await right.connect(bridge.url);
  await bridge.waitForPlugin(1_000);
  check("matching pairing token connects", bridge.connected);

  check("shallow result spoof is rejected", !isPluginMessage({ type: "result", id: "x", success: true }));
  check("wrong protocol hello is rejected", !isPluginMessage({
    type: "hello",
    protocolVersion: PROTOCOL_VERSION - 1,
    pluginVersion: "x",
    pluginInstanceId: "x",
    dataModelId: "x",
    connectionEpoch: "x",
    projectId: "x",
    placeId: 1,
    universeId: 1,
    placeName: "x",
    studioMode: "edit",
    playtestActive: false,
  }));
  // Plugin 2.12.0 names the identity a published place had; only an unpublished one can be that.
  const hello = {
    type: "hello", protocolVersion: PROTOCOL_VERSION, pluginVersion: "2.12.0", pluginInstanceId: "p", dataModelId: "dm",
    connectionEpoch: "e", projectId: "place:5", projectIdentitySource: "place", placeId: 5, universeId: 6,
    placeName: "x", studioMode: "edit", playtestActive: false,
  };
  check("a hello naming the unpublished identity it had is accepted", isPluginMessage({ ...hello, formerProjectId: "unpublished:abc" }));
  check("a hello without one is accepted as before", isPluginMessage(hello));
  check("a former identity that was not an unpublished one is rejected",
    !isPluginMessage({ ...hello, formerProjectId: "place:9" }) && !isPluginMessage({ ...hello, formerProjectId: "unpublished:" }) &&
    !isPluginMessage({ ...hello, formerProjectId: `unpublished:${"x".repeat(300)}` }) && !isPluginMessage({ ...hello, formerProjectId: 7 }));
  right.close();
  await bridge.close();

  let updateReason = "";
  const versionBridge = new StudioBridge({
    port: 4016,
    minimumPluginVersion: "2.5.2",
    onConnectionChange: (event, info) => {
      if (event === "rejected") updateReason = info.rejection?.reason ?? "";
    },
  });
  await versionBridge.start();
  const outdated = new MockStudio({ pluginVersion: "2.5.1" });
  await outdated.connect(versionBridge.url);
  await delay(100);
  check("outdated installed plugin gets an actionable rejection",
    !versionBridge.connected && updateReason.includes("Install Wright Studio plugin v2.5.2"));
  outdated.close();
  const current = new MockStudio({ pluginVersion: "2.5.2" });
  await current.connect(versionBridge.url);
  await versionBridge.waitForPlugin(1_000);
  check("current plugin version connects", versionBridge.connected);
  current.close();
  await versionBridge.close();
}

async function playtestReadinessTest(): Promise<void> {
  const bridge = new StudioBridge({ port: 4003, commandTimeoutMs: 2_000 });
  await bridge.start();
  const mock = new MockStudio({ autoReconnectTransitions: true });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(1_000);
  const tools = createPlaytestTools(bridge);
  const start = tools.find((tool) => tool.name === "start_playtest");
  const stop = tools.find((tool) => tool.name === "stop_playtest");
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    sessionId: "session",
    runId: "run",
    turn: 1,
    toolCallId: "playtest-call",
    ordinal: 1,
  };
  const started = await start!.execute({ mode: "run" }, context);
  check("playtest start waits for runtime DataModel hello", typeof started !== "string" && started.ok && bridge.pluginInfo?.playtestActive === true);
  const stopped = await stop!.execute({}, { ...context, toolCallId: "stop-call", ordinal: 2 });
  check("playtest stop requires explicit inactive result", typeof stopped !== "string" && stopped.ok && bridge.studioMode === "edit");
  mock.close();
  await bridge.close();
}

async function externalPlaytestStopTest(): Promise<void> {
  const events: StudioCommandEvent[] = [];
  const bridge = new StudioBridge({
    port: 4008,
    commandTimeoutMs: 2_000,
    onCommandEvent: (event) => events.push(event),
  });
  await bridge.start();
  const mock = new MockStudio({ autoReconnectTransitions: true });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(1_000);
  const start = createPlaytestTools(bridge).find((tool) => tool.name === "start_playtest");
  const controller = new AbortController();
  const context = {
    signal: controller.signal,
    sessionId: "external-stop-session",
    runId: "external-stop-run",
    turn: 1,
    toolCallId: "external-stop-call",
    ordinal: 1,
  };
  const started = await start!.execute({ mode: "run" }, context);
  const stoppedExternally = mock.stopPlaytestExternally();
  await delay(250);
  const write = await bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace",
    properties: { Name: "SafeAfterExternalStop" },
  });
  check(
    "manual Studio stop is reconciled once and restores a verified edit target",
    typeof started !== "string" && started.ok && stoppedExternally &&
    bridge.studioMode === "edit" && bridge.targetVerified &&
    !bridge.playtestMayBeActive && write.success,
  );
  check(
    "manual Studio stop emits an external-end lifecycle event",
    events.some((event) => event.type === "playtest_ended_externally"),
  );
  mock.close();
  await bridge.close();
}

function protocolParityTest(): void {
  const here = dirname(fileURLToPath(import.meta.url));
  const router = readFileSync(resolve(here, "../../plugin/src/CommandRouter.luau"), "utf8");
  // The mock's playtest and screenshot commands live in their own module.
  const mock = readFileSync(resolve(here, "./mockStudio.ts"), "utf8") + readFileSync(resolve(here, "./mockRuntime.ts"), "utf8");
  const wsClient = readFileSync(resolve(here, "../../plugin/src/WSClient.luau"), "utf8");
  for (const command of COMMAND_NAMES) {
    check(`real plugin exposes ${command}`, new RegExp(`\\b${command}\\s*=\\s*true\\b`, "u").test(router));
    check(`mock implements ${command}`, mock.includes(`case "${command}"`));
  }
  check("unsafe run_code is not in the wire protocol", !(COMMAND_NAMES as readonly string[]).includes("run_code"));
  check("real plugin public allowlist excludes run_code", !/PUBLIC_COMMANDS[\s\S]*?run_code\s*=\s*true/u.test(router));
  check("DOP is removed from the public command protocol", !(COMMAND_NAMES as readonly string[]).includes("execute_dop"));
  const initLuau = readFileSync(resolve(here, "../../plugin/src/init.server.luau"), "utf8");
  check("real-plugin progress is throttled before it reaches desktop clients", wsClient.includes("lastProgressCompleted") && wsClient.includes("math.ceil(total / 25)"));
  check("real plugin streams place_update and sends bye on unload", wsClient.includes('type = "place_update"') && wsClient.includes('type = "bye"'));
  check("real plugin resolves published names via AssetService:GetGamePlacesAsync", initLuau.includes("GetGamePlacesAsync") && initLuau.includes("GetProductInfoAsync"));
  check("isPluginMessage accepts protocol 8 place_update and bye",
    isPluginMessage({
      type: "place_update", connectionEpoch: "e1", projectId: "place:42", projectIdentitySource: "place",
      formerProjectId: "unpublished:abc", placeId: 42, universeId: 99, placeName: "Place2",
      resolvedPlaceName: "Tower Defense", placeVersion: 3, creatorId: 123,
    }) &&
    isPluginMessage({ type: "bye", connectionEpoch: "e1", reason: "unloading" }));
  const reference = {
    id: "dm:debug",
    projectId: "place:1",
    dataModelId: "dm",
    path: "Workspace.Part",
    name: "Part",
    className: "Part",
    parentPath: "Workspace",
    debugId: "debug",
    start: 7,
    end: 12,
  };
  check("host accepts a bounded structured reference on run submission", parseHostCommand(JSON.stringify({ id: "run-ref", type: "run", threadId: "thread", text: "Change @Part", references: [reference] }))?.type === "run");
  check("host rejects malformed reference ranges before submission", parseHostCommand(JSON.stringify({ id: "run-bad-ref", type: "run", threadId: "thread", text: "Change @Part", references: [{ ...reference, end: 7 }] })) === null);
  check("host rejects unbounded reference lists before submission", parseHostCommand(JSON.stringify({ id: "run-many-ref", type: "run", threadId: "thread", text: "Change @Part", references: Array.from({ length: 21 }, () => reference) })) === null);
}

/** Welcome, versioned hellos, busy port, size-scaled timeouts. */
async function connectionHealthTest(): Promise<void> {
  const rejections: string[] = [];
  const bridge = new StudioBridge({
    port: 4020,
    onConnectionChange: (event, info) => { if (event === "rejected" && info.rejection) rejections.push(info.rejection.code); },
  });
  await bridge.start();

  // A hello from an older protocol reaches the update UI instead of looping silently.
  const old = new WebSocket(bridge.url);
  const standby = await new Promise<Record<string, unknown>>((resolveMessage, rejectMessage) => {
    old.on("open", () => old.send(JSON.stringify({ type: "hello", protocolVersion: PROTOCOL_VERSION - 1, pluginVersion: "1.0.0" })));
    old.on("message", (raw) => resolveMessage(JSON.parse(raw.toString())));
    old.on("error", rejectMessage);
  });
  check("an older-protocol hello is rejected as plugin_update_required",
    standby.type === "standby" && standby.code === "plugin_update_required" && rejections.includes("plugin_update_required"));
  old.close();

  // A current plugin receives a welcome acknowledgement.
  const raw = new WebSocket(bridge.url);
  const welcome = await new Promise<Record<string, unknown>>((resolveMessage, rejectMessage) => {
    raw.on("open", () => raw.send(JSON.stringify({
      type: "hello", protocolVersion: PROTOCOL_VERSION, pluginVersion: "9.9.9", pluginInstanceId: "p", dataModelId: "dm",
      connectionEpoch: "e1", projectId: "place:1", projectIdentitySource: "place", placeId: 1, universeId: 1,
      placeName: "Welcome Place", studioMode: "edit", playtestActive: false,
    })));
    raw.on("message", (data) => resolveMessage(JSON.parse(data.toString())));
    raw.on("error", rejectMessage);
  });
  check("an accepted hello is acknowledged with welcome", welcome.type === "welcome" && welcome.placeLabel === "Welcome Place");
  check("diagnostics report the live connection", bridge.diagnostics.connected === true && bridge.recentEvents.some((entry) => entry.event === "connected"));
  raw.close();

  // A second bridge on the same port names the problem.
  const twin = new StudioBridge({ port: 4020 });
  let busy: unknown;
  try { await twin.start(); } catch (error) { busy = error; }
  check("a busy port reports that another Wright is running",
    busy instanceof StudioBridgeError && busy.code === "port_in_use" && /already running/.test(busy.message));
  await bridge.close();

  check("batch timeouts scale with the number of ops",
    commandTimeoutFor("batch_ops", { ops: new Array(200).fill({}) }, 30_000) === 50_000 &&
    commandTimeoutFor("read_script", {}, 30_000) === 30_000);
  check("UI tree timeouts count nested children",
    commandTimeoutFor("create_ui_tree", { tree: { children: [{ children: [{}, {}] }, {}] } }, 1_000) === 1_500);
}

async function main(): Promise<void> {
  await connectionHealthTest();
  await identityPathAndIdempotencyTest();
  await timeoutAndLateResultTest();
  await semanticIdempotencyAndStructuredWriteTest();
  await reconnectReconciliationAndCancellationTest();
  await uncertainEditReconnectTest();
  await verifiedTargetGateTest();
  await pairingAndValidationTest();
  await playtestReadinessTest();
  await externalPlaytestStopTest();
  protocolParityTest();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("protocol smoke test crashed:", error);
  process.exit(1);
});
