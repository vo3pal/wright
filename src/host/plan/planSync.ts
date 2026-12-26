/**
 * One open plan note, as the host holds it: the text, a version, and the
 * changes that led to it. The windows and Wright are all clients of this one
 * authority (CodeMirror's collaborative-editing model), which is what lets
 * the user keep typing while Wright edits the same note.
 */
import { randomUUID } from "node:crypto";
import { ChangeSet, Text } from "@codemirror/state";
import type { PlanEditInfo, PlanUpdate } from "../protocol.js";

/** Changes kept for windows that fall behind; one further behind reloads the note. */
const MAX_KEPT_UPDATES = 400;
/** Edits of Wright's that can still be undone one by one. */
const MAX_KEPT_EDITS = 30;

export type PushResult =
  | { ok: true; version: number; updates: PlanUpdate[] }
  | { ok: false; reason: "stale" | "invalid" | "too_large" };

export type PullResult =
  | { reset: false; version: number; updates: PlanUpdate[] }
  | { reset: true; version: number; text: string };

interface KeptUpdate { clientID: string; changes: ChangeSet }

interface KeptEdit extends PlanEditInfo {
  /** The version the note had once the edit was in. */
  version: number;
  /** Turns the text after the edit back into the text before it. */
  inverse: ChangeSet;
  /** What the edit put in, in the text after the edit. */
  inserted: Array<[number, number]>;
}

const toText = (text: string): Text => Text.of(text.split("\n"));

/** The smallest single replacement that turns `before` into `after`. */
function replacement(before: string, after: string): { from: number; to: number; insert: string } | null {
  if (before === after) return null;
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix += 1;
  let suffix = 0;
  while (suffix < limit - prefix && before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)) suffix += 1;
  return { from: prefix, to: before.length - suffix, insert: after.slice(prefix, after.length - suffix) };
}

export class NoteAuthority {
  /** Changes whenever the note is loaded afresh, so a window never mixes two histories. */
  readonly epoch = randomUUID();
  private doc: Text;
  private updates: KeptUpdate[] = [];
  /** The version of the first kept update. */
  private base = 0;
  private edits: KeptEdit[] = [];

  constructor(text: string, private readonly maxChars: number) {
    this.doc = toText(text);
  }

  get version(): number { return this.base + this.updates.length; }
  get text(): string { return this.doc.toString(); }
  get length(): number { return this.doc.length; }

  /** Wright's edits that can still be undone, newest last. */
  get editList(): PlanEditInfo[] {
    return this.edits.map(({ id, runId, threadId, at, summary, version, inserted }) => {
      const later = this.updates.slice(version - this.base);
      const ranges = inserted.map(([from, to]) => {
        for (const { changes } of later) {
          from = changes.mapPos(from, 1);
          to = Math.max(from, changes.mapPos(to, -1));
        }
        return { from, to };
      });
      return { id, at, summary, ranges, ...(runId ? { runId } : {}), ...(threadId ? { threadId } : {}) };
    });
  }

  private record(update: KeptUpdate): void {
    this.doc = update.changes.apply(this.doc);
    this.updates.push(update);
    if (this.updates.length > MAX_KEPT_UPDATES) {
      const drop = this.updates.length - MAX_KEPT_UPDATES;
      this.updates.splice(0, drop);
      this.base += drop;
      // An edit whose later changes are gone can no longer be mapped forward.
      this.edits = this.edits.filter((edit) => edit.version >= this.base);
    }
  }

  /** Changes from a window. Refused unless the window was up to date. */
  push(version: number, updates: readonly PlanUpdate[]): PushResult {
    if (version !== this.version) return { ok: false, reason: "stale" };
    const parsed: KeptUpdate[] = [];
    let doc = this.doc;
    try {
      for (const update of updates) {
        const changes = ChangeSet.fromJSON(update.changes);
        if (changes.length !== doc.length) return { ok: false, reason: "invalid" };
        doc = changes.apply(doc);
        parsed.push({ clientID: update.clientID, changes });
      }
    } catch {
      return { ok: false, reason: "invalid" };
    }
    if (doc.length > this.maxChars && doc.length > this.doc.length) return { ok: false, reason: "too_large" };
    for (const update of parsed) this.record(update);
    return { ok: true, version: this.version, updates: parsed.map((update) => ({ clientID: update.clientID, changes: update.changes.toJSON() })) };
  }

  /** Everything after `version`, or the whole text when that is too far back. */
  pull(version: number): PullResult {
    if (!Number.isInteger(version) || version < this.base || version > this.version) return { reset: true, version: this.version, text: this.text };
    return {
      reset: false,
      version: this.version,
      updates: this.updates.slice(version - this.base).map((update) => ({ clientID: update.clientID, changes: update.changes.toJSON() })),
    };
  }

  /**
   * Replace the text from the host's side: an edit of Wright's, a file changed
   * outside, a restored version. `steps` are the texts the note passes through,
   * so several edits made together keep their separate ranges. Given `edit`,
   * the change can later be undone by its id.
   */
  write(clientID: string, steps: readonly string[], edit?: Omit<PlanEditInfo, "id">): { update: PlanUpdate; edit?: PlanEditInfo } | null {
    let changes: ChangeSet | null = null;
    let current = this.text;
    for (const next of steps) {
      const change = replacement(current, next);
      if (!change) continue;
      const step = ChangeSet.of(change, current.length);
      changes = changes ? changes.compose(step) : step;
      current = next;
    }
    if (!changes) return null;
    const inverse = changes.invert(this.doc);
    this.record({ clientID, changes });
    const update: PlanUpdate = { clientID, changes: changes.toJSON() };
    if (!edit) return { update };
    const inserted: Array<[number, number]> = [];
    changes.iterChangedRanges((_fromA, _toA, fromB, toB) => { inserted.push([fromB, toB]); });
    const kept: KeptEdit = { ...edit, id: randomUUID(), version: this.version, inverse, inserted };
    this.edits.push(kept);
    if (this.edits.length > MAX_KEPT_EDITS) this.edits.splice(0, this.edits.length - MAX_KEPT_EDITS);
    return { update, edit: { id: kept.id, at: kept.at, summary: kept.summary, ...(kept.runId ? { runId: kept.runId } : {}), ...(kept.threadId ? { threadId: kept.threadId } : {}) } };
  }

  /**
   * Undo one of Wright's edits, leaving what was typed since in place. Refused
   * when later changes reached into the text the edit wrote: undoing it then
   * would take some of the user's words with it.
   */
  revert(editId: string): { ok: true; update: PlanUpdate } | { ok: false; error: string } {
    const index = this.edits.findIndex((edit) => edit.id === editId);
    const edit = this.edits[index];
    if (!edit) return { ok: false, error: "That edit can no longer be undone on its own. Open History to restore an earlier version of the note." };
    const later = this.updates.slice(edit.version - this.base);
    let inverse = edit.inverse;
    if (later.length) {
      const since = later.slice(1).reduce((all, update) => all.compose(update.changes), later[0]!.changes);
      if (edit.inserted.some(([from, to]) => since.touchesRange(from, to))) {
        return { ok: false, error: "The note was changed in the same place since, so this edit cannot be undone on its own. Open History to restore an earlier version." };
      }
      inverse = inverse.map(since);
    }
    this.edits.splice(index, 1);
    const changes = inverse;
    this.record({ clientID: `undo:${editId}`, changes });
    return { ok: true, update: { clientID: `undo:${editId}`, changes: changes.toJSON() } };
  }
}
