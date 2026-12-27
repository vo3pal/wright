/**
 * Forgiving, still-unambiguous script patching.
 *
 * Each patch's `old` text is located by the first rule that finds exactly one
 * match: exact text, then ignoring trailing whitespace on each line, then
 * ignoring indentation. A rule that finds several matches is never used, so a
 * looser rule can never edit a different span from the one the model meant.
 * Line endings are normalized first and restored afterwards.
 */

export type MatchRule = "exact" | "trailing_whitespace" | "indentation";

export interface PlannedPatch {
  ok: true;
  source: string;
  /** Rule used per patch, in order. */
  rules: MatchRule[];
}

export interface FailedPatch {
  ok: false;
  failedIndex: number;
  source: string;
  reason: "not_found" | "ambiguous" | "empty";
}

const usesCrlf = (text: string) => {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length;
  return crlf > 0 && crlf * 2 >= lf;
};

export const normalizeNewlines = (text: string) => text.replace(/\r\n/g, "\n");

/** Equal after normalizing line endings and a final trailing newline. */
export function sameSource(a: string, b: string): boolean {
  const clean = (text: string) => normalizeNewlines(text).replace(/\n+$/, "");
  return clean(a) === clean(b);
}

function indentOf(line: string): string {
  return /^[\t ]*/.exec(line)![0];
}

/** Find a unique run of whole lines matching `old` under a line comparison. */
function findLines(lines: string[], oldLines: string[], same: (a: string, b: string) => boolean): number[] {
  const hits: number[] = [];
  for (let start = 0; start + oldLines.length <= lines.length; start++) {
    let match = true;
    for (let offset = 0; offset < oldLines.length; offset++) {
      if (!same(lines[start + offset]!, oldLines[offset]!)) { match = false; break; }
    }
    if (match) {
      hits.push(start);
      if (hits.length > 1) break;
    }
  }
  return hits;
}

/** Re-indent replacement lines from the model's indentation to the file's. */
function reindent(newText: string, fromIndent: string, toIndent: string): string {
  if (fromIndent === toIndent) return newText;
  return newText.split("\n").map((line) => {
    if (line.trim() === "") return line;
    return line.startsWith(fromIndent) ? toIndent + line.slice(fromIndent.length) : toIndent + line.trimStart();
  }).join("\n");
}

function applyOne(source: string, oldRaw: string, newRaw: string): { source: string; rule: MatchRule } | { reason: FailedPatch["reason"] } {
  const old = normalizeNewlines(oldRaw);
  const replacement = normalizeNewlines(newRaw);
  if (old.length === 0) return { reason: "empty" };

  const first = source.indexOf(old);
  if (first >= 0) {
    if (source.indexOf(old, first + 1) >= 0) return { reason: "ambiguous" };
    return { source: source.slice(0, first) + replacement + source.slice(first + old.length), rule: "exact" };
  }

  // Looser rules compare whole lines. Leading/trailing blank lines in `old`
  // carry no meaning and are dropped.
  const oldLines = old.replace(/^\n+|\n+$/g, "").split("\n");
  if (oldLines.every((line) => line.trim() === "")) return { reason: "not_found" };
  const lines = source.split("\n");
  const rules: Array<[MatchRule, (a: string, b: string) => boolean]> = [
    ["trailing_whitespace", (a, b) => a.trimEnd() === b.trimEnd()],
    ["indentation", (a, b) => a.trim() === b.trim()],
  ];
  for (const [rule, same] of rules) {
    const hits = findLines(lines, oldLines, same);
    if (hits.length > 1) return { reason: "ambiguous" };
    if (hits.length === 1) {
      const start = hits[0]!;
      let text = replacement.replace(/^\n+|\n+$/g, "");
      if (rule === "indentation") {
        const firstOld = oldLines.find((line) => line.trim() !== "") ?? "";
        const firstFile = lines.slice(start, start + oldLines.length).find((line) => line.trim() !== "") ?? "";
        text = reindent(text, indentOf(firstOld), indentOf(firstFile));
      }
      const next = [...lines.slice(0, start), ...(text === "" ? [] : text.split("\n")), ...lines.slice(start + oldLines.length)];
      return { source: next.join("\n"), rule };
    }
  }
  return { reason: "not_found" };
}

export function planPatches(source: string, patches: Array<{ old: string; new: string }>): PlannedPatch | FailedPatch {
  const crlf = usesCrlf(source);
  let working = normalizeNewlines(source);
  const rules: MatchRule[] = [];
  for (const [index, patch] of patches.entries()) {
    const result = applyOne(working, patch.old, patch.new);
    if ("reason" in result) return { ok: false, failedIndex: index, source: working, reason: result.reason };
    working = result.source;
    rules.push(result.rule);
  }
  return { ok: true, source: crlf ? working.replace(/\n/g, "\r\n") : working, rules };
}

/** Replace lines startLine..endLine (1-based, inclusive) with `text`.
 * endLine = startLine - 1 inserts before startLine. */
export function replaceLines(source: string, startLine: number, endLine: number, text: string):
  { ok: true; source: string } | { ok: false; error: string } {
  const crlf = usesCrlf(source);
  const lines = normalizeNewlines(source).split("\n");
  if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || startLine > lines.length + 1 ||
      endLine < startLine - 1 || endLine > lines.length) {
    return { ok: false, error: `Line range ${startLine}-${endLine} is outside the script (1-${lines.length}). Use endLine = startLine - 1 to insert.` };
  }
  const replacement = normalizeNewlines(text).replace(/\n$/, "");
  const next = [...lines.slice(0, startLine - 1), ...(replacement === "" ? [] : replacement.split("\n")), ...lines.slice(endLine)];
  const joined = next.join("\n");
  return { ok: true, source: crlf ? joined.replace(/\n/g, "\r\n") : joined };
}

export function describeRules(rules: MatchRule[]): string {
  const loose = rules.map((rule, index) => ({ rule, index })).filter((entry) => entry.rule !== "exact");
  if (loose.length === 0) return "";
  const label = { trailing_whitespace: "ignoring trailing whitespace", indentation: "ignoring indentation (re-indented to match the file)" };
  return ` Matched ${loose.map((entry) => `patch ${entry.index + 1} ${label[entry.rule as Exclude<MatchRule, "exact">]}`).join("; ")}.`;
}
