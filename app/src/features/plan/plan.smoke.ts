/** The Plan panel's rules: how notes are listed and linked, and what Live Preview shows and hides. */
import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import type { PlanNoteInfo, ProjectMeta } from "@/protocol/messages";
import { discussionQuote } from "./editorSetup";
import { blockDecorations, inlineDecorations, previewContext, previewState, setFocused, setPlanNotes } from "./livePreview";
import { noteLanguage, parseWikiLink } from "./noteLanguage";
import { backlinks, cleanNotePath, folderPaths, freeNoteName, homeNote, isPlanAsset, linkTextFor, noteFolder, noteLabel, noteList, notePreviewMarkdown, noteRows, planKeyOf, planMentions, planProgress, planTitle, resolveLink } from "./planModel";

async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  console.log(`  ok - ${name}`);
}

const note = (path: string, extra: Partial<PlanNoteInfo> = {}): PlanNoteInfo => ({ path, updatedAt: 1, chars: 10, total: 0, done: 0, doing: 0, pinned: false, links: [], ...extra });
const project = (id: string, extra: Partial<ProjectMeta> = {}): ProjectMeta => ({ id, placeName: "Place1", placeId: 0, universeId: 0, identitySource: "place", createdAt: 1, lastConnectedAt: 1, ...extra });

console.log("the plan as the panel reads it");

await check("the app and the host agree on plan keys, note names and links", async () => {
  // Loaded by address so the app's type check does not take the host's sources in.
  const host = await import(new URL("../../../../src/host/plan/vault.ts", import.meta.url).href) as {
    planKeyOf: typeof planKeyOf; cleanNotePath: typeof cleanNotePath; resolveLink: typeof resolveLink;
  };
  for (const sample of [project("place:1", { universeId: 77 }), project("unpublished:abc")]) assert.equal(planKeyOf(sample), host.planKeyOf(sample));
  for (const name of ["Shop", " Systems\\Shop.md ", "a/b/c", "..", "../x", "con", "x#y", "assets/pic", "trailing.", "", "a//b", "Systems/Core loop", "what?", ".hidden",
    "Systems/Diving/Oxygen/Drain", "Sources/private/note", "a/".repeat(101) + "x", "a/CON.1/b"]) {
    assert.deepEqual(cleanNotePath(name), host.cleanNotePath(name), `"${name}"`);
  }
  const notes = [{ path: "Overview" }, { path: "Systems/Shop" }, { path: "Ideas/Shop" }, { path: "Systems/Storms" }];
  for (const target of ["overview", "Storms", "Shop", "ideas/shop", "Missing", " systems/storms.md "]) assert.equal(resolveLink(notes, target), host.resolveLink(notes, target), target);
});

await check("@ mentions distinguish the whole plan, subsystem overviews and same-named notes", () => {
  const notes = [note("Systems/Shop/Overview"), note("Ideas/Shop"), note("Core loop", { pinned: true })];
  const rows = planMentions("place:1", notes, "plan");
  assert.equal(rows[0]?.path, "");
  assert.equal(rows[1]?.name, "Core loop");
  assert.deepEqual(planMentions("place:1", notes, "Shop").map((ref) => ref.path), ["Systems/Shop/Overview", "Ideas/Shop"]);
  assert.equal(planMentions("place:1", notes, "plan:ideas/shop")[0]?.path, "Ideas/Shop");
  assert.equal(planMentions("place:1", [], "plan").length, 0);
});

await check("the plan Overview comes first, then folders, then other notes", () => {
  const notes = [note("Storms"), note("Systems/Shop"), note("Overview", { pinned: true }), note("systems/Economy"), note("Art"), note("Ideas/Later")];
  const list = noteList(notes);
  const labels = (branch: typeof list) => noteRows(branch).map((row) => "note" in row ? noteLabel(row.note.path) : noteLabel(row.branch.path));
  assert.deepEqual(labels(list), ["Overview", "Ideas", "Systems", "Art", "Storms"]);
  assert.deepEqual(labels(noteList([note("Art/Sketch"), note("Overview"), note("Brief", { pinned: true })])), ["Overview", "Art", "Brief"]);
  assert.deepEqual(labels(list.folders[1]), ["Economy", "Shop"]);
  const mixed = noteList([note("Systems/Weather/Overview"), note("Systems/Weather/Rain"), note("Systems/Airplane/Overview"),
    note("Systems/Plots/Build"), note("Systems/Combat"), note("Systems/Water/Overview")]);
  assert.deepEqual(labels(mixed.folders[0]), ["Plots", "Weather", "Airplane", "Combat", "Water"]);
  assert.equal(homeNote(notes), "Overview");
  assert.equal(homeNote(notes, "systems/shop"), "Systems/Shop", "The note last open comes back.");
  assert.equal(homeNote([note("Zeta"), note("Alpha")]), "Alpha");
  assert.equal(homeNote([]), null);
  assert.equal(freeNoteName(notes), "Untitled");
  assert.equal(freeNoteName([...notes, note("untitled"), note("Untitled 2")]), "Untitled 3");
  assert.equal(freeNoteName(notes, "Untitled", "Systems"), "Systems/Untitled");
});

await check("nested systems group by their full path and count descendant checks just once", () => {
  const hub = "Systems/Diving/Oxygen/Overview";
  const drain = "Systems/Diving/Oxygen/Rules/Drain";
  const notes = [note(hub, { links: [drain] }), note(drain, { total: 5, done: 2 }), note("Systems/Equipment/Oxygen/Rules/Drain", { total: 1 })];
  const tree = noteList(notes);
  const systems = tree.folders[0];
  assert.equal(systems.total, 6);
  assert.deepEqual(systems.folders.map((branch) => [branch.path, branch.total, branch.done]), [["Systems/Diving", 5, 2], ["Systems/Equipment", 1, 0]]);
  assert.equal(folderPaths(tree).length, 7);
  assert.equal(noteFolder(drain), "Systems/Diving/Oxygen/Rules");
  assert.equal(noteLabel(hub), "Oxygen");
  assert.equal(linkTextFor(notes, hub), `${hub}|Oxygen`);
  assert.equal(linkTextFor(notes, drain), drain);
  assert.equal(resolveLink(notes, "Drain"), undefined);
  assert.deepEqual(backlinks(notes, drain).map((entry) => entry.path), [hub]);
});

await check("links are written short when the name is unique, and backlinks are found", () => {
  const notes = [note("Overview", { links: ["Shop", "Systems/Storms"] }), note("Systems/Shop", { links: ["overview"] }), note("Systems/Storms"), note("Ideas/Storms")];
  assert.equal(linkTextFor(notes, "Systems/Shop"), "Shop");
  assert.equal(linkTextFor(notes, "Systems/Storms"), "Systems/Storms", "Two notes share the name, so the folder is kept.");
  assert.deepEqual(backlinks(notes, "Systems/Shop").map((entry) => entry.path), ["Overview"]);
  assert.deepEqual(backlinks(notes, "Overview").map((entry) => entry.path), ["Systems/Shop"]);
  assert.deepEqual(parseWikiLink("Shop#Prices|the prices"), { target: "Shop", heading: "Prices", label: "the prices" });
  assert.deepEqual(parseWikiLink(" Systems/Shop "), { target: "Systems/Shop", heading: "", label: "" });
  assert.equal(isPlanAsset("assets/0123456789abcdef01234567.png"), true);
  assert.equal(isPlanAsset("assets/../secret.png"), false);
  assert.equal(isPlanAsset("https://example.com/a.png"), false);
});

await check("discussion quotes only the selected rule, or the current section when nothing is selected", () => {
  const doc = "## Phone prices\nOn mobile, keep prices visible.\n### Checkout\nTap once.\n## Economy\nCost: 50";
  const anchor = doc.indexOf("keep");
  const state = EditorState.create({ doc, extensions: [noteLanguage()], selection: { anchor, head: doc.indexOf(".") } });
  const link = "Discuss [Shop / Phone prices](plan:Systems/Shop#Phone%20prices):";
  assert.equal(discussionQuote(state, "Systems/Shop"), `${link}\n> keep prices visible\n\n`);
  assert.equal(discussionQuote(state, "Systems/Shop/Price list/Overview"),
    "Discuss [Price list / Phone prices](plan:Systems/Shop/Price%20list/Overview#Phone%20prices):\n> keep prices visible\n\n");
  const section = discussionQuote(state.update({ selection: { anchor } }).state, "Systems/Shop");
  assert(section.startsWith(link) && section.includes("> Tap once.") && !section.includes("Economy"));
  const long = EditorState.create({ doc: "a".repeat(3500), selection: { anchor: 0, head: 3500 } });
  assert(discussionQuote(long, "Shop").endsWith(`${"a".repeat(3000)}\n> ...\n\n`));
});

await check("a plan is named after its game and counts every note's checklist", () => {
  const projects = [project("place:1", { universeId: 5, placeName: "Lobby", experienceName: "Stormbound", lastConnectedAt: 2 }), project("place:2", { universeId: 5, placeName: "Arena", lastConnectedAt: 9 }),
    project("unpublished:x", { displayName: "My idea" }), project("unpublished:y")];
  assert.equal(planTitle(projects, "uni:5"), "Stormbound");
  assert.equal(planTitle(projects, "unpublished:x"), "My idea");
  assert.equal(planTitle(projects, "unpublished:y"), "Untitled place");
  const index = { key: "uni:5", notes: [note("A", { total: 4, done: 1, doing: 1 }), note("B", { total: 2, done: 2 })], sources: [], claims: [], ticks: [] };
  assert.deepEqual(planProgress(index), { total: 6, done: 3, doing: 1 });
  assert.deepEqual(planProgress(undefined), { total: 0, done: 0, doing: 0 });
});

await check("a note is shown outside the editor with its links, progress and pictures spelled out", () => {
  const shown = notePreviewMarkdown([
    "# Shop", "", "See [[Core loop]], [[Systems/Storms#Lightning|the storm rules]] and `[[not a link]]`.", "",
    "- [/] Opens from the HUD", "- [x] Closes with Escape", "1. [/] Numbered", "",
    "> [!warning] Careful", "> Prices are not final.", "", "> [!tip]", "> Ask first.", "",
    "![Shop mockup](assets/0123456789abcdef01234567.png)", "", "```md", "- [/] inside code", "[[Overview]]", "```",
  ].join("\n"));
  assert.equal(shown, [
    "# Shop", "", "See [Core loop](plan:Core%20loop), [the storm rules](plan:Systems%2FStorms#Lightning) and `[[not a link]]`.", "",
    "- [ ] Opens from the HUD *(in progress)*", "- [x] Closes with Escape", "1. [ ] Numbered *(in progress)*", "",
    "> **Careful**  ", "> Prices are not final.", "", "> **Tip**  ", "> Ask first.", "",
    "*Picture: Shop mockup*", "", "```md", "- [/] inside code", "[[Overview]]", "```",
  ].join("\n"));
  const long = notePreviewMarkdown(`# Long\n\n\`\`\`lua\n${"local a = 1\n".repeat(80)}\`\`\`\n`, 300);
  assert(long.length < 420 && long.endsWith("Open it in the plan to read the rest.*"), "A long note is cut, and says so.");
  assert.equal((long.match(/^```/gm) ?? []).length % 2, 0, "A cut never leaves a code block open.");
});

console.log("Live Preview");

const context = { projectId: "place:1", planKey: "uni:5", openNote: () => {}, openUrl: () => {}, selectInstance: () => {}, openImage: () => {}, assetUrl: () => Promise.resolve("blob:x") };

/** A note as an editor state: `¦` in the text is where the cursor sits; without one the editor is not focused. */
function open(text: string): EditorState {
  const cursor = text.indexOf("¦");
  const doc = cursor < 0 ? text : text.slice(0, cursor) + text.slice(cursor + 1);
  const state = EditorState.create({ doc, extensions: [noteLanguage(), previewState, previewContext.of(context)] });
  return state.update({
    effects: [setPlanNotes.of(["Overview", "Systems/Shop"]), ...(cursor < 0 ? [] : [setFocused.of(true)])],
    ...(cursor < 0 ? {} : { selection: { anchor: cursor } }),
  }).state;
}

/** What is drawn: the text with hidden marks gone and each widget named in braces. */
function shown(state: EditorState): string {
  const pieces: Array<{ from: number; to: number; label: string }> = [];
  const collect = (set: DecorationSet): void => {
    for (const cursor = set.iter(); cursor.value; cursor.next()) {
      const spec = cursor.value.spec as { class?: string; widget?: { constructor: { name: string }; status?: string } };
      if (cursor.to > cursor.from && !spec.class) {
        pieces.push({ from: cursor.from, to: cursor.to, label: spec.widget ? `{${spec.widget.constructor.name.replace(/Widget$/, "")}${spec.widget.status ? `:${spec.widget.status}` : ""}}` : "" });
      }
    }
  };
  collect(blockDecorations(state));
  const blocks = [...pieces];
  collect(inlineDecorations(state, [{ from: 0, to: state.doc.length }]));
  let out = "";
  let pos = 0;
  // A block that replaces whole lines hides whatever was decorated inside it.
  for (const piece of pieces.filter((entry) => blocks.includes(entry) || !blocks.some((block) => block.from <= entry.from && block.to >= entry.to)).sort((a, b) => a.from - b.from)) {
    if (piece.from < pos) continue;
    out += state.sliceDoc(pos, piece.from) + piece.label;
    pos = piece.to;
  }
  return out + state.sliceDoc(pos);
}

const classes = (state: EditorState): string[] => {
  const found: string[] = [];
  for (const cursor = inlineDecorations(state, [{ from: 0, to: state.doc.length }]).iter(); cursor.value; cursor.next()) {
    const name = (cursor.value.spec as { class?: string }).class;
    if (name) found.push(name);
  }
  return found;
};

await check("marks are hidden where the cursor is not", () => {
  assert.equal(shown(open("# Shop\n\nSome **bold**, *soft*, ~~gone~~ and `code`.\n")), "Shop\n\nSome bold, soft, gone and code.\n");
  assert.equal(shown(open("See [the docs](https://create.roblox.com) and [[Systems/Shop|the shop]] or [[Overview]].")), "See the docs and the shop or Overview.");
  assert.equal(shown(open("> A quote\n> on two lines\n\n---\n")), "A quote\non two lines\n\n{Rule}\n");
  assert.equal(shown(open("Ask [@HealthBar](studio:StarterGui.HealthBar \"ScreenGui\") about it.")), "Ask {StudioPill} about it.");
});

await check("vault-local image handles render as pictures, never paths or URLs", () => {
  const embed = "![Outline](source:0123456789abcdef)";
  assert.equal(shown(open(embed)), "{Image}");
  for (const destination of ["source:../picture", "source:https://example.com", "https://example.org/a.png", "source:0123456789abcdef.png"]) {
    assert(!shown(open(`![Outline](${destination})`)).includes("{Image}"));
  }
  const pictures = new Map<string, string>();
  notePreviewMarkdown(`\`${embed}\`\n${embed}\n\`\`\`\n![Other](source:1111111111111111)\n\`\`\``, 8000, pictures);
  assert.deepEqual([...pictures], [["source:0123456789abcdef", "Outline"]]);
});

await check("the cursor reveals the marks of what it is in, and only that", () => {
  assert.equal(shown(open("# Sh¦op\n\nSome **bold** text.\n")), "# Shop\n\nSome bold text.\n", "The heading's line shows its mark; the bold elsewhere stays drawn.");
  assert.equal(shown(open("# Shop\n\nSome **bo¦ld** and *soft*.\n")), "Shop\n\nSome **bold** and soft.\n");
  assert.equal(shown(open("# Shop\n\nSome **bold**¦ text.\n")), "Shop\n\nSome **bold** text.\n", "Touching the end of it counts: that is where its closing mark is edited.");
  assert.equal(shown(open("A [li¦nk](https://x.dev) and [[Overview]].")), "A [link](https://x.dev) and Overview.");
  assert.equal(shown(open("A [link](https://x.dev) and [[Over¦view]].")), "A link and [[Overview]].");
  assert.equal(shown(open("> A qu¦ote\n> next line\n")), "> A quote\nnext line\n");
});

await check("checklists show boxes, and know an item that is in progress", () => {
  const state = open("- [ ] Shop\n- [x] Lobby\n- [/] Storms\n- plain\n1. [ ] Numbered\n");
  assert.equal(shown(state), "{Checkbox:open}Shop\n{Checkbox:done}Lobby\n{Checkbox:doing}Storms\n- plain\n1. {Checkbox:open}Numbered\n");
  const lines = classes(state);
  assert.deepEqual(lines.filter((name) => name.startsWith("cm-plan-task")), ["cm-plan-task is-open", "cm-plan-task is-done", "cm-plan-task is-doing", "cm-plan-task is-open"]);
  assert(lines.includes("cm-plan-bullet"), "A plain bullet keeps its character and is drawn as a dot.");
  assert.equal(shown(open("- [ ]¦ Shop\n- [x] Lobby\n")), "- [ ] Shop\n{Checkbox:done}Lobby\n", "With the cursor on the box, the line is plain Markdown again.");
  assert.equal(shown(open("- [ ] Shop ¦more\n")), "{Checkbox:open}Shop more\n");
});

await check("code is never treated as Markdown, and a link to a missing note is drawn as one", () => {
  assert.equal(shown(open("```lua\nlocal a = **b**\n- [ ] not a box\n[[Overview]]\n```\n")), "```lua\nlocal a = **b**\n- [ ] not a box\n[[Overview]]\n```\n");
  const names = classes(open("[[Overview]] and [[Nowhere]] and [[shop]]"));
  assert.deepEqual(names.filter((name) => name.startsWith("cm-plan-wikilink")), ["cm-plan-wikilink", "cm-plan-wikilink is-missing", "cm-plan-wikilink"]);
  assert(classes(open("> [!warning] Careful\n> text\n")).includes("cm-plan-callout is-warn is-title"));
  assert.equal(shown(open("> [!warning] Careful\n> text\n")), "{CalloutLabel} Careful\ntext\n");
});

await check("tables and the plan's own pictures are drawn in place, until the cursor enters them", () => {
  const table = "Intro\n\n| Item | Price |\n| --- | ---: |\n| Sword | 100 |\n\nAfter\n";
  assert.equal(shown(open(table)), "Intro\n\n{Table}\n\nAfter\n");
  assert.equal(shown(open(table.replace("Sword", "Sw¦ord"))), table, "Inside the table, its source is shown for editing.");
  assert.equal(shown(open(table.replace("Intro", "In¦tro"))), "Intro\n\n{Table}\n\nAfter\n");
  const picture = "![Shop mockup](assets/0123456789abcdef01234567.png)";
  assert.equal(shown(open(`Look:\n\n${picture}\n`)), "Look:\n\n{Image}\n");
  assert.equal(shown(open(`Look:\n\n![Shop ¦mockup](assets/0123456789abcdef01234567.png)\n`)), `Look:\n\n${picture}\n`);
  assert.equal(shown(open("![Elsewhere](https://example.com/a.png)\n")), "![Elsewhere](https://example.com/a.png)\n", "A picture from another address is not fetched.");
});

console.log("plan panel: all checks passed");
