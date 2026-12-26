/**
 * One live line for a running turn: what Wright is doing
 * ("Writing ShopController, 212 lines", or "Drafting" beside text already
 * streaming in). After 20 s
 * without any new event it says whether Wright is waiting on the model or on
 * Studio, so a long pause never looks like a hang.
 */
import { useEffect, useRef, useState } from "react";
import { inspectLabel, waitSeconds, type ToolCallState, type Turn } from "@/state/turnReducer";
import { ActivityRow } from "./ActivityRow";

const SILENCE_MS = 20_000;
/** The most one wait call lasts (MAX_WAIT_PER_CALL_S in src/tools/roblox/wait-tool.ts). */
const WAIT_CALL_LIMIT_S = 240;

function leaf(path: unknown): string | undefined {
  return typeof path === "string" && path ? path.split(/[./]/).filter(Boolean).at(-1) : undefined;
}

function lineCount(text: unknown): number | undefined {
  return typeof text === "string" && text ? text.split("\n").length : undefined;
}

/** A short present-tense label for a running tool call. */
export function runningToolLabel(call: ToolCallState, now = Date.now()): string {
  const p = call.params;
  const progress = call.progress?.total ? ` (${call.progress.completed}/${call.progress.total})` : "";
  switch (call.name) {
    case "wait": {
      const label = inspectLabel(call.name, p, "running");
      if (typeof p.seconds !== "number" || call.startedAt === undefined || call.status !== "running") return label;
      const left = Math.ceil(Math.min(p.seconds, WAIT_CALL_LIMIT_S) - Math.max(0, now - call.startedAt) / 1000);
      return left > 0 ? `${label} (${waitSeconds(left)} left)` : label;
    }
    case "write_script":
    case "create_script": {
      const name = leaf(p.path) ?? (typeof p.name === "string" ? p.name : undefined) ?? "script";
      const lines = lineCount(p.source) ?? lineCount(call.scriptDraft && "source" in call.scriptDraft ? (call.scriptDraft as { source?: unknown }).source : undefined);
      return `Writing ${name}${lines ? `, ${lines} lines` : ""}`;
    }
    case "patch_script":
      return `Editing ${leaf(p.path) ?? "script"}`;
    case "create_ui_tree":
      return `Building UI${progress}`;
    case "batch_ops":
      return `Running ${Array.isArray(p.ops) ? `${p.ops.length} ` : ""}operations${progress}`;
    case "multi":
      return `${typeof p.label === "string" && p.label ? p.label : "Running several steps"}${progress}`;
    case "run_luau":
      return typeof p.label === "string" && p.label ? p.label
        : p.target === "server" || p.target === "client" ? `Running Luau on the playtest ${p.target}` : "Running Luau in Studio";
    case "insert_asset":
      return "Inserting asset";
    case "create_instance":
      return `Creating ${typeof p.className === "string" ? p.className : "instance"}`;
    case "set_property":
      return `Setting ${typeof p.property === "string" ? p.property : "property"}${leaf(p.path) ? ` on ${leaf(p.path)}` : ""}`;
    case "start_playtest":
      return "Starting playtest";
    case "stop_playtest":
      return "Stopping playtest";
    case "get_playtest_output":
      return "Watching playtest output";
    case "scan_scripts":
    case "scan_script":
      return "Checking scripts";
    default:
      return inspectLabel(call.name, p, "running");
  }
}

/** Ways of saying what Wright is busy with. One is picked per step and changes every few seconds while the step lasts. */
const VERBS = {
  thinking: ["Thinking", "Reasoning", "Considering", "Mulling it over", "Pondering"],
  writing: ["Writing", "Drafting", "Composing", "Wording it"],
  looking: ["Analyzing", "Looking around", "Investigating", "Inspecting"],
  checking: ["Checking", "Verifying", "Double-checking"],
  building: ["Building", "Crafting", "Assembling", "Tinkering", "Piecing it together"],
  working: ["Working", "Thinking", "Planning", "Figuring it out", "Drafting"],
} as const;
type VerbKind = keyof typeof VERBS;
const VERB_MS = 7_000;

function verbKind(call: ToolCallState): VerbKind {
  switch (call.category) {
    case "inspect": return "looking";
    case "verify": return "checking";
    case "change": case "bulk": case "multi": case "luau": case "runtime": return "building";
    default: return "working";
  }
}

function hash(text: string): number {
  let value = 0;
  for (let index = 0; index < text.length; index += 1) value = (value * 31 + text.charCodeAt(index)) | 0;
  return Math.abs(value);
}

/** A word for the step, stable for a few seconds and different from one step to the next. */
export function ambientVerb(kind: VerbKind, key: string, now: number): string {
  const words = VERBS[kind];
  return words[(hash(key) + Math.floor(now / VERB_MS)) % words.length]!;
}

/** `label` names a tool call's step; the other steps are said with a changing word. */
interface Step { key: string; label?: string; kind: VerbKind; tool: boolean; waiting?: boolean }

function currentStep(turn: Turn, now: number): Step {
  const running = Object.values(turn.toolCalls)
    .filter((call) => !call.parentToolCallId && (call.status === "running" || call.status === "ready" || call.status === "announced"))
    .at(-1);
  if (running) return { key: running.toolCallId, label: runningToolLabel(running, now), kind: verbKind(running), tool: running.status === "running", waiting: running.name === "wait" };
  const last = turn.items.at(-1);
  if (last?.kind === "reasoning" && last.streaming) return { key: `reasoning:${last.id}`, kind: "thinking", tool: false };
  if (last?.kind === "prose" && last.streaming) return { key: `prose:${last.id}`, kind: "writing", tool: false };
  return { key: `working:${turn.items.length}`, kind: "working", tool: false };
}

/**
 * The last line of a running turn, always there while it runs. A tool call
 * with no live row of its own is named (`specific`); otherwise the line says,
 * in a changing word, that Wright is busy.
 */
export function LiveProgressLine({ turn, specific }: { turn: Turn; specific: boolean }) {
  const lastChangeAt = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  const step = currentStep(turn, now);

  useEffect(() => { lastChangeAt.current = Date.now(); }, [turn]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  // A running compaction has a live row of its own that says so.
  if (turn.items.some((item) => item.kind === "compaction" && item.status === "running")) return null;
  const silent = now - lastChangeAt.current >= SILENCE_MS;
  const label = silent && !step.waiting
    ? step.tool ? `Waiting on Studio: ${step.label}` : "Waiting on the model"
    : step.label && (specific || step.waiting) ? step.label : ambientVerb(step.kind, step.key, now);
  return (
    <div className="transcript-activity-item">
      <ActivityRow label={`${label}…`} active />
    </div>
  );
}
