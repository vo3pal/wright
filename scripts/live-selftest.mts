#!/usr/bin/env tsx
// Live check of the self-testing tools against a real Studio: screenshots in
// edit and in a playtest, snippets inside the running game, the UI listing and
// simulated input. It starts a short playtest in "play" mode and stops it
// again; nothing in the place is changed, unless --undo is passed (two probe
// folders in Workspace, to see that one Ctrl+Z takes back both).
//
// Close the Wright app first (this takes its port), open a place in Studio
// with the Wright plugin on, then: npm run live-selftest
// Add -- --profile for lightweight startup recordings on both sides and a
// comparison across the input step. No global profilers are enabled.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolParams, ToolResult } from "../src/agent/types.js";
import { StudioBridge } from "../src/bridge/studioBridge.js";
import { createRobloxTools } from "../src/tools/roblox/index.js";
import { systemStudioWindow } from "../src/tools/roblox/studioWindow.js";

const out = join(tmpdir(), "wright-selftest");
mkdirSync(out, { recursive: true });

// An isolated Studio or mock on a custom port need not own the desktop window.
const port = Number(process.env.WRIGHT_SELFTEST_PORT) || undefined;
const bridge = new StudioBridge({ commandTimeoutMs: 60_000, minimumPluginVersion: "1.0.0", port });
await bridge.start();
console.log(`Listening on ${bridge.url}; waiting up to 60 s for Studio…`);
const hello = await bridge.waitForPlugin(60_000).catch(() => null);
if (!hello) {
  console.log("Studio did not connect. Open a place, turn the Wright plugin on, and make sure the Wright app is closed.");
  console.log("Bridge events:", JSON.stringify(bridge.recentEvents.slice(-5)));
  await bridge.close();
  process.exit(1);
}
console.log(`Connected: ${hello.placeName}, plugin ${hello.pluginVersion}, mode ${hello.studioMode}\n`);

const tools = new Map(createRobloxTools(bridge, undefined, { studioWindow: port ? undefined : systemStudioWindow }).map((tool) => [tool.name, tool]));
const results: Array<{ step: string; ok: boolean; detail: string }> = [];

async function step(name: string, tool: string, params: ToolParams = {}, expect?: (result: ToolResult) => string | null): Promise<ToolResult> {
  const started = Date.now();
  let result: ToolResult;
  try {
    const raw = await tools.get(tool)!.execute(params);
    result = typeof raw === "string" ? { ok: true, display: raw } : raw;
  } catch (error) {
    result = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const problem = result.ok ? expect?.(result) ?? null : result.error;
  const text = (result.ok ? result.display : result.error).split("\n").slice(0, 6).join("\n    ");
  results.push({ step: name, ok: !problem, detail: problem ?? "" });
  console.log(`${problem ? "FAIL" : "ok  "} ${name} (${Date.now() - started} ms)\n    ${text}`);
  if (result.ok && result.images?.[0]) {
    const file = join(out, `${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.jpg`);
    writeFileSync(file, Buffer.from(result.images[0].data, "base64"));
    console.log(`    saved ${file} (${Math.round(Buffer.from(result.images[0].data, "base64").length / 1024)} KB)`);
  }
  return result;
}

const position = async (): Promise<number[] | null> => {
  const result = await tools.get("run_luau")!.execute({
    target: "server",
    code: 'local player = game:GetService("Players"):GetPlayers()[1]\nlocal root = player and player.Character and player.Character:FindFirstChild("HumanoidRootPart")\nif not root then return "none" end\nreturn string.format("%.1f,%.1f,%.1f", root.Position.X, root.Position.Y, root.Position.Z)',
  });
  const returned = typeof result !== "string" && result.ok ? (result.data as { returned?: string[] }).returned?.[0] : undefined;
  return returned && returned !== "none" ? returned.split(",").map(Number) : null;
};

if (bridge.studioMode !== "edit") {
  console.log(`Studio is in "${bridge.studioMode}" mode. Stop the playtest and run this again.`);
  await bridge.close();
  process.exit(1);
}

await step("edit screenshot", "screenshot");
await step("edit UI listing", "ui_snapshot");

// Plugin 2.11.0: the UI measured at phone, tablet and console size on a copy
// kept off screen. Also shows whether this Studio measures text in that copy.
const layout = await step("layout at other screen sizes", "ui_layout_check", {}, (result) =>
  /Text fit was not measured/.test(result.ok ? result.display : "") ? "Studio did not measure text in the off-screen copy" : null);
if (!layout.ok && /no enabled ScreenGui/.test(layout.error)) {
  results.at(-1)!.ok = true;
  console.log("    (nothing to measure: put a ScreenGui in StarterGui to try this step)");
}

// Opt-in, because it changes the place: two folders made as one run should be
// one undo step. Run with: npm run live-selftest -- --undo
if (process.argv.includes("--undo")) {
  const run = `${randomUUID()}:${randomUUID()}`;
  const make = (name: string) => bridge.dispatch("create_instance",
    { className: "Folder", parentPath: "Workspace", properties: { Name: name } }, { operationId: `${run}:${name}` });
  const first = await make("WrightUndoProbeA");
  const second = await make("WrightUndoProbeB");
  const joined = first.success && second.success && first.undo?.appended !== true && second.undo?.appended === true;
  results.push({ step: "two changes of one run are one undo step", ok: joined, detail: joined ? "" : `first ${JSON.stringify(first.undo ?? first.error)}, second ${JSON.stringify(second.undo ?? second.error)}` });
  console.log(`${joined ? "ok  " : "FAIL"} two changes of one run are one undo step\n    Now press Ctrl+Z once in Studio: both WrightUndoProbe folders in Workspace should disappear together.`);
  console.log("    Then make them again (Ctrl+Y), move any part by hand, and run this again: the new folders must undo without undoing your move.");
}

const profile = process.argv.includes("--profile");
const captureId = (result: ToolResult) => result.ok ? (result.data as { captureId?: string })?.captureId : undefined;
const capture = async (name: string, tool: string, params: ToolParams) =>
  captureId(await step(name, tool, params, (result) => captureId(result) ? null : "missing performance capture ID"));
const started = await step("start playtest", "start_playtest", { mode: "play", ...(profile ? { profile: "both" } : {}) });
if (started.ok) {
  const waitStarted = Date.now();
  const helper = await bridge.waitForPeer("edit", 15_000).then(() => true, () => false);
  results.push({ step: "edit window joins the playtest", ok: helper, detail: helper ? "" : "the edit window did not connect as a helper" });
  console.log(`${helper ? "ok  " : "FAIL"} edit window joins the playtest (${Date.now() - waitStarted} ms)`);

  await step("server snippet", "run_luau", {
    target: "server",
    code: 'local RunService = game:GetService("RunService")\nreturn "players=" .. #game:GetService("Players"):GetPlayers(), "server=" .. tostring(RunService:IsServer())',
  }, (result) => /server=true/.test(result.ok ? result.display : "") ? null : "the snippet did not run on the server");
  await step("client snippet", "run_luau", {
    target: "client",
    code: 'local player = game:GetService("Players").LocalPlayer\nreturn "local player=" .. (player and player.Name or "none")',
  }, (result) => /local player=(?!none)/.test(result.ok ? result.display : "") ? null : "the snippet did not find the local player");

  // Give the character a moment to spawn before looking and moving.
  for (let attempt = 0; attempt < 20 && !(await position()); attempt++) await new Promise((resolve) => setTimeout(resolve, 500));
  await step("play screenshot", "screenshot");
  await step("play UI listing", "ui_snapshot");

  const stats = { target: "client", view: "stats" };
  const baseline = profile ? await capture("client counters before input", "performance_snapshot", stats) : undefined;
  const before = await position();
  await step("hold W for one second", "send_input", { type: "key", key: "W", hold: 1 });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = await position();
  const moved = before && after ? Math.hypot(after[0]! - before[0]!, after[2]! - before[2]!) : 0;
  results.push({ step: "the character walked", ok: moved > 1, detail: moved > 1 ? "" : `moved ${moved.toFixed(1)} studs (before ${before}, after ${after})` });
  console.log(`${moved > 1 ? "ok  " : "FAIL"} the character walked ${moved.toFixed(1)} studs`);

  let clientId: string | undefined;
  if (profile) {
    const afterId = await capture("client counters after input", "performance_snapshot", stats);
    if (baseline && afterId) await step("compare client counters", "compare_performance", { captures: [baseline, afterId] }, (result) =>
      result.ok && (result.data as { sections?: { stats?: unknown } })?.sections?.stats ? null : "missing Stats comparison");
    clientId = await capture("collect client startup", "profile_performance", { target: "client", action: "stop" });
  }
  await step("stop playtest", "stop_playtest", {}, (result) => {
    if (!profile) return null;
    const profiles = result.ok ? (result.data as { profiles?: Array<{ target: string; frames: number }> })?.profiles : undefined;
    return profiles?.some((p) => p.target === "server" && p.frames > 0) ? null : "server startup recording not collected";
  });
  const edit = await bridge.ensureEditTarget(15_000).catch(() => false);
  results.push({ step: "Studio is back in edit mode", ok: edit, detail: edit ? "" : `mode is ${bridge.studioMode}` });
  console.log(`${edit ? "ok  " : "FAIL"} Studio is back in edit mode`);
  if (clientId) await step("inspect saved client frames", "inspect_performance", { captureId: clientId, section: "frames", limit: 3 }, (result) => {
    const data = result.ok ? result.data as { target?: string; frames?: unknown[] } : undefined;
    return data?.target === "client" && data.frames?.length ? null : "no client frames after edit handoff";
  });
}

const failures = results.filter((entry) => !entry.ok);
console.log(`\n${results.length - failures.length} of ${results.length} steps passed. Pictures are in ${out}`);
for (const failure of failures) console.log(`  FAILED ${failure.step}: ${failure.detail}`);
console.log("\nBridge events:\n" + bridge.recentEvents.slice(-12).map((event) => `  ${event.event}${event.detail ? `: ${event.detail}` : ""}`).join("\n"));
await bridge.close();
process.exit(failures.length ? 1 : 0);
