import assert from "node:assert/strict";
import type { MessageAttachment, MessageReference, RewindItem, RewindPreview } from "@/protocol/messages";
import type { Turn } from "@/state/turnReducer";
import { LOCAL_COMMANDS, type SlashCommandInfo } from "@/features/composer/slashModel";
import { editDraftOf, editRequest, itemText, rewindChoice, rewindSections, uncheckedNote } from "./rewind";

const reference = (name: string, start: number, end: number): MessageReference => ({
  kind: "studio", id: name, projectId: "place:1", dataModelId: "dm", path: `Workspace.${name}`, name,
  className: "Part", parentPath: "Workspace", start, end,
});
const attachment: MessageAttachment = { id: "att1", name: "note.txt", kind: "text", mediaType: "text/plain", bytes: 12 };
const baseTurn = (overrides: Partial<Turn> = {}): Turn => ({
  runId: "run-1", userText: "", references: [], attachments: [], status: "completed", startedAt: 1,
  items: [], toolCalls: {}, cards: {}, bulkCards: {}, todoCards: {}, playtests: {}, approvals: {}, stats: { instances: 0, additions: 0, deletions: 0 },
  ...overrides,
} as Turn);
const commands: SlashCommandInfo[] = [
  ...LOCAL_COMMANDS,
  { name: "playtest", argumentHint: "[what to check]", description: "Playtest", source: "prompt" },
];

// editDraftOf prefixes the command and shifts every mention by that prefix.
const originalText = "move @Part and @Spawn";
const firstStart = originalText.indexOf("@Part");
const secondStart = originalText.indexOf("@Spawn");
const sourceTurn = baseTurn({
  command: "playtest",
  userText: originalText,
  references: [reference("Part", firstStart, firstStart + 5), reference("Spawn", secondStart, secondStart + 6)],
  attachments: [attachment],
});
const draft = editDraftOf(sourceTurn);
assert.equal(draft.text, "/playtest move @Part and @Spawn");
assert.equal(draft.references[0]?.start, firstStart + "/playtest ".length);
assert.equal(draft.references[1]?.end, secondStart + 6 + "/playtest ".length);

// A prompt command survives as a command; its references shift back into the argument and files/cloud stay on the request.
const cloudy = { ...sourceTurn, cloud: { projectId: "place:9", universeId: 9, link: "link" } };
const edited = editRequest(cloudy, "thread-1", draft, [attachment], commands);
assert(!("error" in edited));
if (!("error" in edited)) {
  assert.equal(edited.type, "run");
  if (edited.type === "run") {
    assert.equal(edited.command, "playtest");
    assert.equal(edited.text, originalText);
    assert.deepEqual(edited.references?.map((item) => [item.start, item.end]), [[firstStart, firstStart + 5], [secondStart, secondStart + 6]]);
    assert.deepEqual(edited.attachments, [attachment]);
    assert.deepEqual(edited.cloud, cloudy.cloud);
    assert.equal(edited.access, "read_only");
  }
}

// App-only commands cannot be sent by editing an old message.
const local = editRequest(sourceTurn, "thread-1", { text: "/status", references: [] }, [], commands);
assert("error" in local && local.error === "That command only runs from the message box.");

// /goal is the one session command an edit may resend: it becomes a goal set.
const goal = editRequest(sourceTurn, "thread-1", { text: "/goal finish the shop", references: [] }, [], commands);
assert(!("error" in goal) && goal.type === "goal" && goal.action === "set" && goal.objective === "finish the shop");
assert("error" in editRequest(sourceTurn, "thread-1", { text: "", references: [] }, [], commands));

const item = (overrides: Partial<RewindItem>): RewindItem => ({ id: Math.random().toString(), state: "undo", action: "created", ...overrides });
const preview = (items: RewindItem[], studio: RewindPreview["studio"] = "ready"): RewindPreview => ({
  threadId: "thread", runId: "run", scope: "onward", runIds: ["run"], studio, items, token: "token",
  ...(studio !== "ready" ? { studioNote: "Studio is not ready." } : {}),
});

// Sections keep order and count done items rather than rows.
const rows = [
  item({ id: "undo", state: "undo" }),
  item({ id: "done1", state: "done" }),
  item({ id: "done2", state: "done", count: 2 }),
  item({ id: "changed", state: "changed", action: "changed", reason: "Color was changed since" }),
  item({ id: "unknown", state: "unknown", action: "moved", reason: "Not checked" }),
];
const sections = rewindSections(preview(rows));
assert.deepEqual(sections.undo.map((entry) => entry.id), ["undo"]);
assert.equal(sections.done, 3);
assert.deepEqual(sections.unchecked.map((entry) => entry.id), ["unknown"]);
assert.deepEqual(sections.stays.map((entry) => entry.id), ["changed"]);

// Every action's exact wording.
assert.deepEqual(itemText(item({ action: "created", path: "Workspace.Part" })), { name: "Part", note: "Remove", title: "Workspace.Part" });
assert.equal(itemText(item({ action: "edited", path: "ServerScriptService.Main", count: 3 })).note, "Restore text (3 edits)");
assert.equal(itemText(item({ action: "deleted", path: "Workspace.Old" })).note, "Put back");
assert.equal(itemText(item({ action: "moved", path: "Workspace.Old" })).note, "Move back");
assert.equal(itemText(item({ action: "renamed", path: "Workspace.Old" })).note, "Rename back");
assert.equal(itemText(item({ action: "changed", path: "Workspace.Part", detail: "Color" })).note, "Set Color back");
assert.equal(itemText(item({ action: "changed", path: "Workspace.Part", count: 2 })).note, "Set 2 properties back");
assert.equal(itemText(item({ action: "changed", path: "Workspace.Part" })).note, "Set back");
assert.equal(itemText(item({ action: "changed", state: "changed", path: "Workspace.Part", reason: "Color was changed since" })).note, "Color was changed since");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "run_luau" })).name, "Luau snippet");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "run_luau", count: 3 })).name, "3 Luau snippets");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "generate_mesh" })).name, "Generated mesh");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "generate_material" })).name, "Generated material");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "generate_animation" })).name, "Generated animation");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "batch_ops" })).name, "Batch of changes");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "set_property" })).name, "Property change");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "install_module" })).name, "Module update");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "insert_asset" })).name, "Inserted model");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "create_ui_tree" })).name, "UI tree");
assert.equal(itemText(item({ action: "other", state: "unsupported", detail: "custom_tool", count: 2 })).name, "2 × Custom tool");

assert.equal(uncheckedNote(item({ action: "created" })), "Created");
assert.equal(uncheckedNote(item({ action: "edited" })), "Text edited");
assert.equal(uncheckedNote(item({ action: "edited", count: 3 })), "Text edited (3 edits)");
assert.equal(uncheckedNote(item({ action: "deleted" })), "Deleted");
assert.equal(uncheckedNote(item({ action: "moved" })), "Moved");
assert.equal(uncheckedNote(item({ action: "renamed" })), "Renamed");
assert.equal(uncheckedNote(item({ action: "changed", detail: "Color" })), "Color changed");
assert.equal(uncheckedNote(item({ action: "changed", count: 2 })), "2 properties changed");
assert.equal(uncheckedNote(item({ action: "changed" })), "Changed");

// Choices in each Studio state and mode.
const undoPreview = preview([item({ id: "u", state: "undo" })]);
assert.deepEqual(rewindChoice(undoPreview, "rewind"), { primary: { label: "Rewind", studio: true, removeChat: true }, checkAgain: false });
assert.deepEqual(rewindChoice(undoPreview, "edit"), { primary: { label: "Rewind and send", studio: true, removeChat: true }, checkAgain: false });
assert.deepEqual(rewindChoice(undoPreview, "studio"), { primary: { label: "Undo in Studio", studio: true, removeChat: false }, checkAgain: false });
const closedUnknown = preview([item({ id: "u", state: "unknown", reason: "Not checked" })], "closed");
assert.deepEqual(rewindChoice(closedUnknown, "rewind"), { primary: { label: "Rewind chat only", studio: false, removeChat: true }, checkAgain: true });
assert.deepEqual(rewindChoice(closedUnknown, "edit"), { primary: { label: "Rewind chat and send", studio: false, removeChat: true }, checkAgain: true });
assert.deepEqual(rewindChoice(closedUnknown, "studio"), { primary: null, checkAgain: true });
const emptyClosed = preview([], "closed");
assert.deepEqual(rewindChoice(emptyClosed, "rewind"), { primary: { label: "Rewind", studio: false, removeChat: true }, checkAgain: false });
assert.deepEqual(rewindChoice(emptyClosed, "studio"), { primary: null, checkAgain: false });
const emptyReady = preview([], "ready");
assert.deepEqual(rewindChoice(emptyReady, "rewind"), { primary: { label: "Rewind", studio: false, removeChat: true }, checkAgain: false });

console.log("rewind app helpers: edit drafts, edit requests, sections, item wording and choices passed");
