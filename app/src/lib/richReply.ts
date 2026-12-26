import type { Turn } from "@/state/turnReducer";

export interface Snapshot {
  version: 1;
  runId: string;
  ref: string;
  kind: "line" | "bar" | "funnel";
  title: string;
  labels: string[];
  previousDates?: string[];
  unit: string;
  game: string;
  universeId: number;
  asOf: string;
  period: string;
  series: { name: string; values: (number | null)[] }[];
}
type Visual = { view: "line" | "bar" | "comparison" | "funnel"; chart: Snapshot }
  | { view: "note" | "warning"; text: string }
  | { view: "flow"; steps: string[] };
const short = (s: unknown): s is string => typeof s === "string" && s.length > 0 && s.length <= 256;
function snapshot(data: unknown, run: string): data is Snapshot {
  const s = data as Snapshot;
  return s?.version === 1 && s.runId === run && Number.isSafeInteger(s.universeId) && s.universeId > 0 &&
    [s.ref, s.title, s.unit, s.game, s.asOf, s.period].every(short) && ["line", "bar", "funnel"].includes(s.kind) &&
    Array.isArray(s.labels) && s.labels.length > 0 && s.labels.length <= 100 && s.labels.every(short) &&
    Array.isArray(s.series) && s.series.length > 0 && s.series.length <= (s.kind === "line" ? 6 : 1) &&
    (s.previousDates === undefined || (s.kind === "line" && s.series.length === 2 && Array.isArray(s.previousDates) &&
      s.previousDates.length === s.labels.length && s.previousDates.every(short))) &&
    s.series.every(v => short(v?.name) && Array.isArray(v.values) && v.values.length === s.labels.length &&
      v.values.every(n => n === null || (typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e16)));
}

export function snapshots(turn: Turn): Map<string, Snapshot> {
  const results = new Map<string, Snapshot>();
  let universe = turn.cloud?.universeId;
  for (const call of Object.values(turn.toolCalls)) {
    if (!["read_analytics", "read_funnel"].includes(call.name) || call.status !== "done" || !call.result?.ok) continue;
    const data = call.result.data;
    if (!snapshot(data, turn.runId)) continue;
    if ((universe && universe !== data.universeId) || results.has(data.ref)) return new Map();
    universe = data.universeId;
    results.set(data.ref, data);
  }
  return results;
}

export function visual(text: string, reports: ReadonlyMap<string, Snapshot>): Visual | undefined {
  if (text.length > 2500) return;
  let v;
  try { v = JSON.parse(text); } catch { return; }
  if (!v || typeof v !== "object") return;
  if (v.view === "flow" && Array.isArray(v.steps) && v.steps.length >= 2 && v.steps.length <= 12 &&
      v.steps.every((s: unknown) => short(s) && s.length <= 90)) return { view: "flow", steps: v.steps };
  if (["note", "warning"].includes(v.view) && typeof v.text === "string" && v.text.length <= 600) return { view: v.view, text: v.text };
  if (!short(v.ref) || Object.keys(v).length !== 2) return;
  const chart = reports.get(v.ref);
  if (chart && (v.view === chart.kind || (chart.kind === "line" && v.view === "comparison"))) return { view: v.view, chart };
}

export const formatValue = (value: number | null, unit: string, exact = false) => value === null ? "Unavailable" :
  value.toLocaleString("en-US", { maximumSignificantDigits: exact ? 17 : 6, style: unit === "ratio" ? "percent" : "decimal" });
export function pointLabel(chart: Snapshot, i: number) {
  return chart.previousDates ? `${chart.labels[i]} vs ${chart.previousDates[i]}` : chart.labels[i]!;
}
export function chartTable(chart: Snapshot) {
  const safe = (s: string) => s.replace(/[\r\n]/g, " ").replace(/[\\|`<>\[\]*_]/g, "\\$&");
  const cols = [chart.kind === "funnel" ? "Step" : chart.kind === "line" ? "Date (UTC)" : "Category", ...chart.series.map(s => s.name)];
  const line = (cells: string[]) => `| ${cells.map(safe).join(" | ")} |`;
  return [`${safe(chart.title)} (${safe(chart.unit)}) - ${safe(chart.game)}, ${safe(chart.period)} UTC. Roblox Analytics, retrieved ${safe(chart.asOf)}.`,
    "", line(cols), line(cols.map(() => "---")), ...chart.labels.map((_,i) => line([pointLabel(chart,i), ...chart.series.map(s => formatValue(s.values[i]!, chart.unit, true))]))].join("\n");
}
export function portableReply(text: string, turn: Turn) {
  if (!text.includes("wright-v1")) return text;
  const reports = snapshots(turn);
  return text.replace(/^```wright-v1[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm, (raw, body) => {
    const block = visual(body, reports);
    if (!block) return raw;
    if ("chart" in block) return chartTable(block.chart);
    return block.view === "flow" ? `Illustration: ${block.steps.join(" -> ")}` : `> ${block.view === "warning" ? "Warning" : "Note"}: ${block.text}`;
  });
}
