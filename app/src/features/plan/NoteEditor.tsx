/** One note, open for editing: the CodeMirror view and its link to the host. */
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { redo, redoDepth, selectAll, undo, undoDepth } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import type { PlanEditInfo, PlanSourceInfo } from "@/protocol/messages";
import { editItems, pasteClipboard, shouldUseSpellingMenu, useActionMenu } from "@/ui/contextActions";
import { Menu } from "@/ui/Menu";
import { discussionQuote, goToHeading, goToPosition, noteExtensions, previewMode } from "./editorSetup";
import { livePreview, setPlanNotes, setSourceImages } from "./livePreview";
import { insertPictures } from "./noteCommands";
import { NoteSession, type SyncStatus } from "./noteSync";
import { planAssetUrl } from "./planAssets";
import { clearWrightEdits, markWrightEdit } from "./wrightEdits";

export interface NoteEditorHandle {
  focus: () => void;
  /** Send unsent typing now, before the note is renamed or left. */
  flush: () => Promise<void>;
  nameDraft: (title: string) => Promise<void>;
  quote: () => string;
  selection: () => { text: string; replace: (link: string) => boolean } | undefined;
  goToHeading: (heading: string) => boolean;
  /** Go to a line, counted from 1. */
  goToLine: (line: number) => void;
  /** Add pictures at the cursor. */
  addPictures: (files: readonly File[]) => void;
  insertSources: (sources: PlanSourceInfo[]) => void;
  /** Take the marks off one of Wright's edits, or with null off all of them. */
  clearEdit: (id: string | null) => void;
  discard: () => void;
}

export interface NoteEditorProps {
  projectId: string;
  planKey: string;
  path: string;
  /** Every note's path, for links. */
  notes: readonly string[];
  sourceIds: readonly string[];
  /** Show the note as its Markdown source. */
  source: boolean;
  studioConnected: boolean;
  onStatus: (status: SyncStatus) => void;
  /** The editor shows the note; `edits` are Wright's edits to it that can still be undone. */
  onReady?: (edits: PlanEditInfo[]) => void;
  onWrightEdit?: (edit: PlanEditInfo) => void;
  onOpenNote: (target: string, heading: string) => void;
  onOpenUrl: (url: string) => void;
  onSelectInstance: (path: string) => void;
  onOpenImage: (path: string, alt: string) => void;
  onReport: (message: string) => void;
  onDiscuss?: () => Promise<void>;
}

export const NoteEditor = forwardRef<NoteEditorHandle, NoteEditorProps>(function NoteEditor(props, ref) {
  const { projectId, planKey, path } = props;
  const host = useRef<HTMLDivElement>(null);
  const session = useRef<NoteSession | null>(null);
  const { menu, open, close } = useActionMenu();
  // The editor outlives renders; it always calls the newest handlers.
  const latest = useRef(props);
  latest.current = props;
  const view = (): EditorView | null => session.current?.view ?? null;

  useImperativeHandle(ref, () => ({
    focus: () => view()?.focus(),
    flush: async () => { await session.current?.flush(); },
    nameDraft: async (title) => { await session.current?.nameDraft(title); },
    quote: () => {
      const current = session.current;
      return current?.view && current.path ? discussionQuote(current.view.state, current.path) : "";
    },
    selection: () => {
      const target = view();
      if (!target || target.state.selection.main.empty || target.state.selection.ranges.length !== 1) return;
      const { from, to } = target.state.selection.main;
      const doc = target.state.doc;
      const text = doc.sliceString(from, to);
      if (!text.trim()) return;
      return { text, replace: (link) => {
        // If another writer changed the note while the dialog was open, keep both copies.
        if (view() !== target || !doc.eq(target.state.doc)) return false;
        const insert = text.replace(/\S[\s\S]*\S|\S/, () => link);
        target.dispatch({ changes: { from, to, insert }, userEvent: "input.extract" });
        return true;
      } };
    },
    goToHeading: (heading) => { const current = view(); return current ? goToHeading(current, heading) : false; },
    goToLine: (line) => {
      const current = view();
      if (current) goToPosition(current, current.state.doc.line(Math.max(1, Math.min(line, current.state.doc.lines))).from);
    },
    addPictures: (files) => {
      const current = view();
      if (current) insertPictures(current, files, current.state.selection.main.head, commands.current);
    },
    insertSources: (sources) => {
      const current = view();
      if (!current) return;
      const from = current.state.selection.main.to;
      const lines = sources.map((source) => `![${(source.note || source.title).replace(/[[\]\r\n]/g, " ")}](source:${source.id})`);
      const insert = `${from ? "\n\n" : ""}${lines.join("\n\n")}\n\n`;
      current.dispatch({ changes: { from, insert }, selection: { anchor: from + insert.length }, userEvent: "input", scrollIntoView: true });
      current.focus();
    },
    clearEdit: (id) => view()?.dispatch({ effects: clearWrightEdits.of(id) }),
    discard: () => session.current?.discard(),
  }), [projectId, planKey, path]);

  const commands = useRef({
    projectId: props.projectId,
    notes: () => latest.current.notes,
    studioConnected: () => latest.current.studioConnected,
    report: (message: string) => latest.current.onReport(message),
  });
  commands.current.projectId = props.projectId;

  useEffect(() => {
    // A rename reaches the open note first: the same note under its new name needs no reload.
    const current = session.current;
    if (current && current.path === path) return;
    if (current) void current.close();
    if (!host.current) return;
    const next = new NoteSession({
      projectId, planKey, path,
      parent: host.current,
      extensions: noteExtensions({
        projectId, planKey,
        openNote: (target, heading) => latest.current.onOpenNote(target, heading),
        openUrl: (url) => latest.current.onOpenUrl(url),
        selectInstance: (instance) => latest.current.onSelectInstance(instance),
        openImage: (image, alt) => latest.current.onOpenImage(image, alt),
        assetUrl: (asset) => planAssetUrl(projectId, planKey, asset),
      }, commands.current, latest.current.source),
      onStatus: (status) => { if (session.current === next) latest.current.onStatus(status); },
      onReady: (target, note) => {
        target.dispatch({ effects: [setPlanNotes.of(latest.current.notes), setSourceImages.of(latest.current.sourceIds)] });
        for (const edit of note.edits) {
          if (edit.ranges?.length) target.dispatch({ effects: markWrightEdit.of({ id: edit.id, ranges: edit.ranges }) });
        }
        latest.current.onReady?.(note.edits);
      },
      onWrightEdit: (target, edit, ranges) => {
        target.dispatch({ effects: markWrightEdit.of({ id: edit.id, ranges }) });
        latest.current.onWrightEdit?.(edit);
      },
    });
    session.current = next;
    void next.start();
  }, [projectId, planKey, path]);

  useEffect(() => () => {
    void session.current?.close();
    session.current = null;
  }, []);

  const { notes, source, sourceIds } = props;
  useEffect(() => { view()?.dispatch({ effects: setSourceImages.of(sourceIds) }); }, [sourceIds]);
  useEffect(() => { view()?.dispatch({ effects: setPlanNotes.of(notes) }); }, [notes]);
  useEffect(() => { view()?.dispatch({ effects: previewMode.reconfigure(source ? [] : livePreview) }); }, [source]);

  return <>
    <div ref={host} className={`plan-editor ${source ? "is-source" : ""}`} onContextMenu={event => {
      const current = view();
      if (!current || !(event.target instanceof Element) || event.target.closest("input, textarea, img")) return;
      event.stopPropagation();
      if (shouldUseSpellingMenu(event.nativeEvent, current.contentDOM)) return;
      current.focus();
      // CodeMirror owns its document and undo history; DOM edits would bypass both.
      const { state } = current;
      const text = state.selection.ranges.map(range => state.sliceDoc(range.from, range.to)).join("\n");
      const replace = (insert: string) => {
        if (view() !== current || current.state.doc !== state.doc || !current.state.selection.eq(state.selection)) {
          throw new Error("The note changed. Select the text again.");
        }
        current.dispatch(state.replaceSelection(insert), { scrollIntoView: true, userEvent: insert ? "input.paste" : "delete" });
      };
      const copy = () => navigator.clipboard.writeText(text);
      open(event.nativeEvent, action => {
        const items = editItems(action, {
          undo: undoDepth(state) ? () => { undo(current); } : undefined,
          redo: redoDepth(state) ? () => { redo(current); } : undefined,
          cut: text ? async () => { await copy(); replace(""); } : undefined,
          copy: text ? copy : undefined,
          remove: text ? () => replace("") : undefined,
          paste: () => pasteClipboard(current.contentDOM, replace, true),
          selectAll: () => { selectAll(current); },
        });
        if (props.onDiscuss) items.unshift(action("discuss", "Discuss with Wright", props.onDiscuss, "Ctrl+Shift+Enter"),
          { key: "note", separator: true });
        return items;
      }, true);
    }} />
    {menu && <Menu open anchor={menu.point} label="Edit note" onClose={close} items={menu.items} error={menu.error} keepEditorFocus />}
  </>;
});
