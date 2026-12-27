import assert from "node:assert/strict";
import type { ChangeCard } from "@/state/turnReducer";
import { buildScriptDiff, diffSections } from "./scriptDiff";

function card(overrides: Partial<ChangeCard>): ChangeCard {
  return { key: "call", activityId: "call", artifactId: "ServerScriptService.Main", path: "ServerScriptService.Main",
    className: "Script", isScript: true, isNew: false, skipped: false, deleted: false,
    status: "drafting", contentMode: "draft-hunks", properties: [], attributes: [], patches: [],
    patchNotes: [], warnings: [], toolCallIds: ["call"], indeterminate: false, ...overrides };
}
function confirmed(before: string, after: string) {
  return buildScriptDiff(card({ status: "done", contentMode: "confirmed-diff", beforeSource: before, afterSource: after }));
}

const replaced = confirmed("local count = 14\nprint(count)\n", "local count = 8\nprint(count)\n");
assert.deepEqual(replaced.totals, { add: 1, del: 1 });
assert.equal(replaced.source, "local count = 8\nprint(count)\n", "Copy code includes the complete new script and unchanged context");
assert.deepEqual(replaced.rows.map((row) => [row.kind, row.line]), [["del", 1], ["add", 1], ["ctx", 2]]);
const removed = confirmed("old\nkeep\n", "keep\n");
assert.deepEqual(removed.totals, { add: 0, del: 1 });
assert.equal(removed.rows[0]?.text, "old");

const partial = buildScriptDiff(card({ beforeSource: "local count = 14\nkeep\n",
  patches: [{ old: "14", new: "2", oldComplete: true, newStarted: true, newComplete: false }] }));
assert.deepEqual(partial.rows.map((row) => [row.kind, row.text, row.line]), [["del", "local count = 14", 1], ["add", "local count = 2", 1]], "streaming substring edits show full removed lines");
assert.equal(partial.totals, undefined);
assert.equal(partial.source, undefined);
const leadingBlank = buildScriptDiff(card({ beforeSource: "\nold\nkeep\n", patches: [{ old: "\nold", new: "new", newComplete: false }] }));
assert.deepEqual(leadingBlank.rows.filter((row) => row.kind === "del").map((row) => row.text), ["", "old"], "an edit starting on a blank first line retains that removed line");
const unlocated = buildScriptDiff(card({ beforeSource: "first\nsecond\n", patches: [
  { old: "first", new: "one\nmore", newComplete: false }, { old: "second", new: "two", newComplete: true },
] }));
assert.equal(unlocated.rows.at(-1)?.line, undefined, "later locations cannot assume the previous incomplete edit's line count");
const ready = buildScriptDiff(card({ beforeSource: "old\nkeep\n", draftComplete: true,
  patches: [{ old: "old\n", new: "", newComplete: true }] }));
assert.deepEqual(ready.totals, { add: 0, del: 1 });
const fullWrite = buildScriptDiff(card({ beforeSource: "a\nb\nc\n", draftSource: "a\nb", draftComplete: false }));
assert.ok(fullWrite.rows.every((row) => row.kind === "pending"), "an unwritten source tail never becomes deleted code");

const before = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`).join("\n");
const far = confirmed(before, before.replace("line 4\n", "updated 4\n").replace("line 392\n", "updated 392\n"));
const sections = diffSections(far.rows);
assert.equal(sections.length, 2);
assert.deepEqual(sections.flatMap((section) => section.rows).filter((row) => row.kind !== "ctx"), far.rows.filter((row) => row.kind !== "ctx"), "context folding retains every changed row");
assert.deepEqual(sections[1]!.rows.filter((row) => row.kind !== "ctx").map((row) => row.line), [392, 392]);
const long = confirmed(Array.from({ length: 30 }, (_, index) => `old ${index}`).join("\n"), Array.from({ length: 30 }, (_, index) => `new ${index}`).join("\n"));
assert.equal(diffSections(long.rows).flatMap((section) => section.rows).length, 60, "a bounded viewport must not discard the middle of a replacement");

const unknown = buildScriptDiff(card({ status: "done", contentMode: "confirmed-diff", afterSource: "new" }));
assert.equal(unknown.totals, undefined);
assert.equal(unknown.rows.length, 0, "missing original source never claims an all-additions diff");
const uncertain = buildScriptDiff(card({ status: "failed", indeterminate: true, beforeSource: "old", afterSource: "new" }));
assert.equal(uncertain.totals, undefined);
assert.equal(uncertain.rows.length, 0);
const created = buildScriptDiff(card({ isNew: true, status: "done", contentMode: "confirmed-diff", afterSource: "print('hi')\n" }));
assert.deepEqual(created.totals, { add: 1, del: 0 });
assert.equal(created.rows[0]?.line, 1);
assert.equal(confirmed("same\n", "same\n").rows.length, 0);
assert.deepEqual(confirmed("one\n", "one").rows.map((row) => row.ending), ["LF", "No final newline"]);
console.log("  ok   - script diffs retain removals, streaming evidence, contextual numbering, and every changed region");
