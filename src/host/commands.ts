/**
 * Slash commands whose text is sent to the agent: prompts that ship with
 * Wright, every enabled skill, and Markdown files the user keeps in
 * <data>/commands. Nothing here is ever run: a command is words placed around
 * what the user typed after it.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { splitFrontMatter } from "../tools/skills/library.js";
import type { PromptCommandInfo, PromptCommandState } from "./protocol.js";

/**
 * Names the app answers itself (LOCAL_COMMANDS in app/src/features/composer/slashModel.ts,
 * with their aliases). A prompt, a skill or a file of the user's can never take one.
 */
export const RESERVED_COMMAND_NAMES: readonly string[] = [
  "new", "rename", "stop", "status", "usage", "compact", "goal", "changes", "plan", "tasks", "settings", "rules", "help", "studio", "resync", "uploads", "signature", "sig",
];

export interface BuiltinPrompt {
  name: string;
  description: string;
  argumentHint?: string;
  /** Refused without words after the name. */
  needsArgument?: string;
  /** The run gets no tool that changes Studio, whatever mode the chat is in. */
  readOnly?: boolean;
  /** The run is a Plan mode run, whatever mode the chat is in: it writes the plan and nothing in Studio. */
  planMode?: boolean;
  /** Every tool the prompt names. The tests check each one exists. */
  tools: readonly string[];
  prompt: (argument: string) => string;
}

export const BUILTIN_PROMPTS: readonly BuiltinPrompt[] = [
  {
    name: "playtest",
    argumentHint: "[what to check]",
    description: "Play the game as a player and report what works and what errors",
    tools: ["get_studio_mode", "start_playtest", "ui_snapshot", "ui_click", "send_input", "screenshot", "get_playtest_output", "stop_playtest"],
    prompt: (focus) => [
      `Playtest the game and report what happens. ${focus ? `Check this in particular: ${focus}` : "Nothing specific was asked for, so check what this chat last worked on; if that is nothing, check that the game starts and its main screen works."}`,
      "1. Call get_studio_mode. Use a playtest that is already running; otherwise call start_playtest in \"play\" mode.",
      "2. Act as a player would. ui_snapshot lists what is on screen, ui_click presses a button, send_input moves the character or types. Take one screenshot of anything that looks wrong.",
      "3. Read get_playtest_output for errors and warnings, including ones from before you acted.",
      "4. Call stop_playtest if you started the playtest.",
      "5. Report what you did, what worked, and each problem with the script and line it came from. Change nothing in this run: say what you would fix.",
    ].join("\n"),
  },
  {
    name: "fix",
    argumentHint: "[the error or what is wrong]",
    description: "Find the cause of an error, fix it and prove the fix",
    tools: ["get_studio_mode", "get_playtest_output", "scan_scripts", "start_playtest", "read_script", "patch_script", "stop_playtest"],
    prompt: (problem) => [
      problem ? `Something is broken. Find the cause, fix it and prove the fix. The problem: ${problem}` : "Something is broken and it was not described. Find it, fix it and prove the fix.",
      "1. Get evidence before changing anything. If get_studio_mode shows a playtest running, read get_playtest_output. Otherwise call scan_scripts for diagnostics, and if that shows nothing, start_playtest, reproduce the problem and read the output.",
      "2. Read every script the evidence points to with read_script before editing it.",
      "3. Fix the cause, not the symptom, with the smallest patch_script change that does it.",
      "4. Prove it: playtest again, confirm in get_playtest_output that the error is gone and nothing new appeared, then stop_playtest.",
      "5. Report the cause, the change and the proof. If you could not reproduce the problem, say so and what you checked.",
    ].join("\n"),
  },
  {
    name: "review",
    argumentHint: "[scripts or area]",
    description: "Read-only review of scripts for bugs and exploits. Changes nothing",
    readOnly: true,
    tools: ["get_selection", "list_scripts", "read_script"],
    prompt: (scope) => [
      `Review code and report what you find. This run is read only: change nothing. ${scope ? `Review this: ${scope}` : "Review the scripts this chat changed. If it changed none, review what is selected in Studio (get_selection); if nothing is selected, call list_scripts and review the scripts that hold game logic."}`,
      "Read each script in full with read_script. Look for:",
      "- Errors at run time: nil access, wrong API use, a yield that can hang, WaitForChild with no timeout.",
      "- Exploits: a RemoteEvent or RemoteFunction handler on the server that trusts values the client sent (amounts, prices, targets, positions), with no validation or rate limit.",
      "- Leaks and waste: connections never disconnected, loops with no task.wait, work repeated every frame.",
      "- Data loss: DataStore calls with no pcall, no retry, or saving only when the player leaves.",
      "- Deprecated calls: wait, spawn, delay.",
      "List findings most serious first. For each: the script's path, the line, why it matters, and the exact change that fixes it. If nothing serious turned up, say so in one line.",
    ].join("\n"),
  },
  {
    name: "explain",
    argumentHint: "[question]",
    description: "Explain the instance or script selected in Studio",
    tools: ["get_selection", "read_script", "get_properties", "get_children", "grep"],
    prompt: (question) => [
      `Explain what is selected in Studio, or what I referenced with @. ${question ? `My question: ${question}` : ""}`.trim(),
      "Call get_selection unless the message has an @ reference. If nothing is selected and nothing is referenced, say so and ask me to select something: do not guess.",
      "For a script: read it with read_script, then say what it does part by part in plain words, what it depends on (modules it requires, remotes, instances it expects to exist), and what would stop working without it.",
      "For anything else: read it with get_properties and get_children, say what it is and how it is set up, and use grep to find the scripts that refer to it by name.",
      "Change nothing.",
    ].join("\n"),
  },
  {
    name: "layout",
    argumentHint: "[ScreenGui]",
    description: "Check the UI on phone, tablet and console, and fix what breaks",
    tools: ["ui_layout_check", "screenshot"],
    prompt: (target) => [
      `Check the game's screen UI on other screen sizes and fix what is wrong. ${target ? `Check this: ${target}` : "Check every ScreenGui in StarterGui."}`,
      "1. Call ui_layout_check. It lists what is cut off, what does not fit, what is too small to tap and what overlaps on a phone, a tablet and a console.",
      "2. Check whether each finding breaks the requested UI. Intentional overlaps and layouts resized by a client script can be fine.",
      "3. Fix confirmed issues and recheck changed layouts. Keep the existing design.",
      "4. Take one screenshot to confirm the UI still looks right at Studio's own size.",
      "5. Report what was wrong on which screen and what you changed. If the first check listed nothing, say so and change nothing.",
      "The same report measures spacing and text at Studio's own size. List those findings separately and change them only if the user asked for the look to be improved; never cut padding or shrink text to make something fit a small screen.",
    ].join("\n"),
  },
  {
    name: "build",
    argumentHint: "[item or note]",
    description: "Build the next open item of the game's plan, check it and tick it",
    tools: ["read_plan", "update_plan"],
    prompt: (item) => [
      `Build from the game's plan. ${item ? `Build this: ${item}` : "Nothing was named, so take the next open checklist item: the first under \"Next open items\" in the GAME PLAN note that no other chat has in progress."}`,
      "1. Read the current note and relevant linked rules and style sections with read_plan. Use images:true for visual work and compare the actual result to the enabled references in Studio.",
      "2. Mark the item in progress: update_plan with a tick edit, state \"doing\".",
      "3. Build it in Studio as agreed. Flag conflicts. Record any implementation assumptions as your choices, not user decisions.",
      "4. Check it the way the item reads: a playtest, a screenshot, or the value read before and after.",
      "5. When it is true, tick it: an update_plan tick edit with result, one line on how you checked. If it could not be finished, set it back to \"open\" and add what is in the way to the note.",
      "6. Answer with what was built, how it was checked, and which item is next.",
    ].join("\n"),
  },
  {
    name: "plan-deep",
    argumentHint: "<system or subsystem>",
    description: "Work through one system, its subsystems, and the rules they share",
    needsArgument: "Name a system after /plan-deep.",
    planMode: true,
    tools: ["read_plan", "update_plan"],
    prompt: (focus) => [
      `Go deep on this part of the game's plan: ${focus}`,
      "Use read_plan to locate the branch, descend with folder, search related terms with query, and inspect relevant notes with links:true. Reuse what already exists.",
      "Trace one player action from entry through success, failure and recovery. Split independent decisions into linked subsystem notes as needed. Include state, units, a worked example, boundary cases, feedback and cross-system effects, including saving or multiplayer when relevant.",
      "Use update_plan to draft concrete rules and playtestable checks where they belong. Do not change unrelated notes. Separate confirmed choices, proposals, open tradeoffs and exclusions. Respect any request to discuss without edits.",
      "Reply briefly with links, an important interaction and the highest-impact unresolved choice. This is a design pass, not final approval. Build nothing.",
    ].join("\n"),
  },
  {
    name: "plan-checklist",
    argumentHint: "[system or subsystem]",
    description: "Turn the game's plan into an ordered build checklist",
    planMode: true,
    tools: ["read_plan", "update_plan"],
    prompt: (focus) => [
      `Turn the game's plan into a build checklist. ${focus ? `Focus on: ${focus}` : ""}`.trim(),
      focus ? "Use read_plan with folder, query and links:true on relevant notes. Cover this branch, including prerequisites and cross-system effects; preserve other milestones."
        : "Use read_plan to walk every branch of the plan. Do not skip nested notes or assume the initial snapshot is complete.",
      "Find unfinished checks with read_plan open:true, scoped to the folder when relevant. Use update_plan to maintain Milestones in dependency order. Group by playable outcome. Each check belongs in one place: link existing checks with [[full/path#Heading|label]] rather than duplicating them.",
      "New checks must be observable in a playtest or screenshot, small enough for one run. Exclude completed work and unresolved proposals.",
      "Then say how many items there are and which comes first. Build nothing.",
    ].join("\n"),
  },
  {
    name: "plan-gaps",
    argumentHint: "[system or subsystem]",
    description: "Review the game's plan for what is missing or contradictory",
    planMode: true,
    tools: ["read_plan", "update_plan"],
    prompt: (focus) => [
      `Review the game's plan for gaps. ${focus ? `Look especially at: ${focus}` : ""}`.trim(),
      focus ? "Use read_plan with folder and query for the named branch and links:true on its notes to follow connected systems. Do not audit unrelated branches."
        : "Map the whole plan with read_plan. Review each branch including nested notes, following links and backlinks. Say which areas you did not reach.",
      "Trace a player's path through the systems. Look for broken links, conflicting ownership, missing or contradictory numbers, boundary cases, failure and recovery, vague checks, and changes that break saving, UI or multiplayer. Distinguish missing decisions from bugs.",
      "Use update_plan on Open questions only. Link each finding to its owning note and affected dependencies. Prioritize by player impact, recommend an answer, and preserve unrelated questions.",
      "Then give the three that matter most in your answer.",
    ].join("\n"),
  },
  {
    name: "plan-sync",
    argumentHint: "[system or subsystem]",
    description: "Compare the game's plan with what is built in the place",
    planMode: true,
    tools: ["read_plan", "update_plan", "get_tree", "list_scripts", "read_script"],
    prompt: (focus) => [
      `Compare the game's plan with the place as it is now. ${focus ? `Compare this part: ${focus}` : ""}`.trim(),
      "Use read_plan with folder to descend through the requested scope and links:true on relevant notes to check dependencies. Look at the place without changing it: get_tree for what exists, list_scripts and read_script for what the code does.",
      "Write a note called Plan and place with update_plan: a table of each checklist item, whether it is built, partly built or not built, and what you saw that says so. Add a short list of things in the place that the plan does not mention.",
      "Tick nothing: a tick needs a check that plays the game, and this run only reads.",
    ].join("\n"),
  },
  {
    name: "remember",
    argumentHint: "<fact>",
    needsArgument: "Type the fact to remember after /remember.",
    description: "Save a fact about this project for every later chat",
    tools: ["remember_project"],
    prompt: (fact) => `Save this as a project fact with remember_project: a short topic as the key, and the fact as one clear sentence as the note. Then confirm in one line what you saved, and do nothing else.\nThe fact: ${fact}`,
  },
];

const COMMAND_FILE_NAME = /^[a-z][a-z0-9-]{0,39}$/;
const MAX_COMMAND_FILES = 64;
const MAX_COMMAND_BYTES = 48_000;
const MAX_COMMAND_CHARS = 16_000;
const MAX_DESCRIPTION_CHARS = 120;

export interface CustomCommand {
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
}

/** One line of plain text: descriptions are shown in a list and never reach the model. */
function oneLine(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const text = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

/**
 * The user's own commands: one Markdown file each, named after the command.
 * Read again on every listing, so a new file needs no restart. Links are not
 * followed and nothing outside the folder is read.
 */
export class CommandLibrary {
  private commands: CustomCommand[] = [];
  private issues: string[] = [];

  constructor(readonly userDir: string | null) {}

  refresh(): void {
    this.commands = [];
    this.issues = [];
    if (!this.userDir) return;
    let names: string[];
    try { names = readdirSync(this.userDir).filter((name) => name.toLowerCase().endsWith(".md") && name.toLowerCase() !== "readme.md").sort(); }
    catch { return; }
    for (const file of names) {
      const label = `Your command "${file}"`;
      const name = file.slice(0, -3).toLowerCase();
      if (this.commands.length >= MAX_COMMAND_FILES) { this.issues.push(`Only the first ${MAX_COMMAND_FILES} command files are used.`); break; }
      if (!COMMAND_FILE_NAME.test(name)) { this.issues.push(`${label} was skipped: name the file with lowercase letters, digits and hyphens, starting with a letter, such as "ship-it.md".`); continue; }
      if (RESERVED_COMMAND_NAMES.includes(name)) { this.issues.push(`${label} was skipped: /${name} is one of Wright's own commands. Give the file another name.`); continue; }
      if (BUILTIN_PROMPTS.some((prompt) => prompt.name === name)) { this.issues.push(`${label} was skipped: /${name} is a built-in command. Give the file another name.`); continue; }
      let raw: string;
      try {
        const path = join(this.userDir, file);
        const stat = lstatSync(path);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_COMMAND_BYTES) throw new Error("unreadable");
        raw = readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
      } catch {
        this.issues.push(`${label} was skipped: it is larger than ${MAX_COMMAND_BYTES / 1000} KB or could not be read.`);
        continue;
      }
      const { meta, body } = splitFrontMatter(raw);
      if (!body) { this.issues.push(`${label} was skipped: it has no text.`); continue; }
      if (body.length > MAX_COMMAND_CHARS) { this.issues.push(`${label} was skipped: keep it under ${MAX_COMMAND_CHARS.toLocaleString("en-US")} characters.`); continue; }
      const hint = oneLine(meta["argument-hint"], 40);
      this.commands.push({
        name,
        description: oneLine(meta.description, MAX_DESCRIPTION_CHARS) || oneLine(body.split("\n").find((line) => line.trim()) ?? "", MAX_DESCRIPTION_CHARS),
        ...(hint ? { argumentHint: hint } : body.includes("$ARGUMENTS") ? { argumentHint: "[text]" } : {}),
        body,
      });
    }
  }

  list(): CustomCommand[] { return this.commands; }
  problems(): string[] { return this.issues; }
}

interface SkillListing { name: string; description: string }

/** Every prompt command on offer, in the order the menu lists them. Earlier kinds win a shared name. */
export function promptCommands(library: CommandLibrary, skills: readonly SkillListing[]): PromptCommandState {
  library.refresh();
  const commands: PromptCommandInfo[] = [
    ...BUILTIN_PROMPTS.map((prompt): PromptCommandInfo => ({ name: prompt.name, description: prompt.description, source: "prompt", ...(prompt.argumentHint ? { argumentHint: prompt.argumentHint } : {}) })),
    ...library.list().map((command): PromptCommandInfo => ({ name: command.name, description: command.description, source: "custom", ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}) })),
  ];
  const taken = new Set([...RESERVED_COMMAND_NAMES, ...commands.map((command) => command.name)]);
  for (const skill of skills) {
    if (taken.has(skill.name)) continue;
    commands.push({ name: skill.name, description: skill.description, argumentHint: "[request]", source: "skill" });
  }
  return { commands, problems: library.problems(), userDir: library.userDir };
}

export type ResolvedCommand =
  | { ok: true; source: PromptCommandInfo["source"]; readOnly: boolean; planMode?: boolean; text: string }
  | { ok: false; error: string };

/** What the agent is sent for `/name argument`. The argument always appears word for word, so @ references in it keep working. */
export function resolveCommand(name: string, argument: string, library: CommandLibrary, skills: readonly SkillListing[]): ResolvedCommand {
  const builtin = BUILTIN_PROMPTS.find((prompt) => prompt.name === name);
  if (builtin) {
    if (builtin.needsArgument && !argument) return { ok: false, error: builtin.needsArgument };
    return { ok: true, source: "prompt", readOnly: builtin.readOnly === true, ...(builtin.planMode ? { planMode: true } : {}), text: builtin.prompt(argument) };
  }
  if (!RESERVED_COMMAND_NAMES.includes(name)) {
    library.refresh();
    const custom = library.list().find((command) => command.name === name);
    if (custom) {
      const text = custom.body.includes("$ARGUMENTS") ? custom.body.replaceAll("$ARGUMENTS", () => argument) : argument ? `${custom.body}\n\n${argument}` : custom.body;
      return { ok: true, source: "custom", readOnly: false, text };
    }
    if (skills.some((skill) => skill.name === name)) {
      return { ok: true, source: "skill", readOnly: false, text:
        `Use the skill "${name}" for this. Load it with load_skill before anything else, unless its text is already in this conversation, and follow it.\n` +
        (argument ? `The request: ${argument}` : "No request came with it: apply it to what this chat is working on, or if nothing is in progress, say in a few lines what it covers and ask what I want done.") };
    }
  }
  return { ok: false, error: `There is no /${name} command. It may have been a file that was renamed or a skill that was switched off.` };
}

const USER_COMMANDS_README = [
  "# Your commands",
  "",
  "A command is a prompt you reuse. Type `/` at the start of a message in Wright, pick it, and its text",
  "is sent to the agent together with anything you type after its name.",
  "",
  "## Add one",
  "",
  "Put a Markdown file in this folder. The file's name is the command: `ship-it.md` becomes `/ship-it`.",
  "Use lowercase letters, digits and hyphens, starting with a letter.",
  "",
  "    ---",
  "    description: Final pass before publishing",
  "    argument-hint: \"[area]\"",
  "    ---",
  "    Do a final pass on $ARGUMENTS before I publish: playtest it, check the UI on a phone,",
  "    and list anything unfinished. Do not change anything without telling me first.",
  "",
  "- `description` is the line shown in the list. Without it, the first line of the text is shown.",
  "- `$ARGUMENTS` is replaced by what you type after the command. Without it, your words are added at the end.",
  "- The command appears the next time you type `/`. There is nothing to restart.",
  "",
  "## Limits",
  "",
  "Up to 64 files, each up to 16,000 characters. A file is plain text: nothing in this folder is ever run.",
  "A file named after one of Wright's own commands (such as `status.md`) or a built-in prompt (such as",
  "`review.md`) is skipped. Settings, Skills lists any file that could not be used, with the reason.",
  "",
].join("\n");

/** Make sure the user's commands folder exists, with a README that explains the format. The path is the host's own. */
export async function ensureCommandsFolder(dir: string | null): Promise<string> {
  if (!dir) throw new Error("This build has no commands folder.");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  // "wx" never overwrites a README the user edited.
  await writeFile(join(dir, "README.md"), USER_COMMANDS_README, { flag: "wx" }).catch(() => undefined);
  return dir;
}
