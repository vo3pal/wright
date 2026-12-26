import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { toToolResult } from "./helpers.js";
import { spacingNote } from "./uiSpacing.js";

/**
 * Screen-size checks for UI.
 *
 * A plugin cannot switch Studio's device emulator, so a screenshot only ever
 * shows the UI at the size of the Studio viewport. `ui_layout_check` has the
 * plugin lay a copy of the UI out at other screen sizes and measure it
 * (plugin/src/LayoutCheck.luau), and reports what would be broken there.
 *
 * The same call also measures spacing and text as the edit window shows them
 * (uiSpacing.ts): a run works on this tool's report until it is empty, so what
 * makes a screen cramped or hard to read has to be in it.
 */

export interface ScreenSize {
  name: string;
  width: number;
  height: number;
  /** A touch screen: tap targets are checked. */
  touch: boolean;
}

/** Common screens, landscape as Roblox runs them. */
export const SCREEN_PRESETS: Record<string, ScreenSize> = {
  phone: { name: "phone", width: 844, height: 390, touch: true },
  "small-phone": { name: "small-phone", width: 667, height: 375, touch: true },
  tablet: { name: "tablet", width: 1180, height: 820, touch: true },
  laptop: { name: "laptop", width: 1366, height: 768, touch: false },
  console: { name: "console", width: 1920, height: 1080, touch: false },
};
const DEFAULT_SIZES = ["phone", "tablet", "console"];
const MAX_SIZES = 4;

/** A preset name or "WIDTHxHEIGHT"; a string that is neither comes back as an error message. */
export function parseScreenSize(value: unknown): ScreenSize | string {
  const text = String(value ?? "").trim().toLowerCase();
  const preset = SCREEN_PRESETS[text];
  if (preset) return preset;
  const custom = /^(\d{3,4})\s*x\s*(\d{3,4})$/.exec(text);
  if (!custom) return `"${String(value)}" is not a screen size. Use ${Object.keys(SCREEN_PRESETS).join(", ")} or WIDTHxHEIGHT such as 1280x720.`;
  const width = Number(custom[1]), height = Number(custom[2]);
  if (width < 200 || height < 200 || width > 4096 || height > 4096) return `${width}x${height} is outside 200 to 4096 pixels.`;
  // A custom size is treated as a touch screen up to tablet width.
  return { name: `${width}x${height}`, width, height, touch: width <= 1280 };
}

function sizesFrom(raw: unknown): ScreenSize[] | string {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? raw.split(",") : DEFAULT_SIZES;
  if (!list.length) return "sizes is empty.";
  if (list.length > MAX_SIZES) return `At most ${MAX_SIZES} sizes in one call.`;
  const sizes: ScreenSize[] = [];
  for (const entry of list) {
    const size = parseScreenSize(entry);
    if (typeof size === "string") return size;
    if (!sizes.some((known) => known.width === size.width && known.height === size.height)) sizes.push(size);
  }
  return sizes;
}

interface LayoutIssue {
  kind: "cut_off" | "text_cut" | "small_target" | "overlap";
  path: string;
  class?: string;
  text?: string;
  side?: string;
  by?: number;
  width?: number;
  height?: number;
  other?: string;
  percent?: number;
}

interface SizeReport {
  name: string;
  width: number;
  height: number;
  touch?: boolean;
  elements?: number;
  issues?: LayoutIssue[];
  counts?: Partial<Record<LayoutIssue["kind"], number>>;
  offScreen?: number;
  offScreenPaths?: string[];
  truncated?: boolean;
}

export interface LayoutCheckData {
  guis?: string[];
  textMeasured?: boolean;
  topBar?: number;
  sizes?: SizeReport[];
}

const quoted = (text: string | undefined) => text ? `"${text}" ` : "";

function describe(issue: LayoutIssue): string {
  switch (issue.kind) {
    case "cut_off":
      return `cut off: ${quoted(issue.text)}${issue.path} runs ${issue.by} px past the ${issue.side} edge`;
    case "text_cut":
      return `text does not fit: ${quoted(issue.text)}in ${issue.path} (${issue.width}x${issue.height})`;
    case "small_target":
      return `small tap target: ${quoted(issue.text)}${issue.path} is ${issue.width}x${issue.height}, under 44 px`;
    case "overlap":
      return `overlap: ${issue.path} and ${issue.other} cover ${issue.percent}% of the smaller one`;
  }
}

/** The plugin's measurements as text the model can act on. */
export function formatLayoutCheck(data: LayoutCheckData): string {
  const sizes = data.sizes ?? [];
  const total = (report: SizeReport) => Object.values(report.counts ?? {}).reduce((sum: number, count) => sum + (count ?? 0), 0);
  const problems = sizes.reduce((sum, report) => sum + total(report), 0);
  const lines = [`Layout of ${(data.guis ?? []).join(", ") || "the UI"} at ${sizes.length} screen size${sizes.length === 1 ? "" : "s"}: ` +
    `${problems === 0 ? "no problems found" : `${problems} problem${problems === 1 ? "" : "s"}`}.`];
  for (const report of sizes) {
    const count = total(report);
    lines.push(`${report.name} ${report.width}x${report.height}${report.touch ? " (touch)" : ""}: ` +
      `${count === 0 ? "no problems" : `${count} problem${count === 1 ? "" : "s"}`} in ${report.elements ?? 0} element${report.elements === 1 ? "" : "s"}.`);
    for (const issue of report.issues ?? []) lines.push(`- ${describe(issue)}`);
    if (report.truncated) lines.push(`- ... and ${count - (report.issues?.length ?? 0)} more of the same kinds.`);
    if (report.offScreen) {
      lines.push(`  ${report.offScreen} element${report.offScreen === 1 ? " is" : "s are"} entirely off screen (${(report.offScreenPaths ?? []).join(", ")}` +
        `${report.offScreen > (report.offScreenPaths?.length ?? 0) ? ", ..." : ""}): fine if a script slides ${report.offScreen === 1 ? "it" : "them"} in, a bug otherwise.`);
    }
  }
  if (data.textMeasured === false) lines.push("Text fit was not measured: this Studio did not measure text in the test copy. Judge text from a screenshot instead.");
  lines.push(`Measured on a copy laid out at each size; a ScreenGui that does not ignore the top bar starts ${data.topBar ?? 58} px down. ` +
    "Not covered: a phone's notch and rounded corners, and anything a script moves while the game runs. This is not a look at the UI: take a screenshot as well.");
  return lines.join("\n");
}

export function createLayoutTools(bridge: StudioTarget): Tool[] {
  const uiLayoutCheck: Tool = {
    name: "ui_layout_check",
    readOnly: true,
    description:
      "Check how screen UI in StarterGui lays out on other screens (phone, tablet, console) without leaving edit mode. " +
      "A screenshot only shows the UI at the Studio window's size; this lays a copy out at each size and reports what breaks there: " +
      "elements cut off by the screen edge, text that does not fit, buttons too small to tap on a touch screen, and buttons on top of each other. " +
      "It also measures spacing and text at the Studio window's size: text a few pixels from an edge or from the box beside it, text over text, text under 12 px, " +
      "TextScaled labels that each draw at their own size, too many text sizes, and UI that sits where Roblox draws its top bar, chat window and leaderboard in the game. " +
      "Use the findings alongside a screenshot or playtest: deliberate overlaps and runtime sizing can be fine. Nothing in the place changes.",
    parameters: [
      { name: "path", description: "A ScreenGui, e.g. StarterGui.Shop. Omit to check every enabled ScreenGui in StarterGui.", required: false, type: "string" },
      {
        name: "sizes", required: false, type: "array",
        schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_SIZES },
        description: `Up to ${MAX_SIZES} screens: ${Object.values(SCREEN_PRESETS).map((size) => `${size.name} (${size.width}x${size.height})`).join(", ")}, or WIDTHxHEIGHT. Default ${DEFAULT_SIZES.join(", ")}.`,
      },
    ],
    example: '{ "path": "StarterGui.Shop", "sizes": ["phone", "console"] }',
    validate: (p) => {
      const sizes = sizesFrom(p.sizes);
      return typeof sizes === "string" ? sizes : null;
    },
    execute: async (p, context?: ToolExecutionContext): Promise<ToolResult> => {
      const sizes = sizesFrom(p.sizes);
      if (typeof sizes === "string") return { ok: false, error: sizes };
      if (bridge.connected && (bridge.studioMode === "play" || bridge.studioMode === "run")) {
        return { ok: false, code: "playtest_active", error: "ui_layout_check lays the UI out in the edit window, so it cannot run during a playtest. Call stop_playtest first, or use ui_snapshot and a screenshot in the playtest." };
      }
      const params: Record<string, unknown> = { sizes };
      if (typeof p.path === "string" && p.path.trim()) params.path = p.path.trim();
      const result = await bridge.dispatch("ui_layout_check", params, {
        signal: context?.signal,
        operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
        timeoutMs: 30_000,
      });
      if (!result.success && /Unknown or disabled command/.test(result.error ?? "")) {
        return { ok: false, code: "plugin_outdated", error: "The Wright plugin running in Studio is older than this tool (it needs 2.11.0). Restart Studio to load the current plugin, then try again. Until then, judge the layout from screenshots." };
      }
      // Spacing is measured on the UI as the edit window shows it; a measurement that fails never fails the layout check.
      const spacing = result.success ? await spacingNote(bridge, typeof params.path === "string" ? params.path : undefined, context?.signal) : "";
      return toToolResult(result, (data) => `${formatLayoutCheck((data ?? {}) as LayoutCheckData)}${spacing}`);
    },
  };
  return [uiLayoutCheck];
}
