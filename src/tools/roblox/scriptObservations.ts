import type { StudioTarget } from "../../bridge/studioBridge.js";
import type {ToolExecutionContext} from "../../agent/types.js";

interface Observation {revision: string; total: number; ranges: number[][]; fragments: Map<number, {ranges: number[][]; end?: number}>}
const observed = new WeakMap<object, Map<string, Observation>>();
const key = (context: ToolExecutionContext, path: string) => `${context.sessionId}:${context.runId}:${path}`;
function merge(ranges: number[][]): number[][] {
  const result: number[][] = [];
  for (const [start, end] of ranges.sort((a, b) => a[0]! - b[0]!)) {
    const last = result[result.length - 1];
    if (last && start! <= last[1]! + 1) last[1] = Math.max(last[1]!, end!); else result.push([start!, end!]);
  }
  return result;
}
/** Coverage is metadata only; full source never accumulates here. */
export function observeScriptRead(bridge: StudioTarget, context: ToolExecutionContext | undefined, path: string, data: {sourceRevision?: unknown; totalLines?: number; startLine?: number; endLine?: number; source?: unknown; partialLine?: boolean; nextChar?: number}, startChar = 1): void {
  if (!context || typeof data.sourceRevision !== "string" || !data.totalLines) return;
  const entries = observed.get(bridge) ?? new Map<string, Observation>(); observed.set(bridge, entries);
  const id = key(context, path);
  const old = entries.get(id);
  const state: Observation = old?.revision === data.sourceRevision ? old : {revision: data.sourceRevision, total: data.totalLines, ranges: [], fragments: new Map()};
  const start = data.startLine ?? 1, end = data.endLine ?? 0;
  if (data.partialLine) {
    const fragment: {ranges: number[][]; end?: number} = state.fragments.get(end) ?? {ranges: []};
    const last = data.nextChar ? data.nextChar - 1 : startChar + Buffer.byteLength(String(data.source ?? "")) - 1;
    fragment.ranges = merge([...fragment.ranges, [startChar, last]]);
    if (!data.nextChar) fragment.end = last;
    state.fragments.set(end, fragment);
    if (fragment.end !== undefined && fragment.ranges[0]?.[0] === 1 && fragment.ranges[0]![1]! >= fragment.end) state.ranges.push([end, end]);
  } else if (end >= start) state.ranges.push([start, end]);
  state.ranges = merge(state.ranges); entries.set(id, state);
  if (entries.size > 200) entries.delete(entries.keys().next().value!);
}
/** The revision this run last read for a script, if any (for auto-filling). */
export function observedRevision(bridge: StudioTarget, context: ToolExecutionContext, path: string): string | undefined {
  return observed.get(bridge)?.get(key(context, path))?.revision;
}
/** What the run itself just saved is known in full: record it as a complete
 * read of the new revision, under every path the script answers to. */
export function observeScriptWrite(bridge: StudioTarget, context: ToolExecutionContext | undefined, paths: Array<string | undefined>, sourceRevision: unknown, source: string): void {
  const totalLines = source.split("\n").length;
  for (const path of new Set(paths.filter((item): item is string => !!item))) {
    observeScriptRead(bridge, context, path, {sourceRevision, totalLines, startLine: 1, endLine: totalLines});
  }
}

/** A full rewrite refused for unread lines is kept here, so one short call
 * can save it instead of the model sending the whole source again. */
interface HeldRewrite {revision: string; source: string}
const held = new WeakMap<object, Map<string, HeldRewrite>>();
const MAX_HELD = 20;
export function holdRewrite(bridge: StudioTarget, context: ToolExecutionContext, path: string, revision: string, source: string): void {
  const entries = held.get(bridge) ?? new Map<string, HeldRewrite>(); held.set(bridge, entries);
  const id = key(context, path);
  entries.delete(id);
  entries.set(id, {revision, source});
  while (entries.size > MAX_HELD) entries.delete(entries.keys().next().value!);
}
export function heldRewrite(bridge: StudioTarget, context: ToolExecutionContext, path: string): HeldRewrite | undefined {
  return held.get(bridge)?.get(key(context, path));
}
export function dropHeldRewrite(bridge: StudioTarget, context: ToolExecutionContext | undefined, paths: Array<string | undefined>): void {
  const entries = context && held.get(bridge);
  if (!entries) return;
  for (const path of paths) if (path) entries.delete(key(context, path));
}
export function hasCompleteScriptRead(bridge: StudioTarget, context: ToolExecutionContext, path: string, revision: string): boolean {
  const state = observed.get(bridge)?.get(key(context, path));
  return state?.revision === revision && state.ranges[0]?.[0] === 1 && state.ranges[0]![1]! >= state.total;
}

const LCS_CELL_LIMIT = 4_000_000;
const lines = (text: string) => {
  const result = text.replace(/\r\n/g, "\n").split("\n");
  if (result.length > 1 && result[result.length - 1] === "") result.pop();
  return result;
};

/**
 * Where a full replacement departs from the old source, in old line numbers.
 * Each hunk is {start, end}; a pure insertion after old line k is
 * {start: k + 1, end: k}. Oversized inputs collapse to one hunk spanning
 * every differing line, which is conservative.
 */
export function changedOldHunks(before: string, after: string): Array<{start: number; end: number}> {
  const a = lines(before), b = lines(after);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const n = a.length - prefix - suffix, m = b.length - prefix - suffix;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || n * m > LCS_CELL_LIMIT) return [{start: prefix + 1, end: prefix + n}];
  // table[i][j] = LCS length of a[prefix+i..] and b[prefix+j..] (middle only).
  const width = m + 1;
  const table = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      table[i * width + j] = a[prefix + i] === b[prefix + j]
        ? table[(i + 1) * width + j + 1]! + 1
        : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const hunks: Array<{start: number; end: number}> = [];
  let open: {start: number; end: number} | null = null;
  let i = 0, j = 0;
  const close = () => { if (open) { hunks.push(open); open = null; } };
  while (i < n || j < m) {
    const line = prefix + i + 1; // next old line, 1-based
    if (i < n && j < m && a[prefix + i] === b[prefix + j]) { close(); i++; j++; continue; }
    open ??= {start: line, end: line - 1};
    if (i < n && (j >= m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) { open.end = line; i++; }
    else j++;
  }
  close();
  return hunks;
}

/**
 * The old line ranges a full replacement would change without the model
 * having seen them in this run. Empty means every edit sits inside lines it
 * read; with no read of this revision, every changed line is unseen.
 */
export function unreadChangedRanges(bridge: StudioTarget, context: ToolExecutionContext, path: string, revision: string, before: string, after: string): number[][] {
  const state = observed.get(bridge)?.get(key(context, path));
  const ranges = state?.revision === revision ? state.ranges : [];
  const total = state?.revision === revision ? state.total : before.split("\n").length;
  const read = (line: number) => line < 1 || line > total || ranges.some(([start, end]) => line >= start! && line <= end!);
  const unread: number[][] = [];
  for (const hunk of changedOldHunks(before, after)) {
    if (hunk.end < hunk.start) {
      // An insertion is safe when the model saw at least one line beside it.
      if (!read(hunk.end) && !read(hunk.start)) unread.push([hunk.end, hunk.start]);
      continue;
    }
    for (let line = hunk.start; line <= hunk.end; line++) {
      if (read(line)) continue;
      const last = unread[unread.length - 1];
      if (last && last[1] === line - 1) last[1] = line; else unread.push([line, line]);
    }
  }
  return merge(unread);
}
