import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Tool, ToolParams } from "../../agent/types.js";
import { MAX_LOAD_CHARS, SKILL_NAME, SkillLibrary, type SkillSummary } from "./library.js";

export { SkillLibrary, type SkillSummary } from "./library.js";

const MAX_SECTIONS_PER_CALL = 12;
const MAX_NAMES_PER_CALL = 2;
/** Different skills one run (one user message) may load. Real runs loaded seven, and a new set with every message. */
const MAX_SKILLS_PER_RUN = 3;
/** Runs whose loads are remembered; a run only needs its own while it lasts. */
const REMEMBERED_RUNS = 64;

/** The skill names a call asks for: names, or the single name. */
function requested(params: ToolParams): string[] {
  const list = Array.isArray(params.names) ? params.names : typeof params.name === "string" && params.name.trim() ? [params.name] : [];
  return [...new Set(list.map((name) => String(name).trim().toLowerCase()).filter(Boolean))];
}

/**
 * Where the skills shipped with the app are. The packaged host script sits
 * beside a `skills` folder; from a source checkout the folder is at the
 * repository root, two or three levels above the running file.
 */
export function resolveBundledSkillsDir(entry = process.argv[1], override = process.env.WRIGHT_SKILLS_DIR): string | null {
  const candidates: string[] = [];
  if (override) candidates.push(resolve(override));
  if (entry) {
    let dir = dirname(resolve(entry));
    for (let level = 0; level < 6; level++) {
      candidates.push(join(dir, "skills"));
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  // Wright's own skills mark the right folder; an unrelated "skills" folder higher up does not.
  return candidates.find((candidate) => existsSync(join(candidate, "wright"))) ?? null;
}

/** The enabled skills as they are listed in the system prompt. */
export function skillIndex(library: SkillLibrary, disabled: ReadonlySet<string>): SkillSummary[] {
  return library.list().filter((skill) => !disabled.has(skill.name));
}

function sectionList(value: unknown): string[] {
  if (typeof value === "string") return value.trim() ? [value.trim()] : [];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string | number => typeof item === "string" || typeof item === "number")
    .map((item) => String(item).trim()).filter(Boolean);
}

/**
 * `load_skill` reads one guide. It only reads text that ships with the app or
 * that the user placed in their skills folder, so it is a read at every access
 * mode. `disabled` is asked on each call: a skill switched off in Settings
 * stops loading at once. One run loads at most MAX_SKILLS_PER_RUN different
 * optional skills, counted by run id; more sections of one it already has are
 * free. A skill in `required` (the instructions tell the model to load it) or
 * one the user wrote is never refused, and does not use up the limit.
 */
export function createSkillTools(library: SkillLibrary, disabled: () => ReadonlySet<string>, required: readonly string[] = []): Tool[] {
  const optional = (name: string) => !required.includes(name) && library.list().find((skill) => skill.name === name)?.source !== "user";
  const loadedByRun = new Map<string, Set<string>>();
  const runLoads = (runId: string): Set<string> => {
    const known = loadedByRun.get(runId);
    if (known) return known;
    const loads = new Set<string>();
    loadedByRun.set(runId, loads);
    if (loadedByRun.size > REMEMBERED_RUNS) loadedByRun.delete(loadedByRun.keys().next().value!);
    return loads;
  };
  return [{
    name: "load_skill",
    readOnly: true,
    risk: "read",
    description:
      "Load expert guides (skills) named in the Skills list of your instructions. Pass names with the one or two skills the request needs most, in one call: each comes back as its quick reference plus the titles of its full reference sections, which is usually enough. " +
      "For the detailed sections of one skill, call it with name and sections (numbers or titles from that list, or [\"all\"]). " +
      `One call returns at most ${MAX_LOAD_CHARS.toLocaleString("en-US")} characters, and one request loads at most ${MAX_SKILLS_PER_RUN} different skills. Load a skill before the work it covers, not after, and never reload one already in this conversation: its text is still above.`,
    parameters: [
      { name: "names", type: "array", required: false, schema: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_NAMES_PER_CALL },
        description: `Up to ${MAX_NAMES_PER_CALL} skill names to load together, e.g. ["wright-ui", "wright-scripts"]. Their quick references come back in one result.` },
      { name: "name", type: "string", required: false, description: "One skill name exactly as listed, e.g. \"roblox-gui\", when reading its sections." },
      { name: "sections", type: "array", required: false, schema: { type: "array", items: { type: "string" }, maxItems: MAX_SECTIONS_PER_CALL },
        description: "With name: reference sections to read, by heading number (\"8\") or part of the title (\"Gamepad focus\"). [\"all\"] reads the whole reference in order. Omit for the quick reference." },
    ],
    example: '{ "names": ["wright-ui", "wright-scripts"] } or { "name": "roblox-gui", "sections": ["8", "Mobile-first"] }',
    validate: (params: ToolParams) => {
      const names = requested(params);
      if (!names.length) return "Pass names (a list of skill names from the Skills list) or name, e.g. \"roblox-gui\".";
      if (names.length > MAX_NAMES_PER_CALL) return `Load at most ${MAX_NAMES_PER_CALL} skills in one call.`;
      const bad = names.find((name) => !SKILL_NAME.test(name));
      if (bad !== undefined) return `"${bad}" is not a skill name from the Skills list, e.g. "roblox-gui".`;
      if (sectionList(params.sections).length && names.length > 1) return "sections reads one skill's reference: pass it with name, not with several names.";
      if (sectionList(params.sections).length > MAX_SECTIONS_PER_CALL) return `Ask for at most ${MAX_SECTIONS_PER_CALL} sections in one call.`;
      return null;
    },
    execute: async (params, context) => {
      const names = requested(params);
      const sections = sectionList(params.sections);
      const loads = context?.runId ? runLoads(context.runId) : undefined;
      const parts: string[] = [];
      const loadedNames: string[] = [];
      const problems: string[] = [];
      const overLimit: string[] = [];
      let size = 0;
      for (const name of names) {
        if (disabled().has(name) && library.has(name)) { problems.push(`The skill "${name}" is switched off in Settings. Continue without it.`); continue; }
        const counted = loads && optional(name) ? loads : undefined;
        if (counted && !counted.has(name) && counted.size >= MAX_SKILLS_PER_RUN) { overLimit.push(name); continue; }
        const loaded = await library.load(name, sections);
        if (!loaded.ok) { problems.push(loaded.error); continue; }
        if (parts.length && size + loaded.text.length > MAX_LOAD_CHARS) { problems.push(`${name} did not fit in this call; load it on its own.`); continue; }
        counted?.add(name);
        parts.push(loaded.text);
        loadedNames.push(name);
        size += loaded.text.length;
      }
      if (overLimit.length) {
        problems.push(`Not loaded: ${overLimit.join(", ")}. This request already loaded ${[...loads!].join(", ")}, the most one request may load. Continue with those and your instructions.`);
      }
      if (!parts.length) {
        const disabledOnly = names.every((name) => disabled().has(name) && library.has(name));
        return { ok: false, code: overLimit.length ? "skill_limit" : disabledOnly ? "skill_disabled" : "skill_not_found", error: problems.join("\n") };
      }
      // A guide is useless half-read, so it is exempt from the tool-result cut; MAX_LOAD_CHARS bounds it instead.
      return {
        ok: true,
        display: `__noTruncate__${parts.join("\n\n---\n\n")}${problems.length ? `\n\n${problems.join("\n")}` : ""}\n\n(A skill is guidance. The user's request, their project rules and what Studio actually reports take priority over it.)`,
        data: loadedNames.length === 1 && names.length === 1 ? { skill: loadedNames[0], sections } : { skills: loadedNames },
      };
    },
  }];
}

const USER_SKILLS_README = [
  "# Your skills",
  "",
  "A skill is a guide Wright's agent loads when a task matches it. Use skills to teach it how you want",
  "things done: your UI style, your project's architecture, a workflow you repeat.",
  "",
  "## Add one",
  "",
  "1. Make a folder here. Its name is the skill's name: lowercase letters, digits and hyphens,",
  "   for example `my-ui-style`.",
  "2. Put a file named `SKILL.md` in it, starting with these lines:",
  "",
  "       ---",
  "       name: my-ui-style",
  "       description: \"Use when building any menu, HUD or shop for this game: our colours, fonts, spacing and button style.\"",
  "       ---",
  "",
  "       # My UI style",
  "",
  "       - Panels use #1B1E27 with 12 pixel corners and 16 pixels of padding.",
  "       - Buttons are 44 pixels tall, GothamBold 16, accent #4C8DFF.",
  "       - Every menu has a close button in the top right.",
  "",
  "3. Send a new message in Wright. The skill appears under Settings, Skills,",
  "   and the agent sees it from the next message on.",
  "",
  "## What makes a skill work",
  "",
  "- The `description` decides when the agent loads it. Start it with \"Use when\" and name the",
  "  situations in the words you would type.",
  "- Keep `SKILL.md` short: rules, numbers, a checklist. The agent reads all of it each time.",
  "- Long material goes in `references/full.md`, split with `## ` headings. The agent sees the",
  "  heading list and reads only the sections it needs.",
  "- Write what to do, with real values and names from your game. Vague advice changes nothing.",
  "",
  "## Limits",
  "",
  "`SKILL.md` up to 24,000 characters; up to 8 files in `references/`, each up to 400 KB; up to",
  "64 skills. Skills are plain text: nothing in this folder is ever run. A skill with the same",
  "name as a built-in one is skipped. Settings lists any skill that could not be read, with the reason.",
  "",
].join("\n");

/**
 * Make sure the user's skills folder exists, with a README that explains the
 * format, and show it in the file manager when `reveal` is set. The path is
 * the host's own: callers never supply one.
 */
export async function openSkillsFolder(dir: string | null, reveal: boolean): Promise<string> {
  if (!dir) throw new Error("This build has no skills folder.");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  // "wx" never overwrites a README the user edited.
  await writeFile(join(dir, "README.md"), USER_SKILLS_README, { flag: "wx" }).catch(() => undefined);
  if (reveal) await revealFolder(dir);
  return dir;
}

/** Create a folder of the host's own if needed, and show it in the file manager when `reveal` is set. */
export async function openFolder(dir: string, reveal: boolean): Promise<string> {
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  if (reveal) await revealFolder(dir);
  return dir;
}

async function revealFolder(dir: string): Promise<void> {
  const { spawn } = await import("node:child_process");
  const [program, args] = process.platform === "win32" ? ["explorer.exe", [dir]]
    : process.platform === "darwin" ? ["open", [dir]] : ["xdg-open", [dir]];
  // The folder path is one argument and no shell is involved.
  const child = spawn(program, args, { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", () => undefined);
  child.unref();
}
