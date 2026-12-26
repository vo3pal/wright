/**
 * Skills are Markdown guides the model loads on demand. Each lives in a folder
 * with a SKILL.md (front matter, then a short quick reference) and optional
 * longer documents under references/.
 *
 * Two places hold them: the folder shipped with the app (Wright's own skills
 * and vendored packs) and a folder in the user's data directory. Nothing here
 * runs code: files are read as text, bounded in size, and never followed
 * through a link out of their folder.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";

export type SkillSource = "wright" | "vendored" | "user";

export interface SkillSummary {
  name: string;
  /** One line: when to load it. */
  description: string;
  source: SkillSource;
  /** Heading it is listed under, e.g. "Wright" or "Roblox Brain · Gameplay". */
  group: string;
  /** Size of the quick reference, in characters. */
  chars: number;
  /** Combined size of the reference documents, in characters. */
  referenceChars: number;
}

interface Skill extends SkillSummary {
  body: string;
  /** Absolute paths of reference documents, in reading order. */
  references: string[];
}

interface Section {
  /** The heading text without the leading hashes. */
  title: string;
  /** Leading number of the heading ("8", "5a", "8.6"), when it has one. */
  number?: string;
  text: string;
}

export interface SkillLibraryOptions {
  /** Folder shipped with the app. Missing or null means no bundled skills. */
  bundledDir?: string | null;
  /** The user's own skills. Created by the user; may not exist. */
  userDir?: string | null;
}

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const MAX_LOAD_CHARS = 40_000;
const MAX_SKILL_BYTES = 64_000;
const MAX_SKILL_CHARS = 24_000;
const MAX_REFERENCE_BYTES = 400_000;
const MAX_REFERENCE_FILES = 8;
const MAX_DESCRIPTION_CHARS = 240;
const MAX_BUNDLED_SKILLS = 200;
const MAX_USER_SKILLS = 64;
const MAX_PROBLEMS = 20;
const SCAN_DEPTH = 3;

/** Tool names from other tool sets that vendored skills mention. */
const FOREIGN_TOOL_NAMES = /\b(?:execute_luau|screen_capture|run_code|roblox-studio-mcp|generate_mesh|generate_procedural_model)\b/;

function oneLine(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  // Collapse whitespace and drop control characters: this text is placed in the system prompt.
  const text = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1).trimEnd()}…` : text;
}

function titleCase(value: string): string {
  return value.replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** A regular file or directory that is not a link, or null. */
function plainEntry(path: string): "file" | "directory" | null {
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return null;
    return stat.isFile() ? "file" : stat.isDirectory() ? "directory" : null;
  } catch {
    return null;
  }
}

function readBounded(path: string, maxBytes: number): string | null {
  try {
    if (plainEntry(path) !== "file" || lstatSync(path).size > maxBytes) return null;
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  } catch {
    return null;
  }
}

/** Split `---` front matter from the body. A file without it is all body. */
export function splitFrontMatter(text: string): { meta: Record<string, unknown>; body: string } {
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return { meta: {}, body: text.trim() };
  let meta: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(match[1]!.slice(0, 16_000));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
  } catch {
    // Unreadable front matter: the caller reports the missing fields.
  }
  return { meta, body: text.slice(match[0].length).trim() };
}

/** Second-level sections of a document. Headings inside code fences do not count. */
export function splitSections(text: string): { preamble: string; sections: Section[] } {
  const sections: Section[] = [];
  const preamble: string[] = [];
  let current: { title: string; lines: string[] } | null = null;
  let fence: string | null = null;
  const close = () => {
    if (!current) return;
    const number = /^(\d+[a-z]?(?:\.\d+)*)[.:)]?\s/i.exec(current.title)?.[1]?.toLowerCase();
    sections.push({ title: current.title, ...(number ? { number } : {}), text: current.lines.join("\n").trim() });
  };
  for (const line of text.split("\n")) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker[0]!;
      else if (marker[0] === fence) fence = null;
    }
    const heading = fence || marker ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      close();
      current = { title: heading[1]!, lines: [line] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }
  close();
  return { preamble: preamble.join("\n").trim(), sections };
}

function matchSection(section: Section, wanted: string): boolean {
  const query = wanted.trim().toLowerCase().replace(/^§\s*/, "").replace(/^section\s+/, "").replace(/[.:)]$/, "");
  if (!query) return false;
  if (section.number && section.number === query) return true;
  // A bare number names a numbered heading only; it must not match "2" inside a title.
  if (/^\d+[a-z]?(?:\.\d+)*$/.test(query)) return false;
  return section.title.toLowerCase().includes(query);
}

export class SkillLibrary {
  private bundled: Skill[] = [];
  private user: Skill[] = [];
  private bundledProblems: string[] = [];
  private userProblems: string[] = [];
  private bundledScanned = false;

  constructor(private readonly options: SkillLibraryOptions = {}) {}

  get userDir(): string | null {
    return this.options.userDir ?? null;
  }

  /** Read the folders again. Bundled skills cannot change while the app runs. */
  refresh(): void {
    if (!this.bundledScanned) {
      this.bundledScanned = true;
      const scan = this.scan(this.options.bundledDir, false);
      this.bundled = scan.skills;
      this.bundledProblems = scan.problems;
    }
    const scan = this.scan(this.options.userDir, true);
    const taken = new Set(this.bundled.map((skill) => skill.name));
    this.userProblems = scan.problems;
    this.user = scan.skills.filter((skill) => {
      if (!taken.has(skill.name)) return true;
      this.note(this.userProblems, `Your skill "${skill.name}" has the name of a built-in skill and was skipped. Rename its folder and its name field.`);
      return false;
    });
  }

  /** Every skill found, Wright's first, then vendored packs, then the user's. */
  list(): SkillSummary[] {
    const order: Record<SkillSource, number> = { wright: 0, vendored: 1, user: 2 };
    return [...this.bundled, ...this.user]
      .sort((a, b) => order[a.source] - order[b.source] || a.group.localeCompare(b.group) || a.name.localeCompare(b.name))
      .map(({ name, description, source, group, chars, referenceChars }) => ({ name, description, source, group, chars, referenceChars }));
  }

  /** What went wrong while reading skill folders, in plain language. */
  problems(): string[] {
    return [...this.bundledProblems, ...this.userProblems];
  }

  has(name: string): boolean {
    return this.find(name) !== undefined;
  }

  /**
   * The quick reference when `sections` is empty, otherwise the named sections
   * of the reference documents ("all" for everything), at most MAX_LOAD_CHARS.
   */
  async load(name: string, sections: string[] = []): Promise<{ ok: true; text: string; sections: number } | { ok: false; error: string }> {
    const skill = this.find(name);
    if (!skill) {
      const near = this.list().map((entry) => entry.name).filter((candidate) => candidate.includes(name) || name.includes(candidate)).slice(0, 5);
      return { ok: false, error: `No skill named "${name}".${near.length ? ` Closest: ${near.join(", ")}.` : ""} Use a name from the Skills list.` };
    }
    const documents = await this.readReferences(skill);
    const all = documents.flatMap((document) => document.sections);
    const foreign = (text: string) => skill.source === "vendored" && FOREIGN_TOOL_NAMES.test(text)
      ? "\n\nNote: this skill was written for other tool sets. Where it names tools you do not have, use your own: run_luau for execute_luau or run_code, screenshot for screen_capture, and the Studio tools you were given for roblox-studio-mcp."
      : "";

    if (sections.length === 0) {
      const listing = all.length
        ? `\n\nFull reference sections. Load the ones you need with sections, by number or title, e.g. {"name":"${skill.name}","sections":["${all[0]!.number ?? all[0]!.title}"]}:\n` +
          all.map((section) => `- ${section.title} (${section.text.length.toLocaleString("en-US")} characters)`).join("\n")
        : "";
      const text = `Skill ${skill.name} (${skill.group}).\n\n${skill.body}${listing}`;
      return { ok: true, text: text + foreign(text), sections: 0 };
    }

    if (all.length === 0) return { ok: false, error: `The skill "${skill.name}" has no reference sections. Its quick reference is everything it contains.` };
    const everything = sections.some((wanted) => wanted.trim().toLowerCase() === "all");
    const chosen = everything ? all : all.filter((section) => sections.some((wanted) => matchSection(section, wanted)));
    const unmatched = everything ? [] : sections.filter((wanted) => !all.some((section) => matchSection(section, wanted)));
    if (chosen.length === 0) {
      return { ok: false, error: `No section of "${skill.name}" matches ${sections.map((wanted) => `"${wanted}"`).join(", ")}. Sections: ${all.map((section) => section.title).join("; ")}.` };
    }

    const parts: string[] = [];
    const left: string[] = [];
    let used = 0;
    for (const section of chosen) {
      if (parts.length > 0 && used + section.text.length > MAX_LOAD_CHARS) {
        left.push(section.title);
        continue;
      }
      const text = section.text.length > MAX_LOAD_CHARS
        ? `${section.text.slice(0, MAX_LOAD_CHARS)}\n\n[Section cut at ${MAX_LOAD_CHARS.toLocaleString("en-US")} characters.]`
        : section.text;
      parts.push(text);
      used += text.length;
    }
    const notes = [
      left.length ? `Not included to stay within ${MAX_LOAD_CHARS.toLocaleString("en-US")} characters; ask for them separately: ${left.join("; ")}.` : "",
      unmatched.length ? `No section matched: ${unmatched.map((wanted) => `"${wanted}"`).join(", ")}.` : "",
    ].filter(Boolean);
    const text = `Skill ${skill.name}, reference (${parts.length} of ${all.length} sections).\n\n${parts.join("\n\n")}${notes.length ? `\n\n${notes.join("\n")}` : ""}`;
    return { ok: true, text: text + foreign(text), sections: parts.length };
  }

  private find(name: string): Skill | undefined {
    return this.bundled.find((skill) => skill.name === name) ?? this.user.find((skill) => skill.name === name);
  }

  private note(problems: string[], message: string): void {
    if (problems.length < MAX_PROBLEMS) problems.push(message);
  }

  private async readReferences(skill: Skill): Promise<Array<{ sections: Section[] }>> {
    const documents: Array<{ sections: Section[] }> = [];
    for (const path of skill.references) {
      try {
        if (plainEntry(path) !== "file" || lstatSync(path).size > MAX_REFERENCE_BYTES) continue;
        const text = (await readFile(path, "utf8")).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
        const { preamble, sections } = splitSections(text);
        // A document without second-level headings is one section named after its file.
        if (sections.length === 0 && preamble) documents.push({ sections: [{ title: titleCase(path.split(sep).pop()!.replace(/\.md$/i, "")), text: preamble }] });
        else documents.push({ sections });
      } catch {
        // A reference that vanished since the scan is simply absent.
      }
    }
    return documents;
  }

  private scan(root: string | null | undefined, isUser: boolean): { skills: Skill[]; problems: string[] } {
    const skills: Skill[] = [];
    const problems: string[] = [];
    if (!root || plainEntry(root) !== "directory") return { skills, problems };
    let realRoot: string;
    try { realRoot = realpathSync(root); } catch { return { skills, problems }; }
    const limit = isUser ? MAX_USER_SKILLS : MAX_BUNDLED_SKILLS;
    const blockedPacks = new Set<string>();

    const visit = (dir: string, depth: number): void => {
      if (skills.length >= limit) return;
      const segments = relative(realRoot, dir).split(sep).filter(Boolean);
      const pack = segments[0] ?? "";
      if (!isUser && depth === 1) {
        // A vendored pack must carry its licence, or none of it is used.
        if (existsSync(join(dir, "VENDOR.json")) && plainEntry(join(dir, "LICENSE")) !== "file") {
          blockedPacks.add(pack);
          this.note(problems, `The skill pack "${pack}" has no LICENSE file, so its skills are not loaded.`);
          return;
        }
      }
      if (plainEntry(join(dir, "SKILL.md")) === "file") {
        if (depth === 0) return;
        const skill = this.readSkill(dir, segments, isUser, problems);
        if (skill) {
          if (skills.some((existing) => existing.name === skill.name)) this.note(problems, `Two skills are named "${skill.name}"; the second was skipped.`);
          else skills.push(skill);
        }
        return;
      }
      if (depth >= SCAN_DEPTH) return;
      let names: string[];
      try { names = readdirSync(dir).sort(); } catch { return; }
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const child = join(dir, name);
        if (plainEntry(child) === "directory") visit(child, depth + 1);
      }
    };
    visit(realRoot, 0);
    return { skills, problems };
  }

  private readSkill(dir: string, segments: string[], isUser: boolean, problems: string[]): Skill | null {
    const folder = segments[segments.length - 1]!;
    const label = isUser ? `Your skill "${folder}"` : `The skill "${segments.join("/")}"`;
    const raw = readBounded(join(dir, "SKILL.md"), MAX_SKILL_BYTES);
    if (raw === null) {
      this.note(problems, `${label} was skipped: SKILL.md is larger than ${MAX_SKILL_BYTES / 1000} KB or could not be read.`);
      return null;
    }
    const { meta, body } = splitFrontMatter(raw);
    const declared = typeof meta.name === "string" ? meta.name.trim().toLowerCase() : "";
    const name = SKILL_NAME.test(declared) ? declared : folder.toLowerCase();
    if (!SKILL_NAME.test(name)) {
      this.note(problems, `${label} was skipped: its name must be 2 to 64 lowercase letters, digits or hyphens.`);
      return null;
    }
    const description = oneLine(meta.description, MAX_DESCRIPTION_CHARS);
    if (!description) {
      this.note(problems, `${label} was skipped: SKILL.md needs a "description" line in its front matter saying when to use it.`);
      return null;
    }
    if (!body) {
      this.note(problems, `${label} was skipped: SKILL.md has no text after its front matter.`);
      return null;
    }
    if (body.length > MAX_SKILL_CHARS) {
      this.note(problems, `${label} was skipped: SKILL.md is longer than ${MAX_SKILL_CHARS.toLocaleString("en-US")} characters. Move detail into references/.`);
      return null;
    }

    const references: string[] = [];
    let referenceChars = 0;
    const referencesDir = join(dir, "references");
    if (plainEntry(referencesDir) === "directory") {
      let names: string[] = [];
      try { names = readdirSync(referencesDir).filter((file) => /\.md$/i.test(file)).sort(); } catch { /* no references */ }
      // "full.md" is the main document when present; the rest follow by name.
      names.sort((a, b) => Number(b.toLowerCase() === "full.md") - Number(a.toLowerCase() === "full.md"));
      for (const file of names.slice(0, MAX_REFERENCE_FILES)) {
        const path = join(referencesDir, file);
        if (plainEntry(path) !== "file") continue;
        const size = lstatSync(path).size;
        if (size > MAX_REFERENCE_BYTES) {
          this.note(problems, `${label}: references/${file} is larger than ${MAX_REFERENCE_BYTES / 1000} KB and was left out.`);
          continue;
        }
        references.push(path);
        referenceChars += size;
      }
    }

    const source: SkillSource = isUser ? "user" : segments[0] === "wright" ? "wright" : "vendored";
    const group = source === "user" ? "Your skills"
      : source === "wright" ? "Wright"
      : `${titleCase(segments[0]!)}${segments.length > 2 ? ` · ${titleCase(segments[1]!)}` : ""}`;
    return { name, description, source, group, chars: body.length, referenceChars, body, references };
  }
}
