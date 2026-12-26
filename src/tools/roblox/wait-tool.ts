import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import type { LogEntry } from "../../bridge/protocol.js";

/**
 * Most one call waits. Prompt caches (Anthropic's, and Wright's default) last 5 minutes from the start of the previous
 * request, so a longer pause would make the next model call rewrite the whole context.
 */
export const MAX_WAIT_PER_CALL_S = 240;
/** Most one run (one user message) waits in total. */
export const MAX_WAIT_PER_RUN_S = 300;
const MIN_WAIT_S = 0.5;
const STEP_MS = 250;
/** Runs whose waiting is remembered; a run only needs its own while it lasts. */
const REMEMBERED_RUNS = 64;
const LISTED_LINES = 5;

export type WaitBridge = Pick<StudioTarget, "connected" | "studioMode" | "playtestSessionId" | "getPlaytestLogs">;

export interface WaitToolOptions {
  /** Sleep up to `ms`, rejecting when the signal aborts. Tests pass a fake. */
  tick?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

const seconds = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(1);
const logKey = (entry: LogEntry) => `${entry.sessionId}:${entry.sequence}`;
const inPlaytest = (bridge: WaitBridge) => bridge.connected && (bridge.studioMode === "play" || bridge.studioMode === "run");

function describeLogs(logs: LogEntry[]): { text: string; errors: number; warnings: number } {
  const notable = logs.filter((log) => log.messageType === "MessageError" || log.messageType === "MessageWarning");
  const errors = notable.filter((log) => log.messageType === "MessageError").length;
  const warnings = notable.length - errors;
  if (!notable.length) {
    return { errors, warnings, text: logs.length ? `\nThe playtest printed ${logs.length} line${logs.length === 1 ? "" : "s"} meanwhile, no errors or warnings.` : "" };
  }
  const counts = [errors && `${errors} error${errors === 1 ? "" : "s"}`, warnings && `${warnings} warning${warnings === 1 ? "" : "s"}`].filter(Boolean).join(" and ");
  const lines = notable.slice(-LISTED_LINES).map((log) =>
    `  [${(log.timestamp ?? 0).toFixed(1)}s][${log.messageType === "MessageError" ? "ERR" : "WRN"}] ${log.message}`);
  const more = notable.length > LISTED_LINES ? `\n  ... and ${notable.length - LISTED_LINES} more; get_playtest_output lists them.` : "";
  return { errors, warnings, text: `\nWhile waiting the playtest printed ${counts}:\n${lines.join("\n")}${more}` };
}

/**
 * `wait` lets game time pass: a playtest loading, a respawn, a round timer. It waits on the host and changes nothing,
 * so it is a read in every mode; it is not `readOnly`, because a read is cut off after a minute and runs beside others.
 */
export function createWaitTool(bridge: WaitBridge, options: WaitToolOptions = {}): Tool {
  const tick = options.tick ?? pause;
  const now = options.now ?? Date.now;
  const waited = new Map<string, number>();
  return {
    name: "wait",
    risk: "read",
    description:
      "Pause for a number of seconds, then continue: let a playtest load, a character respawn, a round timer or tween play out, or Roblox finish processing an upload. " +
      "Use it instead of task.wait in run_luau or a long waitFor on get_playtest_output. It waits on the host, so nothing in Studio changes. " +
      "It ends early if the playtest that was running ends, and reports errors and warnings the playtest printed meanwhile. " +
      `At most ${MAX_WAIT_PER_CALL_S} s per call and ${MAX_WAIT_PER_RUN_S} s per request. Prefer a short wait and a read of the state over one long wait; to test a long game timer, shorten it on the server instead.`,
    parameters: [
      { name: "seconds", type: "number", required: true, description: `Seconds to wait, from ${MIN_WAIT_S} to ${MAX_WAIT_PER_CALL_S}.` },
      { name: "reason", type: "string", required: false, description: 'What you are waiting for, as a short phrase shown to the user, e.g. "for the map to load".' },
    ],
    example: '{ "seconds": 6, "reason": "for the character to respawn" }',
    validate: (params) => typeof params.seconds === "number" && Number.isFinite(params.seconds) && params.seconds >= 0
      ? null : "seconds must be a number of seconds to wait, e.g. 5.",
    execute: async (params, context?: ToolExecutionContext): Promise<ToolResult> => {
      const requested = Math.max(MIN_WAIT_S, Number(params.seconds));
      const runId = context?.runId ?? "";
      const used = waited.get(runId) ?? 0;
      const left = MAX_WAIT_PER_RUN_S - used;
      if (left < MIN_WAIT_S) {
        return { ok: false, code: "wait_limit", error: `This run has already waited ${seconds(Math.round(used))} s, the most one run may. Check the state now, or report what is still pending.` };
      }
      const target = Math.min(requested, MAX_WAIT_PER_CALL_S, left);
      const reason = typeof params.reason === "string" && params.reason.trim() ? ` ${params.reason.trim().slice(0, 80)}` : "";
      const signal = context?.signal ?? new AbortController().signal;
      const playing = inPlaytest(bridge);
      const before = new Set(bridge.getPlaytestLogs(0).map(logKey));
      const startedAt = now();
      const elapsed = () => (now() - startedAt) / 1000;
      let endedBecause: "time" | "playtest_ended" = "time";
      try {
        while (elapsed() < target) {
          if (playing && bridge.studioMode === "edit") { endedBecause = "playtest_ended"; break; }
          await tick(Math.min(STEP_MS, (target - elapsed()) * 1000), signal);
        }
      } finally {
        waited.set(runId, used + Math.min(elapsed(), target));
        if (waited.size > REMEMBERED_RUNS) waited.delete(waited.keys().next().value!);
      }
      const waitedSeconds = Math.round(Math.min(elapsed(), target) * 10) / 10;
      const budgetLeftSeconds = Math.max(0, Math.round((MAX_WAIT_PER_RUN_S - (waited.get(runId) ?? 0)) * 10) / 10);
      const logs = describeLogs(bridge.getPlaytestLogs(0).filter((entry) => !before.has(logKey(entry))).sort((a, b) => a.sequence - b.sequence));
      const head = endedBecause === "playtest_ended"
        ? `Stopped waiting after ${seconds(waitedSeconds)} s${reason}: the playtest ended (Studio is back in edit mode).`
        : target < requested && target === MAX_WAIT_PER_CALL_S && target < left
          ? `Waited ${seconds(waitedSeconds)} s${reason}, the most one call waits (asked for ${seconds(requested)} s).`
          : target < requested
            ? `Waited ${seconds(waitedSeconds)} s${reason}: this run's ${MAX_WAIT_PER_RUN_S} s of waiting is now used up (asked for ${seconds(requested)} s).`
            : `Waited ${seconds(waitedSeconds)} s${reason}.`;
      return {
        ok: true,
        display: head + logs.text,
        data: { requestedSeconds: requested, waitedSeconds, endedBecause, budgetLeftSeconds, errors: logs.errors, warnings: logs.warnings },
      };
    },
  };
}
