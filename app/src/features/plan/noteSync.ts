/**
 * One open note, kept in step with the host. The host holds the note's one
 * true text; this window is a client of it (CodeMirror's collaborative
 * editing): typing is applied here at once and sent a moment later, and what
 * anyone else writes (Wright, another window, another program) arrives as
 * changes that are moved over whatever is still unsent. Nothing is ever
 * overwritten wholesale, which is why the user can keep typing while Wright
 * edits the same note.
 */
import { collab, getSyncedVersion, receiveUpdates, sendableUpdates } from "@codemirror/collab";
import { ChangeSet, EditorState, type Extension } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import { hostClient } from "@/bridge/client";
import type { PlanEditInfo, PlanNoteState, PlanUpdate } from "@/protocol/messages";
import { listenToPlan, registerPlanEditor, usePlanStore, type PlanEvent } from "./planStore";
import { waitForPictures } from "./noteCommands";

export type SyncStatus =
  | { state: "loading" }
  | { state: "saved" }
  | { state: "saving" }
  /** The note is gone: deleted here, in another window or on disk. */
  | { state: "missing" }
  | { state: "error"; message: string };

export interface NoteSessionOptions {
  projectId: string;
  planKey: string;
  path: string;
  parent: HTMLElement;
  /** How the editor looks and behaves. Sync is added to it. */
  extensions: Extension;
  onStatus: (status: SyncStatus) => void;
  /** Every change to the editor, for the outline and the like. */
  onUpdate?: (update: ViewUpdate) => void;
  /** The editor exists and shows the note. */
  onReady?: (view: EditorView, note: PlanNoteState) => void;
  /** Wright changed the note: where its text now sits, and how to undo it. */
  onWrightEdit?: (view: EditorView, edit: PlanEditInfo, ranges: Array<{ from: number; to: number }>) => void;
}

/** How long typing rests before it is sent. Short enough that Wright rarely works from stale text. */
const PUSH_DELAY_MS = 180;
const RETRY_DELAY_MS = 2_500;
const closingDrafts = new Map<string, Promise<void>>();

const WINDOW_TAG = typeof window === "undefined" ? "main" : (new URLSearchParams(window.location.search).get("window") || "main").slice(0, 40);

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

export class NoteSession {
  view: EditorView | null = null;
  /** The note's name now; it follows a rename made anywhere. */
  path: string;
  private epoch = "";
  private readonly clientID = `${WINDOW_TAG}:${Math.random().toString(36).slice(2, 10)}`;
  private pushing = false;
  private timer: number | undefined;
  private closed = false;
  private removed = false;
  private firstPage = false;
  private stopListening: () => void = () => {};
  private unregister: () => void = () => {};

  constructor(private readonly options: NoteSessionOptions) {
    this.path = options.path;
  }

  async start(): Promise<void> {
    this.options.onStatus({ state: "loading" });
    // Listening starts first, so nothing sent while the note loads is missed.
    this.stopListening = listenToPlan(this.options.planKey, (event) => this.onPlanEvent(event));
    this.unregister = registerPlanEditor(this.options.planKey, () => this.flush());
    if (!this.path) {
      const key = this.options.planKey;
      // A StrictMode trial mount must not consume a focus request or start a draft.
      await Promise.resolve();
      const closing = closingDrafts.get(key);
      if (closing) await closing.catch(() => undefined);
      if (this.closed) return;
      this.firstPage = true;
      const recovered = usePlanStore.getState().drafts[key];
      this.mount({ path: "", text: "", version: 0, epoch: "", edits: [] });
      if (recovered?.text) this.view?.dispatch({ changes: { from: 0, insert: recovered.text } });
      else if (recovered) this.schedule(0);
      else this.options.onStatus({ state: "saved" });
      return;
    }
    const note = await this.fetch();
    if (this.closed) return;
    if (!note) {
      this.options.onStatus({ state: "missing" });
      return;
    }
    this.mount(note);
    this.options.onStatus({ state: "saved" });
  }

  private request(action: Record<string, unknown>) {
    return hostClient.request({ type: "plan", projectId: this.options.projectId, ...action } as Parameters<typeof hostClient.request>[0]);
  }

  private async fetch(): Promise<PlanNoteState | null> {
    try {
      const ack = await this.request({ action: "note", note: this.path });
      return ack.ok ? (ack.data as { state: PlanNoteState }).state : null;
    } catch {
      return null;
    }
  }

  private mount(note: PlanNoteState): void {
    this.epoch = note.epoch;
    this.path = note.path;
    const state = EditorState.create({
      doc: note.text,
      extensions: [
        this.options.extensions,
        collab({ startVersion: note.version, clientID: this.clientID }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && sendableUpdates(update.state).length > 0) {
            if (this.firstPage) {
              const store = usePlanStore.getState();
              const key = this.options.planKey;
              const text = update.state.doc.toString();
              if (!text.trim() && !store.drafts[key]) return;
              store.draft(key, { ...store.drafts[key], title: store.drafts[key]?.title ?? "Overview", text });
            }
            if (!this.closed) this.schedule(this.firstPage ? 0 : PUSH_DELAY_MS);
          }
          this.options.onUpdate?.(update);
        }),
      ],
    });
    if (this.view) this.view.setState(state);
    else this.view = new EditorView({ state, parent: this.options.parent });
    this.options.onReady?.(this.view, note);
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => { void this.push(); }, delay);
    if (!this.closed) this.options.onStatus({ state: "saving" });
  }

  /** Send what has been typed. Returns once the host has it, or has refused it. */
  private async push(): Promise<void> {
    if (this.timer !== undefined) window.clearTimeout(this.timer);
    this.timer = undefined;
    const view = this.view;
    if (!view || this.pushing || this.removed) return;
    const draft = usePlanStore.getState().drafts[this.options.planKey];
    if (!sendableUpdates(view.state).length && !(this.firstPage && draft)) {
      if (!this.closed) this.options.onStatus({ state: "saved" });
      return;
    }
    this.pushing = true;
    let failure: string | null = null;
    try {
      if (!this.path && draft?.reserved) {
        const ack = await this.request({ action: "note", note: draft.reserved.path });
        if (!ack.ok) throw new Error(ack.error ?? "Could not reopen the draft.");
        const { state } = ack.data as { state: PlanNoteState };
        // Acknowledgement might have been lost after the host accepted the text.
        // Never overwrite a conflicting edit; reserve a separate name in that case.
        const local = view.state.doc.toString();
        if (state.text === local) this.mount(state);
        else if (state.version === draft.reserved.version && state.epoch === draft.reserved.epoch) {
          if (!state.text && !state.version) {
            this.path = state.path;
            this.epoch = state.epoch;
          } else {
            const change = replacement(state.text, local);
            this.mount(state);
            if (change) view.dispatch({ changes: change });
          }
        }
      }
      if (!this.path) {
        if (!draft) return;
        // Both sides start with an empty doc at version zero. Keep the view and its unconfirmed
        // transactions intact, including any typing that arrived during the round trip.
        const made = await this.request({ action: "note_op", op: "create", note: draft.title, draft: true });
        if (!made.ok) throw new Error(made.error ?? "Wright could not start this note.");
        const { state } = made.data as { state: PlanNoteState };
        this.path = state.path;
        this.epoch = state.epoch;
        const store = usePlanStore.getState();
        const latest = store.drafts[this.options.planKey] ?? draft;
        store.draft(this.options.planKey, { ...latest, reserved: { path: state.path, epoch: state.epoch, version: 0 } });
        if (state.version > 0) await this.pull();
      }
      const updates = sendableUpdates(view.state).slice(0, 200);
      const ack = await this.request({
        action: "push", note: this.path, epoch: this.epoch, version: getSyncedVersion(view.state),
        updates: updates.map((update): PlanUpdate => ({ clientID: update.clientID, changes: update.changes.toJSON() })),
      });
      if (ack.ok) {
        // The host's own event has normally confirmed these already. If it was missed, ask for it.
        if (getSyncedVersion(view.state) < (ack.data as { version: number }).version) await this.pull();
      } else if (ack.error === "stale") {
        await this.pull();
      } else if (ack.error === "reset" || ack.error === "invalid") {
        await this.reload();
      } else {
        failure = ack.error ?? "Wright could not save this note.";
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : "Wright could not save this note.";
    } finally {
      this.pushing = false;
    }
    if (!this.view) return;
    const unsent = sendableUpdates(this.view.state).length > 0;
    if (failure) {
      if (!this.closed) {
        this.options.onStatus({ state: "error", message: failure });
        // Typing is kept here and sent again; a note that is too long stays unsent until it is shortened.
        if (unsent || this.firstPage) this.timer = window.setTimeout(() => { void this.push(); }, RETRY_DELAY_MS);
      }
    } else if (unsent) {
      if (!this.closed) this.schedule(0);
    } else {
      if (this.firstPage && !this.removed) {
        this.firstPage = false;
        const store = usePlanStore.getState();
        store.show(this.options.planKey, this.path);
        store.draft(this.options.planKey, undefined);
      }
      if (!this.closed) this.options.onStatus({ state: "saved" });
    }
  }

  private async pull(): Promise<void> {
    const view = this.view;
    if (!view) return;
    const ack = await this.request({ action: "pull", note: this.path, epoch: this.epoch, version: getSyncedVersion(view.state) });
    if (!ack.ok) {
      if (ack.error === "reset") await this.reload();
      return;
    }
    const data = (ack.data as { data: { reset: boolean; version: number; updates?: PlanUpdate[] } }).data;
    if (data.reset) await this.reload();
    else this.receive(data.version, data.updates ?? []);
  }

  /** Apply changes the host has accepted. `version` is the note's version once they are all in. */
  private receive(version: number, updates: readonly PlanUpdate[], edit?: PlanEditInfo): void {
    const view = this.view;
    if (!view) return;
    const synced = getSyncedVersion(view.state);
    const start = version - updates.length;
    if (start > synced) {
      // Something in between never arrived.
      void this.pull();
      return;
    }
    const fresh = updates.slice(synced - start);
    if (fresh.length === 0) return;
    try {
      const transaction = receiveUpdates(view.state, fresh.map((update) => ({ clientID: update.clientID, changes: ChangeSet.fromJSON(update.changes) })));
      view.dispatch(transaction);
      if (edit && this.options.onWrightEdit) {
        const ranges: Array<{ from: number; to: number }> = [];
        transaction.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => { ranges.push({ from: fromB, to: toB }); });
        this.options.onWrightEdit(view, edit, ranges);
      }
    } catch {
      // The two texts no longer line up; start again from the host's.
      void this.reload();
    }
  }

  /**
   * Load the note afresh (the backend restarted, or this window fell too far
   * behind). Typing that had not been sent is put back on top of the host's
   * text.
   */
  private async reload(): Promise<void> {
    const note = await this.fetch();
    if (!this.view) return;
    if (!note) {
      if (!this.closed) this.options.onStatus({ state: "missing" });
      return;
    }
    const local = sendableUpdates(this.view.state).length > 0 ? this.view.state.doc.toString() : null;
    this.mount(note);
    const change = local === null ? null : replacement(note.text, local);
    if (change) this.view.dispatch({ changes: change });
  }

  discard(): void {
    this.removed = true;
    if (this.timer !== undefined) {
      window.clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private onPlanEvent(event: PlanEvent): void {
    if (event.renamed && event.renamed.from === this.path) this.path = event.renamed.to;
    if (event.removed !== undefined && event.removed === this.path) {
      this.discard();
      if (!this.closed) this.options.onStatus({ state: "missing" });
    }
    const note = event.note;
    if (!note || !this.path || note.path !== this.path || !this.view) return;
    if (note.epoch !== this.epoch) void this.reload();
    else this.receive(note.version, note.updates, note.edit);
  }

  async nameDraft(title: string): Promise<void> {
    if (!this.view || !this.firstPage) return;
    const store = usePlanStore.getState();
    store.draft(this.options.planKey, { ...store.drafts[this.options.planKey], title, text: this.view.state.doc.toString() });
    await this.flush();
  }

  async flush(): Promise<void> {
    if (this.view) await waitForPictures(this.view);
    const pending = () => this.view && (this.firstPage ? !!usePlanStore.getState().drafts[this.options.planKey] : sendableUpdates(this.view.state).length > 0);
    for (let attempt = 0; attempt < 3 && (this.pushing || pending()); attempt += 1) {
      while (this.pushing) await new Promise((resolve) => window.setTimeout(resolve, 20));
      const before = this.view && sendableUpdates(this.view.state).length;
      if (pending()) await this.push();
      if (before && this.view && sendableUpdates(this.view.state).length < before) attempt = -1;
    }
    if (pending()) throw new Error("This note still has unsaved changes. Try again after it saves.");
  }

  /** Leave the note. What was typed and not yet sent is sent first; the editor goes at once. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const view = this.view;
    view?.dom.remove();
    if (this.removed) {
      if (this.timer !== undefined) window.clearTimeout(this.timer);
      this.stopListening();
      this.unregister();
      view?.destroy();
      this.view = null;
      return;
    }
    const saving = this.flush();
    if (this.firstPage) closingDrafts.set(this.options.planKey, saving);
    try {
      await saving;
    } catch (error) {
      // A closed panel or a game switch cannot be held open by a failed save.
      const key = this.options.planKey;
      const store = usePlanStore.getState();
      if (view && !this.firstPage && sendableUpdates(view.state).length && !store.drafts[key] &&
          store.indexes[key]?.notes.some((note) => note.path === this.path)) {
        store.draft(key, { title: this.path, text: view.state.doc.toString(),
          reserved: { path: this.path, epoch: this.epoch, version: getSyncedVersion(view.state) } });
      }
      this.options.onStatus({ state: "error", message: String(error) });
    } finally {
      if (closingDrafts.get(this.options.planKey) === saving) closingDrafts.delete(this.options.planKey);
      if (this.timer !== undefined) window.clearTimeout(this.timer);
      this.stopListening();
      this.unregister();
      view?.destroy();
      this.view = null;
    }
  }
}
