import type { ProfileRow, ProfileSection } from "../../bridge/protocol.js";
import type { EditTrail } from "../../bridge/studioGate.js";
import { bounded, matches, rounded, sectionsOf, signed, type Capture, type ProfileQuery } from "./performanceAnalysis.js";

function delta(name: string, values: number[]) {
  const before = values[0]!, after = values.at(-1)!;
  return {
    name, before: rounded(before), after: rounded(after), delta: rounded(after - before),
    percent: before > 0 ? rounded((after - before) / before * 100) : undefined,
    values: values.map(rounded),
  };
}

type Delta = ReturnType<typeof delta>;
const describe = (row: Delta) => `${row.name} ${row.values.join(" -> ")} (${signed(row.delta)}${row.percent === undefined ? "" : `, ${signed(row.percent)}%`})`;

function checkCompatibility(captures: Capture[]): void {
  const first = captures[0]!;
  for (const [i, c] of captures.entries()) {
    if (i && c.sequence <= captures[i - 1]!.sequence) throw new Error("Use distinct captures in chronological order, baseline first.");
    if (first.project !== c.project || first.agent !== c.agent || first.report.target !== c.report.target ||
        first.report.kind !== c.report.kind || first.filter !== c.filter || first.component !== c.component) {
      throw new Error("Compare the same project, agent session, target, view, section and Studio row filter.");
    }
    if (first.report.inventory && (first.dataModel !== c.dataModel || first.report.inventory.root !== c.report.inventory?.root)) {
      throw new Error("Inventory comparisons need the same live edit DataModel and root instance. Paths alone are ambiguous.");
    }
  }
}

function inventoryDiff(before: Capture, after: Capture, query: ProfileQuery) {
  const a = before.report.inventory!, b = after.report.inventory!;
  const left = new Map(a.items.map((item) => [item.id, item]));
  const right = new Map(b.items.map((item) => [item.id, item]));
  const partial = !!(a.truncated || b.truncated);
  const changes: string[] = [];
  const counts = { added: 0, removed: 0, moved: 0, renamed: 0, modified: 0 };
  for (const item of b.items) {
    const old = left.get(item.id);
    if (!old) {
      if (!partial) { counts.added++; changes.push(`Added to scope: ${item.class} ${item.path}`); }
      continue;
    }
    const labels: string[] = [];
    if (old.parent !== item.parent) { counts.moved++; labels.push("moved"); }
    if (old.name !== item.name) { counts.renamed++; labels.push("renamed"); }
    const fields = Object.keys(item.fields).filter((key) => Object.hasOwn(old.fields, key) && old.fields[key] !== item.fields[key]);
    if (fields.length) { counts.modified++; labels.push(`changed ${fields.sort().join(", ")}`); }
    if (labels.length) changes.push(`${item.class} ${old.path}${old.path === item.path ? "" : ` -> ${item.path}`}: ${labels.join("; ")}`);
  }
  if (!partial) for (const [id, item] of left) {
    if (!right.has(id)) { counts.removed++; changes.push(`Removed from scope: ${item.class} ${item.path}`); }
  }
  const rows = changes.filter((line) => matches(line, query.match)).slice(0, query.limit ?? 16);
  return { partial, counts: partial ? { ...counts, added: null, removed: null } : counts, rows, total: changes.length };
}

/** A position in a top list is never an identity. Masked names, repeated
 * functions and truncated paths can also collide; omit ambiguous joins. */
function indexed(section: ProfileSection, key: string) {
  const map = new Map<string, ProfileRow | null>();
  for (const row of section.rows) {
    const name = key === "scriptStacks" && row.detail ? row.detail : row.name;
    map.set(name, map.has(name) || row.ambiguous || name.includes("...") ? null : row);
  }
  return map;
}

function sectionDiff(key: string, sections: ProfileSection[], query: ProfileQuery, trends: string[]) {
  const first = sections[0]!;
  const all = sections.map((section) => indexed(section, key));
  const names = new Set(all.flatMap((rows) => [...rows.keys()]));
  const deltas: Delta[] = [];
  const appeared: string[] = [], disappeared: string[] = [];
  let ambiguous = 0;
  for (const name of names) {
    if (!matches(name, query.match)) continue;
    const rows = all.map((map) => map.get(name));
    if (rows.some((row) => row === null)) { ambiguous++; continue; }
    if (!rows[0] && rows.at(-1)) appeared.push(name);
    if (rows[0] && !rows.at(-1)) disappeared.push(name);
    // An absent row need not be zero, even for a completely scanned view.
    if (!rows.every((row): row is ProfileRow => !!row)) continue;
    const values = rows.map((r) => r.value);
    const change = delta(name, values);
    if (values.some((v) => v !== values[0]) || query.section || query.match) deltas.push(change);
    const growing = values.length >= 3 && values.every((value, i) => i === 0 || value > values[i - 1]!);
    if (!growing || /\b(?:unknown|unattributed)\b/i.test(name)) continue;
    if (key === "retained" || key === "unparented") {
      trends.push(`Retention candidate: ${describe(change)} ${first.unit} (${key}).`);
    } else if (key === "scripts" || key === "categories") {
      trends.push(`Repeated ${key} growth: ${describe(change)} ${first.unit}.`);
    }
  }
  deltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const totals = sections.map((s) => s.total);
  const limit = query.limit ?? (query.section ? 12 : key === "timing" ? 7 : 4);
  return {
    unit: first.unit, rows: deltas.slice(0, limit), changes: deltas.length,
    total: totals.every((v): v is number => v !== undefined) ? delta("total", totals) : undefined,
    appeared: appeared.slice(0, limit), disappeared: disappeared.slice(0, limit), ambiguous,
    partial: sections.some((s) => !!s.truncated),
  };
}

export function compareCaptures(captures: Capture[], query: ProfileQuery, trail: EditTrail) {
  if (captures.length < 2 || captures.length > 8) throw new Error("Use 2 to 8 captures.");
  checkCompatibility(captures);
  const before = captures[0]!, after = captures.at(-1)!;
  const { kind, target } = before.report;
  const ids = captures.map((c) => c.id);
  const lines = [`${target} ${kind} | ${captures.map((c) => c.id + (c.label ? ` "${c.label}"` : "")).join(" -> ")}`];
  const notes: string[] = [];
  if (before.filter || query.match) notes.push("Section totals cover the whole view, not just matching rows.");
  const edits = trail.between(before.project, before.editCursor, after.editCursor);
  const operations = edits.operations.slice(0, 12);
  const shared = { captures: ids, target, kind, notes, operations, partialEdits: edits.partial || edits.operations.length > operations.length };
  if (operations.length || edits.partial) {
    lines.push(`Intervening Wright operations${shared.partialEdits ? " (partial)" : ""}, not proof of cause: ${operations.join("; ").slice(0, 900)}`);
  }
  if (kind === "inventory") {
    if (captures.length !== 2) throw new Error("Compare two inventory captures at a time.");
    if (query.section && query.section !== "inventory") throw new Error("Use section inventory for edit changes.");
    const inventory = inventoryDiff(before, after, query);
    if (inventory.partial) notes.push("Inventory capped. Additions/removals are unknown; compare a smaller root.");
    for (const c of captures) for (const note of c.report.notes) notes.push(`${c.id}: ${note}`);
    lines.push(`Same object IDs, selected fields only. Scope changes need not be creations or deletions.`,
      JSON.stringify(inventory.counts), ...notes, ...inventory.rows);
    return { display: bounded(lines.join("\n")), data: { ...shared, inventory } };
  }

  const sameTest = !!before.playtest && captures.every((c) => c.playtest === before.playtest && c.dataModel === before.dataModel);
  if (!sameTest && target !== "edit") notes.push("Different playtests or DataModels: compare matched scenarios, not a single session's memory trend.");
  if (captures.some((c) => c.report.notes.some((note) => /unavailable|omitted|overlapped/i.test(note)))) {
    notes.push("Some data was unavailable or overlapped edits; check each capture's notes.");
  }
  if (captures.some((c) => c.report.microWindow)) notes.push("MicroProfiler scopes are from a selected Studio-wide frame per capture, not the whole replay.");
  if (captures.some((c) => c.report.scriptWindow)) {
    notes.push("Script CPU is ms per second, not per call. Check call rate and Studio frame caps before attributing a change.");
  }
  if (captures.some((c) => c.report.budgetMs !== before.report.budgetMs || c.report.scripts !== before.report.scripts ||
      c.report.microprofiler !== before.report.microprofiler)) notes.push("Frame budget or profiler settings differ. Repeat with the same settings.");
  for (const metric of ["Players", "ViewportWidth", "ViewportHeight"]) {
    const values = captures.map((c) => c.report.readings?.at(-1)?.stats[metric]);
    if (new Set(values).size > 1) notes.push(`${metric} differs. This is not a controlled comparison.`);
  }
  const timing = captures.flatMap((c) => c.timing ? [c.timing] : []);
  if (timing.length) {
    lines.push(`Intervals: ${timing.map((t) => `n=${t.n} in ${t.elapsedMs} ms, ${t.meanHz ?? "n/a"} Hz, ${t.overDouble} >2x budget`).join(" -> ")}`);
    if (timing.some((t) => t.n < 30)) notes.push("Short or empty run; repeat before interpreting percentiles.");
    if (timing.every((t) => !!t.ms.interval)) {
      const p95 = delta("p95 interval (ms)", timing.map((t) => t.ms.interval!.p95));
      lines.push(`${describe(p95)}: ${p95.delta > 0 ? "slower" : p95.delta < 0 ? "faster" : "unchanged"} in this sample. A single pair can be noise.`);
    }
  }
  const groups: Record<string, ReturnType<typeof sectionDiff>> = {};
  const trends: string[] = [];
  const keys = new Set(captures.flatMap((c) => sectionsOf(c.report)));
  if (query.section && !keys.has(query.section)) throw new Error(`Select a comparable section: ${[...keys].join(", ")}.`);
  for (const key of keys) {
    if (query.section && key !== query.section) continue;
    if (key === "microFrames") {
      notes.push("MicroProfiler frame IDs are local, not join keys. Compare timing percentiles or matched scope labels.");
      continue;
    }
    const sections = captures.map((c) => c.report.sections[key]);
    if (!sections.every((s): s is ProfileSection => !!s && s.unit === sections[0]?.unit)) {
      notes.push(`${key} not reported consistently; omitted.`);
      continue;
    }
    groups[key] = sectionDiff(key, sections, query, trends);
  }
  if (trends.length && !sameTest) trends.length = 0;
  if (kind === "memory" || kind === "heap") {
    notes.push("Growth is not proof of a leak. Compare at least three matched post-cleanup checkpoints and a no-action control; exclude pools and caches.");
  }
  if (Object.values(groups).some((g) => g.partial || g.ambiguous)) notes.push("Partial or ambiguous rows: only unique matches compared. Missing is not zero.");
  if (captures.some((c) => c.report.readings)) notes.push("Stats and memory tags are last readings; process totals may include both sides and plugins.");
  lines.push(...trends.slice(0, 6), ...notes);
  for (const [key, group] of Object.entries(groups)) {
    const parts = group.rows.map(describe);
    if (group.total) parts.unshift(describe(group.total));
    if (group.changes > group.rows.length) parts.push(`showing ${group.rows.length}/${group.changes} matched deltas`);
    if (group.appeared.length) parts.push(`newly listed: ${group.appeared.join(", ")}`);
    if (group.disappeared.length) parts.push(`no longer listed: ${group.disappeared.join(", ")}`);
    if (parts.length || group.ambiguous || query.section) {
      lines.push(`${key} (${group.unit}${group.partial ? ", partial" : ""}${group.ambiguous ? `, ${group.ambiguous} ambiguous` : ""}): ${parts.join("; ") || "no unique matches"}`);
    }
  }
  if (!Object.values(groups).some((g) => g.rows.length || g.total)) lines.push("No measured deltas for matched rows. Check coverage with inspect_performance.");
  return { display: bounded(lines.join("\n")), data: { ...shared, trends: trends.slice(0, 12), sections: groups } };
}
