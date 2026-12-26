// The wait tool on a fake clock and a stand-in bridge: limits, the per-run budget, Stop, a playtest that ends
// partway, and the output printed meanwhile. Nothing here really sleeps.
import { strict as assert } from "node:assert";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import type { LogEntry } from "../../bridge/protocol.js";
import { ACCESS_MODES, decideToolPolicy, offeredInPlanMode, offeredInReadOnly, toolRisk } from "../../agent/policy.js";
import { createRobloxTools } from "./index.js";
import { MAX_WAIT_PER_CALL_S, MAX_WAIT_PER_RUN_S, createWaitTool, type WaitBridge } from "./wait-tool.js";

let passed = 0;
const check = (name: string, condition: unknown) => {
  assert.ok(condition, name);
  passed++;
};

let clock = 0;
let onTick: (() => void) | undefined;
const slept: number[] = [];
const tick = async (ms: number, signal: AbortSignal) => {
  signal.throwIfAborted();
  slept.push(ms);
  clock += ms;
  onTick?.();
};
const logs: LogEntry[] = [];
const bridge: WaitBridge & { studioMode: string } = {
  connected: true,
  studioMode: "edit",
  playtestSessionId: null,
  getPlaytestLogs: (since = 0, sessionId?: string) => logs.filter((entry) => entry.timestamp >= since && (!sessionId || entry.sessionId === sessionId)),
};
const tool = createWaitTool(bridge, { tick, now: () => clock });
const context = (runId: string, signal = new AbortController().signal): ToolExecutionContext =>
  ({ signal, sessionId: "s", runId, turn: 1, toolCallId: `call-${runId}`, ordinal: 1 });
const wait = async (params: ToolParams, runId = "run-1", signal?: AbortSignal): Promise<ToolResult> => {
  const invalid = tool.validate?.(params);
  if (invalid) return { ok: false, code: "invalid", error: invalid };
  const result = await tool.execute(params, context(runId, signal));
  return typeof result === "string" ? { ok: true, display: result } : result;
};
const text = (result: ToolResult) => result.ok ? result.display : result.error;
const data = (result: ToolResult) => (result.ok ? result.data : undefined) as { waitedSeconds: number; endedBecause: string; budgetLeftSeconds: number; errors: number; warnings: number };

// ── Published, and a read everywhere ──────────────────────────────────────
const published = createRobloxTools({} as never);
check("wait is published with the Studio tools", published.some((candidate) => candidate.name === "wait"));
check("multi can call it, having no timers of its own", published.find((candidate) => candidate.name === "multi")!.description.includes("tools.wait"));
check("it is a read, and not readOnly (a read is cut off after a minute)", tool.risk === "read" && !tool.readOnly);
check("Read only and Plan mode offer it", offeredInReadOnly(tool) && offeredInPlanMode(tool));
check("no access mode asks before a wait", ACCESS_MODES.every((mode) => decideToolPolicy(mode, toolRisk(tool, { seconds: 5 })) === "allow"));

// ── Arguments ─────────────────────────────────────────────────────────────
for (const seconds of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY, "soon"]) {
  check(`seconds=${String(seconds)} is refused`, tool.validate?.(seconds === undefined ? {} : { seconds } as ToolParams) !== null);
}

// ── Waiting ───────────────────────────────────────────────────────────────
let result = await wait({ seconds: 30, reason: "for the map to load" });
check("it waits the time asked and says so", result.ok && result.display === "Waited 30 s for the map to load." && data(result).waitedSeconds === 30 && data(result).endedBecause === "time");
check("it sleeps in short steps, so Stop and a playtest's end are noticed", slept.every((ms) => ms <= 250));
result = await wait({ seconds: 0.1 }, "run-short");
check("a tiny wait becomes half a second", result.ok && data(result).waitedSeconds === 0.5);

result = await wait({ seconds: 600 }, "run-long");
check("a long wait is shortened to the most one call waits", result.ok && data(result).waitedSeconds === MAX_WAIT_PER_CALL_S &&
  result.display.startsWith(`Waited ${MAX_WAIT_PER_CALL_S} s, the most one call waits (asked for 600 s).`));
result = await wait({ seconds: 120 }, "run-long");
check("what is left of the run's budget is waited, and the run is told it is used up", result.ok &&
  data(result).waitedSeconds === MAX_WAIT_PER_RUN_S - MAX_WAIT_PER_CALL_S && data(result).budgetLeftSeconds === 0 && /is now used up/.test(result.display));
result = await wait({ seconds: 5 }, "run-long");
check("a run with no waiting left is refused", !result.ok && result.code === "wait_limit" && /already waited 300 s/.test(result.error));
check("another run has its own budget", (await wait({ seconds: 5 }, "run-other")).ok);

// ── Stop ──────────────────────────────────────────────────────────────────
const stop = new AbortController();
let ticks = 0;
onTick = () => { if (++ticks === 3) stop.abort(); };
await assert.rejects(wait({ seconds: 60 }, "run-stopped", stop.signal), (error: unknown) => (error as { name?: string }).name === "AbortError");
check("Stop ends a wait at once", ticks === 3);
check("a stopped wait still counts what it waited", data(await wait({ seconds: 300 }, "run-stopped")).waitedSeconds === MAX_WAIT_PER_CALL_S);
onTick = undefined;

// ── A playtest ────────────────────────────────────────────────────────────
bridge.studioMode = "play";
logs.push({ sessionId: "p1", sequence: 1, timestamp: 0.5, messageType: "MessageError", message: "old error from before the wait" });
let at = 0;
onTick = () => {
  at += 1;
  if (at === 4) logs.push({ sessionId: "p1", sequence: 2, timestamp: 3, messageType: "MessageError", message: "Workspace.Map is not a valid member" });
  if (at === 5) logs.push({ sessionId: "p1", sequence: 3, timestamp: 3.2, messageType: "MessageWarning", message: "Infinite yield possible" });
  if (at === 6) logs.push({ sessionId: "p1", sequence: 4, timestamp: 3.4, messageType: "MessageOutput", message: "round started" });
  if (at === 8) bridge.studioMode = "edit";
};
result = await wait({ seconds: 30 }, "run-playtest");
check("a wait ends early when the playtest ends", result.ok && data(result).endedBecause === "playtest_ended" && data(result).waitedSeconds === 2 &&
  result.display.startsWith("Stopped waiting after 2 s: the playtest ended"));
check("errors and warnings printed meanwhile are counted and listed", data(result).errors === 1 && data(result).warnings === 1 &&
  /printed 1 error and 1 warning:/.test(text(result)) && /\[3\.0s\]\[ERR\] Workspace\.Map/.test(text(result)) && /\[3\.2s\]\[WRN\] Infinite yield/.test(text(result)));
check("output from before the wait is left out", !/old error/.test(text(result)));
onTick = undefined;

bridge.studioMode = "play";
logs.push({ sessionId: "p1", sequence: 5, timestamp: 4, messageType: "MessageOutput", message: "tick" });
at = 0;
onTick = () => { if (++at === 2) logs.push({ sessionId: "p1", sequence: 6, timestamp: 5, messageType: "MessageOutput", message: "tock" }); };
result = await wait({ seconds: 2 }, "run-quiet");
check("plain output is counted without being listed", result.ok && /printed 1 line meanwhile, no errors or warnings/.test(result.display) && !/tock/.test(result.display));
onTick = undefined;

at = 0;
onTick = () => {
  at += 1;
  if (at <= 7) logs.push({ sessionId: "p1", sequence: 10 + at, timestamp: 6 + at, messageType: "MessageError", message: `error ${at}` });
};
result = await wait({ seconds: 3 }, "run-noisy");
check("at most five lines are listed, the newest", result.ok && data(result).errors === 7 && !/error 2\b/.test(result.display) && /error 7/.test(result.display) && /and 2 more/.test(result.display));
onTick = undefined;

bridge.studioMode = "edit";
result = await wait({ seconds: 3 }, "run-edit");
check("in edit mode it simply waits", result.ok && result.display === "Waited 3 s.");

console.log(`wait: ${passed} checks passed`);
