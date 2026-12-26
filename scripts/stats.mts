#!/usr/bin/env tsx
// Summarise Wright's saved chats: how runs end, why unfinished runs ended, and
// which tools fail. Read-only. Look at it weekly.
//
//   npm run stats                         summary of every saved chat
//   npm run stats -- --since 2026-10-01   only runs that started on or after a date
//   npm run stats -- --failures set_property   dump failing calls of one tool as JSON
//   npm run stats -- --cause "rate limit" break one cause of unfinished runs down by model, day and message
//   npm run stats -- --data-dir <dir>     read another Wright data directory
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ThreadStorage } from "../src/host/threadStorage.js";

type Json = Record<string, unknown>;
const args = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const dataDir = option("--data-dir") ?? process.env.WRIGHT_DATA_DIR ??
  join(process.env.APPDATA ?? join(process.env.HOME ?? ".", ".config"), "wright");
const since = option("--since") ? Date.parse(option("--since")!) : 0;
const failuresOf = option("--failures");
const causeOf = option("--cause");

const indexPath = join(dataDir, "wright-index.json");
if (!existsSync(indexPath)) {
  console.error(`No Wright index at ${indexPath}. Pass --data-dir.`);
  process.exit(1);
}
const index = JSON.parse(readFileSync(indexPath, "utf8")) as { threads?: Array<{ meta?: { id?: string } }> };
const storage = new ThreadStorage(dataDir);

interface Run {
  id: string; thread: string; model: string; startedAt: number; endedAt: number;
  completed?: boolean; reason?: string; failure?: string; turns: number; tools: number; userStopped: boolean;
}
interface ToolCall { name: string; ok: boolean; error: string; params: unknown; at: number; model: string }

const runs = new Map<string, Run>();
const calls: ToolCall[] = [];
let threadsRead = 0;

for (const entry of index.threads ?? []) {
  const id = entry.meta?.id;
  if (!id) continue;
  let thread: { events?: Array<{ kind?: string; event?: Json }> } | undefined;
  try { thread = storage.readThread(id) as typeof thread; } catch { continue; }
  if (!thread?.events) continue;
  threadsRead++;
  for (const persisted of thread.events) {
    if (persisted.kind !== "agent" || !persisted.event) continue;
    const event = persisted.event;
    const runId = String(event.runId ?? "");
    const at = Number(event.timestamp ?? 0);
    let run = runs.get(runId);
    if (!run) {
      run = { id: runId, thread: id, model: "unknown", startedAt: at, endedAt: at, turns: 0, tools: 0, userStopped: false };
      runs.set(runId, run);
    }
    run.endedAt = Math.max(run.endedAt, at);
    switch (event.type) {
      case "run_start": run.model = String(event.model ?? run.model); run.startedAt = at; break;
      case "turn_start": run.turns++; break;
      case "run_failure": run.failure ??= String(event.message ?? ""); break;
      case "run_end": run.completed = event.completed === true; run.reason = String(event.reason ?? ""); break;
      case "tool_end": {
        run.tools++;
        const result = (event.result ?? {}) as Json;
        calls.push({
          name: String(event.name ?? "?"), ok: event.ok === true,
          error: String(result.error ?? event.preview ?? ""), params: event.params, at, model: run.model,
        });
        break;
      }
    }
  }
}

const selected = [...runs.values()].filter((run) => run.startedAt >= since && run.reason !== undefined);
const selectedCalls = calls.filter((call) => call.at >= since);

if (failuresOf) {
  const failing = selectedCalls.filter((call) => call.name === failuresOf && !call.ok)
    .map((call) => ({ error: call.error, params: call.params, model: call.model, at: new Date(call.at).toISOString() }));
  console.log(JSON.stringify(failing, null, 2));
  process.exit(0);
}

const pct = (part: number, whole: number) => whole ? `${Math.round((part / whole) * 100)}%` : "–";
const table = (headers: string[], rows: Array<Array<string | number>>) => {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => String(row[column]).length)));
  const line = (cells: Array<string | number>) => cells.map((cell, column) =>
    typeof cell === "number" ? String(cell).padStart(widths[column]!) : String(cell).padEnd(widths[column]!)).join("  ");
  console.log(line(headers));
  console.log(widths.map((width) => "─".repeat(width)).join("  "));
  for (const row of rows) console.log(line(row));
  console.log();
};

console.log(`Wright stats — ${threadsRead} chats, ${selected.length} runs, ${selectedCalls.length} tool calls` +
  (since ? ` since ${new Date(since).toISOString().slice(0, 10)}` : "") + `\nData: ${dataDir}\n`);

const completed = selected.filter((run) => run.completed);
const stopped = selected.filter((run) => !run.completed && run.reason === "stopped");
const unfinished = selected.filter((run) => !run.completed && run.reason !== "stopped");
table(["Outcome", "Runs", "Share"], [
  ["Completed", completed.length, pct(completed.length, selected.length)],
  ["Ended on their own unfinished", unfinished.length, pct(unfinished.length, selected.length)],
  ["Stopped by you", stopped.length, pct(stopped.length, selected.length)],
]);

const cause = (run: Run): string => {
  const text = `${run.reason} ${run.failure ?? ""}`;
  if (!run.failure && run.reason === "provider_incomplete") return "No explanation shown";
  if (/temperature/i.test(text)) return "temperature rejected";
  if (/credits|afford/i.test(text)) return "Out of credits for max_tokens";
  if (/usage limit (?:has been )?reached|usage_limit/i.test(text)) return "Plan usage limit reached";
  if (/rate.?limit|429/i.test(text)) return "Provider rate limit";
  if (/context|too large|too long|budget/i.test(text)) return "Context over budget";
  if (/timed? ?out|inactiv|no response progress/i.test(text)) return "Provider timeout";
  if (/401|403|auth|api key|unauthor/i.test(text)) return "Provider auth";
  if (run.reason === "iteration_limit") return "Iteration limit";
  if (run.reason === "empty_response" || /empty/i.test(text)) return "Model returned nothing";
  if (run.reason === "indeterminate") return "Studio outcome indeterminate";
  if (/same .*fail|repeated/i.test(text)) return "Repeated-failure guard";
  if (/rereading|unchanged/i.test(text)) return "Read-loop guard";
  if (run.reason === "length") return "Output limit (length)";
  if (/HTTP|provider|request/i.test(text)) return "Provider request error";
  return run.reason ?? "unknown";
};
if (causeOf) {
  const matching = unfinished.filter((run) => cause(run).toLowerCase().includes(causeOf.toLowerCase()));
  const tally = (key: (run: Run) => string) => {
    const counts = new Map<string, number>();
    for (const run of matching) counts.set(key(run), (counts.get(key(run)) ?? 0) + 1);
    return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12);
  };
  console.log(`${matching.length} unfinished runs whose cause matches "${causeOf}"\n`);
  table(["Model", "Runs"], tally((run) => run.model));
  table(["Day", "Runs"], tally((run) => new Date(run.startedAt).toISOString().slice(0, 10)));
  const chats = new Set(matching.map((run) => run.thread)).size;
  const starts = matching.map((run) => run.startedAt).sort((x, y) => x - y);
  const gaps = starts.slice(1).map((start, at) => (start - starts[at]!) / 1000).sort((x, y) => x - y);
  console.log(`Across ${chats} chats. Median gap between one such run and the next: ${gaps.length ? Math.round(gaps[Math.floor(gaps.length / 2)]!) : 0} s.\n`);
  table(["Model turns before it ended", "Runs"], tally((run) => run.turns <= 1 ? "0 or 1" : run.turns <= 5 ? "2 to 5" : "6 or more"));
  table(["Message", "Runs"], tally((run) => (run.failure || run.reason || "").replace(/\s+/g, " ").replace(/\d{6,}/g, "…").slice(0, 150)));
  process.exit(0);
}
const causes = new Map<string, number>();
for (const run of unfinished) causes.set(cause(run), (causes.get(cause(run)) ?? 0) + 1);
console.log("Why unfinished runs ended");
table(["Cause", "Runs"], [...causes].sort((a, b) => b[1] - a[1]));

const byTool = new Map<string, { calls: number; failed: number; errors: Map<string, number> }>();
for (const call of selectedCalls) {
  const row = byTool.get(call.name) ?? { calls: 0, failed: 0, errors: new Map() };
  row.calls++;
  if (!call.ok) {
    row.failed++;
    const short = call.error.replace(/\s+/g, " ").slice(0, 60);
    row.errors.set(short, (row.errors.get(short) ?? 0) + 1);
  }
  byTool.set(call.name, row);
}
console.log("Tools by failure rate (5+ calls)");
table(["Tool", "Failed", "Calls", "Rate", "Main error"], [...byTool]
  .filter(([, row]) => row.calls >= 5)
  .sort((a, b) => b[1].failed / b[1].calls - a[1].failed / a[1].calls)
  .map(([name, row]) => {
    const main = [...row.errors].sort((a, b) => b[1] - a[1])[0];
    return [name, row.failed, row.calls, pct(row.failed, row.calls), main ? `${main[0]} (${main[1]})` : ""];
  }));

const byModel = new Map<string, { runs: number; completed: number }>();
for (const run of selected) {
  const row = byModel.get(run.model) ?? { runs: 0, completed: 0 };
  row.runs++;
  if (run.completed) row.completed++;
  byModel.set(run.model, row);
}
console.log("Completion by model (3+ runs)");
table(["Model", "Runs", "Completed"], [...byModel]
  .filter(([, row]) => row.runs >= 3)
  .sort((a, b) => b[1].runs - a[1].runs)
  .map(([model, row]) => [model, row.runs, pct(row.completed, row.runs)]));

const byHalfMonth = new Map<string, number>();
for (const run of selected) {
  const date = new Date(run.startedAt);
  const label = `${date.toISOString().slice(0, 7)} ${date.getUTCDate() <= 15 ? "1st half" : "2nd half"}`;
  byHalfMonth.set(label, (byHalfMonth.get(label) ?? 0) + 1);
}
console.log("Runs per half-month");
table(["Period", "Runs"], [...byHalfMonth].sort((a, b) => a[0].localeCompare(b[0])));

const sorted = completed.map((run) => run.endedAt - run.startedAt).sort((a, b) => a - b);
const median = (values: number[]) => values.length ? values[Math.floor(values.length / 2)]! : 0;
console.log(`Typical completed run: median ${Math.round(median(sorted) / 1000)} s, ` +
  `${median(completed.map((run) => run.turns).sort((a, b) => a - b))} model turns, ` +
  `${median(completed.map((run) => run.tools).sort((a, b) => a - b))} tool calls.`);
