import { diffWordsWithSpace } from "diff";
import type { ChangeCard } from "@/state/turnReducer";
import { computeDiffRows } from "./diffRows";

export interface ScriptDiffRow {
  id: string;
  kind: "add" | "del" | "ctx" | "pending";
  text: string;
  line?: number;
  /** Line numbers in the old and new source, when both sides are known. */
  oldLine?: number;
  newLine?: number;
  /** Word-level spans for a changed line paired with its counterpart. */
  segments?: Array<{ text: string; changed: boolean }>;
  ending?: string;
}

/**
 * Pair each removed line with the added line that replaced it and mark the
 * words that changed, like desktop review tools. Lines that share too little
 * are left whole: highlighting most of a line is noise, not signal.
 */
function markWordChanges(rows: ScriptDiffRow[]): void {
  let index = 0;
  while (index < rows.length) {
    if (rows[index]!.kind !== "del") { index++; continue; }
    const delStart = index;
    while (index < rows.length && rows[index]!.kind === "del") index++;
    const addStart = index;
    while (index < rows.length && rows[index]!.kind === "add") index++;
    const dels = rows.slice(delStart, addStart);
    const adds = rows.slice(addStart, index);
    const pairs = Math.min(dels.length, adds.length);
    for (let pair = 0; pair < pairs; pair++) {
      const before = dels[pair]!;
      const after = adds[pair]!;
      if (before.text.length + after.text.length > 2_000) continue;
      const parts = diffWordsWithSpace(before.text, after.text);
      const same = parts.filter((part) => !part.added && !part.removed).reduce((total, part) => total + part.value.trim().length, 0);
      const longest = Math.max(before.text.trim().length, after.text.trim().length, 1);
      if (same / longest < 0.4) continue;
      before.segments = parts.filter((part) => !part.added).map((part) => ({ text: part.value, changed: !!part.removed }));
      after.segments = parts.filter((part) => !part.removed).map((part) => ({ text: part.value, changed: !!part.added }));
    }
  }
}
export interface ScriptDiff {
  rows: ScriptDiffRow[];
  totals?: { add: number; del: number };
  source?: string;
  notice?: string;
}

/** Providers report usage per response, not per script. Estimate only the
 * streamed source/search/replacement text, excluding loaded source and context. */
export function estimateScriptTokens(card: Pick<ChangeCard, "draftSource" | "patches">): number {
  const chars = card.patches.length
    ? card.patches.reduce((total, patch) => total + patch.old.length + patch.new.length, 0)
    : (card.draftSource?.length ?? 0);
  return Math.ceil(chars / 4);
}

function lines(source: string): string[] {
  if (!source) return [];
  const result = source.split("\n");
  if (source.endsWith("\n")) result.pop();
  return result;
}
function sourceRows(source: string, kind: ScriptDiffRow["kind"], prefix: string, start?: number): ScriptDiffRow[] {
  return lines(source).map((text, index) => ({
    id: `${prefix}:${index}`, kind, text: text.replace(/\r$/, ""),
    line: start === undefined ? undefined : start + index,
  }));
}

function compare(before: string, after: string): ScriptDiff {
  const endingOnly = before !== after && before.replace(/\r\n/g, "\n").replace(/\n$/, "") === after.replace(/\r\n/g, "\n").replace(/\n$/, "");
  const ending = (source: string, line: number) => {
    if (line === source.split("\n").length && !source.endsWith("\n")) return "No final newline";
    return source.split("\n")[line - 1]?.endsWith("\r") ? "CRLF" : "LF";
  };
  const rows: ScriptDiffRow[] = computeDiffRows(before, after).map((row) => {
    const line = row.kind === "del" ? row.oldLine : row.newLine;
    return {
      id: `${row.kind}:${row.oldLine ?? ""}:${row.newLine ?? ""}`,
      kind: row.kind, line, oldLine: row.kind === "add" ? undefined : row.oldLine, newLine: row.kind === "del" ? undefined : row.newLine,
      text: row.text.replace(/\r$/, ""),
      ...(endingOnly && row.kind !== "ctx" ? { ending: ending(row.kind === "del" ? before : after, line ?? 1) } : {}),
    };
  });
  if (!endingOnly) markWordChanges(rows);
  const totals = { add: rows.filter((row) => row.kind === "add").length, del: rows.filter((row) => row.kind === "del").length };
  return { rows: totals.add || totals.del ? rows : [], totals, source: after,
    notice: totals.add || totals.del ? undefined : "No source changes." };
}

/** Match Studio's patch order. Never compare a truncated full write with the
 * whole script: its unwritten tail is not a deletion. */
function patchSource(card: ChangeCard): string | undefined {
  if (!card.draftComplete || card.beforeSource === undefined) return undefined;
  let source = card.beforeSource;
  for (const patch of card.patches) {
    if (!patch.old || patch.oldComplete === false || patch.newStarted === false || patch.newComplete === false) return undefined;
    const at = source.indexOf(patch.old);
    if (at < 0) return undefined;
    source = source.slice(0, at) + patch.new + source.slice(at + patch.old.length);
  }
  return source;
}

function streamingPatches(card: ChangeCard): ScriptDiff {
  let baseline = card.beforeSource;
  const rows: ScriptDiffRow[] = [];
  for (const [index, patch] of card.patches.entries()) {
    if (patch.oldComplete === false || !patch.old) break;
    const id = patch.id ?? String(index);
    const at = baseline?.indexOf(patch.old) ?? -1;
    let old = patch.old;
    let replacement = patch.new;
    let start: number | undefined;
    if (baseline !== undefined && at >= 0) {
      // Show full removed lines even when the search is only a substring.
      // The arriving replacement has its known prefix, without a guessed tail.
      const from = at === 0 ? 0 : baseline.lastIndexOf("\n", at - 1) + 1;
      const end = at + patch.old.length;
      const to = patch.old.endsWith("\n") ? end : baseline.indexOf("\n", end);
      old = baseline.slice(from, to < 0 ? undefined : to);
      replacement = baseline.slice(from, at) + patch.new;
      if (patch.newComplete !== false && patch.newStarted !== false) replacement += baseline.slice(end, to < 0 ? undefined : to);
      start = baseline.slice(0, from).split("\n").length;
    }
    rows.push(...sourceRows(old, "del", `old:${id}`, start));
    if (patch.newStarted !== false) rows.push(...sourceRows(replacement, "add", `new:${id}`, start));
    if (baseline !== undefined && at >= 0 && patch.newComplete !== false && patch.newStarted !== false) {
      baseline = baseline.slice(0, at) + patch.new + baseline.slice(at + patch.old.length);
    } else baseline = undefined; // Later line positions depend on this edit finishing.
  }
  return { rows };
}

export function buildScriptDiff(card: ChangeCard): ScriptDiff {
  if (card.status === "failed" && card.indeterminate) return { rows: [], source: card.afterSource, notice: "Studio could not confirm this edit." };
  if (card.status === "done") {
    if (card.contentMode !== "confirmed-diff" || card.afterSource === undefined) return { rows: [], notice: "Source diff unavailable." };
    if (!card.isNew && card.beforeSource === undefined) return { rows: [], source: card.afterSource, notice: "Original source unavailable." };
    const diff = compare(card.isNew ? "" : card.beforeSource!, card.afterSource);
    return card.isNew && !card.afterSource ? { ...diff, notice: "Created empty script." } : diff;
  }
  if (card.patches.length) {
    const after = patchSource(card);
    if (after !== undefined) {
      const diff = compare(card.beforeSource!, after);
      return { ...diff, totals: card.status === "failed" ? undefined : diff.totals };
    }
    return streamingPatches(card);
  }
  if (card.draftSource !== undefined) {
    if (card.draftComplete && (card.isNew || card.beforeSource !== undefined)) {
      const diff = compare(card.isNew ? "" : card.beforeSource!, card.draftSource);
      return { ...diff, totals: card.status === "failed" ? undefined : diff.totals };
    }
    return { rows: sourceRows(card.draftSource, card.isNew ? "add" : "pending", "source", card.isNew ? 1 : undefined) };
  }
  return { rows: [] };
}

export interface DiffSection { id: string; rows: ScriptDiffRow[]; omitted: number; start: number; }

/** Fold only unchanged context. Every changed row remains in the viewport,
 * regardless of card height or distance between edits. */
export function diffSections(rows: ScriptDiffRow[], context = 2): DiffSection[] {
  const ranges: { start: number; end: number }[] = [];
  rows.forEach((row, index) => {
    if (row.kind === "ctx") return;
    const start = Math.max(0, index - context);
    const end = Math.min(rows.length, index + context + 1);
    const previous = ranges.at(-1);
    if (previous && start <= previous.end) previous.end = Math.max(previous.end, end);
    else ranges.push({ start, end });
  });
  return ranges.map(({ start, end }, index) => ({
    id: rows[start]!.id, start, rows: rows.slice(start, end), omitted: start - (ranges[index - 1]?.end ?? 0),
  }));
}
