// Skills: discovery, limits, the licence gate, section loading, the tool and the prompt list.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSystemPrompt } from "../../agent/systemPrompt.js";
import type { ToolResult } from "../../agent/types.js";
import { parseHostCommand } from "../../host/protocol.js";
import { createBulkTools } from "../roblox/bulk-tools.js";
import { REQUIRED_SKILLS, buildGuidance } from "../roblox/guidance.js";
import { createSkillTools, openSkillsFolder, resolveBundledSkillsDir, skillIndex } from "./index.js";
import { MAX_LOAD_CHARS, SkillLibrary, splitFrontMatter, splitSections } from "./library.js";

let passed = 0;
async function check(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
  await run();
  passed++;
  console.log(`  ok   - ${name}`);
}

const repoSkills = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "skills");

function skill(root: string, path: string, front: string, body = "# Title\n\nBody text.", references: Record<string, string> = {}): void {
  const dir = join(root, path);
  mkdirSync(join(dir, "references"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\n${front}\n---\n\n${body}\n`);
  for (const [name, text] of Object.entries(references)) writeFileSync(join(dir, "references", name), text);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "wright-skills-"));
  try {
    // ── Parsing ──
    await check("front matter is split from the body", () => {
      const { meta, body } = splitFrontMatter("---\nname: a-skill\ndescription: \"Use when: testing\"\n---\n\n# A\n\ntext");
      assert.equal(meta.name, "a-skill");
      assert.equal(meta.description, "Use when: testing");
      assert.equal(body, "# A\n\ntext");
      assert.deepEqual(splitFrontMatter("no front matter").meta, {});
      assert.deepEqual(splitFrontMatter("---\n: [broken\n---\nbody").meta, {});
    });
    await check("sections split on second-level headings, not inside code fences", () => {
      const { preamble, sections } = splitSections("# Doc\n\nintro\n\n## 1. First\none\n```md\n## not a heading\n```\n## 5a. Grids\ntwo\n## Projectiles\nthree\n### deeper\nstill three");
      assert.equal(preamble, "# Doc\n\nintro");
      assert.deepEqual(sections.map((section) => [section.number, section.title]), [["1", "1. First"], ["5a", "5a. Grids"], [undefined, "Projectiles"]]);
      assert.match(sections[0]!.text, /## not a heading/);
      assert.match(sections[2]!.text, /still three/);
    });

    // ── Discovery ──
    const bundled = join(dir, "bundled");
    const user = join(dir, "user");
    skill(bundled, "wright/wright-demo", 'name: wright-demo\ndescription: "Use when demonstrating."', "# Demo\n\nQuick reference.", {
      "full.md": "# Demo reference\n\n## 1. Alpha\nalpha text\n\n## 2. Beta\nbeta text\n\n## Gamma rays\ngamma text\n",
    });
    skill(bundled, "pack/core/pack-skill", 'name: pack-skill\ndescription: "Use when packing."', "Uses execute_luau to do things.");
    writeFileSync(join(bundled, "pack", "VENDOR.json"), "{}");
    writeFileSync(join(bundled, "pack", "LICENSE"), "MIT License");
    skill(bundled, "unlicensed/core/secret-skill", 'name: secret-skill\ndescription: "Use never."');
    writeFileSync(join(bundled, "unlicensed", "VENDOR.json"), "{}");
    skill(user, "my-style", 'name: my-style\ndescription: "Use when styling\n  my game."', "- Rule one.");
    skill(user, "wright-demo", 'name: wright-demo\ndescription: "Use when shadowing a built-in."');
    skill(user, "no-description", "name: no-description");
    skill(user, "Bad Name!", 'description: "Use when the folder name is not a valid skill name."');
    skill(user, "huge", 'name: huge\ndescription: "Use when too long."', "x".repeat(30_000));
    skill(user, "big-reference", 'name: big-reference\ndescription: "Use when a reference is long."', "Body.", {
      "full.md": `## One\n${"a".repeat(30_000)}\n\n## Two\n${"b".repeat(30_000)}\n\n## Three\n${"c".repeat(50_000)}\n`,
      "extra.md": "No headings here, just notes.",
    });

    const library = new SkillLibrary({ bundledDir: bundled, userDir: user });
    library.refresh();
    const names = library.list().map((entry) => entry.name);

    await check("skills are found in both folders and grouped", () => {
      assert.deepEqual(names, ["wright-demo", "pack-skill", "big-reference", "my-style"]);
      const byName = Object.fromEntries(library.list().map((entry) => [entry.name, entry]));
      assert.equal(byName["wright-demo"]!.group, "Wright");
      assert.equal(byName["wright-demo"]!.source, "wright");
      assert.equal(byName["pack-skill"]!.group, "Pack · Core");
      assert.equal(byName["pack-skill"]!.source, "vendored");
      assert.equal(byName["my-style"]!.group, "Your skills");
      assert.equal(byName["my-style"]!.description, "Use when styling my game.");
    });
    await check("a vendored pack without its licence is not loaded", () => {
      assert.ok(!names.includes("secret-skill"));
      assert.ok(library.problems().some((problem) => /unlicensed.*LICENSE/.test(problem)));
    });
    await check("unusable user skills are skipped with a reason each", () => {
      const problems = library.problems().join("\n");
      assert.match(problems, /"wright-demo" has the name of a built-in skill/);
      assert.match(problems, /"no-description".*description/);
      assert.match(problems, /"Bad Name!".*lowercase/);
      assert.match(problems, /"huge".*longer than 24,000/);
    });
    await check("a skill added later is picked up by the next refresh", () => {
      skill(user, "added-later", 'name: added-later\ndescription: "Use when added after start."');
      library.refresh();
      assert.ok(library.has("added-later"));
    });
    await check("a linked folder is never followed", () => {
      const outside = join(dir, "outside");
      skill(outside, "escaped", 'name: escaped\ndescription: "Use when escaping."');
      try {
        symlinkSync(join(outside, "escaped"), join(user, "escaped"), "junction");
      } catch {
        return; // Links cannot be made here; nothing to prove.
      }
      library.refresh();
      assert.ok(!library.has("escaped"));
    });
    await check("missing folders mean no skills, not an error", () => {
      const empty = new SkillLibrary({ bundledDir: join(dir, "nope"), userDir: null });
      empty.refresh();
      assert.deepEqual(empty.list(), []);
    });

    // ── Loading ──
    await check("the quick reference lists the reference sections", async () => {
      const loaded = await library.load("wright-demo");
      assert.ok(loaded.ok);
      assert.match(loaded.text, /^Skill wright-demo \(Wright\)\./);
      assert.match(loaded.text, /Quick reference\./);
      assert.match(loaded.text, /- 1\. Alpha \(\d+ characters\)\n- 2\. Beta/);
      assert.ok(!loaded.text.includes("alpha text"));
    });
    await check("sections load by number or by part of the title", async () => {
      const loaded = await library.load("wright-demo", ["2", "gamma"]);
      assert.ok(loaded.ok);
      assert.equal(loaded.sections, 2);
      assert.ok(loaded.text.includes("beta text") && loaded.text.includes("gamma text") && !loaded.text.includes("alpha text"));
      const byNumber = await library.load("wright-demo", ["§1"]);
      assert.ok(byNumber.ok && byNumber.text.includes("alpha text") && !byNumber.text.includes("beta text"));
    });
    await check("unknown skills and sections are refused with what exists", async () => {
      const unknown = await library.load("wright");
      assert.ok(!unknown.ok && /Closest: wright-demo/.test(unknown.error));
      const section = await library.load("wright-demo", ["zeta"]);
      assert.ok(!section.ok && /1\. Alpha; 2\. Beta; Gamma rays/.test(section.error));
      const partial = await library.load("wright-demo", ["1", "zeta"]);
      assert.ok(partial.ok && /No section matched: "zeta"/.test(partial.text));
    });
    await check("one load stays within the size cap and names what was left out", async () => {
      const loaded = await library.load("big-reference", ["all"]);
      assert.ok(loaded.ok);
      assert.ok(loaded.text.length <= MAX_LOAD_CHARS + 600, `got ${loaded.text.length}`);
      assert.match(loaded.text, /Not included.*: Two; Three./);
      const cut = await library.load("big-reference", ["Three"]);
      assert.ok(cut.ok && /Section cut at 40,000 characters/.test(cut.text));
      assert.ok(cut.text.length <= MAX_LOAD_CHARS + 600);
    });
    await check("a reference without headings is one section named after its file", async () => {
      const loaded = await library.load("big-reference", ["Extra"]);
      assert.ok(loaded.ok && loaded.text.includes("just notes"));
    });
    await check("vendored skills that name other tools get the translation note", async () => {
      const loaded = await library.load("pack-skill");
      assert.ok(loaded.ok && /use your own: run_luau for execute_luau/.test(loaded.text));
      const own = await library.load("my-style");
      assert.ok(own.ok && !/written for other tool sets/.test(own.text));
    });

    // ── Tool ──
    const disabled = new Set<string>();
    const [tool] = createSkillTools(library, () => disabled);
    const run = async (params: Record<string, unknown>) => await tool!.execute(params as never) as ToolResult;
    await check("load_skill is a read at every access mode", () => {
      assert.equal(tool!.name, "load_skill");
      assert.equal(tool!.risk, "read");
      assert.equal(tool!.readOnly, true);
    });
    await check("load_skill returns the guide untruncated and marked as guidance", async () => {
      const result = await run({ name: "wright-demo" });
      assert.ok(result.ok);
      assert.ok(result.display.startsWith("__noTruncate__Skill wright-demo"));
      assert.match(result.display, /A skill is guidance/);
      const sections = await run({ name: "Wright-Demo", sections: ["1"] });
      assert.ok(sections.ok && sections.display.includes("alpha text"));
    });
    await check("load_skill validates names and section counts", () => {
      assert.match(tool!.validate!({ name: "../etc/passwd" }) ?? "", /skill name/);
      assert.match(tool!.validate!({ name: "wright-demo", sections: Array.from({ length: 13 }, (_, index) => String(index)) }) ?? "", /at most 12/);
      assert.equal(tool!.validate!({ name: "wright-demo", sections: ["1"] }), null);
    });
    await check("names loads several quick references in one call", async () => {
      const result = await run({ names: ["wright-demo", "pack-skill"] });
      assert.ok(result.ok && result.display.includes("Skill wright-demo") && result.display.includes("Skill pack-skill"));
      assert.deepEqual((result.data as { skills: string[] }).skills, ["wright-demo", "pack-skill"]);
      assert.equal(tool!.validate!({ names: ["wright-demo", "pack-skill"] }), null);
      assert.match(tool!.validate!({ names: ["a", "b", "c"] }) ?? "", /at most 2/);
      assert.match(tool!.validate!({ names: ["wright-demo", "pack-skill"], sections: ["1"] }) ?? "", /with name/);
      assert.match(tool!.validate!({}) ?? "", /Pass names/);
      const partly = await run({ names: ["wright-demo", "no-such-skill"] });
      assert.ok(partly.ok && partly.display.includes("Skill wright-demo") && /no-such-skill/.test(partly.display));
    });
    await check("a skill switched off stops loading at once", async () => {
      disabled.add("wright-demo");
      const result = await run({ name: "wright-demo" });
      assert.ok(!result.ok && result.code === "skill_disabled");
      assert.ok(!skillIndex(library, disabled).some((entry) => entry.name === "wright-demo"));
      disabled.clear();
    });
    await check("one request loads at most three optional skills; more of one it has, a required one or the user's own are free", async () => {
      const limits = join(dir, "limits");
      for (const name of ["alpha-skill", "beta-skill", "gamma-skill", "delta-skill", "guided-skill"]) {
        skill(join(limits, "bundled"), `wright/${name}`, `name: ${name}\ndescription: "Use when testing the limit."`, "# Guide\n\nQuick reference.", { "full.md": "# Reference\n\n## 1. One\none text\n" });
      }
      skill(join(limits, "user"), "mine", 'name: mine\ndescription: "Use when it is mine."');
      const scoped = new SkillLibrary({ bundledDir: join(limits, "bundled"), userDir: join(limits, "user") });
      scoped.refresh();
      const [limited] = createSkillTools(scoped, () => new Set(), ["guided-skill"]);
      const inRun = (runId: string) => async (params: Record<string, unknown>) => await limited!.execute(params as never, { runId } as never) as ToolResult;
      const first = inRun("run-1");
      assert.ok((await first({ names: ["alpha-skill", "beta-skill"] })).ok);
      const third = await first({ names: ["gamma-skill", "delta-skill"] });
      assert.ok(third.ok && third.display.includes("Skill gamma-skill") && !third.display.includes("Skill delta-skill"));
      assert.match(third.display, /Not loaded: delta-skill\. This request already loaded alpha-skill, beta-skill, gamma-skill/);
      const refused = await first({ name: "delta-skill" });
      assert.ok(!refused.ok && refused.code === "skill_limit");
      assert.ok((await first({ name: "alpha-skill", sections: ["1"] })).ok, "sections of a skill the request has");
      assert.ok((await first({ names: ["beta-skill"] })).ok, "a skill the request has, again");
      const exempt = await first({ names: ["guided-skill", "mine"] });
      assert.ok(exempt.ok && exempt.display.includes("Skill guided-skill") && exempt.display.includes("Skill mine"), "a skill the instructions require, and one the user wrote");
      assert.ok((await inRun("run-2")({ name: "delta-skill" })).ok, "the next request starts over");
    });

    // ── Prompt ──
    await check("the system prompt lists enabled skills by group, and only with the tool", () => {
      const listing = skillIndex(library, new Set(["pack-skill"]));
      const prompt = buildSystemPrompt([tool!], { skills: listing });
      assert.match(prompt, /# Skills\n/);
      assert.match(prompt, /Wright:\n- wright-demo: Use when demonstrating\./);
      assert.match(prompt, /Your skills:\n- added-later/);
      assert.match(prompt, /written by the user/);
      assert.match(prompt, /a follow-up message usually needs none/);
      assert.ok(!prompt.includes("pack-skill"));
      assert.ok(!buildSystemPrompt([], { skills: listing }).includes("# Skills"));
      assert.ok(!buildSystemPrompt([tool!], { skills: [] }).includes("# Skills"));
    });

    // ── Host commands and the user's folder ──
    await check("the two skill commands parse", () => {
      assert.equal(parseHostCommand(JSON.stringify({ id: "1", type: "get_skills" }))?.type, "get_skills");
      assert.equal(parseHostCommand(JSON.stringify({ id: "1", type: "open_skills_folder" }))?.type, "open_skills_folder");
    });
    await check("opening the folder creates it with a README and never overwrites one", async () => {
      const fresh = join(dir, "fresh-user");
      assert.equal(await openSkillsFolder(fresh, false), fresh);
      assert.match(readFileSync(join(fresh, "README.md"), "utf8"), /^# Your skills/);
      writeFileSync(join(fresh, "README.md"), "mine");
      await openSkillsFolder(fresh, false);
      assert.equal(readFileSync(join(fresh, "README.md"), "utf8"), "mine");
      const scanned = new SkillLibrary({ userDir: fresh });
      scanned.refresh();
      assert.deepEqual(scanned.list(), []);
      await assert.rejects(openSkillsFolder(null, false), /no skills folder/);
    });

    // ── The skills that ship ──
    await check("the shipped folder is found from the host's entry point", () => {
      assert.equal(resolveBundledSkillsDir(join(repoSkills, "..", "src", "host", "main.ts"), ""), repoSkills);
      assert.equal(resolveBundledSkillsDir(join(repoSkills, "..", "wright-host.cjs"), ""), repoSkills);
      assert.equal(resolveBundledSkillsDir(join(dir, "elsewhere", "main.js"), ""), null);
    });
    const shipped = new SkillLibrary({ bundledDir: repoSkills });
    shipped.refresh();
    await check("every shipped skill loads cleanly", () => {
      assert.deepEqual(shipped.problems(), []);
      const list = shipped.list();
      const own = list.filter((entry) => entry.source === "wright").map((entry) => entry.name);
      assert.deepEqual(own, ["wright-assets", "wright-building", "wright-cloud", "wright-debugging", "wright-icon-art", "wright-modules", "wright-planning", "wright-playtesting", "wright-profiling", "wright-research", "wright-scripts", "wright-tools", "wright-ui", "wright-verification"]);
      assert.equal(list.filter((entry) => entry.source === "vendored").length, 27);
      for (const entry of list) {
        assert.ok(entry.description.length >= 40 && entry.description.length <= 240, `${entry.name}: description length ${entry.description.length}`);
        assert.ok(entry.chars <= (entry.source === "wright" ? 4_000 : 6_000), `${entry.name}: quick reference is ${entry.chars} characters`);
      }
    });
    await check("every skill the guidance tells the model to load is exempt from the limit, and ships", () => {
      const named = new Set([...buildGuidance(true, true).matchAll(/\bload ((?:wright|roblox)-[a-z-]+)/g)].map((match) => match[1]!));
      assert.deepEqual([...named].sort(), [...REQUIRED_SKILLS].sort());
      for (const name of REQUIRED_SKILLS) assert.ok(shipped.has(name), `${name} is not a shipped skill`);
    });
    await check("Roblox asset rules are always on and the asset skill links to the official policies", async () => {
      const guidance = buildGuidance();
      assert.match(guidance, /rights to use it and license it to Roblox/);
      assert.match(guidance, /maturity rating does not clear the upload itself/);
      assert.match(guidance, /QR-lookalike graphics/);
      assert.match(guidance, /wait for Approved before using a new upload/);
      const assets = await shipped.load("wright-assets", ["6"]);
      assert.ok(assets.ok);
      assert.match(assets.text, /https:\/\/about\.roblox\.com\/community-standards/);
      assert.match(assets.text, /https:\/\/create\.roblox\.com\/docs\/cloud\/guides\/usage-assets/);
      assert.match(assets.text, /Audio-Upload-License-Agreement/);
    });
    await check("z-fighting prevention is in the always-on guidance and the building skills", async () => {
      const guidance = buildGuidance();
      assert.match(guidance, /z-fighting/i);
      assert.match(guidance, /same plane facing the same way/);
      assert.match(guidance, /0\.01 studs/);
      const building = await shipped.load("wright-building");
      assert.ok(building.ok);
      assert.match(building.text, /visible faces overlapping in the same plane/);
      assert.match(building.text, /Decal, Texture or SurfaceGui/);
      const verification = await shipped.load("wright-verification");
      assert.ok(verification.ok);
      assert.match(verification.text, /z-fighting/i);
    });
    await check("lighting is taught where builds are made", async () => {
      const building = await shipped.load("wright-building");
      assert.ok(building.ok);
      assert.match(building.text, /Ambient` and `OutdoorAmbient` are never left default grey/);
      const lighting = await shipped.load("wright-building", ["9"]);
      assert.ok(lighting.ok);
      assert.match(lighting.text, /## 9\. Lighting/);
      assert.match(lighting.text, /Atmosphere\.Density/);
      const verification = await shipped.load("wright-verification");
      assert.ok(verification.ok);
      assert.match(verification.text, /Flat grey light/);
    });
    await check("screen design is optional guidance, with Studio details available on demand", async () => {
      assert.ok(!REQUIRED_SKILLS.includes("wright-ui"));
      const guidance = buildGuidance();
      assert.match(guidance, /Default to Frame/);
      assert.match(guidance, /CanvasGroup \+ UICorner/);
      assert.match(guidance, /matching UICorner directly to that ImageLabel/);
      assert.match(guidance, /ZIndexBehavior "Sibling"/);
      assert.match(guidance, /Match AnchorPoint/);
      assert.match(guidance, /Mandatory: use Scale only/);
      assert.match(guidance, /UDim2\.fromScale/);
      assert.match(guidance, /Rotation still pivots around the element's center/);
      const quick = await shipped.load("wright-ui");
      assert.ok(quick.ok);
      assert.ok(quick.text.length < 2_000, "the default UI skill should fit in a short tool result");
      assert.match(quick.text, /CanvasGroup/);
      assert.match(quick.text, /AnchorPoint/);
      assert.match(quick.text, /Scale only/);
      const reference = await shipped.load("wright-ui", ["all"]);
      assert.ok(reference.ok && !reference.text.includes("[Section cut at"));
      for (const term of ["CanvasGroup", "GroupTransparency", "QualityLevel", "AnchorPoint", "AutomaticSize", "Rotation", "ScreenInsets", "LocalScript", "ui_layout_check", "ui_click"]) {
        assert.ok(reference.text.includes(term), term);
      }
    });
    await check("the excluded upstream skills did not ship, and the licence did", () => {
      assert.ok(!shipped.has("roblox-studio-mcp") && !shipped.has("roblox-collaboration-mode"));
      assert.ok(existsSync(join(repoSkills, "roblox-brain", "LICENSE")));
      const manifest = JSON.parse(readFileSync(join(repoSkills, "roblox-brain", "VENDOR.json"), "utf8")) as { commit: string; files: Record<string, string> };
      assert.match(manifest.commit, /^[a-f0-9]{40}$/);
      assert.equal(Object.keys(manifest.files).length, 54);
    });
    // "all" stops at the per-call limit; a long reference is read one numbered section at a time.
    const wholeReference = async (name: string) => {
      const parts: string[] = [];
      for (let number = 1; number <= 40; number++) {
        const section = await shipped.load(name, [String(number)]);
        if (!section.ok) break;
        parts.push(section.text);
      }
      return { ok: parts.length > 0, text: parts.join("\n\n") };
    };
    await check("every Wright skill names only tools that exist, and has a reference", async () => {
      const known = new Set(["get_tree", "get_children", "get_properties", "get_properties_tree", "read_script", "grep", "list_scripts", "write_script",
        "create_script", "patch_script", "create_instance", "set_property", "reparent_instance", "delete_instance", "transform_instance", "create_ui_tree",
        "batch_ops", "scan_scripts", "scan_script", "get_studio_mode", "start_playtest", "stop_playtest", "get_playtest_output", "run_luau", "insert_asset",
        "get_selection", "screenshot", "send_input", "ui_snapshot", "ui_click", "ui_layout_check", "find_z_fighting", "wait", "multi", "search_roblox_docs", "read_roblox_docs", "search_devforum",
        "read_devforum_topic", "read_devforum_post", "remember_project", "load_skill", "update_todos", "read_plan", "update_plan", "finish_plan",
        "search_assets", "get_asset_details", "get_asset_thumbnail", "list_upload_files", "upload_asset", "search_modules", "install_module", "generate_image", "find_saved_images",
        "generate_mesh", "generate_material", "generate_animation",
        "read_analytics", "read_funnel", "read_feedback", "read_shop", "change_shop_item",
        "performance_snapshot", "profile_performance", "inspect_performance", "compare_performance"]);
      // Names quoted as belonging to other tool sets, in the translation table.
      const foreign = new Set(["execute_luau", "run_code", "screen_capture"]);
      for (const entry of shipped.list().filter((candidate) => candidate.source === "wright")) {
        const quick = await shipped.load(entry.name);
        const full = await wholeReference(entry.name);
        assert.ok(quick.ok && full.ok, `${entry.name} has no reference`);
        for (const match of `${quick.text}\n${full.text}`.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
          assert.ok(known.has(match[1]!) || foreign.has(match[1]!), `${entry.name} names an unknown tool: ${match[1]}`);
        }
        for (const match of quick.text.matchAll(/`((?:wright|roblox)-[a-z-]+)`/g)) {
          assert.ok(shipped.has(match[1]!), `${entry.name} points at a missing skill: ${match[1]}`);
        }
      }
    });
    await check("every UI tree in a Wright skill is one create_ui_tree accepts", async () => {
      const create = createBulkTools({} as never, undefined, () => null).find((candidate) => candidate.name === "create_ui_tree")!;
      type Node = { class: string; name?: string; props?: Record<string, unknown>; children?: Node[] };
      let trees = 0;
      for (const entry of shipped.list().filter((candidate) => candidate.source === "wright")) {
        const full = await wholeReference(entry.name);
        assert.ok(full.ok);
        for (const block of full.text.matchAll(/```json\n([\s\S]*?)```/g)) {
          let tree: unknown;
          try { tree = JSON.parse(block[1]!); } catch (error) { assert.fail(`${entry.name}: a json block does not parse: ${(error as Error).message}`); }
          const root = (tree as { tree?: unknown }).tree ?? tree;
          if (!root || typeof root !== "object" || typeof (root as Node).class !== "string") continue;
          trees++;
          assert.equal(create.validate!({ tree: root as never }), null, `${entry.name}: ${(root as Node).name}`);
        }
      }
      assert.ok(trees > 0, "no UI examples exercised the schema");
    });
    await check("the whole skill list fits a small share of the prompt", () => {
      const prompt = buildSystemPrompt([tool!], { skills: skillIndex(shipped, new Set()) });
      const section = prompt.slice(prompt.indexOf("# Skills"), prompt.indexOf("# Roblox Studio workflow") > 0 ? prompt.indexOf("# Roblox Studio workflow") : undefined);
      assert.ok(section.length < 9_000, `skills section is ${section.length} characters`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nskills.smoke: ${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
