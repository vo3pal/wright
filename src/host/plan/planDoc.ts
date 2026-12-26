/**
 * A plan note as text: its outline, its checklist and its links, and the
 * edits Wright may make to it (tick an item, replace a passage, append).
 * Everything here is pure, so the host, the tools and the tests share it.
 */
import { planPatches } from "../../tools/roblox/scriptPatch.js";

export type ItemState = "open" | "doing" | "done";

export interface PlanHeading {
  level: number;
  text: string;
  /** Zero-based line. */
  line: number;
  /** Offset of the line's first character. */
  from: number;
}

export interface PlanItem {
  /** Zero-based line. */
  line: number;
  from: number;
  /** Offset of the character between the brackets. */
  mark: number;
  indent: number;
  state: ItemState;
  text: string;
  /** The nearest heading above it. */
  heading: string | null;
}

export interface ParsedNote {
  headings: PlanHeading[];
  items: PlanItem[];
  /** Notes this one links to with [[...]], each once, as written. */
  links: string[];
}

export type EditResult = { ok: true; text: string; note?: string } | { ok: false; error: string };

const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;
const FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
const ITEM = /^([ \t]*)(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX/])\][ \t]+(.*)$/;
const LIST_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const WIKILINK = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g;
const MARK: Record<ItemState, string> = { open: " ", doing: "/", done: "x" };

/** Walk just vault-local Markdown images. Reads and exports must agree about examples in code. */
export function mapPlanPictures(text: string, visit: (address: string, alt: string) => string): string {
  let fence = "";
  return text.split("\n").map((line) => {
    if (fence) {
      const close = FENCE_CLOSE.exec(line)?.[1];
      if (close?.startsWith(fence)) fence = "";
      return line;
    }
    fence = FENCE_OPEN.exec(line)?.[1] ?? "";
    if (fence || /^(?: {4}|\t)/.test(line)) return line;
    return line.replace(/(`+).*?\1|(?<!\\)!\[([^\]\n]*)\]\((assets\/[a-f0-9]{24}\.(?:png|jpg|webp)|source:[a-f0-9]{16})\)/g,
      (raw, code: string | undefined, alt: string, address: string) => code ? raw : `![${alt}](${visit(address, alt)})`);
  }).join("\n");
}

export const normalizeText = (text: string): string => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** Headings, checklist items and links, skipping everything inside a code fence. */
export function parseNote(text: string): ParsedNote {
  const headings: PlanHeading[] = [];
  const items: PlanItem[] = [];
  const links = new Set<string>();
  let fence: { char: string; length: number } | null = null;
  let heading: string | null = null;
  let offset = 0;
  for (const [line, raw] of text.split("\n").entries()) {
    const from = offset;
    offset += raw.length + 1;
    if (fence) {
      const close = FENCE_CLOSE.exec(raw);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
      continue;
    }
    const open = FENCE_OPEN.exec(raw);
    if (open) {
      fence = { char: open[1]![0]!, length: open[1]!.length };
      continue;
    }
    const title = HEADING.exec(raw);
    if (title) {
      heading = title[2]!.trim();
      headings.push({ level: title[1]!.length, text: heading, line, from });
    }
    const item = ITEM.exec(raw);
    if (item && item[3]!.trim()) {
      const state: ItemState = item[2] === " " ? "open" : item[2] === "/" ? "doing" : "done";
      items.push({ line, from, mark: from + raw.indexOf("[", item[1]!.length) + 1, indent: item[1]!.length, state, text: item[3]!.trim(), heading });
    }
    // A link inside inline code is text, not a link.
    for (const match of raw.replace(/`[^`]*`/g, (code) => " ".repeat(code.length)).matchAll(WIKILINK)) links.add(match[1]!.trim());
  }
  return { headings, items, links: [...links] };
}

export function progress(items: readonly PlanItem[]): { total: number; done: number; doing: number } {
  let done = 0, doing = 0;
  for (const item of items) {
    if (item.state === "done") done += 1;
    else if (item.state === "doing") doing += 1;
  }
  return { total: items.length, done, doing };
}

/** What identifies a checklist line or a heading however it is formatted: its words. */
export function textKey(text: string): string {
  return text.toLowerCase()
    .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_match, target: string, label?: string) => label ?? target)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[.!;:,]+$/, "")
    .trim();
}

const words = (key: string): Set<string> => new Set(key.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2));

function overlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function describeItems(items: readonly PlanItem[], limit = 8): string {
  const shown = items.slice(0, limit).map((item) => `"${item.text}"${item.heading ? ` (under ${item.heading})` : ""}`);
  return shown.join("; ") + (items.length > limit ? `; and ${items.length - limit} more` : "");
}

export type FoundItem = { ok: true; item: PlanItem } | { ok: false; error: string };

/**
 * The checklist line a loosely quoted `query` means. A looser rule is used
 * only when a stricter one finds nothing, and never when it finds several,
 * so a tick cannot land on a different line from the one that was meant.
 */
export function findItem(parsed: ParsedNote, query: string, heading?: string): FoundItem {
  const wanted = textKey(query.replace(/^[ \t]*(?:[-*+]|\d{1,9}[.)])?[ \t]*(?:\[[ xX/]\])?[ \t]*/, ""));
  if (!wanted) return { ok: false, error: "item is empty. Quote the text of the checklist line." };
  if (parsed.items.length === 0) return { ok: false, error: "This note has no checklist items." };
  const headingKey = heading ? textKey(heading.replace(/^#+\s*/, "")) : "";
  const under = headingKey ? parsed.items.filter((item) => item.heading !== null && textKey(item.heading) === headingKey) : [];
  // A heading that matches nothing narrows nothing.
  const pool = under.length ? under : parsed.items;
  const rules: Array<(key: string) => boolean> = [
    (key) => key === wanted,
    (key) => key.includes(wanted) || (key.length >= 12 && wanted.includes(key)),
  ];
  for (const rule of rules) {
    const hits = pool.filter((item) => rule(textKey(item.text)));
    if (hits.length === 1) return { ok: true, item: hits[0]! };
    if (hits.length > 1) {
      return { ok: false, error: `${hits.length} checklist items match "${query}": ${describeItems(hits)}. Quote more of the line${headingKey ? "" : ", or pass heading"}.` };
    }
  }
  const wantedWords = words(wanted);
  const scored = pool.map((item) => ({ item, score: overlap(wantedWords, words(textKey(item.text))) })).sort((a, b) => b.score - a.score);
  const best = scored[0]!;
  if (best.score >= 0.6 && (scored.length === 1 || scored[1]!.score <= best.score - 0.15)) return { ok: true, item: best.item };
  const open = pool.filter((item) => item.state !== "done");
  return { ok: false, error: `No checklist item matches "${query}". ${open.length ? `Items not yet done: ${describeItems(open)}.` : "Every item in this note is already done."}` };
}

export function setItemState(text: string, item: PlanItem, state: ItemState): string {
  return text.slice(0, item.mark) + MARK[state] + text.slice(item.mark + 1);
}

/** Replace one passage, found exactly or, failing that, ignoring trailing spaces and then indentation. */
export function replaceText(text: string, find: string, replacement: string): EditResult {
  const planned = planPatches(text, [{ old: find, new: replacement }]);
  if (planned.ok) return { ok: true, text: planned.source };
  if (planned.reason === "ambiguous") return { ok: false, error: "That text appears more than once in the note. Include a neighbouring line so it is unique." };
  if (planned.reason === "empty") return { ok: false, error: "find is empty. To add text, use an append edit." };
  return { ok: false, error: "That text is not in the note. Read the note again and copy the passage exactly as it is written." };
}

export type FoundSection = { ok: true; heading: PlanHeading; from: number; to: number } | { ok: false; reason: "not_found" | "ambiguous"; error: string };

/** A heading and everything under it, up to the next heading of the same or a higher level. */
export function findSection(text: string, parsed: ParsedNote, heading: string): FoundSection {
  const wanted = textKey(heading.replace(/^#+\s*/, ""));
  const names = parsed.headings.map((entry) => `"${entry.text}"`).join(", ");
  if (!wanted) return { ok: false, reason: "not_found", error: "heading is empty." };
  let hits = parsed.headings.filter((entry) => textKey(entry.text) === wanted);
  if (hits.length === 0) hits = parsed.headings.filter((entry) => textKey(entry.text).includes(wanted));
  if (hits.length === 0) {
    return { ok: false, reason: "not_found", error: `This note has no heading "${heading}". ${names ? `Its headings: ${names}.` : "It has no headings."}` };
  }
  if (hits.length > 1) return { ok: false, reason: "ambiguous", error: `${hits.length} headings match "${heading}": ${hits.map((entry) => `"${entry.text}"`).join(", ")}. Use the full heading.` };
  const found = hits[0]!;
  const next = parsed.headings.find((entry) => entry.from > found.from && entry.level <= found.level);
  return { ok: true, heading: found, from: found.from, to: next ? next.from : text.length };
}

function lastLine(text: string): string {
  const trimmed = text.replace(/\s+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("\n") + 1);
}

/** Two blocks of text with one blank line between them, or none when the second carries on the first one's list. */
function joinBlocks(before: string, body: string): string {
  const head = before.replace(/\s+$/, "");
  if (!head) return body;
  const sameList = LIST_LINE.test(lastLine(head)) && LIST_LINE.test(body.split("\n")[0]!);
  return head + (sameList ? "\n" : "\n\n") + body;
}

/**
 * Add text at the end of the note, or at the end of one section. A heading
 * the note does not have yet is added as a new section at the end.
 */
export function appendTo(text: string, content: string, heading?: string): EditResult {
  const body = normalizeText(content).replace(/^\n+/, "").replace(/\s+$/, "");
  if (!body) return { ok: false, error: "text is empty." };
  if (!heading?.trim()) return { ok: true, text: joinBlocks(text, body) + "\n" };
  const section = findSection(text, parseNote(text), heading);
  if (!section.ok) {
    if (section.reason === "ambiguous") return { ok: false, error: section.error };
    const title = heading.replace(/^#+\s*/, "").trim();
    return { ok: true, text: joinBlocks(text, `## ${title}\n\n${body}`) + "\n", note: `Added a new section "${title}" at the end of the note.` };
  }
  const after = text.slice(section.to).replace(/^\n+/, "");
  return { ok: true, text: joinBlocks(text.slice(0, section.to), body) + (after ? `\n\n${after}` : "\n") };
}

/** The text of one section, heading line included. */
export function readSection(text: string, heading: string): EditResult {
  const section = findSection(text, parseNote(text), heading);
  if (!section.ok) return { ok: false, error: section.error };
  return { ok: true, text: text.slice(section.from, section.to).replace(/\s+$/, "") };
}

/**
 * Point [[links]] somewhere else. `retarget` is given each link's target as
 * written and returns its replacement, or null to leave the link alone. Code
 * is skipped, as it is when links are read.
 */
export function rewriteLinks(text: string, retarget: (target: string) => string | null): string {
  let fence: { char: string; length: number } | null = null;
  return text.split("\n").map((raw) => {
    if (fence) {
      const close = FENCE_CLOSE.exec(raw);
      if (close && close[1]![0] === fence.char && close[1]!.length >= fence.length) fence = null;
      return raw;
    }
    const open = FENCE_OPEN.exec(raw);
    if (open) {
      fence = { char: open[1]![0]!, length: open[1]!.length };
      return raw;
    }
    if (!raw.includes("[[")) return raw;
    // Inline code keeps its place in the line but is not searched.
    const masked = raw.replace(/`[^`]*`/g, (code) => " ".repeat(code.length));
    let out = "";
    let last = 0;
    for (const match of masked.matchAll(WIKILINK)) {
      const target = match[1]!;
      const next = retarget(target.trim());
      if (next === null) continue;
      const at = match.index! + 2;
      out += raw.slice(last, at) + next;
      last = at + target.length;
    }
    return out + raw.slice(last);
  }).join("\n");
}

/**
 * Cut one long document into notes at its level-2 headings. What comes before
 * the first of them becomes the first note, named after the document's title.
 */
export function splitByHeading(text: string, fallbackTitle: string): Array<{ title: string; text: string }> {
  const source = normalizeText(text);
  const parsed = parseNote(source);
  const cuts = parsed.headings.filter((entry) => entry.level === 2);
  const top = parsed.headings.find((entry) => entry.level === 1);
  const firstTitle = top && (cuts.length === 0 || top.from < cuts[0]!.from) ? top.text : fallbackTitle;
  if (cuts.length === 0) return [{ title: firstTitle, text: source.replace(/\s+$/, "") + "\n" }];
  const notes: Array<{ title: string; text: string }> = [];
  const intro = source.slice(0, cuts[0]!.from).replace(/\s+$/, "");
  if (intro.replace(/^#[^\n]*\n?/, "").trim()) notes.push({ title: firstTitle, text: intro + "\n" });
  for (const [index, cut] of cuts.entries()) {
    const end = cuts[index + 1]?.from ?? source.length;
    const lineEnd = source.indexOf("\n", cut.from);
    const body = lineEnd < 0 || lineEnd >= end ? "" : source.slice(lineEnd + 1, end).replace(/^\n+/, "").replace(/\s+$/, "");
    notes.push({ title: cut.text, text: body ? body + "\n" : "" });
  }
  return notes;
}
