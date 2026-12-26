/**
 * The plans as the running host holds them: the vaults on disk, and for each
 * note anyone has opened, the one authority every window and Wright write
 * through. This is where a change becomes an event, a saved file and, now and
 * then, a copy in the note's history.
 */
import {
  MAX_PLAN_NOTE_CHARS, MAX_PLAN_NOTES,
  type HostEvent, type PlanEditInfo, type PlanHistoryEntry, type PlanIndex, type PlanNoteState, type PlanSourceInfo, type PlanUpdate,
} from "../protocol.js";
import { normalizeText, parseNote, rewriteLinks, setItemState, splitByHeading, textKey, type ItemState } from "./planDoc.js";
import { NoteAuthority, type PullResult } from "./planSync.js";
import { PlanVaults, cleanNotePath, noteNameFrom, noteStats, resolveLink, type PlanVault, type VaultResult } from "./vault.js";

export type PlanEvent = Extract<HostEvent, { type: "plan" }>;

/** How long after the last change a note is written to disk. */
const SAVE_DELAY_MS = 400;
/** The user's own edits get a copy in the history at most this often. */
const USER_SNAPSHOT_MS = 10 * 60_000;

interface OpenNote {
  key: string;
  path: string;
  authority: NoteAuthority;
  /** The text last known to be on disk. */
  saved: string;
  dirty: boolean;
  saving: Promise<void> | null;
  timer: NodeJS.Timeout | null;
  updatedAt: number;
  userSnapshotAt: number;
  /** Runs whose first edit to this note already has a copy of what was there before. */
  snapshotRuns: Set<string>;
  /** What the index last said about this note, so it is sent again only when that changes. */
  indexed: string;
}

export interface PlanWriter { runId?: string; threadId?: string }

const noteId = (key: string, path: string): string => `${key}\n${path.toLowerCase()}`;
const signature = (text: string): string => {
  const stats = noteStats(text);
  return `${stats.total}/${stats.done}/${stats.doing}/${stats.links.join("|")}`;
};

export class PlanLibrary {
  readonly vaults: PlanVaults;
  private readonly notes = new Map<string, OpenNote>();

  constructor(root: string, private readonly emit: (event: PlanEvent) => void, private readonly onError: (message: string) => void = () => {}) {
    this.vaults = new PlanVaults(root);
  }

  // ── reading ────────────────────────────────────────────────────────────────

  index(key: string): PlanIndex {
    const vault = this.vaults.get(key);
    const notes = vault.scan().map((cached) => {
      const info = vault.noteInfo(cached);
      const open = this.notes.get(noteId(key, info.path));
      // A note being edited is described by its text in memory, which the file trails by a moment.
      return open && (open.dirty || open.saving) ? { ...info, ...noteStats(open.authority.text), updatedAt: open.updatedAt } : info;
    });
    return { key, notes, sources: vault.sources(), claims: vault.claims, ticks: vault.ticks };
  }

  emitIndex(key: string): void {
    this.emit({ type: "plan", key, index: this.index(key) });
  }

  /** The note's authority, loaded on first use and brought up to date when its file was changed by another program. */
  private entry(vault: PlanVault, path: string): OpenNote | undefined {
    const id = noteId(vault.key, path);
    let note = this.notes.get(id);
    if (note && (note.dirty || note.saving)) return note;
    const disk = vault.readIndexed(path);
    if (disk === undefined) {
      if (note) this.drop(note);
      return undefined;
    }
    if (!note) {
      note = {
        key: vault.key, path, authority: new NoteAuthority(disk, MAX_PLAN_NOTE_CHARS), saved: disk, dirty: false, saving: null, timer: null,
        updatedAt: Date.now(), userSnapshotAt: 0, snapshotRuns: new Set(), indexed: signature(disk),
      };
      this.notes.set(id, note);
      return note;
    }
    if (disk !== note.saved) {
      const before = note.authority.text;
      const written = note.authority.write("disk", [disk]);
      note.saved = disk;
      if (written) {
        void vault.snapshot(path, before, "outside").catch(() => undefined);
        this.emit({ type: "plan", key: vault.key, note: { path, epoch: note.authority.epoch, version: note.authority.version, updates: [written.update] } });
      }
    }
    return note;
  }

  private drop(note: OpenNote): void {
    if (note.timer) clearTimeout(note.timer);
    note.timer = null;
    this.notes.delete(noteId(note.key, note.path));
  }

  /** A note's text as it stands, typing not yet saved included. */
  read(key: string, path: string): { path: string; text: string } | undefined {
    const vault = this.vaults.get(key);
    const found = vault.find(path) ?? resolveLink(vault.scan(), path);
    const note = found ? this.entry(vault, found) : undefined;
    return note ? { path: note.path, text: note.authority.text } : undefined;
  }

  /** A note's text without opening it: what is being typed when it is open, else the file. */
  indexedText(key: string, path: string): string | undefined {
    const open = this.notes.get(noteId(key, path));
    return open && (open.dirty || open.saving) ? open.authority.text : this.vaults.get(key).readIndexed(path);
  }

  /** Lines of any note that contain `query`, case ignored, in note order. */
  search(key: string, query: string, limit = 40, folder = "", path?: string): Array<{ note: string; line: number; text: string }> {
    const wanted = query.trim().toLowerCase();
    const hits: Array<{ note: string; line: number; text: string }> = [];
    if (!wanted) return hits;
    const vault = this.vaults.get(key);
    for (const note of path ? [{ path }] : vault.scan()) {
      if (folder && !note.path.toLowerCase().startsWith(`${folder.toLowerCase()}/`)) continue;
      for (const [index, line] of (this.indexedText(key, note.path) ?? "").split("\n").entries()) {
        if (!line.toLowerCase().includes(wanted)) continue;
        hits.push({ note: note.path, line: index + 1, text: line.trim().slice(0, 240) });
        if (hits.length >= limit) return hits;
      }
    }
    return hits;
  }

  /** Every checklist line of the plan that is not ticked, as "Note: item", in note order. */
  openItems(key: string, limit = 40, folder = "", offset = 0): string[] {
    const vault = this.vaults.get(key);
    const items: string[] = [];
    const prefix = folder ? `${folder.toLowerCase()}/` : "";
    for (const note of vault.scan()) {
      if (!note.path.toLowerCase().startsWith(prefix)) continue;
      for (const item of parseNote(this.indexedText(key, note.path) ?? "").items) {
        if (item.state === "done") continue;
        if (offset > 0) { offset--; continue; }
        items.push(`${note.path}: ${item.text}`);
        if (items.length >= limit) return items;
      }
    }
    return items;
  }

  open(key: string, path: string): VaultResult<{ state: PlanNoteState }> {
    const vault = this.vaults.get(key);
    const found = vault.find(path);
    const note = found ? this.entry(vault, found) : undefined;
    if (!note) return { ok: false, error: `There is no note called "${path}".` };
    return { ok: true, state: { path: note.path, text: note.authority.text, version: note.authority.version, epoch: note.authority.epoch, edits: note.authority.editList } };
  }

  /** Pick up changes made to open notes by another program, before a run reads them. */
  refresh(key: string): void {
    const vault = this.vaults.get(key);
    let removed = false;
    for (const note of [...this.notes.values()]) {
      if (note.key !== key) continue;
      const path = note.path;
      if (!this.entry(vault, path)) {
        removed = true;
        this.emit({ type: "plan", key, removed: path });
      }
    }
    if (removed) this.emitIndex(key);
  }

  // ── saving ─────────────────────────────────────────────────────────────────

  private changed(note: OpenNote): void {
    note.dirty = true;
    note.updatedAt = Date.now();
    if (note.timer) clearTimeout(note.timer);
    note.timer = setTimeout(() => { void this.save(note); }, SAVE_DELAY_MS);
    note.timer.unref?.();
  }

  private async save(note: OpenNote): Promise<void> {
    if (note.timer) clearTimeout(note.timer);
    note.timer = null;
    if (note.saving) await note.saving;
    if (!note.dirty || this.notes.get(noteId(note.key, note.path)) !== note) return;
    const text = note.authority.text;
    note.dirty = false;
    note.saving = this.vaults.get(note.key).write(note.path, text).then(
      () => { note.saved = text; },
      (error: unknown) => {
        note.dirty = true;
        this.onError(`Wright could not save the plan note "${note.path}": ${error instanceof Error ? error.message : String(error)}`);
      },
    ).finally(() => {
      note.saving = null;
      // Typing that arrived during the write already has its own timer.
      const now = signature(note.authority.text);
      if (now !== note.indexed) {
        note.indexed = now;
        this.emitIndex(note.key);
      }
    });
    await note.saving;
  }

  /** Write every unsaved note and wait for the disk. */
  async flush(): Promise<void> {
    await Promise.all([...this.notes.values()].map((note) => this.save(note)));
    await this.vaults.settled();
  }

  async flushVault(key: string): Promise<void> {
    const open = [...this.notes.values()].filter((note) => note.key === key);
    await Promise.all(open.map((note) => this.save(note)));
    await this.vaults.get(key).settled();
    if (open.some((note) => note.dirty || note.saving)) throw new Error("A note is still unsaved. Try again after it saves.");
    this.refresh(key);
  }

  dispose(): void {
    for (const note of this.notes.values()) if (note.timer) clearTimeout(note.timer);
  }

  // ── changes from a window ──────────────────────────────────────────────────

  private existing(key: string, path: string): OpenNote | undefined {
    return this.notes.get(noteId(key, path));
  }

  /** A window's changes. "stale": pull and send again. "reset": the note must be loaded afresh. */
  push(key: string, path: string, epoch: string, version: number, updates: PlanUpdate[]): VaultResult<{ version: number }> {
    const note = this.existing(key, path);
    if (!note || note.authority.epoch !== epoch) return { ok: false, error: "reset" };
    const before = note.authority.text;
    const result = note.authority.push(version, updates);
    if (!result.ok) {
      return { ok: false, error: result.reason === "too_large" ? `A note can hold ${MAX_PLAN_NOTE_CHARS.toLocaleString("en-US")} characters. Split this one.` : result.reason };
    }
    if (result.updates.length === 0) return { ok: true, version: result.version };
    const now = Date.now();
    if (now - note.userSnapshotAt > USER_SNAPSHOT_MS) {
      note.userSnapshotAt = now;
      void this.vaults.get(key).snapshot(note.path, before, "user").catch(() => undefined);
    }
    this.changed(note);
    this.emit({ type: "plan", key, note: { path: note.path, epoch, version: result.version, updates: result.updates } });
    return { ok: true, version: result.version };
  }

  pull(key: string, path: string, epoch: string, version: number): VaultResult<{ data: PullResult }> {
    const note = this.existing(key, path);
    if (!note || note.authority.epoch !== epoch) return { ok: false, error: "reset" };
    return { ok: true, data: note.authority.pull(version) };
  }

  // ── changes from the host's side ───────────────────────────────────────────

  /**
   * Change a note's text as Wright: `steps` are the texts it passes through.
   * The first edit a run makes to a note keeps a copy of what was there.
   */
  edit(key: string, path: string, writer: PlanWriter, steps: readonly string[], summary: string): VaultResult<{ path: string; edit?: PlanEditInfo }> {
    const vault = this.vaults.get(key);
    const found = vault.find(path);
    const note = found ? this.entry(vault, found) : undefined;
    if (!note) return { ok: false, error: `There is no note called "${path}".` };
    const final = steps.at(-1);
    if (final !== undefined && final.length > MAX_PLAN_NOTE_CHARS) {
      return { ok: false, error: `A note can hold ${MAX_PLAN_NOTE_CHARS.toLocaleString("en-US")} characters. Put this in another note.` };
    }
    const before = note.authority.text;
    const written = note.authority.write(`wright:${writer.runId ?? "host"}`, steps, {
      at: Date.now(), summary, ...(writer.runId ? { runId: writer.runId } : {}), ...(writer.threadId ? { threadId: writer.threadId } : {}),
    });
    if (!written) return { ok: true, path: note.path };
    if (writer.runId && !note.snapshotRuns.has(writer.runId)) {
      note.snapshotRuns.add(writer.runId);
      void vault.snapshot(note.path, before, "wright").catch(() => undefined);
    }
    this.changed(note);
    this.emit({ type: "plan", key, note: { path: note.path, epoch: note.authority.epoch, version: note.authority.version, updates: [written.update], ...(written.edit ? { edit: written.edit } : {}) } });
    return { ok: true, path: note.path, ...(written.edit ? { edit: written.edit } : {}) };
  }

  /** Replace a note's text without making it one of Wright's undoable edits: a restored version, a link kept up with a rename. */
  private replace(note: OpenNote, clientID: string, text: string): boolean {
    const written = note.authority.write(clientID, [text]);
    if (!written) return false;
    this.changed(note);
    this.emit({ type: "plan", key: note.key, note: { path: note.path, epoch: note.authority.epoch, version: note.authority.version, updates: [written.update] } });
    return true;
  }

  revertEdit(key: string, path: string, editId: string): VaultResult {
    const note = this.existing(key, path);
    if (!note) return { ok: false, error: "That note is not open." };
    const result = note.authority.revert(editId);
    if (!result.ok) return result;
    this.changed(note);
    this.emit({ type: "plan", key, note: { path: note.path, epoch: note.authority.epoch, version: note.authority.version, updates: [result.update] } });
    return { ok: true };
  }

  history(key: string, path: string): PlanHistoryEntry[] {
    return this.vaults.get(key).history(path);
  }

  readHistory(key: string, path: string, entry: string): string | undefined {
    return this.vaults.get(key).readHistory(path, entry);
  }

  /** Put an earlier version back. What the note held until now is kept in its history. */
  restore(key: string, path: string, entry: string): VaultResult {
    const vault = this.vaults.get(key);
    const found = vault.find(path);
    const note = found ? this.entry(vault, found) : undefined;
    if (!note) return { ok: false, error: `There is no note called "${path}".` };
    const text = vault.readHistory(note.path, entry);
    if (text === undefined) return { ok: false, error: "That version is no longer saved." };
    const before = note.authority.text;
    if (this.replace(note, "restore", text)) void vault.snapshot(note.path, before, "restore").catch(() => undefined);
    return { ok: true };
  }

  // ── notes ──────────────────────────────────────────────────────────────────

  async createNote(key: string, path: string, text = "", draft = false): Promise<VaultResult<{ path: string }>> {
    const vault = this.vaults.get(key);
    const created = await vault.create(path, text, draft);
    if (created.ok) {
      // A second "Rates" must not break an existing [[Rates]] or redirect it to a new root note.
      const after = this.index(key);
      const before = after.notes.filter((entry) => entry.path !== created.path);
      const name = created.path.split("/").pop()!;
      if (resolveLink(before, name) !== undefined) {
        this.retarget(key, before, new Map(), after.notes);
        this.emitIndex(key);
      } else this.emit({ type: "plan", key, index: after });
    }
    return created;
  }

  async moveFolder(key: string, from: string, to: string): Promise<VaultResult> {
    const vault = this.vaults.get(key);
    await this.flushVault(key);
    const before = this.index(key).notes;
    const moved = await vault.moveFolder(from, to);
    if (!moved.ok) return moved;
    this.retarget(key, before, moved.moves);
    this.emitIndex(key);
    return { ok: true };
  }

  async renameNote(key: string, from: string, to: string): Promise<VaultResult<{ from: string; to: string }>> {
    const vault = this.vaults.get(key);
    const current = vault.find(from);
    if (!current) return { ok: false, error: `There is no note called "${from}".` };
    const before = this.index(key).notes;
    const open = this.existing(key, current);
    if (open) await this.save(open);
    const renamed = await vault.rename(current, to);
    if (!renamed.ok) return renamed;
    if (renamed.from !== renamed.to) this.retarget(key, before, new Map([[renamed.from, renamed.to]]));
    this.emitIndex(key);
    return renamed;
  }

  private retarget(key: string, before: PlanIndex["notes"], moves: Map<string, string>, after = this.index(key).notes): void {
    const vault = this.vaults.get(key);
    for (const [from, to] of moves) {
      const open = this.existing(key, from);
      if (open) {
        this.notes.delete(noteId(key, from));
        open.path = to;
        this.notes.set(noteId(key, to), open);
      }
      this.emit({ type: "plan", key, renamed: { from, to } });
    }
    const redirect = (target: string): string | null => {
      const was = resolveLink(before, target);
      if (!was) return null;
      const next = moves.get(was) ?? was;
      if (!moves.has(was) && resolveLink(after, target) === was) return null;
      const short = next.split("/").pop()!;
      return !target.includes("/") && resolveLink(after, short) === next ? short : next;
    };
    for (const other of before) {
      if (!other.links.some((link) => redirect(link) !== null)) continue;
      const note = this.entry(vault, moves.get(other.path) ?? other.path);
      if (note) this.replace(note, "rename", rewriteLinks(note.authority.text, redirect));
    }
  }

  async deleteNote(key: string, path: string): Promise<VaultResult<{ path: string }>> {
    const vault = this.vaults.get(key);
    const current = vault.find(path);
    if (!current) return { ok: false, error: `There is no note called "${path}".` };
    const open = this.existing(key, current);
    if (open) {
      // What goes to the trash is the note as it was last typed.
      await this.save(open);
      this.drop(open);
    }
    const removed = await vault.remove(current);
    if (!removed.ok) return removed;
    this.emit({ type: "plan", key, removed: removed.path });
    this.emitIndex(key);
    return removed;
  }

  async pin(key: string, path: string, pinned: boolean): Promise<VaultResult> {
    const vault = this.vaults.get(key);
    const current = vault.find(path);
    if (!current) return { ok: false, error: `There is no note called "${path}".` };
    await vault.setPinned(current, pinned);
    this.emitIndex(key);
    return { ok: true };
  }

  /** Turn a Markdown document into notes. Names already taken get a number. */
  async importDocument(key: string, title: string, text: string, split: boolean): Promise<VaultResult<{ notes: string[] }>> {
    const vault = this.vaults.get(key);
    const source = normalizeText(text);
    if (!source.trim()) return { ok: false, error: "That document is empty." };
    const fallback = noteNameFrom(title.replace(/\.(md|markdown|txt)$/i, ""), "Imported");
    const pieces = split ? splitByHeading(source, fallback) : [{ title: fallback, text: source.replace(/\s+$/, "") + "\n" }];
    const before = this.index(key).notes;
    const taken = new Set(before.map((note) => note.path.toLowerCase()));
    if (taken.size + pieces.length > MAX_PLAN_NOTES) {
      return { ok: false, error: `That would make ${pieces.length} notes, and a plan can hold ${MAX_PLAN_NOTES}. Import it as one note instead.` };
    }
    const tooLong = pieces.find((piece) => piece.text.length > MAX_PLAN_NOTE_CHARS);
    if (tooLong) return { ok: false, error: `"${tooLong.title}" is longer than a note can hold (${MAX_PLAN_NOTE_CHARS.toLocaleString("en-US")} characters).` };
    const created: string[] = [];
    for (const piece of pieces) {
      const base = noteNameFrom(piece.title, fallback);
      let name = base;
      for (let count = 2; taken.has(name.toLowerCase()); count += 1) name = `${base.slice(0, 74)} ${count}`;
      const clean = cleanNotePath(name);
      if (!clean.ok) continue;
      const result = await vault.create(clean.path, piece.text);
      if (!result.ok) {
        if (!created.length) return result;
        break;
      }
      taken.add(result.path.toLowerCase());
      created.push(result.path);
    }
    if (created.some((name) => resolveLink(before, name))) this.retarget(key, before, new Map());
    this.emitIndex(key);
    return { ok: true, notes: created };
  }

  // ── sources and pictures ───────────────────────────────────────────────────

  async addSource(key: string, input: Omit<PlanSourceInfo, "id" | "addedAt" | "enabled">, file?: { path: string; extension: string }): Promise<VaultResult<{ source: PlanSourceInfo }>> {
    const added = await this.vaults.get(key).addSource(input, file);
    if (added.ok) this.emitIndex(key);
    return added;
  }

  async updateSource(key: string, id: string, change: { title?: string; note?: string; enabled?: boolean }): Promise<VaultResult> {
    const updated = await this.vaults.get(key).updateSource(id, change);
    if (updated.ok) this.emitIndex(key);
    return updated;
  }

  async removeSource(key: string, id: string): Promise<VaultResult> {
    const removed = await this.vaults.get(key).removeSource(id);
    if (removed.ok) this.emitIndex(key);
    return removed;
  }

  // ── who is working on what ─────────────────────────────────────────────────

  /** Record what a run did to checklist lines: one it started is claimed for its chat, one it ticked says whether that was checked. */
  async recordMarks(key: string, note: string, marks: ReadonlyArray<{ item: string; state: ItemState; verified: boolean; result?: string }>, by: { runId: string; threadId: string }): Promise<void> {
    if (marks.length === 0) return;
    const vault = this.vaults.get(key);
    let { ticks, claims } = vault;
    const now = Date.now();
    for (const mark of marks) {
      const other = (entry: { note: string; item: string }) => entry.note !== note || entry.item !== mark.item;
      ticks = ticks.filter(other);
      claims = claims.filter(other);
      if (mark.state === "done") ticks.push({ note, item: mark.item, verified: mark.verified, at: now, threadId: by.threadId, ...(mark.result ? { result: mark.result } : {}) });
      if (mark.state === "doing") claims.push({ note, item: mark.item, threadId: by.threadId, runId: by.runId, at: now });
    }
    await vault.setMarks({ ticks, claims });
    this.emitIndex(key);
  }

  /** A run ended. Lines it had started and did not finish go back to open, so another chat can take them. */
  async releaseRun(key: string, runId: string): Promise<void> {
    const vault = this.vaults.get(key);
    const mine = vault.claims.filter((claim) => claim.runId === runId);
    if (mine.length === 0) return;
    for (const claim of mine) {
      const found = vault.find(claim.note);
      const note = found ? this.entry(vault, found) : undefined;
      if (!note) continue;
      const text = note.authority.text;
      const item = parseNote(text).items.find((entry) => entry.state === "doing" && textKey(entry.text) === claim.item);
      if (item) this.replace(note, "release", setItemState(text, item, "open"));
    }
    await vault.setMarks({ claims: vault.claims.filter((claim) => claim.runId !== runId) });
    this.emitIndex(key);
  }

  // ── whole plans ────────────────────────────────────────────────────────────

  /** Forget the open notes of a plan whose folder is about to move or go. */
  private async close(key: string): Promise<void> {
    for (const note of [...this.notes.values()]) {
      if (note.key !== key) continue;
      await this.save(note);
      this.drop(note);
    }
  }

  async copy(fromKey: string, toKey: string): Promise<VaultResult> {
    await this.flush();
    await this.close(toKey);
    const copied = await this.vaults.copy(fromKey, toKey);
    if (copied.ok) this.emitIndex(toKey);
    return copied;
  }

  async clear(key: string): Promise<VaultResult<{ notes: number; sources: number }>> {
    const openPaths = [...this.notes.values()].filter((note) => note.key === key).map((note) => note.path);
    await this.close(key);
    const cleared = await this.vaults.clear(key);
    if (!cleared.ok) return cleared;
    for (const path of openPaths) this.emit({ type: "plan", key, removed: path });
    this.emitIndex(key);
    return cleared;
  }

  async trash(key: string): Promise<void> {
    await this.close(key);
    await this.vaults.trash(key);
    this.emitIndex(key);
  }
}
