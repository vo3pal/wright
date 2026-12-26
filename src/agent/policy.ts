import type { AccessMode, ApprovalSummary, Tool, ToolParams, ToolRisk } from "./types.js";

export type PolicyOutcome = "allow" | "ask" | "deny";

export const ACCESS_MODES: readonly AccessMode[] = ["read_only", "ask_first", "auto", "full_auto", "plan"];

/** Accept a saved or incoming mode, including the two-mode build's "ask". */
export function normalizeAccessMode(value: unknown, fallback: AccessMode = "auto"): AccessMode {
  if (value === "ask") return "read_only";
  return ACCESS_MODES.includes(value as AccessMode) ? value as AccessMode : fallback;
}

/**
 * Baseline by risk. ToolRunner also enforces one approval per prepared
 * Cloud change, including in Full auto.
 */
export function decideToolPolicy(mode: AccessMode, risk: ToolRisk): PolicyOutcome {
  if (risk === "read") return "allow";
  // Plan mode is Read only to the place: it writes the plan, and nothing in Studio.
  if (mode === "read_only" || mode === "plan") return "deny";
  if (mode === "full_auto") return "allow";
  if (risk === "irreversible") return "ask";
  return mode === "auto" ? "allow" : "ask";
}

export function toolRisk(tool: Tool, params: ToolParams): ToolRisk {
  if (typeof tool.risk === "function") return tool.risk(params);
  return tool.risk ?? (tool.readOnly ? "read" : "edit");
}

/** Whether Read only may offer this tool at all. */
export function offeredInReadOnly(tool: Tool): boolean {
  return typeof tool.risk !== "function" && (tool.risk ?? (tool.readOnly ? "read" : "edit")) === "read";
}

/**
 * Tools Plan mode offers although they are not reads: they change nothing in
 * Studio. Only requested game icons may be generated, with approval.
 */
export const PLAN_MODE_EXTRA_TOOLS: ReadonlySet<string> = new Set(["generate_image"]);

export function planIconProblem(params: ToolParams): string | null {
  // Look at the requested subject, not where the icon goes or which picture to borrow from.
  const otherFormat = /\b(?:mock[- ]?up|mood[- ]?board|(?:promo|promotional|icon|sprite|asset) sheet|screenshot|thumbnail|poster|scene|(?:shop|inventory|menu|ui|loading) screen|style reference|reference image|ui layout|(?:ui|hud)$)\b(?![\s-]+(?:icon|glyph|badge|button|symbol)\b)/i;
  const subject = (prompt: string) => prompt.trim().split(/[,;.\n]|\s+(?:for|from|using|like|based on|without|matching)\s+/i, 1)[0]!.trim();
  const invalid = ({ kind, shape, style, prompt }: ToolParams) =>
    (kind !== undefined && kind !== "icon") || (shape !== undefined && shape !== "square") ||
    (style !== undefined && style !== "item" && style !== "sticker" && style !== "badge") ||
    (typeof prompt === "string" && otherFormat.test(subject(prompt)));
  if (invalid(params) || (Array.isArray(params.images) && params.images.some((item) =>
    item && typeof item === "object" && invalid(item as ToolParams)))) {
    return "Plan mode only generates individual game icons. Ask for the user's visual references instead of generating previews.";
  }
  return null;
}

/** Whether Plan mode may offer this tool. */
export function offeredInPlanMode(tool: Tool): boolean {
  return offeredInReadOnly(tool) || PLAN_MODE_EXTRA_TOOLS.has(tool.name);
}

const PREVIEW_CHARS = 6_000;

function preview(language: string, value: unknown): ApprovalSummary["preview"] | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return value.length > PREVIEW_CHARS
    ? { language, text: value.slice(0, PREVIEW_CHARS), truncated: true }
    : { language, text: value };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function scriptTarget(params: ToolParams): string {
  const parent = text(params.parentPath);
  const name = text(params.name);
  return text(params.path) ?? (parent && name ? `${parent}.${name}` : name ?? parent ?? "a script");
}

/** Plain-language summary for the approval card. */
export function approvalSummary(tool: Tool, params: ToolParams): ApprovalSummary {
  if (tool.describeApproval) return tool.describeApproval(params);
  const path = text(params.path) ?? text(params.parentPath);
  switch (tool.name) {
    case "run_luau":
      return params.target === "server" || params.target === "client"
        ? { title: text(params.label) ?? `Run Luau on the playtest ${params.target}`, detail: "Runs inside the running game. Nothing in the saved place changes.", preview: preview("lua", params.code) }
        : { title: text(params.label) ?? "Run Luau in Studio", detail: "Runs with plugin permissions as one undo step.", preview: preview("lua", params.code) };
    case "multi":
      return { title: text(params.label) ?? "Run grouped Studio work", detail: "Approving this covers the Studio edits its code makes.", preview: preview("javascript", params.code) };
    case "create_script":
      return { title: `Create script ${scriptTarget(params)}`, preview: preview("lua", params.source) };
    case "write_script":
      return params.useHeldSource === true
        ? { title: `Rewrite script ${scriptTarget(params)}`, detail: "The rewrite held from the earlier call" }
        : { title: `Rewrite script ${scriptTarget(params)}`, preview: preview("lua", params.source) };
    case "patch_script": {
      const patches = Array.isArray(params.patches) ? params.patches.length : 0;
      return { title: `Edit script ${scriptTarget(params)}`, ...(patches ? { detail: `${patches} change${patches === 1 ? "" : "s"}` } : {}) };
    }
    case "create_instance":
      return { title: `Create ${text(params.className) ?? "an instance"}${path ? ` in ${path}` : ""}` };
    case "set_property":
      return { title: `Set ${text(params.property) ?? "a property"} on ${path ?? "an instance"}` };
    case "reparent_instance":
      return { title: `Move ${path ?? "an instance"}`, ...(text(params.newParentPath) ? { detail: `To ${text(params.newParentPath)}` } : {}) };
    case "transform_instance":
      return { title: `Move or rotate ${path ?? "an instance"}` };
    case "delete_instance":
      return { title: `Delete ${path ?? "an instance"}`, detail: "Its children are deleted too. Studio's undo can bring it back." };
    case "create_ui_tree":
      return { title: `Build UI${path ? ` in ${path}` : ""}` };
    case "batch_ops": {
      const ops = Array.isArray(params.ops) ? params.ops.length : 0;
      return { title: `Apply ${ops || "several"} Studio change${ops === 1 ? "" : "s"}` };
    }
    case "insert_asset":
      return { title: `Insert asset ${String(params.assetId ?? "")}`.trim(), ...(path ? { detail: `Into ${path}` } : {}) };
    case "start_playtest":
      return { title: `Start a playtest (${params.mode === "play" ? "Play" : "Run"})`, detail: "Runs the place's scripts in Studio." };
    case "stop_playtest":
      return { title: "Stop the playtest" };
    default:
      return { title: tool.name.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase()), ...(path ? { detail: path } : {}) };
  }
}
