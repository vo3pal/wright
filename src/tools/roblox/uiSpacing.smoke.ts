// Spacing and text check: the geometry on small screens built here, the faults of the test chats of
// 2026-12-06 (a label 2 px from a key hint, 9 px captions, TextScaled rows), reading the snippet's answer,
// and ui_layout_check against a stand-in bridge. Nothing here needs Studio.
import { strict as assert } from "node:assert";
import type { StudioBridge } from "../../bridge/studioBridge.js";
import type { ToolResult } from "../../agent/types.js";
import { createLayoutTools } from "./layout-tools.js";
import {
  describeSpacing, findSpacingIssues, MAX_NODES, readUiScan, spacingNote, textRect, uiSpacingSnippet,
  type SpacingIssue, type UiNode, type UiScan, type UiText,
} from "./uiSpacing.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };

// ── A screen, built by hand ──

interface Extra extends Partial<Omit<UiNode, "text">> { text?: Partial<UiText> }

function screen(insets = "CoreUISafeInsets", width = 1106, height = 621) {
  const scan: UiScan = { viewport: { width, height }, guis: [{ path: "StarterGui.Hud", insets, width, height }], nodes: [], truncated: false };
  const add = (node: UiNode) => { scan.nodes.push(node); return scan.nodes.length; };
  const base = (parent: number, name: string, x: number, y: number, w: number, h: number, extra: Extra = {}): UiNode => ({
    parent, gui: 1, name, className: "Frame", rect: { x, y, w, h }, box: false, button: false, image: false, clips: false, rotated: false, border: 0,
    ...extra, text: undefined,
  });
  return {
    scan,
    /** A frame with a solid background. */
    box: (parent: number, name: string, x: number, y: number, w: number, h: number, extra: Extra = {}) => add({ ...base(parent, name, x, y, w, h, extra), box: true }),
    /** A frame nobody sees. */
    group: (parent: number, name: string, x: number, y: number, w: number, h: number, extra: Extra = {}) => add(base(parent, name, x, y, w, h, extra)),
    /** A label whose letters fill `bounds`, left-aligned and centred vertically unless told otherwise. */
    label: (parent: number, name: string, value: string, x: number, y: number, w: number, h: number, size: number, bounds: [number, number], extra: Extra = {}) => add({
      ...base(parent, name, x, y, w, h, extra), className: "TextLabel",
      text: { value, size, bounds, alignX: 0, alignY: 1, pad: [0, 0, 0, 0], stroke: 0, scaled: false, limited: false, fits: true, ...extra.text },
    }),
    report: () => findSpacingIssues(scan),
  };
}
const kinds = (issues: SpacingIssue[]) => issues.map((issue) => issue.kind).join(",");

// ── Where the letters are ──
{
  const ui = screen();
  const left = ui.label(0, "Left", "Coins", 100, 100, 200, 40, 20, [60, 24]);
  const centred = ui.label(0, "Centred", "Coins", 100, 100, 200, 40, 20, [60, 24], { text: { alignX: 1 } });
  const padded = ui.label(0, "Padded", "Coins", 100, 100, 200, 40, 20, [60, 24], { text: { alignX: 2, alignY: 2, pad: [0, 0, 12, 6], stroke: 2 } });
  const blank = ui.label(0, "Blank", "Coins", 100, 100, 200, 40, 20, [0, 0]);
  const rect = (index: number) => textRect(ui.scan.nodes[index - 1]!);
  check("left-aligned text starts at the box's left and sits in the middle of its height", rect(left)!.x === 100 && rect(left)!.y === 108 && rect(left)!.w === 60);
  check("centred text is centred", rect(centred)!.x === 170);
  check("padding moves the text and an outline widens it", rect(padded)!.x === 100 + 200 - 12 - 60 - 2 && rect(padded)!.y === 100 + 40 - 6 - 24 - 2 && rect(padded)!.w === 64);
  check("text Studio has not drawn is not measured", rect(blank) === null);
}

// ── The horror HUD: a label against a key hint ──
{
  const ui = screen();
  const dock = ui.box(0, "VitalsDock", 356, 508, 316, 50, { border: 1 });
  const row = ui.group(dock, "StaminaModule", 364, 514, 150, 38);
  ui.label(row, "Title", "STAMINA", 380, 516, 52, 16, 13, [50, 15]);
  const hint = ui.box(row, "KeyHint", 433, 516, 40, 16, { border: 1 });
  ui.label(hint, "Key", "SHIFT", 433, 516, 40, 16, 12, [28, 13], { text: { alignX: 1 } });
  const report = ui.report();
  const crowded = report.issues.find((issue) => issue.kind === "crowded");
  check("a label 2 px from the box beside it is crowded", crowded?.kind === "crowded" && crowded.text === "STAMINA" && crowded.gap === 2 && crowded.leave === 8
    && crowded.other === "StarterGui.Hud.VitalsDock.StaminaModule.KeyHint");
  check("a short word centred in its badge has room", !report.issues.some((issue) => issue.kind === "text_edge"));
  check("an invisible wrapper between them does not hide it", report.problems === 1);
  const text = describeSpacing(ui.scan, report);
  check("the report names the pair, the gap and the room to leave", /Spacing and text at the Studio window's size \(1106x621\): 1 problem in 2 labels\./.test(text)
    && /- crowded: "STAMINA" is 2 px from StarterGui\.Hud\.VitalsDock\.StaminaModule\.KeyHint; leave 8 px or more/.test(text));
  check("it says how to make room, never by shrinking text or removing anything", /Make room with a UIPadding.*Do not shrink text or remove anything \(detail, icons, labels\)/.test(text) && !/fewer words/.test(text));
}

// ── Text against the edge of its box ──
{
  const ui = screen();
  const panel = ui.box(0, "Panel", 200, 150, 400, 300);
  ui.label(panel, "Tight", "165", 202, 160, 100, 30, 24, [44, 28]);
  ui.label(panel, "Roomy", "MPH", 216, 200, 100, 20, 14, [30, 16]);
  const button = ui.label(panel, "Close", "CLOSE", 480, 160, 60, 28, 20, [58, 24], { box: true, button: true, text: { alignX: 1 } });
  ui.label(panel, "Chip", "NEW", 300, 300, 40, 18, 13, [26, 17], { box: true, text: { alignX: 1 } });
  ui.label(panel, "Spill", "A very long name", 216, 400, 60, 20, 14, [120, 16], { text: { fits: false } });
  ui.label(panel, "Hanging", "Shop", 190, 140, 80, 30, 24, [60, 28], { text: { alignX: 1 } });
  const report = ui.report();
  const edges = report.issues.filter((issue): issue is Extract<SpacingIssue, { kind: "text_edge" }> => issue.kind === "text_edge");
  check("text 2 px from its panel's edge is reported with the panel", edges.some((issue) => issue.text === "165" && issue.side === "left" && issue.gap === 2 && issue.box === "StarterGui.Hud.Panel" && issue.leave === 12));
  check("text 16 px in is not", !edges.some((issue) => issue.text === "MPH"));
  check("a button label 1 px from its own sides is reported against its own box", edges.some((issue) => issue.text === "CLOSE" && issue.box === "its own box" && issue.gap === 1));
  check("a chip exactly as tall as its word is fine: the line carries its own leading", !edges.some((issue) => issue.text === "NEW"));
  check("text that does not fit is reported as cut, not as tight", report.issues.some((issue) => issue.kind === "text_cut" && issue.text === "A very long name")
    && !edges.some((issue) => issue.text === "A very long name"));
  check("a title hanging over its panel's corner is left alone", !edges.some((issue) => issue.text === "Shop"));
  check("the button, a box of its own, is not crowding the labels beside it", !report.issues.some((issue) => issue.kind === "crowded" && issue.path.endsWith(String(button))));
}

// ── Rows as tall as their text: the racing HUD of 2026-12-07 ──
{
  const ui = screen();
  const board = ui.box(0, "Board", 16, 300, 200, 160);
  [0, 1, 2, 3, 4].forEach((row) => {
    const line = ui.box(board, `Racer${row}`, 24, 308 + row * 30, 184, 26);
    ui.label(line, "Rank", String(row + 1), 36, 308 + row * 30, 16, 26, 16, [10, 26], { text: { alignX: 1 } });
    ui.label(line, "Name", "Kaito", 60, 308 + row * 30, 90, 26, 16, [40, 26]);
  });
  check("rows exactly as tall as their text report nothing", ui.report().problems === 0);
}

// ── What is meant, and left alone ──
{
  const ui = screen();
  const panel = ui.box(0, "Panel", 200, 150, 500, 300);
  ui.label(panel, "Place", "4", 220, 170, 20, 30, 28, [16, 30]);
  ui.label(panel, "Suffix", "TH", 237, 180, 30, 20, 16, [22, 18]);
  ui.label(panel, "Shadow", "VIP", 302, 242, 80, 40, 30, [56, 32]);
  ui.label(panel, "Face", "VIP", 300, 240, 80, 40, 30, [56, 32]);
  const icon = ui.box(panel, "Icon", 400, 170, 76, 76, { image: true });
  ui.label(panel, "IconLabel", "Store", 398, 230, 80, 24, 20, [52, 22], { text: { alignX: 1 } });
  ui.label(panel, "Turned", "SALE", 600, 170, 60, 20, 16, [40, 18], { rotated: true });
  ui.box(panel, "TurnedBox", 641, 170, 30, 20);
  const list = ui.group(panel, "List", 220, 300, 200, 100, { clips: true });
  ui.label(list, "ScrolledAway", "Row 9", 220, 420, 60, 20, 16, [44, 18]);
  ui.box(list, "ScrolledBox", 265, 420, 30, 20);
  const parked = ui.box(0, "Parked", 1200, 150, 300, 300);
  ui.label(parked, "Offscreen", "Rewards", 1201, 160, 100, 30, 24, [90, 28]);
  const report = ui.report();
  check("two labels that make one phrase, a drop shadow, a label over a picture, turned text, scrolled-away rows and a parked panel report nothing", report.problems === 0 && report.issues.length === 0);
  check("only what is on show is counted", report.labels === 5 && icon > 0);
}
{
  const ui = screen();
  const panel = ui.box(0, "Panel", 200, 150, 500, 300);
  ui.label(panel, "Name", "V. KOWALSKI", 220, 170, 120, 20, 16, [96, 18]);
  ui.label(panel, "Gap", "+0.46s", 300, 171, 80, 20, 16, [50, 18]);
  const report = ui.report();
  check("different words drawn over each other are reported", kinds(report.issues) === "text_overlap" && /text over text: "V\. KOWALSKI" and "\+0\.46s"/.test(describeSpacing(ui.scan, report)));
}

// ── Text size ──
{
  const ui = screen();
  const panel = ui.box(0, "Panel", 200, 100, 600, 400);
  [9, 10, 13, 14, 15, 16, 18, 20, 24].forEach((size, row) => ui.label(panel, `Row${row}`, `Size ${size}`, 220, 110 + row * 40, 200, 34, size, [size * 4, size + 3]));
  ui.label(panel, "Scaled", "M. SATO", 500, 110, 200, 34, 14, [120, 30], { text: { scaled: true } });
  ui.label(panel, "ScaledToo", "R. CHEN", 500, 150, 200, 34, 14, [110, 28], { text: { scaled: true } });
  ui.label(panel, "Limited", "L. MORETTI", 500, 190, 200, 34, 14, [130, 20], { text: { scaled: true, limited: true } });
  const report = ui.report();
  const tiny = report.issues.find((issue) => issue.kind === "tiny_text");
  const scaled = report.issues.find((issue) => issue.kind === "scaled_text");
  const sizes = report.issues.find((issue) => issue.kind === "text_sizes");
  check("text under 12 px is counted, smallest first", tiny?.kind === "tiny_text" && tiny.count === 2 && tiny.examples[0]!.size === 9);
  check("TextScaled labels with no limit are counted; one with a UITextSizeConstraint is not", scaled?.kind === "scaled_text" && scaled.count === 2);
  check("nine text sizes on one screen are too many", sizes?.kind === "text_sizes" && sizes.sizes.length === 9 && sizes.sizes[0] === 9);
  check("each tiny or scaled label is a problem", report.problems === 2 + 2 + 1);
  const text = describeSpacing(ui.scan, report);
  check("each reads as a sentence", /too small to read: 2 labels in StarterGui\.Hud under 12 px, such as "Size 9" at 9 px/.test(text)
    && /uneven text: 2 labels in StarterGui\.Hud have TextScaled on/.test(text) && /too many text sizes: StarterGui\.Hud shows 9 \(9, 10, 13/.test(text));
}
{
  const ui = screen();
  const panel = ui.box(0, "Panel", 200, 100, 600, 400);
  [14, 16, 20, 24, 32].forEach((size, row) => ui.label(panel, `Row${row}`, `Size ${size}`, 220, 110 + row * 50, 300, 44, size, [size * 4, size + 3]));
  check("five sizes from 14 px up report nothing", ui.report().problems === 0);
}

// ── Roblox's own UI ──
{
  const ui = screen();
  const objective = ui.box(0, "ObjectivePanel", 16, 8, 220, 44);
  ui.label(objective, "Objective", "Find the keycard", 60, 20, 160, 20, 15, [118, 18]);
  const status = ui.box(0, "RaceStatus", 880, 8, 210, 60);
  ui.label(status, "Lap", "LAP 2/3", 900, 24, 100, 24, 18, [70, 20]);
  const wrapper = ui.group(0, "SafeArea", 0, 0, 1106, 621);
  const dim = ui.box(wrapper, "Dim", 0, 0, 1106, 621);
  const card = ui.box(dim, "Card", 303, 110, 500, 400);
  ui.label(card, "Title", "Paused", 330, 130, 200, 40, 28, [110, 32]);
  const dock = ui.box(0, "Dock", 400, 540, 300, 60);
  ui.label(dock, "Stamina", "STAMINA", 420, 560, 100, 20, 14, [64, 16]);
  const report = ui.report();
  check("a panel pinned top left sits where the chat window opens", report.chat.join() === "StarterGui.Hud.ObjectivePanel");
  check("a panel pinned top right sits where the leaderboard is drawn", report.leaderboard.join() === "StarterGui.Hud.RaceStatus");
  check("a card in the middle of a dimmed screen, and a dock at the bottom, are named nowhere", !report.chat.concat(report.leaderboard).some((path) => /Card|Dim|SafeArea|Dock/.test(path)));
  check("they are told, not counted as problems", report.problems === 0 && !report.issues.length);
  const text = describeSpacing(ui.scan, report);
  check("the report says the edit window does not show them and what to do", /the edit window does not show it/.test(text)
    && /chat window opens top left, over StarterGui\.Hud\.ObjectivePanel/.test(text) && /leaderboard sits top right, over StarterGui\.Hud\.RaceStatus/.test(text) && /SetCoreGuiEnabled/.test(text));
}
{
  const build = (insets: string) => {
    const ui = screen(insets);
    ui.label(0, "Logo", "My Game", 8, 8, 120, 30, 20, [90, 22]);
    const coins = ui.box(0, "Coins", 500, 8, 120, 40);
    ui.label(coins, "Amount", "1,250", 540, 16, 70, 24, 18, [48, 20]);
    return ui.report();
  };
  const ignoring = build("DeviceSafeInsets");
  check("a ScreenGui that ignores the inset has its top-left corner under Roblox's buttons", kinds(ignoring.issues) === "under_top_bar"
    && ignoring.issues[0]!.kind === "under_top_bar" && ignoring.issues[0]!.groups.join() === "StarterGui.Hud.Logo");
  check("the rest of the top bar is free", !JSON.stringify(ignoring.issues).includes("Coins"));
  check("ScreenInsets None is the same", kinds(build("None").issues) === "under_top_bar");
  check("one that keeps the inset starts below the bar", build("CoreUISafeInsets").issues.length === 0);
  check("one made for the top bar is Roblox's to place", build("TopbarSafeInsets").issues.length === 0);
}
{
  const ui = screen("CoreUISafeInsets", 844, 390);
  ui.scan.viewport = { width: 600, height: 300 };
  const panel = ui.box(0, "Objective", 8, 8, 200, 40);
  ui.label(panel, "Text", "Find the keycard", 24, 18, 160, 20, 14, [110, 16]);
  check("a window too small to stand for a player's screen names no corners", ui.report().chat.length === 0);
}

// ── The snippet and its answer ──
// What the snippet returned for a stand-in StarterGui (run in Lune, 2026-12-06): two ScreenGuis, one ignoring the inset.
const ANSWER = '{"guis":[["StarterGui.HorrorHUD","CoreUISafeInsets",1106,621],["StarterGui.Menu","DeviceSafeInsets",1106,621]],"nodes":[[0,1,"ObjectivePanel","Frame",16,8,220,44,3,1],[1,1,"Caption","TextLabel",60,12,160,12,0,0,"CURRENT OBJECTIVE",9,96,11,0,1,0,0,0,0,0],[1,1,"Objective","TextLabel",60,26,160,20,0,0,"Find the keycard",15,118,18,0,1,0,0,0,0,0],[0,1,"VitalsDock","Frame",356,508,316,50,3,1],[4,1,"StaminaModule","Frame",364,514,150,38,0,0],[5,1,"Title","TextLabel",380,516,52,16,0,0,"STAMINA",13,50,15,0,1,0,0,0,0,0],[5,1,"KeyHint","Frame",432,516,34,16,3,1],[7,1,"Key","TextLabel",432,516,34,16,0,0,"SHIFT",11,31,13,1,1,0,0,0,0,0],[5,1,"Percent","TextLabel",474,516,40,16,256,0,"100%",13,30,15,2,1,0,0,0,0,0],[0,1,"PauseButton","TextButton",918,8,80,34,5,0,"PAUSE",14,48,16,1,1,8,0,8,0,0],[0,2,"Card","Frame",300,200,400,200,1,0],[11,2,"Title","TextLabel",310,210,100,20,0,0,"Shop",16,40,18,0,1,0,0,0,0,2],[0,2,"Logo","TextLabel",8,8,120,30,0,0,"My Game",20,90,22,0,1,0,0,0,0,0]],"truncated":false,"viewport":[1106,621],"wrightSpacing":1}';
{
  const scan = readUiScan(ANSWER);
  assert.ok(typeof scan !== "string");
  check("the answer is read into ScreenGuis and elements", scan.guis.length === 2 && scan.nodes.length === 13 && scan.viewport.width === 1106 && scan.guis[1]!.insets === "DeviceSafeInsets");
  const key = scan.nodes[7]!, pause = scan.nodes[9]!, title = scan.nodes[11]!;
  check("a label keeps its parent, its text and where it is aligned", key.parent === 7 && key.text?.value === "SHIFT" && key.text.alignX === 1 && key.text.size === 11 && !key.box);
  check("a button with a background is a box and keeps its padding", pause.box && pause.button && pause.text?.pad.join() === "8,0,8,0");
  check("a text outline is the text's, not a border", title.text?.stroke === 2 && title.border === 0 && scan.nodes[0]!.border === 1);
  const report = findSpacingIssues(scan);
  check("the faults of the stand-in are all found", kinds(report.issues) === "under_top_bar,crowded,text_edge,tiny_text,scaled_text" && report.problems === 6
    && report.chat.join() === "StarterGui.HorrorHUD.ObjectivePanel");
  check("an answer from something else is refused", typeof readUiScan('{"output":[]}') === "string" && typeof readUiScan("ran 900 characters") === "string" && typeof readUiScan(undefined) === "string");
  check("nothing at the path is its own answer", readUiScan('{"missing":true}') === "missing");
  check("a row that names a parent after itself is not trusted", (readUiScan('{"wrightSpacing":1,"viewport":[800,600],"guis":[["StarterGui.A","None",800,600]],"nodes":[[5,1,"X","Frame",0,0,10,10,1,0]]}') as UiScan).nodes[0]!.parent === 0);

  const all = uiSpacingSnippet()!;
  const one = uiSpacingSnippet("StarterGui.Shop.Panel")!;
  check("the snippet says it only reads, and changes nothing", /Wright UI spacing check: reads only/.test(all) && !/Instance\.new|\.Parent\s*=|:Destroy\(|:Clone\(/.test(all));
  check("with no path it reads every enabled ScreenGui in StarterGui", /local target = nil/.test(all) && /StarterGui:GetChildren\(\)/.test(all));
  check("a path is passed as data, never as code", one.includes('JSONDecode([=[{"root":"StarterGui","segments":[["Shop",1],["Panel",1]]}]=])'));
  check("a name that closes a long string cannot end it early", uiSpacingSnippet("StarterGui.a]=]b")!.includes("[==["));
  check("a path that is not one makes no snippet", uiSpacingSnippet("StarterGui..x") === null);
  check("the snippet stops at the same count the report names", all.includes(`MAX_NODES, MAX_GUIS, PREVIEW = ${MAX_NODES}, 8, 40`));
}

// ── The tool ──
await (async () => {
  const sent: Array<{ command: string; params: Record<string, unknown>; options: Record<string, unknown> }> = [];
  const clean = { success: true, data: { guis: ["StarterGui.HorrorHUD"], textMeasured: true, topBar: 58, sizes: [{ name: "phone", width: 844, height: 390, touch: true, elements: 6, issues: [], counts: {} }] } };
  let layout: unknown = clean;
  let luau: unknown = { success: true, data: { output: [], returned: [ANSWER] } };
  const bridge = {
    connected: true, studioMode: "edit",
    dispatch: async (command: string, params: Record<string, unknown>, options: Record<string, unknown> = {}) => { sent.push({ command, params, options }); return command === "run_luau" ? luau : layout; },
  } as unknown as StudioBridge;
  const [tool] = createLayoutTools(bridge);
  const run = async (params: Record<string, unknown>) => await tool!.execute(params as never, { signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "t", ordinal: 0 }) as ToolResult;

  const result = await run({ path: "StarterGui.HorrorHUD", sizes: ["phone"] });
  check("ui_layout_check reports the layout and then the spacing", result.ok && /^Layout of StarterGui\.HorrorHUD at 1 screen size: no problems found\./.test(result.display)
    && /\n\nSpacing and text at the Studio window's size \(1106x621\): 6 problems in 8 labels\./.test(result.display) && /- crowded: "STAMINA"/.test(result.display));
  check("the plugin's own check keeps the run's operation id; the spacing snippet has none, so it never joins the undo step", sent.length === 2
    && sent[0]!.command === "ui_layout_check" && sent[0]!.options.operationId === "s:r:t"
    && sent[1]!.command === "run_luau" && sent[1]!.options.operationId === undefined && /Wright UI spacing check: reads only/.test(String(sent[1]!.params.code)));
  check("the snippet is told which ScreenGui", String(sent[1]!.params.code).includes('"segments":[["HorrorHUD",1]]'));
  check("it is still a read that changes nothing", tool!.readOnly === true && /spacing and text at the Studio window's size/.test(tool!.description));

  luau = { success: true, data: { output: ["ran 900 characters"], returned: [] } };
  const plain = await run({});
  check("an answer that is not the check's adds nothing", plain.ok && !/Spacing/.test(plain.display) && /take a screenshot as well/.test(plain.display));
  luau = { success: false, error: "Could not begin an undo recording (another may be active).\nmore" };
  const failed = await run({});
  check("a measurement that fails says so in one line and never fails the layout check", failed.ok && /\n\nSpacing and text were not measured: Could not begin an undo recording \(another may be active\)\.$/.test(failed.display));
  luau = { success: true, data: { returned: ['{"wrightSpacing":1,"viewport":[1106,621],"guis":[["StarterGui.Empty","CoreUISafeInsets",1106,621]],"nodes":[]}'] } };
  check("a ScreenGui with nothing laid out adds nothing", !/Spacing/.test(((await run({})) as Extract<ToolResult, { ok: true }>).display));

  sent.length = 0;
  layout = { success: false, error: "Instance not found: StarterGui.Nope" };
  const missing = await run({ path: "StarterGui.Nope" });
  check("when the layout check fails, spacing is not asked for", !missing.ok && sent.length === 1);
  sent.length = 0;
  check("a bad path makes no snippet and adds nothing", await spacingNote(bridge, "StarterGui..x") === "" && sent.length === 0);
  const throwing = { dispatch: async () => { throw new Error("socket closed"); } } as unknown as StudioBridge;
  check("a bridge that drops the call adds nothing", await spacingNote(throwing, undefined) === "");
})();

console.log(`uiSpacing.smoke: ${passed} passed`);
