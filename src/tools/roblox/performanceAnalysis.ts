import type {
  ProfileFrame, ProfileKind, ProfileReading, ProfileReport, ProfileRow, ProfileSection, ProfileStatus, ProfileTarget,
} from "../../bridge/protocol.js";

export interface Capture {
  id: string;
  sequence: number;
  project: string;
  agent: string;
  dataModel: string;
  playtest: string | null;
  editCursor: number;
  label: string;
  filter: string;
  component?: string;
  report: ProfileReport;
  timing?: ReturnType<typeof timings>;
}

export interface ProfileQuery { section?: string; match?: string; limit?: number; atMs?: number }
export const rounded = (n: number): number => Math.round(n * 1000) / 1000;
export const signed = (n: number): string => `${n > 0 ? "+" : ""}${rounded(n)}`;
export const matches = (name: string, match?: string): boolean => !match || name.toLowerCase().includes(match.toLowerCase());
export const bounded = (text: string, limit = 7_200): string => text.length <= limit ? text
  : `${text.slice(0, limit - 95)}\n... Shortened. Select one section or use match for a specific owner, function or metric.`;

function short(value: unknown, limit: number): boolean {
  return typeof value === "string" && value.length <= limit && !/[\r\n]/.test(value);
}

function validNotes(notes: unknown): boolean {
  return Array.isArray(notes) && notes.length <= 16 && notes.every((s) => short(s, 320));
}

function validNumbers(values: Record<string, number>): boolean {
  return !!values && typeof values === "object" && Object.keys(values).length <= 128 &&
    Object.entries(values).every(([key, value]) => short(key, 96) && Number.isFinite(value));
}

export function decodeStatus(raw: unknown, id: string, target: ProfileTarget, action: string): ProfileStatus {
  const s = raw as ProfileStatus;
  if (!s || s.id !== id || s.target !== target) throw new Error("Mismatched recorder status from Studio.");
  if (action === "cancel" && s.state === "cancelled") return { target, id, state: s.state };
  if (action === "cancel" || !["recording", "ready", "finishing"].includes(s.state) ||
      !Number.isInteger(s.frames) || s.frames! < 0 || s.frames! > 12000 || !Number.isFinite(s.elapsedMs) ||
      !validNotes(s.notes) || typeof s.scripts !== "boolean" || typeof s.microprofiler !== "boolean" ||
      (s.microFrozen !== undefined && typeof s.microFrozen !== "boolean") || (s.reason !== undefined && !short(s.reason, 96))) {
    throw new Error("Malformed recorder status from Studio.");
  }
  return { target, id, state: s.state, frames: s.frames, elapsedMs: s.elapsedMs, notes: s.notes, scripts: s.scripts,
    microprofiler: s.microprofiler, microFrozen: s.microFrozen, reason: s.reason };
}

/** Reject mismatched or malformed results rather than synthesizing healthy
 * zero readings from an unsupported Studio build. */
export function decodeProfile(raw: unknown, target: ProfileTarget, kind: ProfileKind): ProfileReport {
  const p = raw as ProfileReport;
  if (!p || p.target !== target || p.kind !== kind || !Number.isFinite(p.capturedAt) ||
      !validNotes(p.notes) ||
      !p.sections || typeof p.sections !== "object" || Object.keys(p.sections).length > 32) {
    throw new Error(`Invalid ${target} ${kind} report from Studio.`);
  }
  for (const section of Object.values(p.sections)) {
    if (!section || !short(section.unit, 80) || !Number.isSafeInteger(section.matched) ||
        (section.truncated !== undefined && typeof section.truncated !== "boolean") ||
        (section.total !== undefined && !Number.isFinite(section.total)) ||
        !Array.isArray(section.rows) || section.rows.length > 120 || section.matched < section.rows.length || section.rows.some((r) =>
          !r || !short(r.name, 240) || !Number.isFinite(r.value) ||
          (r.ambiguous !== undefined && typeof r.ambiguous !== "boolean") || (r.detail != null && !short(r.detail, 340)))) {
      throw new Error("Malformed Studio profiler section.");
    }
  }
  if ((p.readings !== undefined || ["memory", "scene", "stats", "recording"].includes(kind)) &&
      (!Array.isArray(p.readings) || !p.readings.length || p.readings.length > 122 ||
       p.readings.some((r, i, all) => !r || !Number.isFinite(r.atMs) || r.atMs < (all[i - 1]?.atMs ?? 0) ||
         !validNumbers(r.stats) || !validNumbers(r.memory) ||
         (r.memoryTracking !== undefined && typeof r.memoryTracking !== "boolean")))) {
    throw new Error("Missing or invalid Stats readings.");
  }
  if ((p.scriptWindow && (!validNumbers(p.scriptWindow) || !(p.scriptWindow.endMs > p.scriptWindow.startMs) || !(p.scriptWindow.frequencyHz > 0))) ||
      (p.microWindow && (!validNumbers(p.microWindow) || !(p.microWindow.complete > 0 && p.microWindow.complete <= 32) ||
        !Number.isInteger(p.microWindow.scopeFrame) || !Number.isInteger(p.microWindow.worstFrame) || !(p.microWindow.worstMs > 0)))) {
    throw new Error("Invalid profiler capture window.");
  }
  if (kind === "recording" && (!Array.isArray(p.frames) || p.frames.length > 12_000 ||
      !Number.isFinite(p.budgetMs) || !(p.budgetMs! > 0) || !Number.isFinite(p.elapsedMs) || p.elapsedMs! < 0 ||
      (p.reason !== undefined && !short(p.reason, 96)) ||
      !Array.isArray(p.marks) || p.marks.length > 32 ||
      p.marks.some((m, i, marks) => !m || !short(m.label, 100) || !Number.isFinite(m.atMs) ||
        m.atMs < (marks[i - 1]?.atMs ?? 0) || !Number.isInteger(m.frame) ||
        m.frame < (marks[i - 1]?.frame ?? 0) || m.frame > p.frames!.length) ||
      p.frames.some((f, i, all) => !Array.isArray(f) || f.length !== (target === "client" ? 6 : 4) ||
        !f.every(Number.isFinite) || f[1] <= 0 || f[0] < (all[i - 1]?.[0] ?? 0)))) {
    throw new Error("Invalid recording or frame data.");
  }
  if (kind === "inventory") {
    const inventory = p.inventory;
    if (!inventory || !Array.isArray(inventory.items) || !inventory.items.length || inventory.items.length > 2000 ||
        inventory.root !== inventory.items[0]?.id || inventory.items.some((item) => !item ||
          ![item.id, item.parent, item.path, item.name, item.class].every((s) => short(s, 420)) ||
          !item.fields || typeof item.fields !== "object" || Object.keys(item.fields).length > 64 ||
          Object.entries(item.fields).some(([k, v]) => !short(k, 96) || !short(v, 96))) ||
        new Set(inventory.items.map((item) => item.id)).size !== inventory.items.length) {
      throw new Error("Missing or ambiguous inventory identity. Retry with a smaller, stable root.");
    }
  }
  if (kind === "heap" && !p.sections.ownership) throw new Error("No Luau heap ownership data returned.");
  if (kind === "microprofiler" && (!p.sections.microFrames || !p.microWindow)) throw new Error("No MicroProfiler frame data returned.");
  if ((kind !== "inventory" && p.inventory) || (kind !== "recording" && p.frames)) throw new Error("Unexpected Studio profile payload.");
  return { ...p, sections: { ...p.sections } };
}

function distribution(values: number[]) {
  if (!values.length) return undefined;
  values.sort((a, b) => a - b);
  const percentile = (p: number) => rounded(values[Math.ceil(values.length * p) - 1]!);
  return {
    n: values.length, mean: rounded(values.reduce((sum, v) => sum + v, 0) / values.length),
    p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99), max: percentile(1),
  };
}

const timingNames = ["interval", "heartbeat", "physics", "renderCpu", "renderGpu"] as const;

function frameDetails(frame: ProfileFrame, index: number) {
  const [atMs, interval, heartbeat, physics, cpu, gpu] = frame;
  const positive = (value?: number) => value && value > 0 ? rounded(value) : undefined;
  return { frame: index + 1, atMs, intervalMs: rounded(interval), heartbeatMs: positive(heartbeat),
    physicsMs: positive(physics), renderCpuMs: positive(cpu), renderGpuMs: positive(gpu) };
}

function timings(report: ProfileReport) {
  const frames = report.frames!;
  const budget = report.budgetMs!;
  const ms: Record<string, NonNullable<ReturnType<typeof distribution>>> = {};
  for (const [i, name] of timingNames.entries()) {
    const series = distribution(frames.map((f) => f[i + 1] ?? -1).filter((value) => value > 0));
    if (series) ms[name] = series;
  }
  // Intervals include waits. Hz is the reciprocal of the mean interval,
  // never the average of the instantaneous frame rates.
  const sum = frames.reduce((total, f) => total + f[1], 0);
  const marks = report.marks!;
  const worst = frames.map((f, index) => ({ f, index })).sort((a, b) => b.f[1] - a.f[1]).slice(0, 5)
    .map(({ f, index }) => ({ ...frameDetails(f, index), after: [...marks].reverse().find((m) => m.frame <= index)?.label }));
  const phases = marks.map((mark, index) => {
    const values = frames.slice(mark.frame, marks[index + 1]?.frame).map((f) => f[1]);
    return { label: mark.label, atMs: mark.atMs, interval: distribution(values) };
  });
  return {
    n: frames.length, elapsedMs: report.elapsedMs, budgetMs: rounded(budget),
    meanHz: sum > 0 ? rounded(frames.length * 1000 / sum) : undefined,
    overBudget: frames.filter((f) => f[1] > budget).length,
    overDouble: frames.filter((f) => f[1] > 2 * budget).length,
    ms, worst, phases,
  };
}

function readingsSection(readings: ProfileReading[], group: "stats" | "memory"): ProfileSection {
  const rows = Object.entries(readings.at(-1)![group]).map(([name, value]) => {
    const values = readings.map((r) => r[group][name]).filter((v): v is number => v !== undefined);
    const detail = values.length > 1
      ? `first ${values[0]}, peak ${Math.max(...values)}, ${signed(value - values[0]!)} over ${values.length} readings`
      : undefined;
    return { name, value, detail };
  });
  rows.sort((a, b) => b.value - a.value);
  return { unit: group === "stats" ? "counts, *Ms in ms, *Kbps in KB/s" : "MB", matched: rows.length, rows };
}

export function analyzeCapture(capture: Capture): void {
  const { report } = capture;
  if (report.readings?.length) {
    report.sections.stats = readingsSection(report.readings, "stats");
    report.sections.memoryTags = readingsSection(report.readings, "memory");
    report.notes.push("Stats memory can include Studio, plugins and both sides; don't add totals. Missing readings aren't zeros.");
  }
  if (report.kind !== "recording") return;
  const timing = capture.timing = timings(report);
  if (timing.n < 30) report.notes.push("Fewer than 30 intervals; repeat with a longer window before drawing conclusions.");
  if (!timing.n) report.notes.push("No frame intervals captured. Check that Studio is running and not paused.");
  if (report.target === "client" && !timing.ms.renderGpu) report.notes.push("No positive GPU timing samples.");
  const rows: ProfileRow[] = [];
  for (const [name, values] of Object.entries(timing.ms)) {
    for (const key of ["p95", "p50", "p99", "mean", "max"] as const) {
      rows.push({ name: `${name}.${key}`, value: values[key], detail: `n=${values.n}` });
    }
  }
  report.sections.timing = { rows, matched: rows.length, unit: "ms" };
}

const order = ["retained", "scripts", "roots", "unparented", "ownership", "categories", "heapTypes", "userdata",
  "scriptSelf", "scriptCpu", "scriptStacks", "microFrames", "microLabels", "microCpu", "microGpu", "microWaits",
  "triangles", "draws", "animations", "audio", "collision", "instances", "added", "removed",
  "memoryTags", "stats", "engineCpu", "microCounters", "timing"];

export function sectionsOf(report: ProfileReport): string[] {
  return order.filter((name) => Object.hasOwn(report.sections, name));
}

function timingLines(capture: Capture, detailed: boolean): string[] {
  const t = capture.timing!;
  const client = capture.report.target === "client";
  const lines = [
    `${t.n} ${client ? "PreRender frames" : "Heartbeat ticks"} in ${t.elapsedMs} ms (${capture.report.reason}); ` +
    `${t.meanHz ?? "n/a"} ${client ? "mean FPS" : "Hz, not render FPS"}. ${t.overBudget} > ${t.budgetMs} ms; ${t.overDouble} > 2x budget.`,
    "Timings in ms (interval includes waits; work can overlap).",
  ];
  for (const [name, v] of Object.entries(t.ms)) {
    lines.push(`${name} n=${v.n}: mean ${v.mean}, p50 ${v.p50}, p95 ${v.p95}, p99 ${v.p99}, max ${v.max}`);
  }
  if (t.worst.length) lines.push(`Worst intervals: ${t.worst.slice(0, 3).map((s) =>
    `${s.intervalMs} ms @${s.atMs} ms${s.after ? ` after "${s.after}"` : ""}`).join("; ")}`);
  const phases = detailed ? t.phases : t.phases.slice(0, 6);
  for (const mark of phases) {
    lines.push(`@${mark.atMs} ms "${mark.label}" until next mark/end: ` +
      (mark.interval ? `${mark.interval.n} intervals, p95 ${mark.interval.p95} ms` : "no intervals"));
  }
  if (phases.length < t.phases.length) lines.push(`Showing ${phases.length}/${t.phases.length} marks. Inspect section timing for the rest.`);
  return lines;
}

function sliceRows(name: string, section: ProfileSection, query: ProfileQuery): ProfileSection {
  const filtered = section.rows.filter((r) => matches(`${r.name} ${r.detail ?? ""}`, query.match));
  const limit = query.limit ?? (query.section ? 12 : name === "stats" ? 32 : name === "memoryTags" ? 8 : 4);
  const rows = filtered.slice(0, limit).map(({ name, value, detail, ambiguous }) => ({ name, value: rounded(value), detail, ambiguous }));
  return { unit: section.unit, matched: section.matched, total: section.total, truncated: section.truncated, rows };
}

/** Only a compact selection goes into the chat, event log and multi results.
 * The agent can query the local capture again after the playtest has ended. */
export function inspectCapture(capture: Capture, query: ProfileQuery = {}) {
  const { report, id, label } = capture;
  const sections = sectionsOf(report);
  const available = [...sections, ...(report.inventory ? ["inventory"] : []),
    ...(report.frames ? ["frames", "samples"] : [])];
  if (query.section && !available.includes(query.section)) {
    throw new Error(`No ${query.section} in ${id}. Sections: ${available.join(", ")}.`);
  }
  const header = `${id} | ${report.target} ${report.kind}${capture.component ? ` / ${capture.component}` : ""}${label ? ` | "${label}"` : ""}`;
  const lines = [header, `inspect_performance sections: ${available.join(", ")}`];
  const data = { captureId: id, target: report.target, kind: report.kind, label, capturedAt: report.capturedAt,
    filter: capture.filter, component: capture.component, notes: report.notes, available,
    memoryTracking: report.readings?.at(-1)?.memoryTracking, scriptWindow: report.scriptWindow, microWindow: report.microWindow };
  if (capture.filter) lines.push(`Studio row filter: "${capture.filter}" (whole-view totals are unfiltered).`);
  if (query.section === "frames") {
    const frames = report.frames!;
    const count = query.limit ?? 12;
    const at = query.atMs ?? capture.timing?.worst[0]?.atMs ?? 0;
    const index = frames.findIndex((f) => f[0] >= at);
    const start = Math.max(0, Math.min(frames.length - count, (index < 0 ? frames.length : index) - Math.floor(count / 2)));
    const window = frames.slice(start, start + count).map((f, i) => frameDetails(f, start + i));
    lines.push("Local sample numbers, not MicroProfiler frame IDs. Metrics can lag the interval.", ...window.map((f) => JSON.stringify(f)));
    return { display: bounded(lines.join("\n")), data: { ...data, frames: window, marks: report.marks } };
  }
  if (query.section === "samples") {
    const samples = report.readings!.map((r) => {
      const entries = [...Object.entries(r.stats), ...Object.entries(r.memory).map(([name, value]) => [`${name}MB`, value] as const)];
      return { atMs: r.atMs, memoryTracking: r.memoryTracking, ...Object.fromEntries(entries.filter(([key]) => matches(key, query.match))) };
    }).slice(-(query.limit ?? 6));
    lines.push("Latest periodic readings:", ...samples.map((r) => JSON.stringify(r)));
    return { display: bounded(lines.join("\n")), data: { ...data, samples } };
  }
  if (report.inventory) {
    const { items, truncated } = report.inventory;
    const rows = items.filter((item) => matches(`${item.class} ${item.path}`, query.match))
      .slice(0, query.limit ?? 10).map((item) => ({ path: item.path, class: item.class }));
    lines.push(`${items.length}${truncated ? "+" : ""} instances under ${items[0]!.path}. Compare the same edit root to trace moves and selected property/source changes.`,
      ...report.notes, ...rows.map((item) => `${item.class} ${item.path}`));
    return { display: bounded(lines.join("\n")), data: { ...data, count: items.length, truncated: !!truncated, rows } };
  }
  if (capture.timing && (!query.section || query.section === "timing")) lines.push(...timingLines(capture, query.section === "timing"));
  lines.push(...report.notes);
  const selected: Record<string, ProfileSection> = {};
  for (const key of sections) {
    if (query.section && key !== query.section) continue;
    const section = selected[key] = sliceRows(key, report.sections[key]!, query);
    if (key === "timing" && !query.section) continue;
    const total = section.total === undefined ? "" : `, total ${rounded(section.total)}`;
    const incomplete = section.truncated ? ", partial" : "";
    lines.push(`${key} (${section.unit}${total}; ${section.rows.length}/${section.matched}${incomplete}): ` +
      (section.rows.map((r) => `${r.name}${r.ambiguous ? " (ambiguous)" : ""} ${r.value}${r.detail && (query.section || key !== "stats") ? ` [${r.detail}]` : ""}`).join("; ") || "no matching rows"));
  }
  return { display: bounded(lines.join("\n")), data: { ...data, timing: capture.timing, sections: selected } };
}
