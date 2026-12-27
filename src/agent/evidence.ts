/**
 * What a run changed, and what it checked afterwards.
 *
 * A run should end with what its evidence supports, not with what the model
 * believes. The ledger watches tool results in the order they finish and
 * answers one question per kind of work: was there a check after the last
 * change of that kind, and did it pass?
 *
 * - Scripts are proven by running them: a playtest whose output was read, or a
 *   snippet on the playtest server or client. A static scan is not enough.
 * - Building is proven by looking: a screenshot, or a playtest.
 * - UI is proven by a screenshot, or by reading or clicking it in a playtest.
 *
 * It only reads results; it never changes the conversation.
 */
import type { ToolResult } from "./types.js";

export type WorkKind = "scripts" | "build" | "ui";
export type EvidenceStatus = "proven" | "unchecked" | "failed";

export interface KindVerdict {
  kind: WorkKind;
  status: EvidenceStatus;
  /** One plain sentence: what proved it, or what is missing. */
  reason: string;
  /** How many changes of this kind the run made. */
  changes: number;
  /** A playtest could not be started after the last change, so the missing check is not the model's to fix. */
  blocked?: string;
  /** Short name of the check that settled it, e.g. "playtest output · 0 errors". */
  check?: string;
  /** For a failed check: how many errors, and the first one. */
  errors?: number;
  firstError?: string;
}

export interface RunReport {
  /** "verified" when every kind of work was proven. */
  verdict: "verified" | "not_verified" | "failed";
  kinds: KindVerdict[];
  /** The newest screenshot taken after the last change, for the report card. */
  screenshotToolCallId?: string;
  /** Checks the run did, in order, as short phrases. */
  checks: string[];
  /** Added by the host: changes Studio committed, and how many Ctrl+Z steps take them back (1 when the plugin joined them). */
  undo?: { changes: number; steps: number };
}

interface Edit { at: number; kind: WorkKind }
interface Check { at: number; kind: "runtime" | "screenshot" | "ui"; errors: number; firstError?: string; toolCallId?: string; label: string }

const SCRIPT_TOOLS = new Set(["write_script", "create_script", "patch_script"]);
const INSTANCE_TOOLS = new Set(["create_instance", "set_property", "delete_instance", "reparent_instance", "transform_instance", "batch_ops", "insert_asset", "generate_mesh"]);
const SCRIPT_CLASSES = new Set(["Script", "LocalScript", "ModuleScript"]);
const GUI_CLASS = /^(?:ScreenGui|SurfaceGui|BillboardGui|Frame|ScrollingFrame|CanvasGroup|ViewportFrame|TextLabel|TextButton|TextBox|ImageLabel|ImageButton|UI[A-Z]\w*)$/;
const UI_PLACE = /(?:^|[.\/])(?:StarterGui|PlayerGui)(?:[.\/]|$)/;

const text = (value: unknown): string => typeof value === "string" ? value : "";
const clip = (value: string, length = 160) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

/** The kinds of work one successful tool call did. */
export function workKinds(name: string, params: Record<string, unknown>): WorkKind[] {
  if (name === "create_ui_tree") return ["ui"];
  if (SCRIPT_TOOLS.has(name)) return ["scripts"];
  if (!INSTANCE_TOOLS.has(name)) return [];
  const where = `${text(params.path)} ${text(params.parentPath)}`;
  if (name === "create_instance") {
    const className = text(params.className);
    if (SCRIPT_CLASSES.has(className)) return ["scripts"];
    return [GUI_CLASS.test(className) || UI_PLACE.test(where) ? "ui" : "build"];
  }
  if (name === "batch_ops") {
    const body = JSON.stringify(params.ops ?? params);
    const kinds: WorkKind[] = [UI_PLACE.test(body) || /"className":"(?:ScreenGui|Frame|TextLabel|TextButton|ImageLabel|ImageButton)"/.test(body) ? "ui" : "build"];
    if (/"Source"/.test(body)) kinds.push("scripts");
    return kinds;
  }
  return [UI_PLACE.test(where) ? "ui" : "build"];
}

/** Errors a playtest result reports: stop_playtest counts them, get_playtest_output lists them. */
function playtestErrors(data: Record<string, unknown>): { count: number; first?: string } {
  const logs = Array.isArray(data.logs) ? data.logs as Array<Record<string, unknown>> : [];
  const fromLogs = logs.filter((log) => log.messageType === "MessageError");
  const listed = Array.isArray(data.errors) ? data.errors as Array<Record<string, unknown>> : [];
  const count = Math.max(typeof data.errorCount === "number" ? data.errorCount : 0, fromLogs.length, listed.length);
  const first = text(listed[0]?.message) || text(fromLogs[0]?.message) || undefined;
  return { count, ...(first ? { first: clip(first.replace(/\s+/g, " ")) } : {}) };
}

export class EvidenceLedger {
  private at = 0;
  private edits: Edit[] = [];
  private checks: Check[] = [];
  /** Why the newest attempt to start a playtest failed, and when. */
  private playtestRefused: { at: number; reason: string } | null = null;

  reset(): void {
    this.at = 0;
    this.edits = [];
    this.checks = [];
    this.playtestRefused = null;
  }

  /** Whether the run changed anything a check could prove. */
  get hasWork(): boolean {
    return this.edits.length > 0;
  }

  record(name: string, params: Record<string, unknown>, result: ToolResult, toolCallId?: string): void {
    const at = ++this.at;
    if (name === "start_playtest") {
      if (!result.ok && result.code !== "permission_denied") this.playtestRefused = { at, reason: clip(result.error.replace(/\s+/g, " "), 200) };
      return;
    }
    if (!result.ok) return;
    const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : {};
    for (const kind of workKinds(name, params)) this.edits.push({ at, kind });
    if (name === "get_playtest_output" || name === "stop_playtest") {
      const errors = playtestErrors(data);
      this.checks.push({ at, kind: "runtime", errors: errors.count, ...(errors.first ? { firstError: errors.first } : {}),
        label: `playtest output · ${errors.count} error${errors.count === 1 ? "" : "s"}` });
    } else if (name === "run_luau" && (params.target === "server" || params.target === "client")) {
      this.checks.push({ at, kind: "runtime", errors: 0, label: `${String(params.target)} snippet` });
    } else if (name === "screenshot") {
      this.checks.push({ at, kind: "screenshot", errors: 0, toolCallId, label: data.mode === "edit" || !data.mode ? "screenshot" : "playtest screenshot" });
    } else if (name === "ui_snapshot" || name === "ui_click" || name === "send_input") {
      this.checks.push({ at, kind: "ui", errors: 0, label: name === "ui_snapshot" ? "screen read in playtest" : name === "ui_click" ? "UI clicked in playtest" : "input sent in playtest" });
      // Acting in a playtest is also evidence the game ran.
      this.checks.push({ at, kind: "runtime", errors: 0, label: "played the game" });
    }
  }

  private verdictFor(kind: WorkKind): KindVerdict | null {
    const edits = this.edits.filter((edit) => edit.kind === kind);
    if (!edits.length) return null;
    const last = edits.at(-1)!.at;
    const after = this.checks.filter((check) => check.at > last);
    const changes = edits.length;
    const noun = kind === "scripts" ? "script change" : kind === "ui" ? "UI change" : "change to the place";
    const blocked = this.playtestRefused && this.playtestRefused.at > last ? this.playtestRefused.reason : undefined;
    if (kind === "scripts") {
      const runs = after.filter((check) => check.kind === "runtime");
      if (!runs.length) {
        return { kind, changes, status: "unchecked", ...(blocked ? { blocked } : {}),
          reason: blocked ? `No playtest since the last ${noun}: one could not be started (${blocked}).` : `Nothing ran the scripts after the last ${noun}.` };
      }
      const clean = runs.find((check) => check.errors === 0);
      if (clean) return { kind, changes, status: "proven", check: clean.label, reason: `After the last ${noun}: ${clean.label}.` };
      const worst = runs.at(-1)!;
      return { kind, changes, status: "failed", check: worst.label, errors: worst.errors, ...(worst.firstError ? { firstError: worst.firstError } : {}),
        reason: `The playtest after the last ${noun} logged ${worst.errors} error${worst.errors === 1 ? "" : "s"}${worst.firstError ? `, starting with "${worst.firstError}"` : ""}.` };
    }
    const accepted = after.filter((check) => check.kind === "screenshot" || (kind === "ui" ? check.kind === "ui" : check.kind === "runtime"));
    if (accepted.length) return { kind, changes, status: "proven", check: accepted.at(-1)!.label, reason: `After the last ${noun}: ${accepted.at(-1)!.label}.` };
    return { kind, changes, status: "unchecked", reason: kind === "ui" ? `Nobody looked at the UI after the last ${noun}.` : `Nobody looked at the place after the last ${noun}.` };
  }

  report(): RunReport | null {
    if (!this.hasWork) return null;
    const kinds = (["scripts", "ui", "build"] as const).map((kind) => this.verdictFor(kind)).filter((verdict): verdict is KindVerdict => !!verdict);
    const lastEdit = this.edits.at(-1)!.at;
    const screenshot = [...this.checks].reverse().find((check) => check.kind === "screenshot" && check.at > lastEdit);
    return {
      verdict: kinds.some((verdict) => verdict.status === "failed") ? "failed" : kinds.every((verdict) => verdict.status === "proven") ? "verified" : "not_verified",
      kinds,
      ...(screenshot?.toolCallId ? { screenshotToolCallId: screenshot.toolCallId } : {}),
      checks: this.checks.map((check) => check.label),
    };
  }
}

const HOW: Record<WorkKind, string> = {
  scripts: "start a playtest (start_playtest, \"play\" mode), exercise what you changed, read get_playtest_output, then stop_playtest",
  ui: "take a screenshot and look at the UI, or in a playtest use ui_snapshot or ui_click",
  build: "take a screenshot (pass lookAt to frame what you built) and look at it",
};

/**
 * The one message the finish gate appends when work is unproven, or null when
 * there is nothing to ask for. Kinds already asked about, and kinds a playtest
 * could not be started for, are left out.
 */
export function verificationReminder(report: RunReport | null, alreadyAsked: ReadonlySet<WorkKind>): { text: string; kinds: WorkKind[] } | null {
  if (!report) return null;
  const open = report.kinds.filter((verdict) => verdict.status !== "proven" && !verdict.blocked && !alreadyAsked.has(verdict.kind));
  if (!open.length) return null;
  const lines = open.map((verdict) => verdict.status === "failed"
    ? `- ${verdict.reason} Fix the cause and run it again, or explain why those errors are unrelated to this task.`
    : `- ${verdict.reason} To check it: ${HOW[verdict.kind]}.`);
  return {
    kinds: open.map((verdict) => verdict.kind),
    text: "Before finishing, check your work. Wright reports a run as verified only from evidence gathered after the last change:\n" +
      `${lines.join("\n")}\n` +
      "If a check is impossible or does not apply here, say why in your final answer instead of claiming it works.",
  };
}

/** How strictly a run must prove its work. Kept in the host store as integrations.verification.mode. */
export type VerificationMode = "off" | "suggest" | "require";
export function parseVerificationMode(value: unknown): VerificationMode {
  return value === "off" || value === "suggest" ? value : "require";
}
