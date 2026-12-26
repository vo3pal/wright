// Which changes Wright can revert, and the chat-wide changes list.
import assert from "node:assert/strict";
import type { ChangeCard, Turn } from "@/state/turnReducer";
import { revertChangeFor } from "./revert";
import { collectChatChanges } from "./ChangesPanel";

const card = (overrides: Partial<ChangeCard>): ChangeCard => ({
  key: overrides.path ?? "k", activityId: overrides.path ?? "a", artifactId: "x", path: "Workspace.Part", className: "Part",
  isScript: false, isNew: false, skipped: false, deleted: false, status: "done", properties: [], attributes: [],
  contentMode: "confirmed-diff", patches: [], patchNotes: [], warnings: [], toolCallIds: [], indeterminate: false,
  ...overrides,
});
const turn = (runId: string, cards: ChangeCard[]): Turn => ({
  runId, cards: Object.fromEntries(cards.map((entry, index) => [`${runId}:${index}`, { ...entry, key: `${runId}:${index}` }])),
  bulkCards: {},
} as unknown as Turn);

// What can be reverted.
assert.deepEqual(revertChangeFor(card({ isScript: true, path: "S.Main", beforeSource: "a", afterSource: "b" })),
  { kind: "script", path: "S.Main", previousSource: "a", afterSource: "b" });
assert.equal(revertChangeFor(card({ isScript: true, path: "S.Main", afterSource: "b" }))?.kind, undefined);
assert.equal(revertChangeFor(card({ isScript: true, isNew: true, path: "S.New", afterSource: "x" }))?.kind, "created_script");
assert.equal(revertChangeFor(card({ isNew: true, path: "Workspace.Spawn" }))?.kind, "created_instance");
assert.equal(revertChangeFor(card({ properties: [{ name: "Color", value: "red" }] })), null, "property edits point to Studio undo");
assert.equal(revertChangeFor(card({ isNew: true, indeterminate: true })), null, "unconfirmed changes are never auto-reverted");

// Chat-wide list: one entry per path with the net source diff across turns.
const { changes } = collectChatChanges([
  turn("r1", [card({ isScript: true, className: "Script", path: "S.Main", beforeSource: "orig", afterSource: "one" })]),
  turn("r2", [card({ isScript: true, className: "Script", path: "S.Main", beforeSource: "one", afterSource: "two" }), card({ deleted: true, path: "Workspace.Old" })]),
]);
const main = changes.find((entry) => entry.path === "S.Main")!;
assert.equal(main.kind, "edited");
assert.equal(main.scriptCard?.beforeSource, "orig");
assert.equal(main.scriptCard?.afterSource, "two");
assert.equal(changes.find((entry) => entry.path === "Workspace.Old")?.kind, "deleted");
console.log("Revert kinds and chat-wide net diffs passed.");
