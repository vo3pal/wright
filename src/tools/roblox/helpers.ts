import type { ToolOperationMetadata, ToolResult } from "../../agent/types.js";
import type { CommandResult } from "../../bridge/protocol.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";

/** Refuses a Studio edit when the target is not editable; null means go ahead. */
export type EditGuard = (signal?: AbortSignal) => ToolResult | null | Promise<ToolResult | null>;

/**
 * Explain why Studio cannot take `action` right now, in terms the agent can
 * act on. A running playtest names stop_playtest instead of telling the agent
 * to wait, because a playtest never ends by itself.
 */
export function studioTargetBlocked(bridge: StudioTarget, action: string): Extract<ToolResult, { ok: false }> {
  const hello = bridge.pluginInfo;
  const mode = bridge.studioMode;
  const data = {
    connectionStatus: bridge.connected ? "connected" : "disconnected",
    mode,
    targetVerified: bridge.targetVerified,
    playtestMayBeActive: bridge.playtestMayBeActive,
    playtestSessionId: bridge.playtestSessionId,
    projectId: hello?.projectId,
    projectIdentitySource: hello?.projectIdentitySource,
  };
  const state = `(connection=${data.connectionStatus}, mode="${mode}", targetVerified=${bridge.targetVerified})`;
  if (bridge.connected && (mode === "play" || mode === "run")) {
    return {
      ok: false,
      code: "playtest_active",
      error:
        `Cannot ${action}: a Studio playtest is running in "${mode}" mode ${state}. ` +
        "It may have been started with Studio's own Play button. Edits are paused until it stops, " +
        "and it will not stop by itself: call stop_playtest to end it (or ask the user to press Stop in Studio), then retry. " +
        "Do not poll get_studio_mode waiting for it.",
      data,
    };
  }
  const identityNote = hello?.projectIdentitySource === "fallback"
    ? " Studio is using a fallback unpublished-project identity, which is read-only until it is persisted in the place."
    : "";
  return {
    ok: false,
    code: "target_not_verified",
    error:
      `Cannot ${action} because the Studio target is not verified and editable ${state}.` +
      identityNote +
      (bridge.connected
        ? " Confirm the intended Studio place is open. If a playtest is running, call stop_playtest."
        : " Studio is not connected: ask the user to open the place and turn the Wright plugin on."),
    data,
  };
}

export function toToolResult(
  result: CommandResult,
  display: (data: unknown) => string,
): ToolResult {
  if (!result.success) {
    const details = formatOperationDetails(result);
    return {
      ok: false,
      error: `${result.error ?? "Command failed."}${formatFailureDetails(result.data)}${details}`,
      code: result.code,
      indeterminate: result.indeterminate,
      data: result.data,
      operation: commandMetadata(result),
    };
  }
  return {
    ok: true,
    display: `${display(result.data)}${formatOperationDetails(result)}`,
    data: result.data,
    operation: commandMetadata(result),
  };
}

/** Concise, model-visible proof for a successful mutation. */
export function formatMutationVerification(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const obj = data as Record<string, unknown>;
  const rows: string[] = [];
  for (const [label, value] of [
    ["Before", obj.before],
    ["After", obj.after],
    ["Verification", obj.verification],
  ] as const) {
    if (value !== undefined) rows.push(`  ${label}: ${compactJson(value, 1_200)}`);
  }
  const executed = Array.isArray(obj.executed) ? obj.executed : [];
  if (executed.length > 0) {
    rows.push(`  Executed (${executed.length}${obj.executedTruncated ? "+" : ""} shown): ${compactJson(executed.slice(0, 3), 2_000)}`);
  }
  return rows.length > 0 ? `\nExecution result:\n${rows.join("\n")}` : "";
}

function formatFailureDetails(data: unknown): string {
  if (!data || typeof data !== "object") return "";
  const obj = data as Record<string, unknown>;
  const details: string[] = [];
  if (typeof obj.completedBeforeRollback === "number") {
    details.push(`Completed before rollback: ${obj.completedBeforeRollback}${typeof obj.totalPlanned === "number" ? `/${obj.totalPlanned}` : ""}`);
  }
  if (obj.rolledBack === true) details.push("Final mutation state: rolled back");
  if (typeof obj.finalMutationState === "string" && obj.rolledBack !== true) {
    details.push(`Final mutation state: ${obj.finalMutationState}`);
  }
  return details.length > 0 ? `\n${details.join("\n")}` : "";
}

function compactJson(value: unknown, maxLength: number): string {
  let text: string;
  try { text = JSON.stringify(value); } catch { text = String(value); }
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/**
 * Model-visible operation details. Operation, command and recording IDs and
 * the undo boundary never help the model decide anything, so they stay in the
 * structured `operation` metadata for the UI and out of the text. Only a
 * cancelled undo recording, which means nothing was applied, is worth saying.
 */
export function formatOperationDetails(result: CommandResult): string {
  return result.undo?.outcome === "cancelled" ? "\nStudio cancelled the change; nothing was applied." : "";
}

export function commandMetadata(result: CommandResult): ToolOperationMetadata {
  return {
    commandId: result.commandId,
    operationId: result.operationId,
    undo: result.undo,
  };
}

export function parseJsonParam(
  raw: unknown,
  label: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: true, value: raw };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return {
      ok: false,
      error: `Parameter "${label}" must be valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/** Parse a property value: JSON when possible (numbers, bools, tagged Roblox
 * types, objects), otherwise the raw string. */
export function parseValueParam(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (trimmed === "") return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

/** Extract a `path` string from a plugin result data payload. */
export function extractPath(data: unknown): string {
  if (data && typeof data === "object" && "path" in data) {
    return String((data as { path: unknown }).path);
  }
  return "";
}

/** Serialize structured tool data so the model can read it.
 * Only `ToolResult.display` is fed back to the model, so read-family tools
 * must serialize their payload here rather than hiding it in `data`. */
export function formatData(data: unknown): string {
  if (data == null) return "(no data)";
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data);
  } catch {
    return String(data);
  }
}

export interface TreeNode {
  name?: string;
  class?: string;
  path?: string;
  children?: TreeNode[];
  truncated?: boolean;
  properties?: Record<string, unknown>;
}

/** Render an instance tree as compact indented text instead of JSON.
 *
 * Format: `Name (Class)` with 2-space indent per depth level.
 * Truncated nodes are marked with `...`.
 *
 * Example:
 * ```
 * Workspace (Workspace)
 *   Part (Part)
 *   NPCs (Folder)
 *     Guard (Model) ...
 * ```
 */
export function formatTree(node: TreeNode, indent = 0): string {
  if (node == null) return "(no data)";
  const pad = "  ".repeat(indent);
  const name = node.name ?? "?";
  const cls = node.class ?? "?";
  let line = `${pad}${name} (${cls})`;
  if (node.truncated) line += ` ... [more children at ${node.path ?? name}; use get_children pages]`;

  const lines: string[] = [line];
  if (node.children) {
    for (const child of node.children) {
      lines.push(formatTree(child, indent + 1));
    }
  }
  return lines.join("\n");
}

/** Render a properties tree as compact indented text.
 *
 * Same as formatTree but each node also lists its properties
 * as `key: value` rows before its children.
 */
export function formatPropsTree(node: TreeNode, indent = 0): string {
  if (node == null) return "(no data)";
  const pad = "  ".repeat(indent);
  const name = node.name ?? "?";
  const cls = node.class ?? "?";
  let line = `${pad}${name} (${cls})`;
  if (node.truncated) line += ` ... [more children at ${node.path ?? name}; use get_children pages]`;

  const lines: string[] = [line];

  if (node.properties) {
    for (const [key, val] of Object.entries(node.properties)) {
      const valStr = typeof val === "string" ? val : JSON.stringify(val);
      lines.push(`${pad}  ${key}: ${valStr}`);
    }
  }

  if (node.children) {
    for (const child of node.children) {
      lines.push(formatPropsTree(child, indent + 1));
    }
  }
  return lines.join("\n");
}

/** Render grep matches as compact `path:line: text` rows. */
export function formatGrep(query: string, data: unknown): string {
  const obj = (data ?? {}) as {
    matches?: unknown;
    truncated?: boolean;
    scanned?: number;
    nextCursor?: string; total?: number;
  };
  const matches = Array.isArray(obj.matches)
    ? obj.matches
    : Array.isArray(data)
      ? data
      : [];
  if (matches.length === 0) return `No matches for "${query}".`;
  const rows = matches.map((m) => {
    const mm = m as { path?: unknown; line?: unknown; text?: unknown };
    return `${String(mm.path)}:${String(mm.line)}: ${String(mm.text).trim()}`;
  });
  const header =
    `${matches.length} match(es) for "${query}"` +
    (obj.truncated ? " (truncated — narrow your query)" : "") +
    ":";
  return `${header}\n${rows.join("\n")}${obj.nextCursor ? `\nMore matches: repeat the same query with cursor=${obj.nextCursor}. Total matches: ${obj.total}.` : ""}`;
}
