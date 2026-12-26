import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { decideToolPolicy, toolRisk } from "../../agent/policy.js";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import { coerceParams } from "../../agent/validation.js";
import { MockStudio } from "../../bridge/mockStudio.js";
import type { ProfileReport, ProfileRow } from "../../bridge/protocol.js";
import { StudioBridge } from "../../bridge/studioBridge.js";
import { EditTrail } from "../../bridge/studioGate.js";
import { createRobloxTools } from "./index.js";
import { analyzeCapture, decodeProfile, decodeStatus, inspectCapture, type Capture } from "./performanceAnalysis.js";
import { compareCaptures } from "./performanceCompare.js";

const trail = new EditTrail();
function memory(sequence: number, ...rows: ProfileRow[]): Capture {
  return {
    sequence, id: `cap-${sequence}`, project: "test", agent: "one", dataModel: "client",
    editCursor: trail.cursor, playtest: "same", label: "", filter: "",
    report: {
      kind: "memory", target: "client", capturedAt: sequence, notes: [],
      sections: { retained: { rows, matched: 500, truncated: true, unit: "instances" } },
    },
  };
}

// Join by unambiguous key, never rank, including a collision below the top-list cut.
const a = memory(1, { name: "A", value: 500 }, { name: "B", value: 1 }, { name: "C", value: 5, ambiguous: true });
trail.record("other", "x", "set_property", { path: "Other.Place" });
trail.record("test", "y", "write_script", { path: "ServerScriptService.A", source: "not for display" });
trail.record("test", "z", "batch_ops", { rolledBack: true, operations: [{ path: "RolledBack" }] });
const b = memory(2, { name: "C", value: 9 }, { name: "B", value: 2 });
const c = memory(3, { name: "D", value: 200 }, { name: "C", value: 15 }, { name: "B", value: 3 });
const growth = compareCaptures([a, b, c], {}, trail);
assert.deepEqual(growth.data.operations, ["write_script ServerScriptService.A"]);
assert.doesNotMatch(JSON.stringify(growth), /not for display|Other\.Place|RolledBack/);
assert.match(growth.display, /B 1 -> 2 -> 3/);
assert.match(growth.display, /1 ambiguous/);
assert.match(growth.display, /no longer listed: A/);
assert.doesNotMatch(growth.display, /500 -> 0|C 5 ->/);
assert.match(growth.display, /not proof of a leak/);
assert.doesNotMatch(compareCaptures([a, b, { ...c, playtest: "other" }], {}, trail).display, /Retention candidate/);
assert.doesNotMatch(compareCaptures([a, b, { ...c, dataModel: "new" }], {}, trail).display, /Retention candidate/);
assert.doesNotMatch(compareCaptures([a, b, memory(3, { name: "B", value: 2 })], {}, trail).display, /Retention candidate/);
assert.throws(() => compareCaptures([b, a], {}, trail), /chronological/);
assert.throws(() => compareCaptures([a, { ...b, filter: "GUI" }], {}, trail), /same project/);

const item = { id: "root", class: "Folder", path: "Workspace.Scope", name: "a", parent: "world", fields: {} };
const editCapture = (sequence: number, truncated: boolean): Capture => ({
  ...memory(sequence), dataModel: "edit", playtest: null,
  report: { target: "edit", kind: "inventory", capturedAt: sequence, notes: [], sections: {},
    inventory: { root: item.id, truncated, items: truncated ? [item] : [item, { ...item, id: "child", parent: item.id }] } },
});
const partial = compareCaptures([editCapture(1, true), editCapture(2, false)], {}, trail);
assert.ok("inventory" in partial.data && partial.data.inventory.counts.added === null && partial.data.inventory.counts.removed === null);
assert.doesNotMatch(partial.display, /Added to scope/);

const sample: ProfileReport = {
  kind: "recording", target: "client", capturedAt: 100, notes: [], sections: {},
  frames: [[10, 10, 1, 2, 3, -1], [100, 90, 3, 4, 8, -1]], elapsedMs: 100, budgetMs: 16,
  marks: [{ label: "open", atMs: 12, frame: 1 }], readings: [{ atMs: 0, stats: {}, memory: { Process: 512 } }],
};
const recording = { ...a, report: decodeProfile(sample, "client", "recording") };
analyzeCapture(recording);
assert.equal(recording.timing?.meanHz, 20, "reciprocal of mean, not mean FPS");
assert.equal(recording.timing?.ms.renderGpu, undefined, "unavailable GPU time is not zero");
assert.equal(recording.timing?.worst[0]?.after, "open");
assert.match(inspectCapture(recording, { section: "frames" }).display, /"intervalMs":90/);
assert.throws(() => decodeProfile({ ...sample, frames: [[1, NaN, 1, 1, 1, 1]] }, "client", "recording"), /Invalid recording/);
assert.throws(() => decodeProfile(sample, "server", "recording"), /Invalid server/);
assert.throws(() => decodeProfile({ ...sample, kind: "heap" }, "client", "heap"), /heap ownership/);
assert.throws(() => decodeProfile({ ...sample, microWindow: { complete: 2, scopeFrame: 1 } }, "client", "recording"), /capture window/);
assert.throws(() => decodeProfile({ ...sample, marks: [{ label: "x".repeat(1000), frame: 0, atMs: 1 }] }, "client", "recording"), /recording/);
assert.throws(() => decodeStatus({ id: "1", target: "server", state: "recording", notes: "raw" }, "1", "server", "start"), /Malformed/);
assert.throws(() => decodeStatus({ id: "1", target: "client", state: "cancelled" }, "1", "client", "start"), /Malformed/);

// Exercise the four published tools through the same sockets as a playtest.
const bridge = new StudioBridge({ port: 4057, commandTimeoutMs: 3_000 });
const mock = new MockStudio({ autoReconnectTransitions: true, editPeer: true, helloAsServer: true });
const tools = new Map(createRobloxTools(bridge).map((tool) => [tool.name, tool]));
const ctx = { sessionId: randomUUID(), runId: randomUUID(), turn: 1, ordinal: 1, signal: new AbortController().signal };
async function run(name: string, args: ToolParams, extra: Partial<ToolExecutionContext> = {}): Promise<ToolResult> {
  const tool = tools.get(name)!;
  const input = coerceParams(tool, args);
  if (!input.ok) return { ok: false, code: "invalid", error: input.message };
  const invalid = tool.validate?.(input.values);
  if (invalid) return { ok: false, code: "invalid", error: invalid };
  const result = await tool.execute(input.values, { ...ctx, toolCallId: randomUUID(), ...extra });
  assert.notEqual(typeof result, "string");
  return result as ToolResult;
}
async function ok(name: string, args: ToolParams = {}) {
  const result = await run(name, args);
  if (!result.ok) throw new Error(`${name}: ${result.error}`);
  assert.ok(result.display.length < 8000);
  return { text: result.display, id: (result.data as { captureId?: string })?.captureId ?? "", data: result.data };
}
async function rejected(name: string, args: ToolParams, code: string, extra?: Partial<ToolExecutionContext>) {
  const result = await run(name, args, extra);
  assert.ok(!result.ok && result.code === code, JSON.stringify(result).slice(0, 500));
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await pause(20);
  assert.ok(predicate());
}
const snap = "performance_snapshot", record = "profile_performance", inspect = "inspect_performance", compare = "compare_performance";
const start = { target: "client", action: "start" };
const inventory = { target: "edit", view: "inventory", root: "Workspace" };
await bridge.start();
try {
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(2000);
  assert.equal(decideToolPolicy("ask_first", toolRisk(tools.get(record)!, { ...start, scripts: true })), "ask");
  assert.equal(decideToolPolicy("read_only", toolRisk(tools.get(inspect)!, {})), "allow");
  await rejected(snap, { view: "heap", target: "edit" }, "invalid");
  await rejected(snap, { target: "server", view: "scene", section: "triangles" }, "invalid");
  await rejected(record, { ...start, seconds: 121 }, "invalid");
  await rejected(record, { ...start, spikeMs: 30 }, "invalid");
  await rejected(record, start, "wrong_data_model");
  await rejected("start_playtest", { mode: "run", profile: "both" }, "invalid");
  mock.addScript("Workspace", "Before", "Script", "local hidden = 1");
  mock.addScript("Workspace", "Twin", "Script", "return 1");
  mock.addScript("Workspace", "Twin", "Script", "return 2");
  const original = await ok(snap, inventory);
  assert.ok(original.id && !JSON.stringify(original.data).includes("hidden"));
  await ok("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "Destination" } });
  await ok("reparent_instance", { path: "Workspace.Before", newParentPath: "Workspace.Destination" });
  await ok("reparent_instance", { path: "/Workspace/2:Twin", newParentPath: "Workspace.Destination" });
  mock.findByPath("Workspace.Destination.Before")!.source = "local changedSecret = 2";
  const edited = await ok(snap, { ...inventory, baseline: original.id });
  assert.match(edited.text, /moved; changed Source/);
  assert.match(edited.text, /"added":1,"removed":0,"moved":2,"renamed":0/);
  assert.doesNotMatch(JSON.stringify(edited.data), /changedSecret/);

  await ok("start_playtest", { mode: "play", profile: "both" });
  await bridge.waitForPeer("client", 3000);
  await rejected(snap, inventory, "wrong_data_model");
  await rejected(snap, { target: "server", view: "memory" }, "profile_busy");
  await rejected(snap, { target: "client", view: "stats" }, "playtest_owned_elsewhere", { runId: randomUUID() });
  await assert.rejects(bridge.dispatch("performance", { target: "server", sessionId: bridge.playtestSessionId }), /Another chat/);
  await assert.rejects(bridge.stopPlaytest("stale-session"), /playtest changed/);
  await assert.rejects(bridge.dispatchPeer("client", "performance", { sessionId: "other" }), /matching verified/);
  await assert.rejects(bridge.dispatchPeer("client", "run_luau", {}), /cannot be sent/);
  await assert.rejects(bridge.dispatchPeer("edit", "performance", {}), /cannot be sent/);
  const client = await ok(record, { target: "client", action: "stop" });
  const server = await ok(record, { target: "server", action: "stop" });
  assert.match(client.text, /PreRender frames/);
  assert.match(server.text, /Heartbeat ticks/);
  assert.doesNotMatch(server.text, /renderCpu/);
  assert.ok(!(await run(compare, { captures: [client.id, server.id] })).ok);
  const [scan, duringScan] = await Promise.all([run(snap, { target: "server", view: "heap" }), run(record, start)]);
  assert.ok(scan.ok && !duringScan.ok && duringScan.code === "profile_busy", "a heap walk cannot overlap a client start");
  const [sampling, duringStart] = await Promise.all([run(record, start), run(snap, { target: "server", view: "scene" })]);
  assert.ok(sampling.ok && !duringStart.ok && duringStart.code === "profile_busy", "an in-flight client start excludes server scans");
  await ok(record, { target: "client", action: "cancel" });
  const snapshots: string[] = [];
  for (let i = 0; i < 3; i++) {
    if (i) await ok("ui_click", { text: "Play" });
    snapshots.push((await ok(snap, { target: "client", view: "memory", section: "retained" })).id);
  }
  assert.match((await ok(compare, { captures: snapshots })).text, /Retention candidate: .* 1 -> 2 -> 3/);
  const both = await Promise.all(["client", "server"].map((target) =>
    run(record, { target, action: "start", scripts: true, microprofiler: true })));
  assert.ok(both[0]!.ok && !both[1]!.ok && both[1]!.code === "profile_busy", "only one side can arm the shared profiler");
  await rejected(record, start, "profile_busy");
  await rejected(record, { ...start, target: "server", microprofiler: true }, "profile_busy");
  await ok(record, { target: "client", action: "mark", label: "trigger" });
  await ok("ui_click", { text: "Play" });
  const stalled = await ok(record, { target: "client", action: "stop", baseline: client.id });
  assert.match(stalled.text, /p95 interval \(ms\) 16 -> 50/);
  assert.match(stalled.text, /settings differ/);
  assert.match((await ok(inspect, { captureId: stalled.id, section: "scriptSelf" })).text, /Menu:12 update/);
  assert.match((await ok(snap, { target: "client", view: "microprofiler", frame: 21 })).text, /update \/ RBX Main/);
  await rejected(snap, { target: "client", view: "microprofiler", frame: 20 }, "profile_unavailable");
  await ok(record, start);
  await ok(record, { target: "client", action: "cancel" });
  await rejected(record, { target: "client", action: "stop" }, "profile_expired");
  await ok(record, { ...start, microprofiler: true });
  mock.closeClientPeer();
  await until(() => !bridge.hasPeer("client"));
  await mock.connectClientPeer();
  await bridge.waitForPeer("client", 3000);
  await ok(snap, { target: "server", view: "memory" });
  await ok(record, { ...start, target: "server", microprofiler: true });
  await rejected(record, { target: "client", action: "status" }, "profile_expired");
  await ok(record, start);
  const collected = await ok("stop_playtest");
  assert.match(collected.text, /client profile: cap-/);
  assert.match(collected.text, /server profile: cap-/);
  assert.match((await ok(inspect, { captureId: stalled.id, section: "frames" })).text, /"intervalMs":50/);
  assert.ok(!(await run(inspect, { captureId: stalled.id }, { sessionId: randomUUID() })).ok);
  assert.match((await ok(snap, { ...inventory, baseline: original.id })).text, /changed Source/);

  await ok("start_playtest", { mode: "run", profile: "server" });
  await assert.rejects(bridge.dispatch("performance", { target: "client", sessionId: bridge.playtestSessionId },
    { operationId: `${ctx.sessionId}:${ctx.runId}:no-client` }), /not connected/);
  assert.ok(mock.stopPlaytestExternally());
  await until(() => bridge.studioMode === "edit");
  await rejected(record, { target: "server", action: "stop" }, "wrong_data_model");
  assert.ok(bridge.editTargetReady);
  for (let i = 0; i < 24; i++) await ok(snap, { target: "edit", view: "stats" });
  assert.ok(!(await run(inspect, { captureId: stalled.id })).ok, "old profiles expire");
  console.log("Profiling: regressions, changes, bounded comparisons, peer isolation and lifecycle passed.");
} finally {
  mock.close();
  await bridge.close();
}
