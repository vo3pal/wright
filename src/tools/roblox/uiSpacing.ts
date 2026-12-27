import type { StudioTarget } from "../../bridge/studioBridge.js";
import { parseInstancePath } from "./zFighting.js";

/**
 * Spacing and text, measured: what makes a screen look cramped or hard to read.
 *
 * `ui_layout_check` used to report only what breaks on other screens, and runs
 * work on it until it reports nothing. In the test chats of 2026-12-06 that
 * meant padding was cut from 10 px to 4 and `IgnoreGuiInset` switched on to make
 * phone tap targets fit, while labels sat 2 px from their neighbours, text was
 * drawn at 9 px and every `TextScaled` label had its own size. None of that was
 * in the report, so none of it was fixed. Guidance alone did not stop it.
 *
 * A fixed, read-only Luau snippet (sent as `run_luau`, so the plugin needs no new
 * command) lists the visible elements of the screen UI as Studio has laid them
 * out in the edit window; the geometry is done here, where it can be tested.
 *
 * It measures at the Studio window's size only, and reports what is rarely meant:
 * text a few pixels from an edge or from the box beside it, text over text, text
 * too small to read. Text that sits on top of a picture or straddles an edge is
 * left alone: simulator UI does that on purpose.
 */

export interface Rect { x: number; y: number; w: number; h: number }

export interface UiText {
  value: string;
  /** The size it is drawn at: TextSize times every UIScale above it. */
  size: number;
  /** TextBounds: the drawn text, in screen pixels. */
  bounds: [number, number];
  alignX: 0 | 1 | 2;
  alignY: 0 | 1 | 2;
  /** The object's own UIPadding: left, top, right, bottom. */
  pad: [number, number, number, number];
  /** A text outline, which draws outside the letters. */
  stroke: number;
  scaled: boolean;
  /** TextScaled with a UITextSizeConstraint. */
  limited: boolean;
  fits: boolean;
}

export interface UiNode {
  /** 1-based index of the parent node; 0 for a child of the ScreenGui. */
  parent: number;
  /** 1-based index into `guis`. */
  gui: number;
  name: string;
  className: string;
  rect: Rect;
  /** An edge the eye sees: a solid background, an outline or a picture. */
  box: boolean;
  button: boolean;
  image: boolean;
  clips: boolean;
  rotated: boolean;
  /** How far the outline draws outside the box. */
  border: number;
  text?: UiText;
}

export interface UiGui { path: string; insets: string; width: number; height: number }

export interface UiScan { viewport: { width: number; height: number }; guis: UiGui[]; nodes: UiNode[]; truncated: boolean }

export type SpacingIssue =
  | { kind: "text_overlap"; path: string; text: string; other: string; otherPath: string }
  | { kind: "text_cut"; path: string; text: string; width: number; height: number }
  | { kind: "crowded"; path: string; text: string; other: string; gap: number; leave: number }
  | { kind: "text_edge"; path: string; text: string; box: string; side: "left" | "right"; gap: number; leave: number }
  | { kind: "tiny_text"; gui: string; count: number; examples: Array<{ text: string; size: number }> }
  | { kind: "scaled_text"; gui: string; count: number; examples: string[] }
  | { kind: "text_sizes"; gui: string; sizes: number[] }
  | { kind: "under_top_bar"; gui: string; groups: string[] };

export interface SpacingReport {
  issues: SpacingIssue[];
  problems: number;
  /** Labels whose drawn text could be measured. */
  labels: number;
  /** Top-level groups that sit where Roblox opens the chat window, and where it draws the leaderboard. */
  chat: string[];
  leaderboard: string[];
}

export const MAX_NODES = 1200;
/** Text drawn smaller than this is hard to read on any screen. */
export const MIN_TEXT = 12;
/** A screen with more text sizes than this has no scale. */
export const MAX_TEXT_SIZES = 5;
/** Roblox's top bar, and the width its buttons take at the left. */
export const TOP_BAR = 58;
const TOP_BAR_BUTTONS = 240;
const LEADERBOARD_WIDTH = 190;

const FLAG = { background: 1, border: 2, button: 4, image: 16, clips: 32, rotated: 64, scaled: 256, limited: 512, cut: 2048 };

// ── Geometry ──

const right = (rect: Rect) => rect.x + rect.w;
const bottom = (rect: Rect) => rect.y + rect.h;
const area = (rect: Rect) => Math.max(0, rect.w) * Math.max(0, rect.h);
const grow = (rect: Rect, by: number): Rect => ({ x: rect.x - by, y: rect.y - by, w: rect.w + by * 2, h: rect.h + by * 2 });
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function intersect(a: Rect, b: Rect): Rect {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(right(a), right(b)) - x), h: Math.max(0, Math.min(bottom(a), bottom(b)) - y) };
}

/** Where the letters are drawn inside a text object. */
export function textRect(node: UiNode): Rect | null {
  const text = node.text;
  if (!text || text.bounds[0] <= 0 || text.bounds[1] <= 0) return null;
  const inner = { x: node.rect.x + text.pad[0], y: node.rect.y + text.pad[1], w: node.rect.w - text.pad[0] - text.pad[2], h: node.rect.h - text.pad[1] - text.pad[3] };
  const [w, h] = text.bounds;
  const x = text.alignX === 0 ? inner.x : text.alignX === 2 ? right(inner) - w : inner.x + (inner.w - w) / 2;
  const y = text.alignY === 0 ? inner.y : text.alignY === 2 ? bottom(inner) - h : inner.y + (inner.h - h) / 2;
  return grow({ x, y, w, h }, text.stroke);
}

/** The gap under which text is plainly too close to what is beside it, and the room to ask for instead. */
const tooClose = (size: number) => clamp(Math.round(size * 0.4), 5, 10);
const roomFor = (size: number) => Math.max(8, Math.round(size * 0.5));

interface Item { node: number; rect: Rect; /** Text with no box of its own. */ bare: boolean; size: number }

/** What is wrong with the spacing and the text of a scanned screen. */
export function findSpacingIssues(scan: UiScan): SpacingReport {
  const { nodes, guis } = scan;
  const at = (index: number) => nodes[index - 1]!;
  const pathOf = (index: number): string => {
    const names: string[] = [];
    for (let current = index; current > 0; current = at(current).parent) names.unshift(at(current).name);
    return [guis[at(index).gui - 1]?.path ?? "", ...names].filter(Boolean).join(".");
  };
  const screenOf = (gui: number): Rect => {
    const size = guis[gui - 1];
    return { x: 0, y: 0, w: size?.width || scan.viewport.width, h: size?.height || scan.viewport.height };
  };

  // A parent is listed before its children, so one pass settles what each element inherits:
  // the region its clipping ancestors leave it, whether anything above it is turned, and the
  // nearest box above it (the surface it is seen against).
  const clip: Array<Rect | null> = [];
  const shown: Array<Rect | null> = [];
  const turned: boolean[] = [];
  const container: number[] = [];
  nodes.forEach((node, offset) => {
    const up = node.parent - 1;
    const parent = up >= 0 ? nodes[up]! : null;
    const inherited = parent ? clip[up]! : null;
    const region = inherited ? intersect(node.rect, inherited) : node.rect;
    clip[offset] = node.clips ? region : inherited;
    const onScreen = intersect(region, screenOf(node.gui));
    // Mostly hidden (parked off screen, scrolled away) is not on show.
    shown[offset] = area(node.rect) >= 1 && area(onScreen) >= area(node.rect) * 0.5 ? onScreen : null;
    turned[offset] = node.rotated || (parent ? turned[up]! : false);
    container[offset] = !parent ? 0 : parent.box ? node.parent : container[up]!;
  });

  const issues: SpacingIssue[] = [];
  const items = new Map<string, Item[]>();
  const place = (key: string, item: Item) => {
    const group = items.get(key);
    if (group) group.push(item); else items.set(key, [item]);
  };
  const perGui = guis.map(() => ({ tiny: [] as Array<{ text: string; size: number }>, scaled: [] as string[], sizes: new Set<number>() }));
  let labels = 0;

  nodes.forEach((node, offset) => {
    const index = offset + 1;
    if (!shown[offset] || turned[offset]) return;
    const key = `${node.gui}:${container[offset]}`;
    const drawn = textRect(node);
    if (node.text && drawn) {
      labels++;
      const text = node.text;
      const tally = perGui[node.gui - 1];
      if (text.scaled) {
        if (!text.limited) tally?.scaled.push(text.value);
      } else {
        const size = Math.round(text.size);
        tally?.sizes.add(size);
        if (size < MIN_TEXT) tally?.tiny.push({ text: text.value, size });
      }
      if (!text.fits) issues.push({ kind: "text_cut", path: pathOf(index), text: text.value, width: Math.round(node.rect.w), height: Math.round(node.rect.h) });

      // A scaled label's size is not known; its line height stands in for it.
      const size = text.scaled ? Math.min(text.bounds[1], 24) : text.size;
      const boxIndex = node.box ? index : container[offset]!;
      if (boxIndex > 0 && text.fits) {
        const box = at(boxIndex).rect;
        const centre = { x: drawn.x + drawn.w / 2, y: drawn.y + drawn.h / 2 };
        if (centre.x >= box.x && centre.x <= right(box) && centre.y >= box.y && centre.y <= bottom(box)) {
          // Only the sides: above and below, TextBounds already carries the font's leading, so a row exactly as tall
          // as its text still looks fine (the racing HUD of 2026-12-07 got 11 such findings, and was stripped bare to clear them).
          const sides = [
            { side: "left" as const, gap: drawn.x - box.x, limit: tooClose(size) },
            { side: "right" as const, gap: right(box) - right(drawn), limit: tooClose(size) },
          ];
          const inside = sides.every((entry) => entry.gap >= -1) && drawn.y >= box.y - 1 && bottom(drawn) <= bottom(box) + 1;
          // Text that sticks out of its box is drawn that way on purpose (a title across a panel's corner).
          const worst = sides.filter((entry) => entry.gap < entry.limit).sort((a, b) => a.gap / a.limit - b.gap / b.limit)[0];
          if (inside && worst) {
            issues.push({ kind: "text_edge", path: pathOf(index), text: text.value, box: boxIndex === index ? "its own box" : pathOf(boxIndex), side: worst.side, gap: Math.max(0, Math.round(worst.gap)), leave: roomFor(size) });
          }
        }
      }
      place(key, node.box ? { node: index, rect: grow(node.rect, node.border), bare: false, size } : { node: index, rect: drawn, bare: true, size });
    } else if (node.box) {
      place(key, { node: index, rect: grow(node.rect, node.border), bare: false, size: 0 });
    }
  });

  for (const group of items.values()) {
    for (let first = 0; first < group.length; first++) {
      for (let second = first + 1; second < group.length; second++) {
        const a = group[first]!, b = group[second]!;
        if (!a.bare && !b.bare) continue;
        const gapX = Math.max(a.rect.x, b.rect.x) - Math.min(right(a.rect), right(b.rect));
        const gapY = Math.max(a.rect.y, b.rect.y) - Math.min(bottom(a.rect), bottom(b.rect));
        const label = a.bare ? a : b, other = a.bare ? b : a;
        const text = at(label.node).text!.value;
        if (a.bare && b.bare) {
          // Two labels set side by side are often one phrase ("4" "TH"), so only text over text is a fault.
          // The same words twice are a drop shadow.
          const otherText = at(other.node).text!.value;
          if (gapX < 0 && gapY < 0 && gapX * gapY >= Math.min(area(a.rect), area(b.rect)) * 0.2 && text !== otherText) {
            issues.push({ kind: "text_overlap", path: pathOf(label.node), text, other: otherText, otherPath: pathOf(other.node) });
          }
          continue;
        }
        // Side by side only, for the same reason as the edges: lines stacked tight still have their leading.
        const beside = gapY < 0 && -gapY >= Math.min(a.rect.h, b.rect.h) * 0.5;
        // Text over or into a box is left to the eye: a label across a picture's edge is a simulator habit.
        if (beside && gapX >= -1 && gapX < tooClose(label.size)) {
          issues.push({ kind: "crowded", path: pathOf(label.node), text, other: pathOf(other.node), gap: Math.max(0, Math.round(gapX)), leave: roomFor(label.size) });
        }
      }
    }
  }

  guis.forEach((gui, offset) => {
    const tally = perGui[offset]!;
    if (tally.tiny.length) issues.push({ kind: "tiny_text", gui: gui.path, count: tally.tiny.length, examples: tally.tiny.sort((a, b) => a.size - b.size).slice(0, 4) });
    if (tally.scaled.length) issues.push({ kind: "scaled_text", gui: gui.path, count: tally.scaled.length, examples: tally.scaled.slice(0, 4) });
    if (tally.sizes.size > MAX_TEXT_SIZES) issues.push({ kind: "text_sizes", gui: gui.path, sizes: [...tally.sizes].sort((a, b) => a - b) });
  });

  // ── Roblox's own UI, which the edit window does not draw ──
  const chat = new Set<string>(), leaderboard = new Set<string>();
  const width = scan.viewport.width, height = scan.viewport.height;
  if (width >= 700 && height >= 400) {
    const chatZone: Rect = { x: 0, y: TOP_BAR, w: Math.min(width * 0.4, 475), h: Math.min(height * 0.25, 275) + 44 };
    const boardZone: Rect = { x: width - LEADERBOARD_WIDTH, y: TOP_BAR, w: LEADERBOARD_WIDTH, h: Math.min(height * 0.35, 300) };
    const buttons: Rect = { x: 0, y: 0, w: TOP_BAR_BUTTONS, h: TOP_BAR };
    const edge = Math.max(48, width * 0.06);
    const underBar = guis.map(() => new Set<string>());
    nodes.forEach((node, offset) => {
      const visible = shown[offset];
      const gui = guis[node.gui - 1];
      if (!visible || !gui || gui.insets === "TopbarSafeInsets" || !(node.text || node.button || node.image) || area(node.rect) > width * height * 0.35) return;
      // A ScreenGui that keeps Roblox's inset starts below the top bar in the game.
      const safe = gui.insets === "CoreUISafeInsets";
      const inGame = (rect: Rect): Rect => ({ ...rect, y: rect.y + (safe ? TOP_BAR : 0) });
      // The group it belongs to: the highest thing above it that is not a full-screen wrapper or a dimmed backdrop.
      // A panel in the middle of the screen is not pinned to a corner, so it is never named here.
      const chain: number[] = [];
      for (let current = offset + 1; current > 0; current = at(current).parent) chain.unshift(current);
      const screen = area(screenOf(node.gui));
      const groupIndex = chain.find((index) => area(at(index).rect) < screen * 0.6) ?? chain.at(-1)!;
      const group = inGame(at(groupIndex).rect);
      const item = inGame(visible);
      const covered = (zone: Rect) => area(intersect(item, zone)) / Math.max(1, area(item));
      if (!safe && covered(buttons) >= 0.3) underBar[node.gui - 1]!.add(pathOf(groupIndex));
      if (group.x <= edge && covered(chatZone) >= 0.5) chat.add(pathOf(groupIndex));
      if (width - right(group) <= edge && covered(boardZone) >= 0.5) leaderboard.add(pathOf(groupIndex));
    });
    underBar.forEach((groups, offset) => {
      if (groups.size) issues.push({ kind: "under_top_bar", gui: guis[offset]!.path, groups: [...groups].slice(0, 4) });
    });
  }

  const order: SpacingIssue["kind"][] = ["text_overlap", "text_cut", "under_top_bar", "crowded", "text_edge", "tiny_text", "scaled_text", "text_sizes"];
  issues.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || ("gap" in a && "gap" in b ? a.gap - b.gap : 0));
  const problems = issues.reduce((sum, issue) => sum + ("count" in issue ? issue.count : 1), 0);
  return { issues, problems, labels, chat: [...chat].slice(0, 4), leaderboard: [...leaderboard].slice(0, 4) };
}

// ── Words ──

const quote = (text: string) => `"${text}"`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function describeIssue(issue: SpacingIssue): string {
  switch (issue.kind) {
    case "text_overlap":
      return `text over text: ${quote(issue.text)} and ${quote(issue.other)} are drawn on top of each other (${issue.path}, ${issue.otherPath})`;
    case "text_cut":
      return `text does not fit: ${quote(issue.text)} in ${issue.path} (${issue.width}x${issue.height})`;
    case "under_top_bar":
      return `under Roblox's top bar buttons: ${issue.groups.join(", ")}. ${issue.gui} ignores the top bar inset (IgnoreGuiInset, or ScreenInsets other than CoreUISafeInsets), so its top-left ${TOP_BAR_BUTTONS}x${TOP_BAR} px is covered in the game`;
    case "crowded":
      return `crowded: ${quote(issue.text)} is ${issue.gap} px from ${issue.other}; leave ${issue.leave} px or more (${issue.path})`;
    case "text_edge":
      return `text against an edge: ${quote(issue.text)} is ${issue.gap} px from the ${issue.side} of ${issue.box}; leave ${issue.leave} px or more (${issue.path})`;
    case "tiny_text":
      return `too small to read: ${plural(issue.count, "label")} in ${issue.gui} under ${MIN_TEXT} px, such as ${issue.examples.map((example) => `${quote(example.text)} at ${example.size} px`).join(", ")}`;
    case "scaled_text":
      return `uneven text: ${plural(issue.count, "label")} in ${issue.gui} ${issue.count === 1 ? "has" : "have"} TextScaled on with no UITextSizeConstraint, which draws every label at its own size (${issue.examples.map(quote).join(", ")}). Set TextSize instead`;
    case "text_sizes":
      return `too many text sizes: ${issue.gui} shows ${issue.sizes.length} (${issue.sizes.join(", ")} px); keep to ${MAX_TEXT_SIZES} or fewer, one per role`;
  }
}

/** The measurements as text the model can act on. */
export function describeSpacing(scan: UiScan, report: SpacingReport, limit = 14): string {
  const size = `${Math.round(scan.viewport.width)}x${Math.round(scan.viewport.height)}`;
  const lines = [`Spacing and text at the Studio window's size (${size}): ${report.problems === 0 ? "no problems" : plural(report.problems, "problem")} in ${plural(report.labels, "label")}.`];
  for (const issue of report.issues.slice(0, limit)) lines.push(`- ${describeIssue(issue)}`);
  if (report.issues.length > limit) lines.push(`- ... and ${report.issues.length - limit} more of the same kinds.`);
  if (report.issues.some((issue) => issue.kind === "crowded" || issue.kind === "text_edge")) {
    lines.push("Make room with a UIPadding, a layout's Padding or a wider box. Do not shrink text or remove anything (detail, icons, labels) to open a gap.");
  }
  if (scan.truncated) lines.push(`Only the first ${MAX_NODES.toLocaleString("en-US")} elements were read; pass the path of one ScreenGui for the rest.`);
  if (report.chat.length || report.leaderboard.length) {
    lines.push("In the game Roblox draws its own UI over this, and the edit window does not show it:");
    if (report.chat.length) lines.push(`- the chat window opens top left, over ${report.chat.join(", ")}`);
    if (report.leaderboard.length) lines.push(`- the leaderboard sits top right, over ${report.leaderboard.join(", ")}`);
    lines.push("Keep those corners clear, or hide that part of Roblox's UI from a LocalScript when this screen replaces it (SetCoreGuiEnabled).");
  }
  return lines.join("\n");
}

// ── The snippet and its answer ──

/** The read-only snippet that lists the visible elements of one ScreenGui, or of every enabled one in StarterGui. */
export function uiSpacingSnippet(path?: string): string | null {
  const target = path ? parseInstancePath(path) : null;
  if (path && !target) return null;
  const json = JSON.stringify(target);
  let level = 1;
  while (json.includes(`]${"=".repeat(level)}]`)) level++;
  const eq = "=".repeat(level);
  return `-- Wright UI spacing check: reads only.
local HttpService = game:GetService("HttpService")
local StarterGui = game:GetService("StarterGui")
local target = ${target ? `HttpService:JSONDecode([${eq}[${json}]${eq}])` : "nil"}
local MAX_NODES, MAX_GUIS, PREVIEW = ${MAX_NODES}, 8, 40
local ALIGN_X = { Left = 0, Center = 1, Right = 2 }
local ALIGN_Y = { Top = 0, Center = 1, Bottom = 2 }
local function read(object, property)
	local found, value = pcall(function()
		return object[property]
	end)
	return if found then value else nil
end
local function enumName(value)
	local found, name = pcall(function()
		return value.Name
	end)
	return if found then name else nil
end
local function round(value)
	return math.floor(value * 10 + 0.5) / 10
end
local function preview(text)
	local flat = string.gsub(text, "%s+", " ")
	local found, cut = pcall(utf8.offset, flat, PREVIEW + 1)
	if found and cut then
		return string.sub(flat, 1, cut - 1)
	end
	return if found then flat else string.sub(flat, 1, PREVIEW)
end
local function service(name)
	if name == "Workspace" or name == "workspace" then return workspace end
	if name == "game" then return game end
	local found, item = pcall(function() return game:GetService(name) end)
	return if found then item else nil
end
local guis = {}
if target then
	local root = service(target.root)
	for _, segment in target.segments do
		if not root then break end
		local seen, found = 0, nil
		for _, child in root:GetChildren() do
			if child.Name == segment[1] then
				seen += 1
				if seen == segment[2] then found = child break end
			end
		end
		root = found
	end
	local gui = nil
	if root then
		gui = if root:IsA("ScreenGui") then root else root:FindFirstAncestorWhichIsA("ScreenGui")
	end
	if not gui then return HttpService:JSONEncode({ missing = true }) end
	table.insert(guis, gui)
else
	for _, child in StarterGui:GetChildren() do
		if #guis < MAX_GUIS and child:IsA("ScreenGui") and read(child, "Enabled") ~= false then
			table.insert(guis, child)
		end
	end
end
local nodes, truncated = {}, false
local function scaleOf(object)
	local own = object:FindFirstChildOfClass("UIScale")
	return if own then read(own, "Scale") or 1 else 1
end
local function walk(parent, parentIndex, guiIndex, scale)
	for _, child in parent:GetChildren() do
		if child:IsA("GuiObject") then
			if read(child, "Visible") ~= false then
				if #nodes >= MAX_NODES then
					truncated = true
					return
				end
				local childScale = scale * scaleOf(child)
				local position, size = child.AbsolutePosition, child.AbsoluteSize
				local isText = child:IsA("TextLabel") or child:IsA("TextButton") or child:IsA("TextBox")
				local flags, border, textStroke = 0, 0, 0
				if (read(child, "BackgroundTransparency") or 1) < 0.5 then flags += 1 end
				for _, item in child:GetChildren() do
					if item:IsA("UIStroke") and read(item, "Enabled") ~= false and (read(item, "Transparency") or 0) < 0.9 then
						local thickness = (read(item, "Thickness") or 0) * childScale
						if isText and enumName(read(item, "ApplyStrokeMode")) ~= "Border" then
							textStroke = math.max(textStroke, thickness)
						else
							border = math.max(border, thickness)
						end
					end
				end
				if border > 0 then flags += 2 end
				if child:IsA("GuiButton") then flags += 4 end
				if (child:IsA("ImageLabel") or child:IsA("ImageButton")) and read(child, "Image") ~= "" and (read(child, "ImageTransparency") or 0) < 0.9 then flags += 16 end
				if child:IsA("ScrollingFrame") or child:IsA("CanvasGroup") or read(child, "ClipsDescendants") == true then flags += 32 end
				if math.abs(read(child, "AbsoluteRotation") or 0) > 0.01 then flags += 64 end
				local text = nil
				if isText and (read(child, "TextTransparency") or 0) < 0.9 then
					local content = read(child, "ContentText")
					if type(content) ~= "string" or content == "" then content = read(child, "Text") end
					if type(content) == "string" and string.find(content, "%S") then text = content end
				end
				if text then
					if read(child, "TextScaled") == true then flags += 256 end
					if child:FindFirstChildOfClass("UITextSizeConstraint") then flags += 512 end
					if read(child, "TextFits") == false then flags += 2048 end
				end
				local row = { parentIndex, guiIndex, child.Name, child.ClassName, round(position.X), round(position.Y), round(size.X), round(size.Y), flags, round(border) }
				if text then
					local bounds = read(child, "TextBounds")
					local padding = child:FindFirstChildOfClass("UIPadding")
					local function pad(property, extent)
						local value = padding and read(padding, property)
						return if value then round(value.Scale * extent + value.Offset * childScale) else 0
					end
					table.insert(row, preview(text))
					table.insert(row, round((read(child, "TextSize") or 0) * childScale))
					table.insert(row, if bounds then round(bounds.X) else 0)
					table.insert(row, if bounds then round(bounds.Y) else 0)
					table.insert(row, ALIGN_X[enumName(read(child, "TextXAlignment")) or "Center"] or 1)
					table.insert(row, ALIGN_Y[enumName(read(child, "TextYAlignment")) or "Center"] or 1)
					table.insert(row, pad("PaddingLeft", size.X))
					table.insert(row, pad("PaddingTop", size.Y))
					table.insert(row, pad("PaddingRight", size.X))
					table.insert(row, pad("PaddingBottom", size.Y))
					table.insert(row, round(textStroke))
				end
				table.insert(nodes, row)
				walk(child, #nodes, guiIndex, childScale)
			end
		elseif child:IsA("Folder") then
			walk(child, parentIndex, guiIndex, scale)
		end
	end
end
local list = {}
for index, gui in guis do
	local insets = enumName(read(gui, "ScreenInsets"))
	if not insets then
		insets = if read(gui, "IgnoreGuiInset") == true then "DeviceSafeInsets" else "CoreUISafeInsets"
	end
	local size = gui.AbsoluteSize
	table.insert(list, { gui:GetFullName(), insets, round(size.X), round(size.Y) })
	walk(gui, 0, index, scaleOf(gui))
end
local camera = workspace.CurrentCamera
local view = camera and camera.ViewportSize
return HttpService:JSONEncode({ wrightSpacing = 1, viewport = if view then { round(view.X), round(view.Y) } else { 0, 0 }, guis = list, nodes = nodes, truncated = truncated })`;
}

interface SnippetAnswer { wrightSpacing?: number; missing?: boolean; viewport?: unknown; guis?: unknown; nodes?: unknown; truncated?: boolean }

const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const align = (value: unknown): 0 | 1 | 2 => value === 0 || value === 2 ? value : 1;

/** Read the snippet's answer; a string when it is not one ("missing" when nothing is at the path). */
export function readUiScan(returned: string | undefined): UiScan | string {
  let answer: SnippetAnswer;
  try { answer = JSON.parse(returned ?? "") as SnippetAnswer; } catch { return "Studio's answer to the check could not be read."; }
  if (answer?.missing) return "missing";
  if (!answer || answer.wrightSpacing !== 1) return "Studio's answer to the check could not be read.";
  const rows = (value: unknown): unknown[][] => Array.isArray(value) ? value.filter((row): row is unknown[] => Array.isArray(row)) : [];
  const viewport = Array.isArray(answer.viewport) ? answer.viewport : [];
  const guis: UiGui[] = rows(answer.guis).map((row) => ({ path: String(row[0] ?? ""), insets: String(row[1] ?? "CoreUISafeInsets"), width: number(row[2]), height: number(row[3]) }));
  const nodes: UiNode[] = [];
  for (const row of rows(answer.nodes)) {
    const flags = number(row[8]);
    const has = (flag: number) => (flags & flag) !== 0;
    const node: UiNode = {
      // A parent is always listed before its children; anything else is not this snippet's answer.
      parent: number(row[0]) <= nodes.length ? number(row[0]) : 0,
      gui: clamp(number(row[1]), 1, Math.max(1, guis.length)),
      name: String(row[2] ?? ""), className: String(row[3] ?? ""),
      rect: { x: number(row[4]), y: number(row[5]), w: number(row[6]), h: number(row[7]) },
      box: has(FLAG.background) || has(FLAG.border) || has(FLAG.image),
      button: has(FLAG.button), image: has(FLAG.image), clips: has(FLAG.clips), rotated: has(FLAG.rotated),
      border: number(row[9]),
    };
    if (typeof row[10] === "string" && row[10]) {
      node.text = {
        value: row[10], size: number(row[11]), bounds: [number(row[12]), number(row[13])], alignX: align(row[14]), alignY: align(row[15]),
        pad: [number(row[16]), number(row[17]), number(row[18]), number(row[19])], stroke: number(row[20]),
        scaled: has(FLAG.scaled), limited: has(FLAG.limited), fits: !has(FLAG.cut),
      };
    }
    nodes.push(node);
  }
  const first = guis[0];
  return {
    viewport: { width: number(viewport[0]) || first?.width || 0, height: number(viewport[1]) || first?.height || 0 },
    guis, nodes, truncated: answer.truncated === true,
  };
}

/**
 * The spacing report for `ui_layout_check`, starting on a new paragraph; "" when the check has nothing to say
 * (no screen UI laid out, or an answer that is not the check's).
 */
export async function spacingNote(bridge: StudioTarget, path: string | undefined, signal?: AbortSignal): Promise<string> {
  const code = uiSpacingSnippet(path);
  if (!code) return "";
  // No operation id: this reads only, and must not join or end the run's undo step.
  const result = await bridge.dispatch("run_luau", { code }, { signal, timeoutMs: 20_000 }).catch(() => null);
  if (!result) return "";
  if (!result.success) return `\n\nSpacing and text were not measured: ${(result.error ?? "Studio could not run the check.").split("\n")[0]}`;
  const scan = readUiScan((result.data as { returned?: string[] } | undefined)?.returned?.[0]);
  if (typeof scan === "string") return "";
  const report = findSpacingIssues(scan);
  if (report.labels === 0 && !report.issues.length && !report.chat.length && !report.leaderboard.length) return "";
  return `\n\n${describeSpacing(scan, report)}`;
}
