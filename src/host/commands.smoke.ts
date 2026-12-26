/** Prompt commands: the built-in prompts, the user's own files, skills as commands, and which name wins. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BUILTIN_PROMPTS, CommandLibrary, RESERVED_COMMAND_NAMES, ensureCommandsFolder, promptCommands, resolveCommand } from "./commands.js";
import { parseHostCommand } from "./protocol.js";

async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  await run();
  console.log(`  ok - ${name}`);
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "wright-command-files-"));
  const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
  const skills = [{ name: "wright-ui", description: "Use when building UI." }, { name: "review", description: "A skill that shares a built-in's name." },
    { name: "status", description: "A skill that shares an app command's name." }, { name: "ship-it", description: "A skill that shares a file's name." }];
  try {
    await check("the reserved names are exactly the app's own commands and their aliases", () => {
      const source = readFileSync(fileURLToPath(new URL("../../app/src/features/composer/slashModel.ts", import.meta.url)), "utf8");
      const list = /export const LOCAL_COMMANDS = \[([\s\S]*?)\] as const/.exec(source)?.[1] ?? "";
      const names = [...list.matchAll(/\{ name: "([a-z0-9-]+)"/g)].map((match) => match[1]!);
      const aliases = [...list.matchAll(/aliases: \[([^\]]*)\]/g)].flatMap((match) => [...match[1]!.matchAll(/"([a-z0-9-]+)"/g)].map((alias) => alias[1]!));
      assert(names.length >= 12, "The app's command list was found.");
      assert(names.includes("goal") && names.includes("compact") && aliases.includes("usage"));
      assert.deepEqual([...names, ...aliases].sort(), [...RESERVED_COMMAND_NAMES].sort());
    });

    await check("built-in prompts name only the tools they declare, and never a reserved name", () => {
      for (const prompt of BUILTIN_PROMPTS) {
        assert(!RESERVED_COMMAND_NAMES.includes(prompt.name), prompt.name);
        assert(prompt.description.length > 0 && prompt.description.length <= 80, `${prompt.name}: a description that fits one line of the menu`);
        for (const text of [prompt.prompt(""), prompt.prompt("the shop")]) {
          const named = new Set(text.match(/\b[a-z]+(?:_[a-z]+)+\b/g) ?? []);
          for (const tool of named) assert(prompt.tools.includes(tool), `/${prompt.name} names ${tool} without declaring it`);
        }
        for (const tool of prompt.tools) assert(prompt.prompt("x").includes(tool) || prompt.prompt("").includes(tool), `/${prompt.name} declares ${tool} but never names it`);
        assert(prompt.prompt("the shop door").includes("the shop door"), `/${prompt.name} carries what was typed word for word`);
      }
      assert.deepEqual(BUILTIN_PROMPTS.filter((prompt) => prompt.readOnly).map((prompt) => prompt.name), ["review"], "Only /review is forced to read only.");
    });

    await check("the user's files become commands; unusable ones are skipped with a reason", () => {
      write("ship-it.md", "---\ndescription: Final pass before publishing\nargument-hint: \"[area]\"\n---\nDo a final pass on $ARGUMENTS and list what is left.\n");
      write("standup.md", "Summarise what this chat did today.\nKeep it to five lines.\n");
      write("Status.md", "Mine.");
      write("review.md", "Mine.");
      write("Bad Name.md", "Mine.");
      write("empty.md", "---\ndescription: nothing\n---\n");
      write("huge.md", "x".repeat(17_000));
      write("notes.txt", "Not a command.");
      write("README.md", "Not a command either.");
      mkdirSync(join(dir, "folder.md"));
      const library = new CommandLibrary(dir);
      library.refresh();
      assert.deepEqual(library.list().map((command) => command.name), ["ship-it", "standup"]);
      assert.deepEqual(library.list()[0], { name: "ship-it", description: "Final pass before publishing", argumentHint: "[area]", body: "Do a final pass on $ARGUMENTS and list what is left." });
      assert.equal(library.list()[1]!.description, "Summarise what this chat did today.", "Without a description the first line is shown.");
      assert.equal(library.list()[1]!.argumentHint, undefined);
      const problems = library.problems().join("\n");
      for (const expected of [/"Status\.md" was skipped: \/status is one of Wright's own commands/, /"review\.md" was skipped: \/review is a built-in command/,
        /"Bad Name\.md" was skipped: name the file/, /"empty\.md" was skipped: it has no text/, /"huge\.md" was skipped: keep it under 16,000/, /"folder\.md" was skipped/]) assert.match(problems, expected);
      assert(!/notes\.txt|README/.test(problems), "Other files are ignored without comment.");
    });

    await check("a link out of the folder is not followed", () => {
      const outside = join(dir, "..", `wright-outside-${process.pid}.md`);
      writeFileSync(outside, "Secret text.");
      try {
        try { symlinkSync(outside, join(dir, "linked.md")); } catch { return; } // Windows without the privilege cannot make one.
        const library = new CommandLibrary(dir);
        library.refresh();
        assert(!library.list().some((command) => command.name === "linked"));
      } finally { rmSync(outside, { force: true }); rmSync(join(dir, "linked.md"), { force: true }); }
    });

    const library = new CommandLibrary(dir);
    await check("the list is built-in prompts, then the user's files, then skills; an earlier kind keeps a shared name", () => {
      const state = promptCommands(library, skills);
      assert.deepEqual(state.commands.map((command) => `${command.source}:${command.name}`),
        [...BUILTIN_PROMPTS.map((prompt) => `prompt:${prompt.name}`), "custom:ship-it", "custom:standup", "skill:wright-ui"]);
      assert.equal(state.userDir, dir);
      assert(state.problems.length >= 5);
      assert.deepEqual(promptCommands(new CommandLibrary(null), []).commands.map((command) => command.source), BUILTIN_PROMPTS.map(() => "prompt"));
    });

    await check("a command expands around what was typed", () => {
      const custom = resolveCommand("ship-it", "the shop $& all", library, skills);
      assert(custom.ok && custom.source === "custom" && !custom.readOnly);
      assert.equal(custom.ok && custom.text, "Do a final pass on the shop $& all and list what is left.", "$ARGUMENTS is replaced literally.");
      const appended = resolveCommand("standup", "for the lobby", library, skills);
      assert.equal(appended.ok && appended.text, "Summarise what this chat did today.\nKeep it to five lines.\n\nfor the lobby", "Without the placeholder the words go at the end.");
      const bare = resolveCommand("standup", "", library, skills);
      assert.equal(bare.ok && bare.text, "Summarise what this chat did today.\nKeep it to five lines.");
      const skill = resolveCommand("wright-ui", "a shop menu", library, skills);
      assert(skill.ok && skill.source === "skill" && /load_skill/.test(skill.text) && /"wright-ui"/.test(skill.text) && skill.text.endsWith("The request: a shop menu"));
      const review = resolveCommand("review", "", library, skills);
      assert(review.ok && review.source === "prompt" && review.readOnly, "/review is the built-in prompt, not the skill or file of that name.");
      const remember = resolveCommand("remember", "", library, skills);
      assert(!remember.ok && /after \/remember/.test(remember.error));
      assert(resolveCommand("remember", "Coins save every 60 seconds", library, skills).ok);
      for (const name of ["status", "goal", "compact", "no-such-command"]) assert(!resolveCommand(name, "x", library, skills).ok, `/${name} is not a prompt command`);
    });

    await check("a file added later is found without a restart", () => {
      write("later.md", "Do the later thing.");
      assert(resolveCommand("later", "", library, skills).ok);
      assert(promptCommands(library, skills).commands.some((command) => command.name === "later"));
    });

    await check("the commands folder is created with a README that is never overwritten", async () => {
      const fresh = join(dir, "made", "commands");
      assert.equal(await ensureCommandsFolder(fresh), fresh);
      assert.match(readFileSync(join(fresh, "README.md"), "utf8"), /ship-it\.md. becomes .\/ship-it/);
      writeFileSync(join(fresh, "README.md"), "My notes.");
      await ensureCommandsFolder(fresh);
      assert.equal(readFileSync(join(fresh, "README.md"), "utf8"), "My notes.");
      assert(existsSync(fresh));
      await assert.rejects(ensureCommandsFolder(null));
    });

    await check("the host accepts a run with a command name and refuses a malformed one", () => {
      const run = (extra: Record<string, unknown>) => parseHostCommand(JSON.stringify({ id: "1", type: "run", threadId: "t", text: "", ...extra }));
      assert(run({ command: "playtest" }) && run({ command: "wright-ui" }) && run({}));
      assert.equal(run({ command: "Bad Name" }), null);
      assert.equal(run({ command: "../etc" }), null);
      assert.equal(run({ command: 7 }), null);
      const parse = (body: Record<string, unknown>) => parseHostCommand(JSON.stringify({ id: "1", ...body }));
      assert(parse({ type: "get_commands" }) && parse({ type: "open_commands_folder" }) && parse({ type: "compact_thread", threadId: "t" }));
      assert.equal(parse({ type: "compact_thread", threadId: "t", instructions: "x".repeat(2_001) }), null);
      assert(parse({ type: "goal", threadId: "t", action: "set", objective: "Finish the shop" }) && parse({ type: "goal", threadId: "t", action: "pause" }));
      assert.equal(parse({ type: "goal", threadId: "t", action: "set", objective: "  " }), null);
      assert.equal(parse({ type: "goal", threadId: "t", action: "set", objective: "x".repeat(4_001) }), null);
      assert.equal(parse({ type: "goal", threadId: "t", action: "finish" }), null);
      assert.equal(parse({ type: "goal", threadId: "t", action: "resume", access: "root" }), null);
    });
    console.log("\nPrompt commands passed.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
