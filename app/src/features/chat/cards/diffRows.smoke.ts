import assert from "node:assert/strict";
import { computeDiffRows } from "./diffRows";

const draft = computeDiffRows("", "local x = 1\n\n  -- keep this comment\n  ");
assert.deepEqual(draft.map(({ kind, text, newLine }) => ({ kind, text, newLine })), [
  { kind: "add", text: "local x = 1", newLine: 1 },
  { kind: "add", text: "", newLine: 2 },
  { kind: "add", text: "  -- keep this comment", newLine: 3 },
  { kind: "add", text: "  ", newLine: 4 },
]);

const changed = computeDiffRows("-- heading\n\nvalue = 1\n-- end\n", "-- heading\n\nvalue = 2\n-- end\n");
assert.deepEqual(changed.map(({ kind, text, oldLine, newLine }) => ({ kind, text, oldLine, newLine })), [
  { kind: "ctx", text: "-- heading", oldLine: 1, newLine: 1 },
  { kind: "ctx", text: "", oldLine: 2, newLine: 2 },
  { kind: "del", text: "value = 1", oldLine: 3, newLine: undefined },
  { kind: "add", text: "value = 2", oldLine: undefined, newLine: 3 },
  { kind: "ctx", text: "-- end", oldLine: 4, newLine: 4 },
]);

assert.equal(computeDiffRows("", "one\n").length, 1, "final newline must not create a phantom line");
assert.equal(computeDiffRows("", Array.from({ length: 80 }, (_, index) => `line ${index}`).join("\n")).length, 80, "long source must not be truncated");
const oldSource = "one\nold two\nkeep tail\n";
const partialRows = computeDiffRows(oldSource, "one\nnew two\n", true);
assert.deepEqual(partialRows.map(({ kind, text }) => [kind, text]), [
  ["ctx", "one"],
  ["del", "old two"],
  ["pending", "keep tail"],
  ["add", "new two"],
], "replacement appears immediately while the old tail stays neutral");
const anchoredRows = computeDiffRows(oldSource, "one\nnew two\nkeep tail\n", true);
assert.deepEqual(anchoredRows.map(({ kind, text }) => [kind, text]), [
  ["ctx", "one"],
  ["del", "old two"],
  ["add", "new two"],
  ["ctx", "keep tail"],
], "a newly streamed context line keeps the deletion in place");
console.log("  ok   - full source diffs preserve comments, blank lines, spaces, line numbers, and long scripts");
console.log("  ok   - streamed diffs show replaced lines early without marking the unwritten tail deleted");
