/** The game plan: notes as text, the vault on disk, and several writers on one note. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChangeSet, Text } from "@codemirror/state";
import type { PlanUpdate } from "../protocol.js";
import { appendTo, findItem, findSection, parseNote, progress, readSection, replaceText, rewriteLinks, setItemState, splitByHeading, textKey } from "./planDoc.js";
import { PlanLibrary, type PlanEvent } from "./planLibrary.js";
import { exportPlanFolder } from "./planExport.js";
import { createPlanTools, planContextBlock } from "./planTools.js";
import type { ToolParams, ToolResult } from "../../agent/types.js";
import { NoteAuthority } from "./planSync.js";
import { PlanVaults, cleanNotePath, noteNameFrom, planKeyOf, resolveLink } from "./vault.js";

async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  console.log(`  ok - ${name}`);
}

const SHOP = [
  "# Shop",
  "",
  "The shop opens from the HUD.",
  "",
  "## Done when",
  "",
  "- [ ] Buy with 100 coins leaves 50 and adds a Sword",
  "- [x] Opens from the **HUD** button",
  "- [/] Prices come from `ShopConfig`",
  "",
  "```md",
  "- [ ] not a real item",
  "## not a real heading",
  "```",
  "",
  "## Items",
  "",
  "1. [ ] Sword",
  "2. [ ] Shield",
  "",
  "See [[Core loop]] and [[Systems/Economy|the economy]], not `[[Code]]`.",
  "",
].join("\n");

const root = mkdtempSync(join(tmpdir(), "wright-plan-"));

try {
  console.log("plan notes as text");

  await check("simultaneous blank pages reserve separate notes and exports keep the live text", async () => {
    const plans = new PlanLibrary(join(root, "races", "plans"), () => {});
    const key = "uni:81";
    const [a, b] = await Promise.all([1, 2].map(() => plans.createNote(key, "Overview", "", true)));
    assert(a?.ok && b?.ok && a.path !== b.path);
    assert.equal(plans.index(key).notes.filter((note) => note.pinned).length, 1);
    assert(plans.edit(key, a.path, {}, ["Just typed"], "Draft").ok);
    const one = await exportPlanFolder(plans, key);
    assert.equal(readFileSync(join(one.dir, `${a.path}.md`), "utf8"), "Just typed");
    const two = await exportPlanFolder(plans, key);
    assert.notEqual(one.dir, two.dir);
    assert.deepEqual(readdirSync(two.dir).sort(), ["Overview 2.md", "Overview.md"]);
  });

  await check("sources before notes, a bounded context, local images and a portable snapshot", async () => {
    const plans = new PlanLibrary(join(root, "images", "plans"), () => {});
    const key = "uni:42";
    const tools = createPlanTools({ plans, scope: () => ({ key, projectId: "place:1", threadId: "chat", strict: false }), wrote: () => {} });
    const read = async (args: ToolParams) => await tools.find((t) => t.name === "read_plan")!.execute(args) as ToolResult;
    const ids = await Promise.all(Array.from({ length: 9 }, async (_, i) => {
      const path = join(root, `sample${i}.png`);
      writeFileSync(path, `sample${i}`);
      const result = await plans.addSource(key, { kind: "image", title: `Picture ${i}`, note: "outline ".repeat(35) }, { path, extension: "png" });
      assert(result.ok);
      return result.source.id;
    }));
    const listing = await read({});
    assert(listing.ok && listing.display.includes("Picture 8"));
    assert(planContextBlock(plans, key).includes("Picture 0"));
    const syntax = ids.map((id, i) => `![Sample ${i}](source:${id})`);
    const code = `\`${syntax[7]}\`\n~~~md\n${syntax[8]}\n~~~`;
    const text = [...syntax.slice(0, 6), code].join("\n");
    assert((await plans.createNote(key, "UI/Style", text)).ok);
    assert((await plans.createNote(key, "Home", `${syntax[0]}\n[[UI/Style]]\n${"content ".repeat(2000)}`)).ok);
    await plans.pin(key, "Home", true);
    const context = planContextBlock(plans, key, "new chat", 9000, `source:${ids[8]}`);
    assert(context.includes("Picture 8") && context.length <= 9000);
    const images = await read({ note: "Style", images: true });
    assert(images.ok && images.images?.length === 4);
    await plans.updateSource(key, ids[1]!, { enabled: false });
    await plans.removeSource(key, ids[3]!);
    const next = await read({ note: "Style", images: true });
    assert(next.ok);
    assert.deepEqual(next.images?.map((image) => image.label), ["Sample 0", "Sample 2", "Sample 4", "Sample 5"]);
    assert(!(await read({ source: ids[1]! })).ok);
    assert((await plans.createNote(key, "Systems/Diving/Oxygen/HUD/Warning", syntax[0]!)).ok);
    const copy = await exportPlanFolder(plans, key);
    assert.equal(copy.pictures, 4);
    assert.equal(copy.missing.length, 2);
    const portable = readFileSync(join(copy.dir, "UI", "Style.md"), "utf8");
    assert(portable.endsWith(code) && portable.includes("../assets/"));
    assert.match(readFileSync(join(copy.dir, "Systems/Diving/Oxygen/HUD/Warning.md"), "utf8"), /\(\.\.\/\.\.\/\.\.\/\.\.\/assets\/[a-f0-9]{24}\.png\)/);
    assert.equal(readdirSync(join(copy.dir, "assets")).length, 4);
    assert.equal(plans.read(key, "Style")?.text, text);
  });

  await check("a large vault exposes one branch, its connected rules and the requested passage without unrelated bodies", async () => {
    const plans = new PlanLibrary(join(root, "large", "plans"), () => {});
    const key = "uni:43";
    const scope = { key, projectId: "place:7", threadId: "chat", strict: false };
    const tools = createPlanTools({ plans, scope: () => scope, wrote: () => {} });
    const read = async (params: ToolParams) => await tools.find((tool) => tool.name === "read_plan")!.execute(params) as ToolResult;
    const update = tools.find((tool) => tool.name === "update_plan")!;
    const folder = "Systems/Diving/Oxygen";
    const path = `${folder}/Warnings/Return estimate`;
    assert((await plans.createNote(key, "Overview", "Dive for treasure.")).ok);
    const other = join(plans.vaults.get(key).dir, "Archive");
    mkdirSync(other);
    for (let i = 0; i < 90; i++) writeFileSync(join(other, `Earlier unrelated mechanic ${i}.md`), "- [ ] Unrelated checklist task\n");
    assert((await plans.createNote(key, `${folder}/Drain`, "## Rates\nAt 20m drain 2 per second.")).ok);
    assert((await plans.createNote(key, `${folder}2/Drain`, "At 20m drain 4 per second.")).ok);
    assert((await plans.createNote(key, "HUD", `See [[${path}#Limit|warnings]]. Do not load the full HUD.`)).ok);
    const params = { note: path, edits: [{ op: "write", text: `## Limit\nWarn at 20m.\n## Dependencies\n[[${folder}/Drain#Rates|rates]]\n[[Missing]]` }] };
    assert.equal(update.validate?.(params), null);
    assert((await update.execute(params) as ToolResult).ok);
    assert(!(await update.execute({ note: "Drain", edits: [{ op: "append", text: "Wrong" }] }) as ToolResult).ok);
    assert(!plans.open(key, "Drain").ok);
    const listing = await read({ folder: "systems/diving/oxygen/" });
    assert(listing.ok && listing.display.includes(`${folder}/Drain`) && listing.display.includes(`${folder}/Warnings/ (1 note)`));
    assert(!listing.display.includes("Oxygen2") && !listing.display.includes("Return estimate") && !listing.display.includes("20m"));
    const query = await read({ folder, query: "20m" });
    assert(query.ok && query.display.includes(`${path}:2`) && query.display.includes(`${folder}/Drain:2`) && !query.display.includes("Oxygen2"));
    const section = await read({ note: path, heading: "Limit", links: true });
    assert(section.ok && section.display.includes("Warn at 20m.") && section.display.includes(`Links to: ${folder}/Drain`));
    assert(section.display.includes("Linked from: HUD") && section.display.includes("missing or ambiguous"));
    assert(!section.display.includes("full HUD") && !section.display.includes("At 20m drain"));
    const outline = await read({ note: path, outline: true });
    assert(outline.ok && outline.display.includes("0: ## Limit") && !outline.display.includes("Warn at"));
    const missed = await read({ note: path, heading: "Warnings" });
    assert(missed.ok && missed.display.includes("No section read") && missed.display.includes("## Dependencies"));
    const scoped = await read({ note: path, query: "20m" });
    assert(scoped.ok && scoped.display.includes("Warn at 20m") && !scoped.display.includes("drain 2"));
    const hub = `${folder}/Overview`;
    assert((await plans.createNote(key, hub, "- [ ] Empty tank triggers recovery\n- [x] Full tank allows diving")).ok);
    assert((await plans.createNote(key, `${folder}/Warnings/Audio`, "- [ ] A muted player still sees the cue\n```\n- [ ] Code\n```")).ok);
    const parents = await read({ note: path, links: true });
    assert(parents.ok && parents.display.includes(`Parent notes: ${hub}`));
    const children = await read({ note: hub, links: true });
    assert(children.ok && children.display.includes("Nested notes: 3"));
    const checks = await read({ open: true, folder });
    assert(checks.ok && checks.display.includes("Empty tank") && checks.display.includes("muted player"));
    assert(!/Unrelated|Full tank|Code/.test(checks.display));
    const paged = await read({ open: true });
    assert(paged.ok && paged.display.includes("Continue with offset=30."));
    const last = await read({ open: true, offset: 90 });
    assert(last.ok && last.display.includes("muted player") && !last.display.includes("Unrelated"));
    const block = planContextBlock(plans, key, "chat", 9000, `[Risk](plan:${encodeURIComponent(path)}#Limit)`, true);
    assert(block.length <= 9000 && block.includes(path) && block.includes("Dive for treasure."));
    assert(!block.includes("Unrelated checklist task") && !block.includes("Warn at 20m."), "Non-pinned bodies stay on demand.");
    assert(planContextBlock(plans, key, "chat", 9000, "Rework oxygen warnings", true).includes(path));
    assert(planContextBlock(plans, key).includes("Next open items:"), "Build still gets its work queue.");
    const long = "A".repeat(7200) + "unique middle rule" + "B".repeat(8400);
    assert((await plans.createNote(key, "Long", long)).ok);
    let recovered = "";
    for (let i = 0; i < 5; i++) {
      const page = await read({ note: "Long", offset: recovered.length });
      assert(page.ok && page.display.length <= 8000);
      recovered += page.display.split("<plan_note>\n")[1]!.split("\n</plan_note>")[0];
      if (!page.display.includes("Continue with offset=")) break;
      assert(page.display.includes(`offset=${recovered.length}.`));
    }
    assert.equal(recovered.trimEnd(), long);
  });

  await check("headings, checklist items and links are read, and code fences are skipped", () => {
    const parsed = parseNote(SHOP);
    assert.deepEqual(parsed.headings.map((heading) => `${heading.level} ${heading.text}`), ["1 Shop", "2 Done when", "2 Items"]);
    assert.deepEqual(parsed.items.map((item) => `${item.state}:${item.text}`), [
      "open:Buy with 100 coins leaves 50 and adds a Sword", "done:Opens from the **HUD** button", "doing:Prices come from `ShopConfig`", "open:Sword", "open:Shield",
    ]);
    assert.deepEqual(progress(parsed.items), { total: 5, done: 1, doing: 1 });
    assert.equal(parsed.items[0]!.heading, "Done when");
    assert.equal(parsed.items[3]!.heading, "Items");
    assert.deepEqual(parsed.links, ["Core loop", "Systems/Economy"]);
    for (const item of parsed.items) assert.match(SHOP[item.mark]!, /[ x/]/, "mark points between the brackets");
  });

  await check("an item is found by loosely quoted text, and ticking changes one character", () => {
    const parsed = parseNote(SHOP);
    const exact = findItem(parsed, "opens from the HUD button");
    assert(exact.ok && exact.item.state === "done", "Markdown marks and case do not matter.");
    const part = findItem(parsed, "- [ ] Buy with 100 coins");
    assert(part.ok && part.item.text.startsWith("Buy with 100"), "A leading checkbox and a shortened line still match.");
    const loose = findItem(parsed, "buying with 100 coins leaves 50, adds Sword");
    assert(loose.ok && loose.item === parsed.items[0], "Most of the same words are enough when only one line has them.");
    const ticked = setItemState(SHOP, part.item, "done");
    assert.equal(ticked.length, SHOP.length);
    assert.equal(parseNote(ticked).items[0]!.state, "done");
    assert.equal(ticked.replace("- [x] Buy", "- [ ] Buy"), SHOP);
    assert.equal(parseNote(setItemState(SHOP, part.item, "doing")).items[0]!.state, "doing");
  });

  await check("a quote that fits several items names them instead of guessing", () => {
    const twice = "- [ ] Add the shop button\n- [ ] Add the shop panel\n\n## Later\n\n- [ ] Add the shop button\n";
    const parsed = parseNote(twice);
    const vague = findItem(parsed, "add the shop");
    assert(!vague.ok && /3 checklist items match/.test(vague.error) && /shop panel/.test(vague.error));
    const same = findItem(parsed, "Add the shop button");
    assert(!same.ok && /under Later/.test(same.error) && /pass heading/.test(same.error));
    const narrowed = findItem(parsed, "Add the shop button", "Later");
    assert(narrowed.ok && narrowed.item.heading === "Later");
    const none = findItem(parsed, "paint the sky");
    assert(!none.ok && /No checklist item matches/.test(none.error) && /Add the shop panel/.test(none.error), "The open items are listed so the next call can quote one.");
    const empty = findItem(parseNote("Just prose."), "anything");
    assert(!empty.ok && /no checklist items/.test(empty.error));
  });

  await check("a passage is replaced exactly, or ignoring indentation, and never when it is ambiguous", () => {
    const exact = replaceText(SHOP, "The shop opens from the HUD.", "The shop opens from the HUD or with E.");
    assert(exact.ok && exact.text.includes("or with E."));
    const indented = replaceText("- a\n    - nested one\n    - nested two\n", "- nested one\n- nested two", "- nested 1\n- nested 2");
    assert(indented.ok);
    assert.equal(indented.text, "- a\n    - nested 1\n    - nested 2\n");
    const twice = replaceText("x\nsame\ny\nsame\n", "same", "other");
    assert(!twice.ok && /more than once/.test(twice.error));
    const missing = replaceText(SHOP, "The shop is closed.", "x");
    assert(!missing.ok && /not in the note/.test(missing.error));
  });

  await check("text is appended at the end, under a heading, or under a new one", () => {
    const end = appendTo("# Notes\n\nOne.\n", "Two.");
    assert(end.ok);
    assert.equal(end.text, "# Notes\n\nOne.\n\nTwo.\n");
    const under = appendTo(SHOP, "- [ ] Refund within 5 seconds", "done when");
    assert(under.ok);
    const parsed = parseNote(under.text);
    assert.equal(parsed.items[3]!.text, "Refund within 5 seconds");
    assert.equal(parsed.items[3]!.heading, "Done when");
    assert(under.text.includes("```\n\n- [ ] Refund within 5 seconds\n\n## Items"), "It goes at the end of the section, with a blank line either side.");
    const last = appendTo("## Items\n\n1. [ ] Sword\n2. [ ] Shield\n\n## Later\n\nText.\n", "3. [ ] Bow", "Items");
    assert(last.ok);
    assert.equal(last.text, "## Items\n\n1. [ ] Sword\n2. [ ] Shield\n3. [ ] Bow\n\n## Later\n\nText.\n", "A list item carries on the list above it.");
    const fresh = appendTo(SHOP, "Coins only.", "Currency");
    assert(fresh.ok && fresh.text.endsWith("## Currency\n\nCoins only.\n") && /new section/.test(fresh.note ?? ""));
    const blank = appendTo("", "First line.");
    assert(blank.ok);
    assert.equal(blank.text, "First line.\n");
    assert(!appendTo(SHOP, "  \n").ok);
  });

  await check("a section is read up to the next heading of its level", () => {
    const section = readSection(SHOP, "Done when");
    assert(section.ok && section.text.startsWith("## Done when") && section.text.includes("not a real heading") && !section.text.includes("## Items"));
    const whole = findSection(SHOP, parseNote(SHOP), "shop");
    assert(whole.ok && whole.to === SHOP.length, "A level-1 heading holds the level-2 ones under it.");
    const missing = readSection(SHOP, "Sounds");
    assert(!missing.ok && /"Done when"/.test(missing.error));
  });

  await check("a long document is cut into notes at its level-2 headings", () => {
    const notes = splitByHeading("# Stormbound\n\nA storm survival game.\n\n## 1. Product vision\n\nSurvive.\n\n### Detail\n\nMore.\n\n## 2. Art\n\nStylised.\n", "spec");
    assert.deepEqual(notes.map((note) => note.title), ["Stormbound", "1. Product vision", "2. Art"]);
    assert.equal(notes[0]!.text, "# Stormbound\n\nA storm survival game.\n");
    assert.equal(notes[1]!.text, "Survive.\n\n### Detail\n\nMore.\n");
    assert.deepEqual(splitByHeading("# Only a title\n\n## One\n\nText.\n", "spec").map((note) => note.title), ["One"], "A title with nothing under it is not a note.");
    assert.deepEqual(splitByHeading("No headings here.", "spec"), [{ title: "spec", text: "No headings here.\n" }]);
  });

  await check("links are re-pointed without touching code", () => {
    const text = "See [[Shop]], [[shop#Prices|prices]] and `[[Shop]]`.\n```\n[[Shop]]\n```\n[[Other]]\n";
    const next = rewriteLinks(text, (target) => target.toLowerCase() === "shop" ? "Store" : null);
    assert.equal(next, "See [[Store]], [[Store#Prices|prices]] and `[[Shop]]`.\n```\n[[Shop]]\n```\n[[Other]]\n");
    assert.equal(textKey("Opens from the **HUD** [[Shop|button]]."), "opens from the hud button");
  });

  console.log("the vault on disk");

  await check("a plan is keyed by the game, and a note's path cannot leave its folder", () => {
    assert.equal(planKeyOf({ id: "place:1001", universeId: 77 }), "uni:77");
    assert.equal(planKeyOf({ id: "unpublished:abc", universeId: 0 }), "unpublished:abc");
    assert.deepEqual(cleanNotePath("Systems\\Shop.md"), { ok: true, path: "Systems/Shop" });
    assert.deepEqual(cleanNotePath("  Core loop "), { ok: true, path: "Core loop" });
    assert.deepEqual(cleanNotePath(" Systems\\Diving / Oxygen / Drain.md "), { ok: true, path: "Systems/Diving/Oxygen/Drain" });
    for (const bad of ["", "..", "../secret", "a/../b", "a/b/.wright/c", "/abs", "C:\\Windows", ".hidden", "con", "Systems/NUL", "a|b", "what?", "tag#1", "x[y]", "assets/pic", "Sources/list", "trailing.", "a//b", "a/".repeat(100) + "b", "Assets/icons/notes", "sources/a/b", "a/b/con.txt/c"]) {
      assert.equal(cleanNotePath(bad).ok, false, `"${bad}" must be refused`);
    }
    assert.equal(noteNameFrom("1. Product vision: what / why?"), "1. Product vision what why");
    assert.equal(noteNameFrom("???", "Imported"), "Imported");
    const notes = [{ path: "Overview" }, { path: "Systems/Shop" }, { path: "Ideas/Shop" }, { path: "Systems/Storms" }];
    assert.equal(resolveLink(notes, "overview"), "Overview");
    assert.equal(resolveLink(notes, "storms"), "Systems/Storms");
    assert.equal(resolveLink(notes, "Shop"), undefined, "A name two notes share is not guessed at.");
    assert.equal(resolveLink(notes, "ideas/shop"), "Ideas/Shop");
  });

  const vaults = new PlanVaults(join(root, "plans"));
  const vault = vaults.get("uni:77");

  await check("notes are created, read, renamed and deleted as plain files", async () => {
    assert.equal(vault.exists, false);
    assert.deepEqual(vault.scan(), [], "Reading a plan that was never written makes no folder.");
    assert.equal(existsSync(vault.dir), false);
    const first = await vault.create("Overview", "# Stormbound\r\n\r\n- [ ] One\r\n");
    assert(first.ok);
    assert.equal(readFileSync(join(vault.dir, "Overview.md"), "utf8"), "# Stormbound\n\n- [ ] One\n");
    assert.deepEqual(vault.pinned, ["Overview"], "The first note is pinned.");
    assert((await vault.create("Systems/Shop", SHOP)).ok);
    const joined = await vault.create("systems/Storms", "Lightning.\n");
    assert(joined.ok && joined.path === "Systems/Storms", "A new note joins the folder under the name it already has.");
    const duplicate = await vault.create("overview");
    assert(!duplicate.ok && /already a note/.test(duplicate.error));
    assert(!(await vault.create("../escape", "x")).ok);
    assert.equal(existsSync(join(root, "plans", "escape.md")), false);
    assert.deepEqual(vault.scan().map((note) => note.path), ["Overview", "Systems/Shop", "Systems/Storms"]);
    const info = vault.noteInfo(vault.scan()[1]!);
    assert.deepEqual({ total: info.total, done: info.done, doing: info.doing, pinned: info.pinned, links: info.links },
      { total: 5, done: 1, doing: 1, pinned: false, links: ["Core loop", "Systems/Economy"] });
    assert.equal(vault.read("SYSTEMS/shop"), SHOP);

    const renamed = await vault.rename("Systems/Storms", "Hazards/Storm hazards");
    assert(renamed.ok && renamed.to === "Hazards/Storm hazards");
    assert.equal(vault.read("Hazards/Storm hazards"), "Lightning.\n");
    assert.equal(vault.find("Systems/Storms"), undefined);
    const clash = await vault.rename("Hazards/Storm hazards", "Overview");
    assert(!clash.ok);
    const removed = await vault.remove("Hazards/Storm hazards");
    assert(removed.ok);
    assert.equal(existsSync(join(vault.dir, "Hazards")), false, "A folder left empty goes with its last note.");
    assert.equal(readdirSync(join(vault.dir, ".wright", "trash")).length, 1, "A deleted note is kept in the plan's trash.");
  });

  await check("files made by another program are listed, and odd ones are left alone", () => {
    writeFileSync(join(vault.dir, "Core loop.md"), "Gather, build, survive.\r\n");
    writeFileSync(join(vault.dir, "bad#name.md"), "x");
    writeFileSync(join(vault.dir, "notes.txt"), "x");
    mkdirSync(join(vault.dir, "assets"), { recursive: true });
    writeFileSync(join(vault.dir, "assets", "readme.md"), "x");
    mkdirSync(join(vault.dir, "Deep", "Deeper"), { recursive: true });
    writeFileSync(join(vault.dir, "Deep", "Deeper", "Numbers.md"), "x");
    assert.deepEqual(vault.scan().map((note) => note.path), ["Core loop", "Deep/Deeper/Numbers", "Overview", "Systems/Shop"]);
    assert.equal(vault.read("Core loop"), "Gather, build, survive.\n");
  });

  await check("history keeps earlier versions, newest first, and never the same text twice", async () => {
    await vault.snapshot("Overview", "one", "user", 1_700_000_000_000);
    await vault.snapshot("Overview", "one", "wright", 1_700_000_000_500);
    await vault.snapshot("Overview", "two", "wright", 1_700_000_001_000);
    const entries = vault.history("overview");
    assert.deepEqual(entries.map((entry) => entry.by), ["wright", "user"]);
    assert.equal(vault.readHistory("Overview", entries[0]!.id), "two");
    assert.equal(vault.readHistory("Overview", "../../vault"), undefined);
    await vault.rename("Overview", "Home");
    assert.equal(vault.history("Home").length, 2, "History follows a rename.");
    assert.deepEqual(vault.pinned, ["Home"]);
    await vault.rename("Home", "Overview");
  });

  await check("pictures and sources are moved in and read back by safe names only", async () => {
    const staged = join(root, "staged.png");
    writeFileSync(staged, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const asset = await vault.addAsset(staged, "image/png");
    assert(asset.ok && /^assets\/[a-f0-9]{24}\.png$/.test(asset.path));
    assert.equal(existsSync(staged), false);
    assert.equal(vault.readAsset(asset.path)?.data, Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64"));
    assert.equal(vault.readAsset("assets/../.wright/vault.json"), undefined);
    assert.equal(vault.readAsset("../Overview.md"), undefined);
    assert(!(await vault.addAsset(staged, "image/gif")).ok);

    const text = join(root, "staged.txt");
    writeFileSync(text, "Prices from the forum thread.\n");
    const pasted = await vault.addSource({ kind: "text", title: "Price notes", note: "use these prices" }, { path: text, extension: "txt" });
    const link = await vault.addSource({ kind: "link", title: "DevForum: shops", note: "", url: "https://devforum.roblox.com/t/1" });
    assert(pasted.ok && link.ok);
    assert.deepEqual(vault.sources().map((source) => `${source.kind}:${source.title}:${source.enabled}`), ["text:Price notes:true", "link:DevForum: shops:true"]);
    assert.equal(vault.readSource(pasted.source.id)?.text, "Prices from the forum thread.\n");
    assert((await vault.updateSource(link.source.id, { enabled: false, note: "old" })).ok);
    assert.equal(vault.sources()[1]!.enabled, false);
    assert((await vault.removeSource(pasted.source.id)).ok);
    assert.equal(vault.sources().length, 1);
    assert.equal(readdirSync(join(vault.dir, "sources")).filter((name) => name.endsWith(".txt")).length, 0);
    assert(!(await vault.removeSource("nope")).ok);
  });

  await check("a plan is copied into an empty one, and a removed plan waits in the trash", async () => {
    const copied = await vaults.copy("uni:77", "place:2002");
    assert(copied.ok);
    const copy = vaults.get("place:2002");
    assert.deepEqual(copy.scan().map((note) => note.path), ["Core loop", "Deep/Deeper/Numbers", "Overview", "Systems/Shop"]);
    assert.deepEqual(copy.pinned, ["Overview"]);
    await copy.settled();
    assert.equal(JSON.parse(readFileSync(join(copy.dir, ".wright", "vault.json"), "utf8")).key, "place:2002");
    const again = await vaults.copy("uni:77", "place:2002");
    assert(!again.ok && /already has notes/.test(again.error));
    assert(!(await vaults.copy("place:none", "place:3003")).ok);
    await vaults.trash("place:2002");
    assert.equal(vaults.get("place:2002").scan().length, 0);
    assert.equal(readdirSync(join(root, "plans", ".trash")).length, 1);
    vaults.sweepTrash(Date.now() + 29 * 86_400_000);
    assert.equal(readdirSync(join(root, "plans", ".trash")).length, 1);
    vaults.sweepTrash(Date.now() + 31 * 86_400_000);
    assert.equal(readdirSync(join(root, "plans", ".trash")).length, 0);
  });

  console.log("several writers on one note");

  const toText = (text: string): Text => Text.of(text.split("\n"));

  /** A window: its copy of the text, the version it has seen, and changes it has not sent yet. */
  class Client {
    version: number;
    text: string;
    /** The text as of `version`, without the unsent typing. */
    private base: string;
    private pending: ChangeSet[] = [];
    constructor(readonly id: string, private readonly authority: NoteAuthority) {
      this.version = authority.version;
      this.text = this.base = authority.text;
    }
    type(at: number, insert: string): void {
      this.pending.push(ChangeSet.of({ from: at, insert }, this.text.length));
      this.text = this.text.slice(0, at) + insert + this.text.slice(at);
    }
    /** Take in what others wrote, moving unsent typing over it. */
    pull(): void {
      const pulled = this.authority.pull(this.version);
      assert(!pulled.reset);
      for (const update of pulled.updates) {
        let theirs = ChangeSet.fromJSON(update.changes);
        this.base = theirs.apply(toText(this.base)).toString();
        // Each unsent change moves over theirs, and theirs over it for the next one.
        this.pending = this.pending.map((mine) => {
          const moved = mine.map(theirs);
          theirs = theirs.map(mine, true);
          return moved;
        });
      }
      this.text = this.pending.reduce((text, change) => change.apply(toText(text)).toString(), this.base);
      this.version = pulled.version;
    }
    push(): boolean {
      const updates: PlanUpdate[] = this.pending.map((changes) => ({ clientID: this.id, changes: changes.toJSON() }));
      const result = this.authority.push(this.version, updates);
      if (!result.ok) return false;
      this.pending = [];
      this.base = this.text;
      this.version = result.version;
      return true;
    }
  }

  await check("a window that is behind is refused, pulls, and then gets its typing in", () => {
    const authority = new NoteAuthority("- [ ] Shop\n- [ ] Storms\n", 1_000);
    const user = new Client("window-a", authority);
    user.type(authority.text.length, "Notes: ");
    const ticked = authority.write("wright:run-1", [authority.text.replace("- [ ] Shop", "- [x] Shop")], { at: 1, summary: "Ticked Shop", runId: "run-1" });
    assert(ticked?.edit && authority.version === 1);
    user.type(user.text.length, "ask about prices");
    assert.equal(user.push(), false, "The window has not seen Wright's edit yet.");
    assert.equal(authority.text, "- [x] Shop\n- [ ] Storms\n");
    user.pull();
    assert.equal(user.push(), true);
    assert.equal(authority.text, "- [x] Shop\n- [ ] Storms\nNotes: ask about prices");
    assert.equal(user.text, authority.text, "Both of them wrote, and both are there.");
    assert.equal(authority.version, 3);
  });

  await check("one of Wright's edits is undone around later typing, unless the typing is inside it", () => {
    const authority = new NoteAuthority("# Shop\n\nIntro.\n", 1_000);
    const first = authority.write("wright:run-1", [authority.text + "\n## Prices\n\nSword 100.\n"], { at: 1, summary: "Added Prices" });
    assert(first?.edit);
    const user = new Client("window-a", authority);
    user.type("# Shop\n\n".length, "Short ");
    assert(user.push());
    const undone = authority.revert(first.edit.id);
    assert(undone.ok);
    assert.equal(authority.text, "# Shop\n\nShort Intro.\n", "The user's later words stay.");
    assert.deepEqual(authority.editList, []);
    assert(!authority.revert(first.edit.id).ok, "An edit is undone once.");

    const second = authority.write("wright:run-2", [authority.text + "\nSword 100.\n"], { at: 2, summary: "Added a price" });
    assert(second?.edit);
    user.pull();
    user.type(user.text.indexOf("100"), "about ");
    assert(user.push());
    const refused = authority.revert(second.edit.id);
    assert(!refused.ok && /History/.test(refused.error), "Undoing would take the user's word with it.");
    assert.equal(authority.text, "# Shop\n\nShort Intro.\n\nSword about 100.\n");
  });

  await check("several edits made together keep their own ranges, and bad pushes change nothing", () => {
    const authority = new NoteAuthority("- [ ] One\n\nMiddle.\n\n- [ ] Two\n", 60);
    const ticked = authority.text.replace("- [ ] One", "- [x] One");
    const written = authority.write("wright:run-1", [ticked, ticked + "- [ ] Three\n"], { at: 1, summary: "Ticked One, added Three" });
    const changes = ChangeSet.fromJSON(written!.update.changes);
    const ranges: number[][] = [];
    changes.iterChangedRanges((fromA, toA, fromB, toB) => ranges.push([fromA, toA, fromB, toB]));
    assert.equal(ranges.length, 2, "Two separate places changed, not everything between them.");
    assert.equal(authority.version, 1, "They arrive as one change.");
    assert.equal(authority.write("disk", [authority.text]), null, "Writing the same text is no change.");

    const before = authority.text;
    assert.deepEqual(authority.push(1, [{ clientID: "x", changes: "nonsense" }]), { ok: false, reason: "invalid" });
    assert.deepEqual(authority.push(1, [{ clientID: "x", changes: ChangeSet.of({ from: 0, insert: "a" }, 3).toJSON() }]), { ok: false, reason: "invalid" });
    assert.deepEqual(authority.push(1, [{ clientID: "x", changes: ChangeSet.of({ from: 0, insert: "x".repeat(40) }, before.length).toJSON() }]), { ok: false, reason: "too_large" });
    assert.deepEqual(authority.push(0, []), { ok: false, reason: "stale" });
    assert.equal(authority.text, before);
    assert.deepEqual(authority.pull(99), { reset: true, version: 1, text: before });
  });

  console.log("the plans in a running host");

  const events: PlanEvent[] = [];
  const library = new PlanLibrary(join(root, "live"), (event) => events.push(event));
  const key = "uni:900";
  const taken = (): PlanEvent[] => events.splice(0);

  await check("a window's typing reaches the file, the other windows and the history", async () => {
    assert.deepEqual(library.index(key).notes, []);
    assert((await library.createNote(key, "Overview", "# Game\n\n- [ ] Shop\n")).ok);
    assert.equal(taken().at(-1)?.index?.notes[0]?.path, "Overview");
    const opened = library.open(key, "overview");
    assert(opened.ok && opened.state.version === 0 && opened.state.path === "Overview");
    const { epoch } = opened.state;
    const typed: PlanUpdate = { clientID: "window-a", changes: ChangeSet.of({ from: opened.state.text.length, insert: "- [ ] Storms\n" }, opened.state.text.length).toJSON() };
    assert.deepEqual(library.push(key, "Overview", epoch, 0, [typed]), { ok: true, version: 1 });
    assert.deepEqual(library.push(key, "Overview", epoch, 0, [typed]), { ok: false, error: "stale" });
    assert.deepEqual(library.push(key, "Overview", "another-epoch", 1, []), { ok: false, error: "reset" });
    const sent = taken();
    assert.equal(sent.length, 1);
    assert.deepEqual({ path: sent[0]!.note?.path, version: sent[0]!.note?.version, client: sent[0]!.note?.updates[0]?.clientID }, { path: "Overview", version: 1, client: "window-a" });
    assert.equal(library.index(key).notes[0]!.total, 2, "The index describes the text being typed, before it is saved.");
    await library.flush();
    assert.equal(library.vaults.get(key).read("Overview"), "# Game\n\n- [ ] Shop\n- [ ] Storms\n");
    assert.equal(taken().at(-1)?.index?.notes[0]?.total, 2, "The index is sent again once the checklist changed.");
    assert.deepEqual(library.history(key, "Overview").map((entry) => entry.by), ["user"]);
    assert.equal(library.readHistory(key, "Overview", library.history(key, "Overview")[0]!.id), "# Game\n\n- [ ] Shop\n");
    const pulled = library.pull(key, "Overview", epoch, 0);
    assert(pulled.ok && !pulled.data.reset && pulled.data.updates.length === 1);
  });

  await check("Wright's edit is announced as an edit, kept in history once per run, and can be undone", async () => {
    const text = library.read(key, "Overview")!.text;
    const ticked = library.edit(key, "Overview", { runId: "run-7", threadId: "chat-1" }, [text.replace("- [ ] Shop", "- [x] Shop")], "Ticked Shop");
    assert(ticked.ok && ticked.edit);
    const more = library.edit(key, "Overview", { runId: "run-7", threadId: "chat-1" }, [library.read(key, "Overview")!.text + "- [ ] Lobby\n"], "Added Lobby");
    assert(more.ok && more.edit);
    const sent = taken();
    assert.deepEqual(sent.map((event) => event.note?.edit?.summary), ["Ticked Shop", "Added Lobby"]);
    assert.equal(sent[0]!.note?.updates[0]?.clientID, "wright:run-7");
    assert.equal(sent[0]!.note?.edit?.threadId, "chat-1");
    assert.equal(library.edit(key, "Overview", { runId: "run-7" }, [library.read(key, "Overview")!.text], "Nothing").ok, true);
    assert.equal(taken().length, 0, "An edit that changes nothing says nothing.");
    await library.flush();
    assert.deepEqual(library.history(key, "Overview").map((entry) => entry.by), ["wright", "user"], "One copy for the run, however many edits it made.");
    const reopened = library.open(key, "Overview");
    assert(reopened.ok && reopened.state.edits.length === 2, "A window that opens the note later still sees which edits can be undone.");
    assert(library.revertEdit(key, "Overview", ticked.edit.id).ok);
    assert.equal(library.read(key, "Overview")!.text, "# Game\n\n- [ ] Shop\n- [ ] Storms\n- [ ] Lobby\n");
    assert(!library.edit(key, "Missing", {}, ["x"], "x").ok);
    taken();
  });

  await check("a file changed by another program reaches the open note, and an earlier version can be put back", async () => {
    await library.flush();
    taken();
    const file = join(library.vaults.get(key).dir, "Overview.md");
    writeFileSync(file, readFileSync(file, "utf8") + "Added in Obsidian.\r\n");
    library.refresh(key);
    const sent = taken();
    assert.equal(sent[0]?.note?.updates[0]?.clientID, "disk");
    assert(library.read(key, "Overview")!.text.endsWith("- [ ] Lobby\nAdded in Obsidian.\n"));
    await library.flush();
    const versions = library.history(key, "Overview");
    assert.equal(versions[0]!.by, "outside");
    const oldest = versions.at(-1)!;
    assert(library.restore(key, "Overview", oldest.id).ok);
    assert.equal(library.read(key, "Overview")!.text, "# Game\n\n- [ ] Shop\n");
    await library.flush();
    assert.equal(library.history(key, "Overview")[0]!.by, "restore");
    assert(!library.restore(key, "Overview", "1700000000000-user").ok);
    taken();
  });

  await check("renaming a note moves the open note and re-points the links to it", async () => {
    assert((await library.createNote(key, "Systems/Shop", "Sells swords.\n")).ok);
    assert((await library.createNote(key, "Core loop", "Earn, then visit the [[Shop]] or [[Systems/Shop#Prices|prices]].\n")).ok);
    const opened = library.open(key, "Systems/Shop");
    assert(opened.ok);
    taken();
    const renamed = await library.renameNote(key, "Systems/Shop", "Systems/Store");
    assert(renamed.ok);
    const sent = taken();
    assert.deepEqual(sent.find((event) => event.renamed)?.renamed, { from: "Systems/Shop", to: "Systems/Store" });
    assert.equal(sent.at(-1)?.index?.notes.some((note) => note.path === "Systems/Store"), true);
    assert.equal(library.read(key, "Core loop")!.text, "Earn, then visit the [[Store]] or [[Systems/Store#Prices|prices]].\n");
    const still = library.open(key, "Systems/Store");
    assert(still.ok && still.state.epoch === opened.state.epoch, "The open note is the same note under its new name.");
    await library.flush();
    assert.equal(library.vaults.get(key).read("Core loop"), "Earn, then visit the [[Store]] or [[Systems/Store#Prices|prices]].\n");
  });

  await check("moving a whole subsystem keeps links, open editors, history, pins and same-titled rules intact", async () => {
    const plans = new PlanLibrary(join(root, "subsystems", "plans"), () => {});
    const key = "uni:99";
    const branch = "Systems/Diving/Oxygen";
    const dest = "Systems/Equipment/Tanks/Oxygen";
    const drain = `${branch}/Rates/Drain`;
    const next = `${dest}/Rates/Drain`;
    assert((await plans.createNote(key, "Overview", `[[${branch}/Overview|Oxygen]]`)).ok);
    assert((await plans.createNote(key, `${branch}/Overview`, "[[Drain#Cost|hourly rate]]")).ok);
    const created = await plans.createNote(key, "systems/diving/OXYGEN/Rates/Drain", `## Cost\nSee [[${branch}/Overview]]`);
    assert(created.ok && created.path === drain);
    assert((await plans.createNote(key, "HUD", `[[Drain#Cost]] and \`[[Drain]]\``)).ok);
    assert((await plans.createNote(key, "Other/Drain", "Different")).ok);
    assert.equal(plans.read(key, "HUD")?.text, `[[${drain}#Cost]] and \`[[Drain]]\``);
    const opened = plans.open(key, drain);
    assert(opened.ok);
    await plans.pin(key, drain, true);
    await plans.vaults.get(key).snapshot(drain, "Initial", "user");
    for (const invalid of ["Other", `${branch}/Loop`, "assets/data", "..", "a/".repeat(95) + "b"]) {
      assert(!(await plans.moveFolder(key, branch, invalid)).ok, invalid);
    }
    assert((await plans.moveFolder(key, branch, dest)).ok);
    assert(!existsSync(join(plans.vaults.get(key).dir, "Systems/Diving")));
    const moved = plans.open(key, next);
    assert(moved.ok && moved.state.epoch === opened.state.epoch);
    assert.equal(plans.read(key, drain), undefined);
    assert.equal(plans.history(key, next).length, 1);
    assert(plans.index(key).notes.find((note) => note.path === next)?.pinned);
    assert.equal(plans.read(key, `${dest}/Overview`)?.text, `[[${next}#Cost|hourly rate]]`);
    assert.equal(plans.read(key, next)?.text, `## Cost\nSee [[${dest}/Overview]]`);
    assert.equal(plans.read(key, "Other/Drain")?.text, "Different");
    const exported = await exportPlanFolder(plans, key);
    assert.equal(readFileSync(join(exported.dir, "HUD.md"), "utf8"), `[[${next}#Cost]] and \`[[Drain]]\``);
    assert(existsSync(join(exported.dir, `${next}.md`)) && !existsSync(join(exported.dir, `${drain}.md`)));
    assert((await plans.renameNote(key, next, `${dest}/Tests/Boundary/Rate`)).ok);
    assert((await plans.createNote(key, "Info", "## [[Rate#Cost|Oxygen use]]\n`[[Rate]]`")).ok);
    assert((await plans.importDocument(key, "Rate.md", "Unrelated document.", false)).ok);
    assert.equal(plans.read(key, "Info")?.text, `## [[${dest}/Tests/Boundary/Rate#Cost|Oxygen use]]\n\`[[Rate]]\``);
    assert((await plans.deleteNote(key, `${dest}/Tests/Boundary/Rate`)).ok);
    assert(!existsSync(join(plans.vaults.get(key).dir, dest, "Tests")));
    assert(existsSync(join(plans.vaults.get(key).dir, dest, "Overview.md")));
    await plans.flush();
  });

  await check("a document is imported as notes, and a deleted note closes for everyone", async () => {
    const imported = await library.importDocument(key, "STORMBOUND_GAME_SPEC.md", "# Stormbound\n\nIntro.\n\n## Overview\n\nAgain.\n\n## Art: look & feel?\n\nBright.\n", true);
    assert(imported.ok);
    assert.deepEqual(imported.notes, ["Stormbound", "Overview 2", "Art look & feel"], "A name already taken gets a number.");
    const whole = await library.importDocument(key, "ideas.md", "Loose ideas.", false);
    assert(whole.ok && whole.notes[0] === "ideas");
    assert(!(await library.importDocument(key, "empty.md", "  \n", false)).ok);
    taken();
    library.open(key, "ideas");
    const removed = await library.deleteNote(key, "ideas");
    assert(removed.ok);
    const sent = taken();
    assert.equal(sent.find((event) => event.removed)?.removed, "ideas");
    assert.equal(library.open(key, "ideas").ok, false);
    assert((await library.pin(key, "Core loop", true)).ok);
    assert.equal(library.index(key).notes.find((note) => note.path === "Core loop")?.pinned, true);
  });

  await check("clearing a plan deletes every note and source, trashes the vault, and allows starting fresh", async () => {
    const clearKey = "uni:9009";
    assert((await library.createNote(clearKey, "Overview", "# Start\n")).ok);
    assert((await library.createNote(clearKey, "Systems/Combat/Skills", "- [ ] Slash\n")).ok);
    const pic = join(root, "clear-pic.png");
    writeFileSync(pic, Buffer.from([137, 80, 78, 71]));
    assert((await library.vaults.get(clearKey).addAsset(pic, "image/png", true)).ok);
    assert((await library.addSource(clearKey, { kind: "link", title: "Ref", note: "", url: "https://create.roblox.com/docs" })).ok);
    assert(library.open(clearKey, "Overview").ok);
    assert(library.open(clearKey, "Systems/Combat/Skills").ok);
    taken();

    const cleared = await library.clear(clearKey);
    assert(cleared.ok);
    assert.deepEqual({ notes: cleared.notes, sources: cleared.sources }, { notes: 2, sources: 1 });
    const sent = taken();
    assert.deepEqual(sent.filter((event) => event.removed).map((event) => event.removed).sort(), ["Overview", "Systems/Combat/Skills"]);
    const after = sent.at(-1)?.index;
    assert.deepEqual(after, { key: clearKey, notes: [], sources: [], claims: [], ticks: [] });
    assert.equal(library.open(clearKey, "Overview").ok, false);
    assert.equal(library.vaults.get(clearKey).exists, false);

    const trashDir = join(library.vaults.root, ".trash");
    assert(readdirSync(trashDir).length >= 1, "Cleared plan folder is kept in .trash.");
    library.vaults.sweepTrash(Date.now() + 31 * 86_400_000);
    assert.equal(readdirSync(trashDir).length, 0, "Cleared plan folders are swept after retention.");

    const again = await library.clear(clearKey);
    assert(again.ok && again.notes === 0 && again.sources === 0, "Clearing an empty plan succeeds.");

    assert((await library.createNote(clearKey, "Fresh", "# New start\n")).ok);
    assert.equal(library.index(clearKey).notes.find((note) => note.path === "Fresh")?.pinned, true, "First note after clear is pinned.");

    assert((await library.createNote(clearKey, "Systems/Audio/SFX", "Boom\n")).ok);
    assert((await library.vaults.get(clearKey).addAsset(pic, "image/png", true)).ok);
    assert((await library.addSource(clearKey, { kind: "link", title: "Docs", note: "", url: "https://create.roblox.com/docs" })).ok);
    const fallback = await library.vaults.get(clearKey).clearContents();
    assert(fallback.ok);
    assert.deepEqual(library.index(clearKey), { key: clearKey, notes: [], sources: [], claims: [], ticks: [] });
    assert(readdirSync(join(library.vaults.get(clearKey).dir, ".wright", "trash")).length >= 2);
  });

  await library.flush();
  library.dispose();
  console.log("plan: all checks passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}
