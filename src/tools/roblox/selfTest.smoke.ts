// Self-testing tools against MockStudio over a real bridge: screenshots in
// edit and during a playtest (through the edit window's second connection),
// snippets inside the running game, simulated input, and the UI listing.
import { strict as assert } from "node:assert";
import jpeg from "jpeg-js";
import type { ToolParams, ToolResult } from "../../agent/types.js";
import { MockStudio } from "../../bridge/mockStudio.js";
import { MOCK_VIEWPORT } from "../../bridge/mockRuntime.js";
import { PEER_COMMANDS, PeerError } from "../../bridge/peers.js";
import { COMMAND_NAMES } from "../../bridge/protocol.js";
import { StudioBridge } from "../../bridge/studioBridge.js";
import { decideToolPolicy, toolRisk } from "../../agent/policy.js";
import { createCaptureTools, looksUndrawn } from "./capture-tools.js";
import { createRobloxTools } from "./index.js";
import { formatLayoutCheck } from "./layout-tools.js";
import type { StudioWindow, StudioWindowState } from "./studioWindow.js";

let passed = 0;
const check = (name: string, condition: unknown) => {
  assert.ok(condition, name);
  passed++;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition: () => boolean, label: string, timeoutMs = 3_000) => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(10);
  }
};

const sent: string[] = [];
const bridge = new StudioBridge({ port: 4031, commandTimeoutMs: 5_000, onCommandEvent: (event) => { if (event.type === "sent") sent.push(event.command); } });
await bridge.start();
// helloAsServer: as in real Studio, the bridge hears from the play server,
// which reports "run" whether or not the playtest has a player.
const mock = new MockStudio({ autoReconnectTransitions: true, editPeer: true, helloAsServer: true });
const inPlaytest = () => bridge.studioMode === "play" || bridge.studioMode === "run";
await mock.connect(bridge.url);
await bridge.waitForPlugin(2_000);
const tools = new Map(createRobloxTools(bridge).map((tool) => [tool.name, tool]));
const run = async (name: string, params: ToolParams = {}): Promise<ToolResult> => {
  const tool = tools.get(name)!;
  const invalid = tool.validate?.(params);
  if (invalid) return { ok: false, code: "invalid", error: invalid };
  const result = await tool.execute(params);
  return typeof result === "string" ? { ok: true, display: result } : result;
};
const decode = (result: ToolResult) => {
  assert.ok(result.ok && result.images?.length === 1, "one picture");
  const image = result.images![0]!;
  return { image, pixels: jpeg.decode(Buffer.from(image.data, "base64"), { useTArray: true }) };
};

// ── Registration and policy ────────────────────────────────────────────────
for (const name of ["screenshot", "send_input", "ui_snapshot", "ui_click", "ui_layout_check"]) check(`${name} is published`, tools.has(name));
for (const command of ["capture_screenshot", "capture_begin", "capture_read", "capture_chunk", "capture_release", "runtime_eval", "send_input", "ui_snapshot", "ui_click", "ui_layout_check"]) {
  check(`${command} is a protocol command`, (COMMAND_NAMES as readonly string[]).includes(command));
}
check("looking is allowed in Read only", decideToolPolicy("read_only", toolRisk(tools.get("screenshot")!, {})) === "allow"
  && decideToolPolicy("read_only", toolRisk(tools.get("ui_snapshot")!, {})) === "allow"
  && decideToolPolicy("read_only", toolRisk(tools.get("ui_layout_check")!, {})) === "allow");
check("input asks first in Ask first and is refused in Read only",
  decideToolPolicy("ask_first", toolRisk(tools.get("send_input")!, { type: "key", key: "W" })) === "ask"
  && decideToolPolicy("read_only", toolRisk(tools.get("ui_click")!, { text: "Play" })) === "deny");
check("a playtest snippet is still an action that needs approval in Ask first",
  decideToolPolicy("ask_first", toolRisk(tools.get("run_luau")!, { code: "return 1", target: "server" })) === "ask");

// ── Edit mode ──────────────────────────────────────────────────────────────
const editShot = await run("screenshot");
check("edit screenshot succeeds", editShot.ok && /Studio viewport, 640x360 pixels \(edit mode\)/.test(editShot.display));
{
  const { image, pixels } = decode(editShot);
  check("the picture is a JPEG of the viewport", image.mediaType === "image/jpeg" && pixels.width === MOCK_VIEWPORT.width && pixels.height === MOCK_VIEWPORT.height);
  // The mock paints red rising left to right and green rising top to bottom.
  const at = (x: number, y: number): [number, number, number] => { const i = (y * pixels.width + x) * 4; return [pixels.data[i]!, pixels.data[i + 1]!, pixels.data[i + 2]!]; };
  check("pixels arrive in the right order across pieces", at(4, 180)[0] < 20 && at(635, 180)[0] > 235 && at(320, 4)[1] < 20 && at(320, 355)[1] > 235);
  check("the edit picture is the edit DataModel's", Math.abs(at(320, 180)[2] - 64) < 12);
}
const framed = await run("screenshot", { lookAt: "Workspace.Lobby" });
check("lookAt is reported", framed.ok && /framed on Workspace\.Lobby/.test(framed.display));
check("framing an object leaves the game's UI out of the picture", framed.ok && framed.display.includes("UI was hidden"));
const overhead = await run("screenshot", { lookAt: "Workspace.Lobby", orientation: { pitch: 90 } });
check("the requested angle reaches the plugin", overhead.ok && overhead.display.includes('"pitch":90'));
check("invalid angles are refused", !(await run("screenshot", { orientation: { pitch: 91 } })).ok);
const framedWithUi = await run("screenshot", { lookAt: "Workspace.Lobby", hideUi: false });
check("hideUi false keeps the UI over a framed object", framedWithUi.ok && !framedWithUi.display.includes("UI was hidden"));
const sceneOnly = await run("screenshot", { hideUi: true });
check("hideUi true hides the UI without framing anything", sceneOnly.ok && sceneOnly.display.includes("UI was hidden"));
const ordinary = await run("screenshot", {});
check("an ordinary screenshot keeps the UI", ordinary.ok && !ordinary.display.includes("UI was hidden"));
{
  // A Studio behind other windows sometimes hands back a picture much smaller than its viewport.
  const captures = () => sent.filter((command) => command === "capture_screenshot").length;
  let before = captures();
  mock.runtime.smallCaptures = 1;
  const retaken = await run("screenshot", {});
  check("a small picture is taken again, and the full-size one is used", retaken.ok && retaken.display.includes("640x360") && !retaken.display.includes("small picture") && captures() - before === 2);
  before = captures();
  mock.runtime.smallCaptures = 5;
  const stillSmall = await run("screenshot", {});
  check("a picture that stays small is kept, after two more tries, and says so", stillSmall.ok && stillSmall.display.includes("256x144") && stillSmall.display.includes("small picture (256x144)") && captures() - before === 3);
  mock.runtime.smallCaptures = 0;
  before = captures();
  const normal = await run("screenshot", {});
  check("a full-size picture is taken once", normal.ok && captures() - before === 1);
}
const missing = await run("screenshot", { lookAt: "Workspace.Missing" });
check("a missing lookAt target fails clearly", !missing.ok && /Instance not found/.test(missing.error));

// ── A minimised Studio ─────────────────────────────────────────────────────
// It still hands back a picture, with no scene in it. The tool asks the
// operating system, shows the window without focusing it, and hides it again.
{
  const flat = Buffer.alloc(640 * 360 * 4, 28);
  const withUi = Buffer.from(flat);
  withUi.fill(200, 0, Math.floor(withUi.length * 0.04));
  const scene = Buffer.alloc(640 * 360 * 4);
  for (let at = 0; at < scene.length; at++) scene[at] = (at * 37) % 251;
  check("a flat frame is recognised, with or without a little UI on it", looksUndrawn(flat) && looksUndrawn(withUi));
  check("a drawn scene is not mistaken for a flat frame", !looksUndrawn(scene));

  const calls: string[] = [];
  const windowFor = (state: StudioWindowState, canReveal = true): StudioWindow => ({
    state: async (placeName) => { calls.push(`state:${placeName}`); return state; },
    reveal: async () => {
      calls.push("reveal");
      return canReveal ? { hide: async () => { calls.push("hide"); } } : null;
    },
  });
  const shoot = async (window: StudioWindow) => {
    calls.length = 0;
    const result = await createCaptureTools(bridge, {}, { studioWindow: window })[0]!.execute({});
    return typeof result === "string" ? { ok: true as const, display: result } : result;
  };

  const visible = await shoot(windowFor("visible"));
  check("a visible Studio is only asked about, never moved", visible.ok && calls.join() === `state:${bridge.pluginInfo?.placeName}`);
  const before = sent.length;
  const minimised = await shoot(windowFor("minimised"));
  check("a minimised Studio is shown, captured again, and hidden", minimised.ok && calls.slice(1).join() === "reveal,hide"
    && sent.slice(before).filter((command) => command === "capture_screenshot").length === 2);
  check("the retaken picture is the one returned", minimised.ok && minimised.images?.length === 1 && !/flat colour/.test(minimised.display));
  const stuck = await shoot(windowFor("minimised", false));
  check("a Studio that cannot be shown is reported, not handed over as a blank picture", !stuck.ok && stuck.code === "window_minimised" && !calls.includes("hide"));
}

const editUi = await run("ui_snapshot");
check("edit ui_snapshot lists StarterGui", editUi.ok && /StarterGui: 3 visible elements, 1 hidden or off screen/.test(editUi.display)
  && /\[button\] "Play" StarterGui\.Menu\.PlayButton at \(40, 40\), 120x40/.test(editUi.display));
check("hidden elements are left out", editUi.ok && !/HiddenButton/.test(editUi.display));

// ── Layout at other screen sizes ───────────────────────────────────────────
const layout = await run("ui_layout_check");
check("ui_layout_check measures phone, tablet and console by default", layout.ok
  && /Layout of StarterGui\.Menu at 3 screen sizes: 4 problems\./.test(layout.display)
  && /phone 844x390 \(touch\): 2 problems in 3 elements\./.test(layout.display)
  && /console 1920x1080: no problems in 3 elements\./.test(layout.display));
check("a small button is named with its size", layout.ok
  && /- small tap target: "Play" StarterGui\.Menu\.PlayButton is 120x40, under 44 px/.test(layout.display));
check("the result says it is not a look at the UI", layout.ok && /take a screenshot as well/.test(layout.display));
const oneSize = await run("ui_layout_check", { path: "StarterGui.Menu", sizes: ["1280x720", "console"] });
check("a custom size is accepted and treated as touch up to tablet width", oneSize.ok && /1280x720 1280x720 \(touch\): 2 problems/.test(oneSize.display)
  && sent.at(-2) === "ui_layout_check" && sent.at(-1) === "run_luau");
const badSize = async (sizes: string[]) => { const result = await run("ui_layout_check", { sizes }); return !result.ok && result.code === "invalid"; };
check("sizes are validated before Studio is asked", await badSize(["watch"]) && await badSize(["phone", "tablet", "laptop", "console", "small-phone"]) && await badSize(["90x90"]));
check("an unknown ScreenGui is reported", (await run("ui_layout_check", { path: "StarterGui.Nope" })).ok === false);
check("text Studio could not measure is said so", /Text fit was not measured/.test(formatLayoutCheck({ guis: ["StarterGui.Shop"], textMeasured: false, sizes: [] })));
check("every kind of problem reads as a sentence", (() => {
  const text = formatLayoutCheck({ guis: ["StarterGui.Shop"], textMeasured: true, sizes: [{ name: "phone", width: 844, height: 390, touch: true, elements: 9, truncated: true,
    counts: { cut_off: 1, text_cut: 1, overlap: 1, small_target: 30 }, offScreen: 2, offScreenPaths: ["StarterGui.Shop.Reward"],
    issues: [
      { kind: "cut_off", path: "StarterGui.Shop.Buy", text: "Buy", side: "right", by: 76 },
      { kind: "text_cut", path: "StarterGui.Shop.Title", text: "Welcome", width: 80, height: 12 },
      { kind: "overlap", path: "StarterGui.Shop.Buy", other: "StarterGui.Shop.Sell", percent: 33 },
    ] }] });
  return /33 problems/.test(text) && /cut off: "Buy" StarterGui\.Shop\.Buy runs 76 px past the right edge/.test(text)
    && /text does not fit: "Welcome" in StarterGui\.Shop\.Title \(80x12\)/.test(text)
    && /overlap: StarterGui\.Shop\.Buy and StarterGui\.Shop\.Sell cover 33% of the smaller one/.test(text)
    && /and 30 more of the same kinds/.test(text)
    && /2 elements are entirely off screen \(StarterGui\.Shop\.Reward, \.\.\.\): fine if a script slides them in/.test(text);
})());

// ── One undo step per run ──────────────────────────────────────────────────
{
  const chat = "99999999-9999-4999-8999-999999999999", runA = "11111111-1111-4111-8111-111111111111", runB = "22222222-2222-4222-8222-222222222222";
  const make = (run: string, name: string) => bridge.dispatch("create_instance",
    { className: "Folder", parentPath: "Workspace", properties: { Name: name } }, { operationId: `${chat}:${run}:${name}` });
  check("a run with no changes has no undo steps", bridge.undoOf(runA) === null);
  const first = await make(runA, "UndoA1");
  const second = await make(runA, "UndoA2");
  check("a run's later changes join its first undo step", first.undo?.appended !== true && second.undo?.appended === true
    && JSON.stringify(bridge.undoOf(runA)) === '{"changes":2,"steps":1}');
  await bridge.dispatch("get_children", { path: "Workspace" }, { operationId: `${chat}:${runA}:read` });
  check("a read is not a change", bridge.undoOf(runA)?.changes === 2);
  mock.userEdit();
  await make(runA, "UndoA3");
  check("a change by the user in between starts a new step", JSON.stringify(bridge.undoOf(runA)) === '{"changes":3,"steps":2}');
  await make(runB, "UndoB1");
  await make(runA, "UndoA4");
  check("another chat's run has its own steps", JSON.stringify(bridge.undoOf(runB)) === '{"changes":1,"steps":1}'
    && JSON.stringify(bridge.undoOf(runA)) === '{"changes":4,"steps":3}');
  const outside = await bridge.dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "UndoUi" } }, { operationId: "ui:revert:1" });
  check("the app's own change joins no run", outside.success && outside.undo?.appended !== true);
  bridge.endRun(runA);
  check("a finished run's count is dropped", bridge.undoOf(runA) === null);
}

const noPlaytestInput = await run("send_input", { type: "key", key: "W" });
check("input needs a playtest", !noPlaytestInput.ok && noPlaytestInput.code === "no_playtest");
const noPlaytestEval = await run("run_luau", { code: "return 1", target: "server" });
check("a playtest snippet needs a playtest", !noPlaytestEval.ok && noPlaytestEval.code === "no_playtest");
check("send_input validates its shape", (await run("send_input", { type: "click", x: 5 })).ok === false
  && (await run("send_input", { type: "wave" })).ok === false);
check("ui_click needs path or text", (await run("ui_click", {})).ok === false);
check("run_luau rejects an unknown target", (await run("run_luau", { code: "return 1", target: "moon" })).ok === false);

// ── Play mode: the running game owns the bridge, the edit window helps ─────
const started = await run("start_playtest", { mode: "play" });
check("playtest starts in play mode", started.ok && inPlaytest());
await until(() => bridge.hasPeer("edit"), "the edit window to connect beside the playtest");
check("the edit window is kept as a helper, not the primary", inPlaytest() && mock.editPeerConnected);
check("the play server's hello does not say whether a player exists", bridge.pluginInfo?.studioMode === "run");
check("diagnostics list the edit helper", (bridge.diagnostics.peers as { role: string }[]).some((peer) => peer.role === "edit"));

for (const command of ["run_luau", "create_instance", "get_tree", "stop_playtest_session"]) {
  await assert.rejects(bridge.dispatchPeer("edit", command, {}), (error: unknown) => error instanceof PeerError && error.code === "peer_command_refused");
}
check("the helper accepts only screenshot-reading commands", PEER_COMMANDS.size === 3);

const playShot = await run("screenshot", { lookAt: "Workspace.Lobby" });
check("a playtest never substitutes its view for a requested angle", !(await run("screenshot", { orientation: { yaw: 30 } })).ok);
const playSceneOnly = await run("screenshot", { hideUi: true });
check("the player's UI can be hidden in a playtest picture", playSceneOnly.ok && playSceneOnly.display.includes("UI was hidden"));
check("play screenshot succeeds", playShot.ok && /Player's screen in the playtest, 640x360 pixels \(play mode\)/.test(playShot.display));
check("lookAt is ignored during a playtest, and said so", playShot.ok && /lookAt was ignored/.test(playShot.display));
{
  const { pixels } = decode(playShot);
  const i = (180 * pixels.width + 320) * 4;
  check("the picture came from the running game", Math.abs(pixels.data[i + 2]! - 200) < 12);
}

const serverEval = await run("run_luau", { code: "return #game.Players:GetPlayers()", target: "server", label: "Count players" });
check("a snippet runs on the playtest server", serverEval.ok && /Ran Count players on the playtest server\./.test(serverEval.display) && /on the server/.test(serverEval.display));
const clientEval = await run("run_luau", { code: "return 1", target: "client" });
check("a snippet runs on the playtest client", clientEval.ok && /on the playtest client/.test(clientEval.display));
const evalError = await run("run_luau", { code: 'error("boom")', target: "server" });
check("a failing playtest snippet reports its error", !evalError.ok && /boom/.test(evalError.error));
const editDuringPlay = await run("run_luau", { code: "return 1" });
check("an edit snippet is still refused during a playtest", !editDuringPlay.ok);
check("snippets went to the right side", mock.runtime.snippets.map((entry) => entry.target).join(",") === "server,client,server");

const playUi = await run("ui_snapshot");
check("play ui_snapshot lists PlayerGui", playUi.ok && /PlayerGui: 3 visible/.test(playUi.display) && /"Clicks: 0"/.test(playUi.display));
const clicked = await run("ui_click", { text: "Play" });
check("ui_click presses a button by text", clicked.ok && /Clicked "Play" PlayerGui\.Menu\.PlayButton at \(100, 60\)/.test(clicked.display));
const afterClick = await run("ui_snapshot", { filter: "clicks" });
check("the click changed the game", afterClick.ok && /"Clicks: 1"/.test(afterClick.display) && !/PlayButton/.test(afterClick.display));
const hiddenClick = await run("ui_click", { path: "PlayerGui.Menu.HiddenButton" });
check("a hidden element cannot be clicked", !hiddenClick.ok && hiddenClick.code === "hidden");
const absent = await run("ui_click", { text: "Nope" });
check("an absent element is reported", !absent.ok && absent.code === "not_found");

const coordinateClick = await run("send_input", { type: "click", x: 100, y: 60 });
check("a coordinate click lands on what the screenshot shows", coordinateClick.ok && /Clicked left at \(100, 60\)/.test(coordinateClick.display));
check("that click also counted", /"Clicks: 2"/.test(((await run("ui_snapshot", { filter: "clicks" })) as { display: string }).display));
const key = await run("send_input", { type: "key", key: "W", hold: 0.2 });
check("a key press is sent to the client", key.ok && /Pressed W/.test(key.display) && mock.runtime.inputs.some((input) => input.kind === "key" && input.key === "W" && input.hold === 0.2 && input.target === "client"));
const unfocused = await run("send_input", { type: "text", text: "Ada" });
check("typing needs a focused text box", !unfocused.ok && unfocused.code === "no_focus");
await run("ui_click", { path: "PlayerGui.Menu.NameBox" });
const typed = await run("send_input", { type: "text", text: "Ada", submit: true });
check("typing reaches the focused text box", typed.ok && /Typed 3 characters and pressed Enter/.test(typed.display));
check("input carries the size of the last screenshot", mock.runtime.inputs.every((input) => input.kind === "ui_click" || (input.imageWidth === 640 && input.imageHeight === 360)));
check("outside the picture is refused", !(await run("send_input", { type: "click", x: 5_000, y: 5 })).ok);

// ── Losing the helper ──────────────────────────────────────────────────────
mock.closeEditPeer();
await until(() => !bridge.hasPeer("edit"), "the helper to disconnect");
const noHelper = await Promise.race([
  run("screenshot"),
  sleep(12_000).then((): ToolResult => ({ ok: false, error: "timed out", code: "test_timeout" })),
]);
check("without the edit window a play screenshot explains what is missing", !noHelper.ok && noHelper.code === "edit_window_unavailable");
await mock.connectEditPeer();
await until(() => bridge.hasPeer("edit"), "the helper to return");
check("the helper can come back", (await run("screenshot")).ok);

// ── Stopping hands the bridge back ─────────────────────────────────────────
const stopped = await run("stop_playtest");
check("stop_playtest returns to edit", stopped.ok && bridge.studioMode === "edit");
await until(() => !bridge.hasPeer("edit") && !mock.editPeerConnected, "the helper to be released");
check("the helper is released when the playtest ends", bridge.connected && bridge.editTargetReady);
check("edits work again", (await run("run_luau", { code: "return 1" })).ok);

// ── Run mode has no player ─────────────────────────────────────────────────
check("run mode starts", (await run("start_playtest", { mode: "run" })).ok && inPlaytest());
await until(() => bridge.hasPeer("edit"), "the helper in run mode");
const runShot = await run("screenshot");
check("run-mode screenshot shows the running scene", runShot.ok && /Running scene in the playtest/.test(runShot.display));
const runClient = await run("run_luau", { code: "return 1", target: "client" });
check("run mode has no client for snippets", !runClient.ok && runClient.code === "no_client");
const runInput = await run("send_input", { type: "key", key: "W" });
check("run mode has no client for input", !runInput.ok && runInput.code === "no_client");
const runUi = await run("ui_snapshot");
check("run mode has no player screen", !runUi.ok && runUi.code === "no_client");
check("run mode still runs server snippets", (await run("run_luau", { code: "return 1", target: "server" })).ok);
// A wait during the playtest ends when the user presses Studio's Stop, instead of running out its time.
const waitStarted = Date.now();
const waiting = run("wait", { seconds: 30 });
await sleep(300);
check("Studio's Stop button ends the playtest", mock.stopPlaytestExternally());
const waited = await waiting;
check("a wait ends early when the playtest ends", waited.ok && (waited.data as { endedBecause?: string }).endedBecause === "playtest_ended" &&
  Date.now() - waitStarted < 10_000 && bridge.studioMode === "edit");

mock.close();
await bridge.close();
console.log(`selfTest.smoke: ${passed} passed`);
process.exit(0);
