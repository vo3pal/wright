/**
 * What Wright has generated before: one small index beside the pictures, in
 * the uploads folder. It lets a later run, in this chat or another, find a
 * picture that already exists (and the Roblox id it was uploaded as) instead
 * of drawing it again on the user's image allowance.
 *
 * The index holds prompts and file names only. A picture the user deleted or
 * replaced simply drops out of it.
 */
import { lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { VisualReference } from "./references.js";
import type { ImageProvider } from "./selection.js";

export interface SavedImage {
  file: string;
  provider?: ImageProvider;
  /** What the model asked for, without Wright's own additions. */
  prompt: string;
  kind: "icon" | "picture";
  shape?: "square" | "wide" | "tall";
  /** The house style an icon was made in; missing on icons made before styles existed. */
  style?: string;
  /** The file whose style it was asked to match. */
  reference?: string;
  references?: VisualReference[];
  /** Size and modification time of each mutable upload in a directed board. */
  referenceStamp?: string;
  width?: number;
  height?: number;
  bytes: number;
  at: number;
}

const INDEX_FILE = ".generated.json";
const MAX_ENTRIES = 500;

/** Two requests are the same picture when these match. */
type SavedRequest = Pick<SavedImage, "prompt" | "kind" | "shape" | "style" | "reference" | "references" | "referenceStamp" | "provider">;
export function requestKey(request: SavedRequest): string {
  const prompt = request.prompt.toLowerCase().replace(/\s+/g, " ").replace(/[.!?\s]+$/, "").trim();
  // An icon from before house styles has none, so a request in a style never reuses it.
  const refs = Array.isArray(request.references) ? [request.references.map((row) => [row.source, row.use]), request.referenceStamp ?? ""] : request.reference ?? "";
  return JSON.stringify([request.provider ?? "chatgpt", prompt, request.kind, request.kind === "picture" ? request.shape ?? "square" : "square", refs, request.kind === "icon" ? request.style ?? "" : ""]);
}

/** Words every icon prompt shares; they say nothing about which picture is meant. */
const FILLER = new Set(["icon", "image", "picture", "png", "game", "roblox", "the", "and", "for", "with", "style", "cartoon", "simulator", "single", "one"]);

/** One form per word, so "coins" finds "coin" and "boxes" finds "box". */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && /(?:ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1 && !FILLER.has(word)).map(stem);
}

export class ImageLibrary {
  private readonly indexPath: string;

  constructor(private readonly dir: string) {
    this.indexPath = join(dir, INDEX_FILE);
  }

  /** Every saved picture whose file is still there unchanged, newest first. */
  list(): SavedImage[] {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.indexPath, "utf8")); } catch { return []; }
    if (!Array.isArray(parsed)) return [];
    const kept: SavedImage[] = [];
    for (const entry of parsed as SavedImage[]) {
      if (!entry || typeof entry.file !== "string" || typeof entry.prompt !== "string" || /[\\/]/.test(entry.file) || entry.file.startsWith(".")) continue;
      try {
        const stat = lstatSync(join(this.dir, entry.file));
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== entry.bytes) continue;
      } catch { continue; }
      kept.push(entry);
    }
    return kept.sort((a, b) => b.at - a.at);
  }

  add(entry: SavedImage): void {
    const all = [entry, ...this.list().filter((existing) => existing.file !== entry.file)].slice(0, MAX_ENTRIES);
    const temporary = `${this.indexPath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(all, null, 1));
    renameSync(temporary, this.indexPath);
  }

  /**
   * Pictures in the folder the index does not know: made before Wright kept
   * an index, or put there by the user. They have no prompt, so they are found
   * by file name only and never reused by generate_image. Newest first.
   */
  others(query = "", limit = 12): Array<{ file: string; bytes: number; at: number }> {
    let names: string[];
    try { names = readdirSync(this.dir); } catch { return []; }
    const known = new Set(this.list().map((entry) => entry.file));
    const wanted = [...new Set(words(query))];
    const found: Array<{ file: string; bytes: number; at: number; score: number }> = [];
    for (const file of names) {
      if (file.startsWith(".") || known.has(file) || !/\.(png|jpe?g|webp)$/i.test(file)) continue;
      const name = new Set(words(file.replace(/\.(png|jpe?g)$/i, "")));
      const score = wanted.filter((word) => name.has(word)).length;
      if (wanted.length && score === 0) continue;
      try {
        const stat = lstatSync(join(this.dir, file));
        if (stat.isFile() && !stat.isSymbolicLink()) found.push({ file, bytes: stat.size, at: stat.mtimeMs, score });
      } catch { /* vanished */ }
    }
    return found.sort((a, b) => b.score - a.score || b.at - a.at).slice(0, limit).map(({ score: _score, ...rest }) => rest);
  }

  /**
   * Saved pictures and the folder's other pictures together, best match first,
   * on one scale: a word in the file name counts 2, one in the prompt 1. No
   * query lists the newest.
   */
  lookup(query: string, limit: number): Array<{ entry?: SavedImage; file: string; at: number }> {
    const wanted = [...new Set(words(query))];
    const scoreOf = (file: string, prompt: string) => {
      const name = new Set(words(file.replace(/\.(png|jpe?g)$/i, "")));
      const said = new Set(words(prompt));
      return wanted.reduce((sum, word) => sum + (name.has(word) ? 2 : said.has(word) ? 1 : 0), 0);
    };
    const rows = [
      ...this.list().map((entry) => ({ entry, file: entry.file, at: entry.at, score: scoreOf(entry.file, entry.prompt) })),
      ...this.others("", 500).map((other) => ({ file: other.file, at: other.at, score: scoreOf(other.file, "") })),
    ];
    return rows.filter((row) => !wanted.length || row.score > 0).sort((a, b) => b.score - a.score || b.at - a.at).slice(0, limit)
      .map(({ score: _score, ...row }) => row);
  }

  /** The newest picture made from exactly this request, if its file is still there. */
  findSame(request: SavedRequest): SavedImage | undefined {
    const key = requestKey(request);
    return this.list().find((entry) => requestKey(entry) === key);
  }

  /** Pictures whose prompt or name mentions the query's words, best match first. No query lists the newest. */
  search(query: string, limit: number): SavedImage[] {
    const all = this.list();
    const wanted = [...new Set(words(query))];
    if (wanted.length === 0) return all.slice(0, limit);
    return all
      .map((entry) => {
        const name = new Set(words(entry.file.replace(/\.png$/i, "")));
        const prompt = new Set(words(entry.prompt));
        // A word in the file name says more than one somewhere in the prompt.
        const score = wanted.reduce((sum, word) => sum + (name.has(word) ? 2 : prompt.has(word) ? 1 : 0), 0);
        return { entry, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score || b.entry.at - a.entry.at)
      .slice(0, limit)
      .map((row) => row.entry);
  }
}
