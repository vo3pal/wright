/**
 * A game's plan on disk: a folder of Markdown notes the user owns, with the
 * pictures pasted into them, the reference material beside them, and Wright's
 * own bookkeeping in `.wright`. The folder opens in any Markdown editor.
 *
 *   Systems/Diving/Oxygen/Drain.md   nested notes
 *   assets/<id>.png                  pictures in notes
 *   sources/index.json, <id>.<ext>   reference material
 *   .wright/vault.json               which plan this is, pinned notes, ticks, claims
 *   .wright/history/<note>/          earlier versions of each note
 *   .wright/trash/                   notes the user deleted
 *
 * Reads are synchronous; every write goes through one queue per vault, so a
 * rename can never race a save.
 */
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, type Dirent } from "node:fs";
import { mkdir, open, readFile, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  MAX_PLAN_NOTE_CHARS, MAX_PLAN_NOTES, MAX_PLAN_PATH, MAX_PLAN_SOURCES, MAX_PLAN_SOURCE_CHARS,
  type PlanClaim, type PlanHistoryEntry, type PlanNoteInfo, type PlanSourceInfo, type PlanTick,
} from "../protocol.js";
import { normalizeText, parseNote, progress } from "./planDoc.js";

/** Which plan a place belongs to. Places of one published game share a universe, and so a plan. */
export function planKeyOf(project: { id: string; universeId: number }): string {
  return project.universeId > 0 ? `uni:${project.universeId}` : project.id;
}

const folderOf = (key: string): string => createHash("sha256").update(key).digest("hex").slice(0, 32);

const MAX_SEGMENT_CHARS = 80;
const RESERVED_FOLDERS = new Set(["assets", "sources"]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
// Characters a file name or a [[link]] cannot carry.
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]/;
const ASSET_PATH = /^assets\/[a-f0-9]{24}\.(png|jpg|webp)$/;
const SOURCE_ID = /^[a-f0-9]{16}$/;
const HISTORY_ID = /^(\d{13})-(user|wright|outside|restore)$/;
const MAX_HISTORY_PER_NOTE = 40;
const TRASH_RETENTION_MS = 30 * 86_400_000;
const IMAGE_EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const IMAGE_TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

export type CleanPath = { ok: true; path: string } | { ok: false; error: string };

/** A note's path as the vault accepts it: "Shop" or "Systems/Shop", never a way out of the folder. */
export function cleanNotePath(raw: string): CleanPath {
  if (typeof raw !== "string") return { ok: false, error: "A note needs a name." };
  const segments = raw.trim().replace(/\\/g, "/").replace(/\.md$/i, "").split("/").map((segment) => segment.trim());
  if (segments.length === 0 || segments.some((segment) => !segment)) return { ok: false, error: "A note needs a name." };
  if (segments.join("/").length > MAX_PLAN_PATH) return { ok: false, error: `Keep the full note path within ${MAX_PLAN_PATH} characters.` };
  for (const segment of segments) {
    if (segment.length > MAX_SEGMENT_CHARS) return { ok: false, error: `Keep note and folder names within ${MAX_SEGMENT_CHARS} characters.` };
    if (segment.startsWith(".") || segment.endsWith(".")) return { ok: false, error: "A name cannot start or end with a full stop." };
    if (BAD_CHARS.test(segment)) return { ok: false, error: "A name cannot contain \\ / : * ? \" < > | # ^ [ or ]." };
    if (WINDOWS_RESERVED.test(segment)) return { ok: false, error: `"${segment}" is a name Windows keeps for itself. Choose another.` };
  }
  if (segments.length > 1 && RESERVED_FOLDERS.has(segments[0]!.toLowerCase())) {
    return { ok: false, error: `The folder "${segments[0]}" holds the plan's own files. Choose another folder name.` };
  }
  return { ok: true, path: segments.join("/") };
}

/** A title made safe to be a note's name. */
export function noteNameFrom(title: string, fallback = "Untitled"): string {
  // eslint-disable-next-line no-control-regex
  const name = title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, MAX_SEGMENT_CHARS).trim();
  return name && !WINDOWS_RESERVED.test(name) ? name : fallback;
}

/**
 * The note a [[link]] means: the note at that path, else the one note with
 * that name in any folder. Case does not matter, as on disk.
 */
export function resolveLink(notes: readonly { path: string }[], target: string): string | undefined {
  const wanted = target.trim().replace(/\\/g, "/").replace(/\.md$/i, "").toLowerCase();
  if (!wanted) return undefined;
  const exact = notes.find((note) => note.path.toLowerCase() === wanted);
  if (exact) return exact.path;
  const named = notes.filter((note) => note.path.toLowerCase().split("/").pop() === wanted);
  return named.length === 1 ? named[0]!.path : undefined;
}

/** Write a file so that a crash leaves either the old contents or the new, never a part of each. */
async function atomicWrite(path: string, content: string | Buffer): Promise<void> {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temporary, content);
  const file = await open(temporary, "r+");
  try { await file.sync(); } finally { await file.close(); }
  await rename(temporary, path);
}

interface VaultMeta {
  version: 1;
  key: string;
  pinned: string[];
  ticks: PlanTick[];
  claims: PlanClaim[];
}

interface StoredSource extends PlanSourceInfo {
  /** The file under sources/ that holds it, for a picture or a text. */
  file?: string;
}

interface CachedNote {
  path: string;
  mtimeMs: number;
  size: number;
  stats: NoteStats;
}

export interface NoteStats { chars: number; total: number; done: number; doing: number; links: string[] }

export function noteStats(text: string): NoteStats {
  const parsed = parseNote(text);
  return { chars: text.length, ...progress(parsed.items), links: parsed.links };
}

export type VaultResult<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

export class PlanVault {
  readonly dir: string;
  private meta: VaultMeta | null = null;
  private readonly cache = new Map<string, CachedNote>();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(root: string, readonly key: string) {
    this.dir = join(root, folderOf(key));
  }

  /** Whether anything has ever been written to this plan. */
  get exists(): boolean {
    return existsSync(join(this.dir, ".wright", "vault.json"));
  }

  /** Run one change after every earlier one has finished. */
  private queue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writes.catch(() => undefined).then(task);
    this.writes = next;
    return next;
  }

  /** Every queued change is on disk. */
  async settled(): Promise<void> {
    await this.writes.catch(() => undefined);
  }

  private fileOf(path: string): string {
    return join(this.dir, `${path}.md`);
  }

  /** Keep the spelling of each existing folder. Never traverse a junction or symlink. */
  private destination(path: string): VaultResult<{ path: string }> {
    const parts = path.split("/");
    let dir = this.dir;
    for (let i = 0; i < parts.length - 1; i++) {
      const entry = readdirSync(dir, { withFileTypes: true }).find((item) => same(item.name, parts[i]!));
      if (!entry) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) return { ok: false, error: `"${entry.name}" is not a plan folder.` };
      parts[i] = entry.name;
      dir = join(dir, entry.name);
    }
    return { ok: true, path: parts.join("/") };
  }

  private ensured = false;

  /** Make the folder and its bookkeeping file the first time anything is written. */
  private ensure(): void {
    if (this.ensured) return;
    this.ensured = true;
    if (this.exists) return;
    mkdirSync(join(this.dir, ".wright"), { recursive: true });
    void this.saveMeta();
  }

  // ── bookkeeping ────────────────────────────────────────────────────────────

  private loadMeta(): VaultMeta {
    if (this.meta) return this.meta;
    const empty: VaultMeta = { version: 1, key: this.key, pinned: [], ticks: [], claims: [] };
    try {
      const raw = JSON.parse(readFileSync(join(this.dir, ".wright", "vault.json"), "utf8")) as Partial<VaultMeta>;
      const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
      this.meta = {
        ...empty,
        pinned: strings(raw.pinned),
        ticks: Array.isArray(raw.ticks) ? raw.ticks.filter((tick) => tick && typeof tick.note === "string" && typeof tick.item === "string") : [],
        claims: Array.isArray(raw.claims) ? raw.claims.filter((claim) => claim && typeof claim.note === "string" && typeof claim.item === "string" && typeof claim.runId === "string") : [],
      };
    } catch {
      this.meta = empty;
    }
    return this.meta;
  }

  private saveMeta(): Promise<void> {
    const content = JSON.stringify({ ...this.loadMeta(), key: this.key }, null, 2);
    return this.queue(async () => {
      await mkdir(join(this.dir, ".wright"), { recursive: true });
      await atomicWrite(join(this.dir, ".wright", "vault.json"), content);
    });
  }

  get pinned(): string[] { return this.loadMeta().pinned; }
  get ticks(): PlanTick[] { return this.loadMeta().ticks; }
  get claims(): PlanClaim[] { return this.loadMeta().claims; }

  setPinned(path: string, pinned: boolean): Promise<void> {
    const meta = this.loadMeta();
    meta.pinned = meta.pinned.filter((entry) => !same(entry, path));
    if (pinned) meta.pinned.push(path);
    return this.saveMeta();
  }

  /** Replace what is recorded about ticks and claims. */
  setMarks(change: { ticks?: PlanTick[]; claims?: PlanClaim[] }): Promise<void> {
    const meta = this.loadMeta();
    if (change.ticks) meta.ticks = change.ticks.slice(-400);
    if (change.claims) meta.claims = change.claims.slice(-100);
    return this.saveMeta();
  }

  // ── notes ──────────────────────────────────────────────────────────────────

  /** Every note found in the folder, in name order. Files the vault would not have named are left alone. */
  scan(): CachedNote[] {
    if (!existsSync(this.dir)) return [];
    const found: CachedNote[] = [];
    const byName = (a: Dirent, b: Dirent) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
    const visit = (folder: string): void => {
      let entries: Dirent[];
      try { entries = readdirSync(folder ? join(this.dir, folder) : this.dir, { withFileTypes: true }).sort(byName); } catch { return; }
      for (const entry of entries) {
        if (found.length >= MAX_PLAN_NOTES) return;
        if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          const child = folder ? `${folder}/${entry.name}` : entry.name;
          const probe = cleanNotePath(`${child}/x`);
          if (probe.ok && probe.path === `${child}/x`) visit(child);
          continue;
        }
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue;
        const path = (folder ? `${folder}/` : "") + entry.name.slice(0, -3);
        const clean = cleanNotePath(path);
        if (!clean.ok || clean.path !== path) continue;
        try {
          const file = this.fileOf(path);
          const stat = statSync(file);
          if (stat.size > MAX_PLAN_NOTE_CHARS * 4) continue;
          let cached = this.cache.get(path.toLowerCase());
          if (!cached || cached.path !== path || cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) {
            cached = { path, mtimeMs: stat.mtimeMs, size: stat.size, stats: noteStats(normalizeText(readFileSync(file, "utf8"))) };
            this.cache.set(path.toLowerCase(), cached);
          }
          found.push(cached);
        } catch { /* a file that vanished mid-scan is simply not listed */ }
      }
    };
    visit("");
    // Files first at each level would split a folder from its notes; one flat name order keeps them together.
    return found.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
  }

  noteInfo(note: CachedNote): PlanNoteInfo {
    return { path: note.path, updatedAt: Math.round(note.mtimeMs), ...note.stats, pinned: this.pinned.some((entry) => same(entry, note.path)) };
  }

  /** The path of an existing note as it is spelled on disk. */
  find(path: string): string | undefined {
    const clean = cleanNotePath(path);
    if (!clean.ok) return undefined;
    return this.scan().find((note) => same(note.path, clean.path))?.path;
  }

  read(path: string): string | undefined {
    const found = this.find(path);
    return found ? this.readIndexed(found) : undefined;
  }

  /** Only for paths returned by the current scan; avoid scanning the whole tree once per hit. */
  readIndexed(path: string): string | undefined {
    const clean = cleanNotePath(path);
    if (!clean.ok || clean.path !== path) return undefined;
    try {
      let dir = this.dir;
      for (const part of path.split("/").slice(0, -1)) {
        dir = join(dir, part);
        if (!lstatSync(dir).isDirectory()) return undefined;
      }
      const file = this.fileOf(path);
      const info = lstatSync(file);
      return info.isFile() && info.size <= MAX_PLAN_NOTE_CHARS * 4 ? normalizeText(readFileSync(file, "utf8")) : undefined;
    } catch { return undefined; }
  }

  /** Save a note's text. The note must already have a valid path. */
  write(path: string, text: string): Promise<void> {
    this.ensure();
    return this.queue(async () => {
      const target = this.destination(path);
      if (!target.ok) throw new Error(target.error);
      const file = this.fileOf(target.path);
      await mkdir(dirname(file), { recursive: true });
      await atomicWrite(file, text);
    });
  }

  async create(path: string, text = "", draft = false): Promise<VaultResult<{ path: string }>> {
    const clean = cleanNotePath(path);
    if (!clean.ok) return clean;
    if (text.length > MAX_PLAN_NOTE_CHARS) return { ok: false, error: `A note can hold ${MAX_PLAN_NOTE_CHARS.toLocaleString("en-US")} characters. Split this one.` };
    this.ensure();
    // Two editors (or Wright) can both have seen an empty vault. Reserve the name inside the write queue.
    const created = await this.queue(async () => {
      const notes = this.scan();
      if (notes.length >= MAX_PLAN_NOTES) return { error: `A plan can hold ${MAX_PLAN_NOTES} notes. Merge or delete some first.` };
      const target = this.destination(clean.path);
      if (!target.ok) return { error: target.error };
      const prefix = target.path.slice(0, target.path.lastIndexOf("/") + 1);
      const name = target.path.slice(prefix.length);
      let final = target.path;
      for (let n = 2; notes.some((note) => same(note.path, final)); n++) {
        if (!draft) return { error: `There is already a note called "${clean.path}".` };
        const room = Math.min(MAX_SEGMENT_CHARS, MAX_PLAN_PATH - prefix.length) - ` ${n}`.length;
        if (room < 1) return { error: "Shorten this folder path to save a separate copy." };
        final = `${prefix}${name.slice(0, room)} ${n}`;
      }
      const file = this.fileOf(final);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, normalizeText(text), { flag: "wx" });
      return { path: final, first: !notes.length };
    });
    if (created.error !== undefined) return { ok: false, error: created.error };
    if (created.first) await this.setPinned(created.path, true);
    return { ok: true, path: created.path };
  }

  private historyDir(path: string): string {
    return join(this.dir, ".wright", "history", folderOf(path.toLowerCase()).slice(0, 16));
  }

  /** Only prune empty ancestors of the old path. rmdir stops at the first sibling or unrelated file. */
  private async pruneParents(path: string): Promise<void> {
    const parts = path.split("/");
    while (parts.length > 1) {
      parts.pop();
      try { await rmdir(join(this.dir, ...parts)); } catch { break; }
    }
  }

  private async movedNotes(moves: Map<string, string>): Promise<void> {
    const paths = new Map<string, string>();
    for (const [from, to] of moves) {
      paths.set(from.toLowerCase(), to);
      this.cache.delete(from.toLowerCase());
      const history = this.historyDir(from);
      if (!same(from, to) && existsSync(history)) await rename(history, this.historyDir(to)).catch(() => undefined);
    }
    const moved = (path: string) => paths.get(path.toLowerCase()) ?? path;
    const meta = this.loadMeta();
    meta.pinned = meta.pinned.map(moved);
    meta.ticks = meta.ticks.map((tick) => ({ ...tick, note: moved(tick.note) }));
    meta.claims = meta.claims.map((claim) => ({ ...claim, note: moved(claim.note) }));
    await this.saveMeta();
  }

  /** Move the folder once, not a sequence of file moves that can leave a split tree. */
  async moveFolder(from: string, to: string): Promise<VaultResult<{ moves: Map<string, string> }>> {
    const source = cleanNotePath(`${from}/x`);
    if (!source.ok) return source;
    const destination = cleanNotePath(`${to}/x`);
    if (!destination.ok) return destination;
    const result = await this.queue(async (): Promise<VaultResult<{ moves: Map<string, string> }>> => {
      const prefix = source.path.slice(0, -1).toLowerCase();
      const notes = this.scan().filter((note) => note.path.toLowerCase().startsWith(prefix));
      if (!notes.length) return { ok: false, error: "That folder no longer has any notes." };
      const current = notes[0]!.path.split("/").slice(0, source.path.split("/").length - 1).join("/");
      const target = this.destination(destination.path.slice(0, -2));
      if (!target.ok) return target;
      if (target.path.toLowerCase().startsWith(prefix)) return { ok: false, error: "A folder cannot go inside itself." };
      const moves = new Map<string, string>();
      if (target.path === current) return { ok: true, moves };
      for (const { path } of notes) {
        const next = cleanNotePath(target.path + path.slice(current.length));
        if (!next.ok) return next;
        moves.set(path, next.path);
      }
      const nextDir = join(this.dir, target.path);
      const oldDir = join(this.dir, current);
      const exists = lstatSync(nextDir, { throwIfNoEntry: false });
      if (exists && (!same(current, target.path) || exists.ino !== lstatSync(oldDir).ino)) {
        return { ok: false, error: "That destination already exists. Choose another path." };
      }
      await mkdir(dirname(nextDir), { recursive: true });
      await rename(oldDir, nextDir);
      await this.pruneParents(current);
      return { ok: true, moves };
    });
    if (result.ok && result.moves.size) await this.movedNotes(result.moves);
    return result;
  }

  async rename(from: string, to: string): Promise<VaultResult<{ from: string; to: string }>> {
    const current = this.find(from);
    if (!current) return { ok: false, error: `There is no note called "${from}".` };
    const clean = cleanNotePath(to);
    if (!clean.ok) return clean;
    if (clean.path === current) return { ok: true, from: current, to: current };
    const movedFile = await this.queue(async () => {
      const destination = this.destination(clean.path);
      if (!destination.ok) return destination;
      const target = destination.path;
      if (target === current) return destination;
      const targetFile = this.fileOf(target);
      const exists = lstatSync(targetFile, { throwIfNoEntry: false });
      if (same(current, target) ? exists && exists.ino !== lstatSync(this.fileOf(current)).ino : exists || this.find(target)) {
        return { ok: false as const, error: `There is already a note called "${target}".` };
      }
      await mkdir(dirname(targetFile), { recursive: true });
      await rename(this.fileOf(current), targetFile);
      await this.pruneParents(current);
      return destination;
    });
    if (!movedFile.ok) return movedFile;
    const target = movedFile.path;
    await this.movedNotes(new Map([[current, target]]));
    return { ok: true, from: current, to: target };
  }

  /** Move a note to the plan's trash. Its history stays, so it can be brought back by hand. */
  async remove(path: string): Promise<VaultResult<{ path: string }>> {
    const current = this.find(path);
    if (!current) return { ok: false, error: `There is no note called "${path}".` };
    await this.queue(async () => {
      const trash = join(this.dir, ".wright", "trash");
      await mkdir(trash, { recursive: true });
      await rename(this.fileOf(current), join(trash, `${Date.now()}-${randomBytes(4).toString("hex")}-${current.replace(/\//g, "_")}.md`));
      await this.pruneParents(current);
    });
    const meta = this.loadMeta();
    meta.pinned = meta.pinned.filter((entry) => !same(entry, current));
    meta.ticks = meta.ticks.filter((entry) => !same(entry.note, current));
    meta.claims = meta.claims.filter((entry) => !same(entry.note, current));
    await this.saveMeta();
    this.cache.delete(current.toLowerCase());
    return { ok: true, path: current };
  }

  // ── history ────────────────────────────────────────────────────────────────

  /** Keep a copy of a note as it is now. Identical to the newest copy, it is not kept twice. */
  snapshot(path: string, text: string, by: PlanHistoryEntry["by"], now = Date.now()): Promise<void> {
    return this.queue(async () => {
      const dir = this.historyDir(path);
      await mkdir(dir, { recursive: true });
      const entries = readdirSync(dir).filter((name) => HISTORY_ID.test(name.replace(/\.md$/, ""))).sort();
      const newest = entries.at(-1);
      if (newest && await readFile(join(dir, newest), "utf8").catch(() => null) === text) return;
      // Two copies in one millisecond still get their own names, in order.
      let stamp = now;
      while (entries.some((name) => name.startsWith(String(stamp).padStart(13, "0")))) stamp += 1;
      await atomicWrite(join(dir, `${String(stamp).padStart(13, "0")}-${by}.md`), text);
      for (const old of entries.slice(0, Math.max(0, entries.length + 1 - MAX_HISTORY_PER_NOTE))) await rm(join(dir, old), { force: true });
    });
  }

  history(path: string): PlanHistoryEntry[] {
    const dir = this.historyDir(this.find(path) ?? path);
    let names: string[];
    try { names = readdirSync(dir); } catch { return []; }
    const entries: PlanHistoryEntry[] = [];
    for (const name of names) {
      const id = name.replace(/\.md$/, "");
      const match = HISTORY_ID.exec(id);
      if (!match) continue;
      let chars = 0;
      try { chars = statSync(join(dir, name)).size; } catch { continue; }
      entries.push({ id, at: Number(match[1]), by: match[2] as PlanHistoryEntry["by"], chars });
    }
    return entries.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
  }

  readHistory(path: string, entry: string): string | undefined {
    if (!HISTORY_ID.test(entry)) return undefined;
    try { return normalizeText(readFileSync(join(this.historyDir(this.find(path) ?? path), `${entry}.md`), "utf8")); } catch { return undefined; }
  }

  // ── pictures in notes ──────────────────────────────────────────────────────

  /** Move an uploaded picture into the plan, or with `keep`, copy it. Returns the path a note's Markdown uses. */
  async addAsset(sourceFile: string, mediaType: string, keep = false): Promise<VaultResult<{ path: string }>> {
    const extension = IMAGE_EXTENSIONS[mediaType];
    if (!extension) return { ok: false, error: "Only PNG, JPEG and WebP pictures can go in a plan." };
    this.ensure();
    const path = `assets/${randomBytes(12).toString("hex")}.${extension}`;
    await this.queue(async () => {
      await mkdir(join(this.dir, "assets"), { recursive: true });
      // A rename can fail across volumes; a copy then a delete cannot.
      const target = join(this.dir, ...path.split("/"));
      if (keep) await writeFile(target, await readFile(sourceFile));
      else await rename(sourceFile, target).catch(async () => { await writeFile(target, await readFile(sourceFile)); await rm(sourceFile, { force: true }); });
    });
    return { ok: true, path };
  }

  readAsset(path: string): { mediaType: string; data: string } | undefined {
    const match = ASSET_PATH.exec(path);
    if (!match) return undefined;
    try {
      const file = join(this.dir, ...path.split("/"));
      if (lstatSync(file).isSymbolicLink()) return undefined;
      return { mediaType: IMAGE_TYPES[match[1]!]!, data: readFileSync(file).toString("base64") };
    } catch { return undefined; }
  }

  // ── sources ────────────────────────────────────────────────────────────────

  private loadSources(): StoredSource[] {
    try {
      const raw: unknown = JSON.parse(readFileSync(join(this.dir, "sources", "index.json"), "utf8"));
      if (!Array.isArray(raw)) return [];
      return raw.filter((entry): entry is StoredSource => !!entry && typeof entry === "object" && SOURCE_ID.test(String((entry as StoredSource).id)) &&
        ["image", "text", "link", "instance"].includes((entry as StoredSource).kind) && typeof (entry as StoredSource).title === "string");
    } catch { return []; }
  }

  private async saveSources(sources: StoredSource[]): Promise<void> {
    this.ensure();
    const content = JSON.stringify(sources, null, 2);
    await mkdir(join(this.dir, "sources"), { recursive: true });
    await atomicWrite(join(this.dir, "sources", "index.json"), content);
  }

  sources(): PlanSourceInfo[] {
    return this.loadSources().map(({ file: _file, ...info }) => ({ ...info, note: typeof info.note === "string" ? info.note : "", enabled: info.enabled !== false }));
  }

  /** Add reference material. `file` is an uploaded picture or text to move in. */
  async addSource(input: Omit<PlanSourceInfo, "id" | "addedAt" | "enabled">, file?: { path: string; extension: string }): Promise<VaultResult<{ source: PlanSourceInfo }>> {
    // Serialise the read-modify-write, not just the final write: two galleries may save at once.
    return this.queue(() => this.storeSource(input, file));
  }

  private async storeSource(input: Omit<PlanSourceInfo, "id" | "addedAt" | "enabled">, file?: { path: string; extension: string }): Promise<VaultResult<{ source: PlanSourceInfo }>> {
    const sources = this.loadSources();
    if (sources.length >= MAX_PLAN_SOURCES) return { ok: false, error: `A plan can hold ${MAX_PLAN_SOURCES} sources. Remove some first.` };
    const id = randomBytes(8).toString("hex");
    const stored: StoredSource = { ...input, id, enabled: true, addedAt: Date.now(), ...(file ? { file: `${id}.${file.extension}` } : {}) };
    this.ensure();
    if (file) {
      await mkdir(join(this.dir, "sources"), { recursive: true });
      const target = join(this.dir, "sources", stored.file!);
      await rename(file.path, target).catch(async () => { await writeFile(target, await readFile(file.path)); await rm(file.path, { force: true }); });
    }
    await this.saveSources([...sources, stored]);
    const { file: _file, ...source } = stored;
    return { ok: true, source };
  }

  async updateSource(id: string, change: { title?: string; note?: string; enabled?: boolean }): Promise<VaultResult> {
    return this.queue<VaultResult>(async () => {
      const sources = this.loadSources();
      const source = sources.find((entry) => entry.id === id);
      if (!source) return { ok: false, error: "That source is no longer in the plan." };
      if (change.title !== undefined && change.title.trim()) source.title = change.title.trim().slice(0, 120);
      if (change.note !== undefined) source.note = change.note.trim().slice(0, 300);
      if (change.enabled !== undefined) source.enabled = change.enabled;
      await this.saveSources(sources);
      return { ok: true };
    });
  }

  async removeSource(id: string): Promise<VaultResult> {
    return this.queue<VaultResult>(async () => {
      const sources = this.loadSources();
      const source = sources.find((entry) => entry.id === id);
      if (!source) return { ok: false, error: "That source is no longer in the plan." };
      await this.saveSources(sources.filter((entry) => entry.id !== id));
      if (source.file?.startsWith(`${id}.`) && /^[a-f0-9]{16}\.(png|jpg|webp|txt)$/.test(source.file)) {
        await rm(join(this.dir, "sources", source.file), { force: true });
      }
      return { ok: true };
    });
  }

  /** A source's contents: the text of a text source, the bytes of a picture. */
  readSource(id: string): { info: PlanSourceInfo; text?: string; image?: { mediaType: string; data: string } } | undefined {
    const stored = this.loadSources().find((entry) => entry.id === id);
    if (!stored) return undefined;
    const { file, ...rest } = stored;
    const info: PlanSourceInfo = { ...rest, note: typeof rest.note === "string" ? rest.note : "", enabled: rest.enabled !== false };
    if (!file || !file.startsWith(`${id}.`) || !/^[a-f0-9]{16}\.(png|jpg|webp|txt)$/.test(file)) return { info };
    try {
      const path = join(this.dir, "sources", file);
      if (lstatSync(path).isSymbolicLink()) return { info };
      if (file.endsWith(".txt")) return { info, text: normalizeText(readFileSync(path, "utf8")).slice(0, MAX_PLAN_SOURCE_CHARS) };
      return { info, image: { mediaType: IMAGE_TYPES[file.split(".").pop()!]!, data: readFileSync(path).toString("base64") } };
    } catch { return { info }; }
  }

  async clearContents(): Promise<VaultResult> {
    const failed = await this.queue(async (): Promise<string | null> => {
      try {
        const notes = this.scan();
        if (notes.length > 0) {
          const trash = join(this.dir, ".wright", "trash");
          await mkdir(trash, { recursive: true });
          for (const note of notes) {
            await rename(this.fileOf(note.path), join(trash, `${Date.now()}-${randomBytes(4).toString("hex")}-${note.path.replace(/\//g, "_")}.md`));
            await this.pruneParents(note.path);
          }
        }
        const sources = this.loadSources();
        if (sources.length > 0 || existsSync(join(this.dir, "sources"))) {
          for (const source of sources) {
            if (source.file?.startsWith(`${source.id}.`) && /^[a-f0-9]{16}\.(png|jpg|webp|txt)$/.test(source.file)) {
              await rm(join(this.dir, "sources", source.file), { force: true });
            }
          }
          if (existsSync(join(this.dir, "sources", "index.json"))) {
            await this.saveSources([]);
          }
        }
        const assetsDir = join(this.dir, "assets");
        if (existsSync(assetsDir)) {
          for (const entry of readdirSync(assetsDir, { withFileTypes: true })) {
            if (!entry.isFile() || entry.isSymbolicLink()) continue;
            if (/^[a-f0-9]{24}\.(png|jpg|webp)$/.test(entry.name)) {
              await rm(join(assetsDir, entry.name), { force: true });
            }
          }
          await rmdir(assetsDir).catch(() => undefined);
        }
        this.cache.clear();
        return null;
      } catch {
        return "Could not clear the plan because a file is open in another program. Close it and try again.";
      }
    });
    if (failed) return { ok: false, error: failed };
    const meta = this.loadMeta();
    meta.pinned = [];
    meta.ticks = [];
    meta.claims = [];
    if (this.exists) await this.saveMeta();
    return { ok: true };
  }
}

/** Every game's plan, each in its own folder under `<data>/plans`. */
export class PlanVaults {
  private readonly open = new Map<string, PlanVault>();

  constructor(readonly root: string) {}

  get(key: string): PlanVault {
    let vault = this.open.get(key);
    if (!vault) {
      vault = new PlanVault(this.root, key);
      this.open.set(key, vault);
    }
    return vault;
  }

  /**
   * Copy one plan into another that has nothing in it yet: a place that was
   * published gets a new identity, and its plan should follow it. The plan it
   * came from is left as it was.
   */
  async copy(fromKey: string, toKey: string): Promise<VaultResult> {
    if (fromKey === toKey) return { ok: false, error: "That is the same plan." };
    const from = this.get(fromKey);
    const to = this.get(toKey);
    if (from.scan().length === 0) return { ok: false, error: "That place has no plan to copy." };
    if (to.scan().length > 0) return { ok: false, error: "This plan already has notes. A plan can only be copied into an empty one." };
    await from.settled();
    await to.settled();
    try {
      cpSync(from.dir, to.dir, { recursive: true, force: true, filter: (source) => !lstatSync(source).isSymbolicLink() });
    } catch (error) {
      return { ok: false, error: `The plan could not be copied: ${error instanceof Error ? error.message : String(error)}` };
    }
    // A fresh object reads the copied bookkeeping, and is told which plan it now is.
    this.open.delete(toKey);
    await this.get(toKey).setMarks({ claims: [] });
    return { ok: true };
  }

  async clear(key: string): Promise<VaultResult<{ notes: number; sources: number }>> {
    const vault = this.get(key);
    await vault.settled();
    const notes = vault.scan().length;
    const sources = vault.sources().length;
    this.open.delete(key);
    if (!existsSync(vault.dir)) return { ok: true, notes: 0, sources: 0 };
    const trash = join(this.root, ".trash");
    mkdirSync(trash, { recursive: true });
    try {
      renameSync(vault.dir, join(trash, `${Date.now()}-${folderOf(key)}-${randomBytes(4).toString("hex")}`));
    } catch {
      const result = await this.get(key).clearContents();
      if (!result.ok) return result;
    }
    return { ok: true, notes, sources };
  }

  /** Move a plan to the trash, to be removed for good a month later. */
  async trash(key: string): Promise<void> {
    const vault = this.get(key);
    await vault.settled();
    this.open.delete(key);
    if (!existsSync(vault.dir)) return;
    const trash = join(this.root, ".trash");
    mkdirSync(trash, { recursive: true });
    try { renameSync(vault.dir, join(trash, `${Date.now()}-${folderOf(key)}`)); } catch { /* still in use; it stays where it is */ }
  }

  /** Remove trashed plans older than a month. */
  sweepTrash(now = Date.now()): void {
    const trash = join(this.root, ".trash");
    let names: string[];
    try { names = readdirSync(trash); } catch { return; }
    for (const name of names) {
      const at = Number(/^(\d{13})-[a-f0-9]{32}(?:-[a-f0-9]{8})?$/.exec(name)?.[1]);
      if (Number.isFinite(at) && now - at > TRASH_RETENTION_MS) {
        try { rmSync(join(trash, name), { recursive: true, force: true }); } catch { /* next time */ }
      }
    }
  }

  async settled(): Promise<void> {
    await Promise.all([...this.open.values()].map((vault) => vault.settled()));
  }
}
