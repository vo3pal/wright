/**
 * The Plan panel: one game's plan, docked beside its chats. A list of notes,
 * the note being read or written, and the plan's progress. Whatever is typed
 * here is what every chat of the game is given, and what Wright writes shows
 * up here as it writes it.
 *
 * The panel follows the focused chat's game. With no chat in view (a Plan
 * popped out on its own) it shows the game it last showed.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Code2, FileDown, FilePlus2, FileUp, FolderDown, FolderOpen, Hammer, Library, MessageSquareText, MoreHorizontal, NotebookText, PanelLeft, Plus, Search, Target, Trash2, Undo2, X } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { MAX_PLAN_PATH, type PlanEditInfo } from "@/protocol/messages";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { ActionMenu } from "@/ui/ActionMenu";
import { IconButton } from "@/ui/IconButton";
import { useContextMenu, type MenuEntry } from "@/ui/Menu";
import { takePlanFocus, useLayoutStore } from "@/features/workspace/layoutStore";
import type { SidePanel } from "@/features/workspace/layoutModel";
import { NoteEditor, type NoteEditorHandle } from "./NoteEditor";
import { NoteList, type NoteListActions } from "./NoteList";
import { AdoptDialog, ClearPlanDialog, DeleteNoteDialog, FolderDialog, ImageLightbox, ImportDialog, QuickSwitcher, SystemDialog, countSections } from "./PlanDialogs";
import { adoptPlan, clearPlan, createNote, deleteNote, exportMarkdown, exportPlanFolder, importDocument, moveFolder, pinNote, renameNote, revealPlanFolder, revertEdit } from "./planActions";
import { clearPlanAssetCache } from "./planAssets";
import { cleanNotePath, freeNoteName, noteFolder, noteTitle, planKeyOf, planProgress, planTitle, resolveLink, subsystemParent } from "./planModel";
import { buildFromPlan, buildWholePlan, draftPlanMessage, planWithWright } from "./planLinks";
import { flushPlan, usePlanStore } from "./planStore";
import { SourcesView } from "./SourcesView";
import { PlanReferences } from "./PlanReferences";
import "./plan.css";

const EMPTY_NOTES: readonly string[] = [];
/** Below this width the note list is a drawer over the note, not a column beside it. */
const WIDE_PANEL = 560;
const SOURCE_MODE_KEY = "wright.plan.sourceMode";

function useProject(panel: SidePanel, threadId: string | null) {
  const projects = useThreadsStore((state) => state.projects);
  const threadProject = useThreadsStore((state) => threadId ? state.threads.find((thread) => thread.id === threadId)?.projectId : undefined);
  const pending = useThreadsStore((state) => state.pendingNewChat?.projectId);
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const connected = hostAlive && connection.status === "connected" ? connection.info?.projectKey : undefined;
  const known = (id: string | undefined) => id && projects.some((project) => project.id === id) ? id : undefined;
  const projectId = known(threadProject) ?? known(pending) ?? known(panel.projectId) ?? known(connected) ?? projects[0]?.id;
  const project = projects.find((candidate) => candidate.id === projectId);
  return { project, projects, studioConnected: !!project && connected === project.id };
}

function ProgressPill({ done, total, doing }: { done: number; total: number; doing: number }) {
  if (total === 0) return null;
  return (
    <span className="plan-progress" role="img" aria-label={`${done} of ${total} checklist items done${doing ? `, ${doing} in progress` : ""}`}
      data-tooltip={`${done} of ${total} done${doing ? ` · ${doing} in progress` : ""}`}>
      <span className="plan-progress-count">{done}/{total}</span>
      <span className="plan-progress-bar" aria-hidden="true">
        <span className="plan-progress-done" style={{ width: `${(done / total) * 100}%` }} />
        <span className="plan-progress-doing" style={{ width: `${(doing / total) * 100}%` }} />
      </span>
    </span>
  );
}

interface PlanPanelProps { panel: SidePanel; threadId: string | null }

export function PlanPanel(props: PlanPanelProps) {
  const context = useProject(props.panel, props.threadId);
  // An import, reference picker or note action must not follow the user into another game.
  return <GamePlan key={context.project && planKeyOf(context.project)} {...props} {...context} />;
}

function GamePlan({ panel, threadId, project, projects, studioConnected }: PlanPanelProps & ReturnType<typeof useProject>) {
  const projectId = project?.id ?? null;
  const planKey = project ? planKeyOf(project) : null;
  const index = usePlanStore((state) => planKey ? state.indexes[planKey] : undefined);
  const status = usePlanStore((state) => planKey ? state.status[planKey] : undefined);
  const loadError = usePlanStore((state) => planKey ? state.errors[planKey] : undefined);
  const current = usePlanStore((state) => planKey ? state.current[planKey] ?? null : null);
  const draftTitle = usePlanStore((state) => planKey ? state.drafts[planKey]?.title : undefined);
  const show = usePlanStore((state) => state.show);
  const load = usePlanStore((state) => state.load);
  const hostAlive = useConnectionStore((state) => state.hostAlive);

  const root = useRef<HTMLDivElement>(null);
  const editor = useRef<NoteEditorHandle>(null);
  const context = useContextMenu();
  const titleInput = useRef<HTMLInputElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  /** Where to go once the note that is opening has opened. */
  const pendingJump = useRef<{ heading?: string; line?: number } | null>(null);
  const [wide, setWide] = useState(true);
  const [listChoice, setListChoice] = useState<boolean | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [titleError, setTitleError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [edits, setEdits] = useState<PlanEditInfo[]>([]);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [editorReset, setEditorReset] = useState(0);
  const [foldering, setFoldering] = useState<{ path: string; branch: boolean } | null>(null);
  const [system, setSystem] = useState<{ parent: string; selection?: ReturnType<NoteEditorHandle["selection"]> } | null>(null);
  const [importing, setImporting] = useState<{ name: string; text: string; sections: number } | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [switching, setSwitching] = useState(false);
  /** What the main area shows: the open note, or the plan's sources. */
  const [view, setView] = useState<"note" | "sources">("note");
  const [image, setImage] = useState<{ path: string; alt: string } | null>(null);
  const [inserting, setInserting] = useState<NoteEditorHandle | null>(null);
  const [exporting, setExporting] = useState(false);
  const [source, setSource] = useState(() => { try { return localStorage.getItem(SOURCE_MODE_KEY) === "1"; } catch { return false; } });

  // The panel remembers its game, for a window that has no chat to follow.
  useEffect(() => { if (projectId) useLayoutStore.getState().rememberPlanProject(panel.id, projectId); }, [panel.id, projectId]);
  useEffect(() => { if (projectId && planKey && hostAlive && status === undefined) void load(projectId, planKey); }, [projectId, planKey, hostAlive, status, load]);

  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = () => setWide(element.clientWidth >= WIDE_PANEL);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const notes = index?.notes;
  const notePaths = useMemo(() => notes?.map((note) => note.path) ?? EMPTY_NOTES, [notes]);
  const sourceIds = useMemo(() => index?.sources.filter((s) => s.kind === "image" && s.enabled).map((s) => s.id) ?? EMPTY_NOTES, [index?.sources]);
  const progress = planProgress(index);
  const empty = notes?.length === 0;
  const first = empty || draftTitle !== undefined;
  const listOpen = listChoice ?? (wide && !first);
  const note = first ? "" : current && notes?.some((candidate) => candidate.path === current) ? current : null;
  const displayedTitle = first ? draftTitle ?? "Overview" : note ? noteTitle(note) : "";

  useEffect(() => { setTitle(displayedTitle); setTitleError(null); }, [displayedTitle, planKey]);
  const previousNote = useRef(note);
  useLayoutEffect(() => {
    // A first save names the current editor, it doesn't load a different document.
    if (previousNote.current !== "" || !note) setEdits([]);
    previousNote.current = note;
  }, [note, planKey]);
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 7_000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const report = useCallback((reason: unknown) => setNotice(reason instanceof Error ? reason.message : String(reason)), []);

  const navigation = useRef(0);
  const afterSave = useCallback((go: () => void) => {
    const request = ++navigation.current;
    const current = editor.current;
    if (!current) { go(); return; }
    void current.flush().then(() => {
      if (root.current && request === navigation.current) go();
    }, report);
  }, [report]);

  const openNote = useCallback((path: string, jump?: { heading?: string; line?: number }, rename = false) => {
    if (!planKey) return;
    afterSave(() => {
      setView("note");
      if (editor.current && path === usePlanStore.getState().current[planKey]) {
        if (jump?.heading) editor.current.goToHeading(jump.heading);
        else if (jump?.line) editor.current.goToLine(jump.line);
        else editor.current.focus();
      } else {
        pendingJump.current = jump ?? null;
        show(planKey, path);
      }
      if (!wide) setListChoice(false);
      if (rename) window.setTimeout(() => {
        if (usePlanStore.getState().current[planKey] !== path) return;
        titleInput.current?.focus();
        titleInput.current?.select();
      }, 60);
    });
  }, [planKey, show, wide, afterSave]);

  const openSources = () => afterSave(() => {
    setView("sources");
    if (!wide) setListChoice(false);
  });

  /** Follow a [[link]]. A link to a note that does not exist yet makes it, as in any wiki. */
  const followLink = useCallback((target: string, heading: string, create = true) => {
    if (!projectId || !notes) return;
    const found = resolveLink(notes, target);
    if (found) {
      openNote(found, heading ? { heading } : undefined);
      return;
    }
    if (!create) {
      report(`The plan has no note called "${target}".`);
      return;
    }
    const clean = cleanNotePath(target);
    if (!clean.ok) {
      report(clean.error);
      return;
    }
    if (notes.some((candidate) => noteTitle(candidate.path).toLowerCase() === clean.path.toLowerCase())) {
      report(`Several notes match "${target}". Use the full path or press Ctrl O.`);
      return;
    }
    afterSave(() => { void createNote(projectId, clean.path).then((path) => openNote(path), report); });
  }, [projectId, notes, openNote, afterSave, report]);

  const openUrl = useCallback((url: string) => {
    if (url.startsWith("plan:")) {
      let address = url.slice(5);
      try { address = decodeURIComponent(address); } catch { /* followed as written */ }
      const hash = address.indexOf("#");
      followLink(hash < 0 ? address : address.slice(0, hash), hash < 0 ? "" : address.slice(hash + 1));
    } else if (/^https?:\/\//i.test(url)) {
      if (isTauriRuntime()) void invoke("open_external_link", { url }).catch(report);
      else window.open(url, "_blank", "noopener");
    }
  }, [followLink, report]);

  // A `plan:` link clicked in a chat: followed once the plan's notes are known. It never makes a note.
  const link = usePlanStore((state) => state.link);
  useEffect(() => {
    if (!link || !notes) return;
    usePlanStore.getState().clearLink();
    followLink(link.target, link.heading, false);
  }, [link, notes, followLink]);

  const newNote = useCallback((folder = "") => {
    if (!projectId || !planKey) return;
    flushPlan(planKey).then(() => createNote(projectId, freeNoteName(usePlanStore.getState().indexes[planKey]?.notes ?? [], "Untitled", folder)))
      .then((path) => openNote(path, undefined, true), report);
  }, [projectId, planKey, openNote, report]);

  const commitTitle = async (explicit = false) => {
    if (!projectId || note === null) return;
    const next = title.trim();
    if (!next || (next === displayedTitle && !(first && explicit))) {
      setTitle(displayedTitle);
      setTitleError(null);
      return;
    }
    const folder = noteFolder(note);
    const clean = cleanNotePath(folder ? `${folder}/${next}` : next);
    if (!clean.ok) {
      setTitleError(clean.error);
      return;
    }
    try {
      if (first) await editor.current?.nameDraft(clean.path);
      else {
        await editor.current?.flush();
        await renameNote(projectId, note, clean.path);
      }
      setTitleError(null);
    } catch (error) {
      setTitleError(error instanceof Error ? error.message : "Wright could not rename that note.");
    }
  };

  const moveNote = async (path: string, folder: string) => {
    if (!projectId) return;
    if (planKey) await flushPlan(planKey);
    await renameNote(projectId, path, folder ? `${folder}/${noteTitle(path)}` : noteTitle(path));
  };

  const listActions: NoteListActions = {
    onOpen: (path) => openNote(path),
    onNew: newNote,
    onSystem: (parent) => setSystem({ parent }),
    onMoveFolder: (path) => setFoldering({ path, branch: true }),
    onRename: (path) => openNote(path, undefined, true),
    onPin: (path, pinned) => { if (projectId) pinNote(projectId, path, pinned).catch(report); },
    onMove: (path, folder) => {
      if (folder === null) setFoldering({ path, branch: false });
      else moveNote(path, folder).catch(report);
    },
    onDelete: (path) => setDeleting(path),
  };

  const pickImport = async (file: File | undefined) => {
    if (!file || !projectId || !planKey) return;
    try {
      await flushPlan(planKey);
      const text = await file.text();
      if (text.includes("\u0000")) throw new Error("That file is not text. Import a Markdown or text document.");
      const sections = countSections(text);
      if (sections >= 2) setImporting({ name: file.name, text, sections });
      else openNote((await importDocument(projectId, file.name, text, false))[0] ?? "");
    } catch (error) {
      report(error);
    }
  };

  const undoEdit = (edit: PlanEditInfo) => {
    if (!projectId || !note) return;
    revertEdit(projectId, note, edit.id).then(() => {
      editor.current?.clearEdit(edit.id);
      setEdits((list) => list.filter((entry) => entry.id !== edit.id));
    }, report);
  };

  const toggleSource = () => setSource((value) => {
    try { localStorage.setItem(SOURCE_MODE_KEY, value ? "0" : "1"); } catch { /* best effort */ }
    return !value;
  });

  if (!project || !projectId || !planKey) {
    return (
      <div className="plan-pane" ref={root}>
        <div className="changes-pane-empty">
          <NotebookText size={20} strokeWidth={1.5} aria-hidden="true" />
          <p>No game to plan yet</p>
        </div>
      </div>
    );
  }

  const discuss = async () => {
    const target = editor.current;
    await target?.flush();
    if (!target || target !== editor.current) return;
    const quote = target.quote();
    if (quote) draftPlanMessage(projectId, threadId, quote);
  };

  const currentFolder = note && noteFolder(note);
  const breadcrumbs = currentFolder?.split("/").map((name, i, parts) => {
    const folder = parts.slice(0, i + 1).join("/");
    const hub = notes?.find((entry) => entry.path.toLowerCase() === `${folder}/overview`.toLowerCase())
      ?? notes?.find((entry) => entry.path.toLowerCase() === folder.toLowerCase());
    return { name, folder, target: hub?.path };
  });
  const parent = note ? subsystemParent(note) : "Systems";
  const createSystem = async (path: string) => {
    if (!system) return;
    await flushPlan(planKey);
    const name = noteTitle(noteFolder(path));
    const hub = notes?.find((entry) => entry.path.toLowerCase() === `${system.parent}/overview`.toLowerCase())
      ?? notes?.find((entry) => entry.path.toLowerCase() === system.parent.toLowerCase());
    const up = hub ? `[[${hub.path}|${noteTitle(system.parent)}]]\n\n` : "";
    const text = system.selection?.text ?? `# ${name}\n\n${up}`;
    const created = await createNote(projectId, path, text);
    if (system.selection) {
      if (!system.selection.replace(`[[${created}|${name}]]`)) {
        report(`Copied to ${created}. The original changed and was left intact.`);
        return;
      }
      // Stay on the original note so Undo still restores the selection.
      await editor.current?.flush().catch(report);
    } else {
      openNote(created);
    }
  };

  const exportCopy = async (folder: boolean) => {
    setExporting(true);
    try {
      await flushPlan(planKey);
      if (!folder) {
        const saved = usePlanStore.getState().current[planKey];
        if (!saved || (note && saved !== note)) throw new Error("The note changed. Try exporting again.");
        await exportMarkdown(projectId, saved);
      } else {
        const result = await exportPlanFolder(projectId);
        const summary = `${result.notes} note${result.notes === 1 ? "" : "s"}, ${result.pictures} picture${result.pictures === 1 ? "" : "s"}`;
        setNotice(`${result.dir ? "Exported" : "Browser preview only:"} ${summary}${result.missing.length ? ` (${result.missing.length} missing or disabled)` : ""}.`);
      }
    } finally { setExporting(false); }
  };
  const menu: MenuEntry[] = [
    { key: "plan", label: "Plan with Wright", icon: MessageSquareText, onSelect: (close) => { close(); void (async () => { await editor.current?.flush(); await planWithWright(projectId, threadId); })().catch(report); } },
    ...(view === "note" && note ? [{ key: "discuss", label: "Discuss with Wright", hint: "Ctrl Shift Enter",
      onSelect: (close: () => void) => { close(); void discuss().catch(report); } }] : []),
    { key: "new", label: "New note", icon: FilePlus2, onSelect: (close) => { close(); newNote(); } },
    { key: "system", label: "New system...", onSelect: (close) => { close(); setSystem({ parent: "Systems" }); } },
    ...(view === "note" && parent !== "Systems" ? [{ key: "subsystem", label: "New subsystem...",
      onSelect: (close: () => void) => { close(); setSystem({ parent }); } }] : []),
    ...(menuOpen && view === "note" && note && editor.current?.selection() ? [{ key: "extract", label: "Extract to subsystem...",
      onSelect: (close: () => void) => {
        const selection = editor.current?.selection();
        close();
        if (selection) setSystem({ parent, selection });
      } }] : []),
    { key: "find", label: "Find in this plan", icon: Search, hint: "Ctrl O", onSelect: (close) => { close(); setSwitching(true); } },
    ...(view === "note" && note !== null ? [{ key: "references", label: "Insert references...", icon: Library,
      onSelect: (close: () => void) => { close(); setInserting(editor.current); } }] : []),
    { key: "import", label: "Import Markdown…", icon: FileUp, onSelect: (close) => { close(); fileInput.current?.click(); } },
    { key: "export-note", label: "Export note as Markdown", icon: FileDown, disabled: exporting || view !== "note" || (!note && !draftTitle),
      onSelect: (close) => { close(); void exportCopy(false).catch(report); } },
    { key: "export-folder", label: "Export plan folder", icon: FolderDown, disabled: exporting || (!notes?.length && !draftTitle),
      onSelect: (close) => { close(); void exportCopy(true).catch(report); } },
    ...(progress.total > progress.done ? [
      { key: "sep-build", separator: true as const },
      { key: "build-next", label: "Build the next item", icon: Hammer, onSelect: (close: () => void) => { close(); buildFromPlan(projectId, threadId, "").catch(report); } },
      { key: "build-all", label: "Build everything", icon: Target,
        onSelect: (close: () => void) => { close(); buildWholePlan(projectId, threadId).catch(report); } },
    ] : []),
    { key: "sep-1", separator: true },
    { key: "source", label: "Show Markdown source", icon: Code2, toggle: true, checked: source, onSelect: (close) => { close(); toggleSource(); } },
    {
      key: "folder", label: "Open plan folder", icon: FolderOpen,
      onSelect: (close) => { close(); revealPlanFolder(projectId).then((dir) => { if (!isTauriRuntime()) setNotice(`The plan is kept in ${dir}`); }, report); },
    },
    ...((notes?.length ?? 0) === 0 ? [
      { key: "sep-2", separator: true as const },
      { key: "adopt", label: "Use a plan from another place…", onSelect: (close: () => void) => { close(); setAdopting(true); } },
    ] : []),
    { key: "sep-clear", separator: true },
    {
      key: "clear", label: "Clear plan…", icon: Trash2, tone: "danger",
      disabled: !(notes?.length || index?.sources.length || draftTitle !== undefined),
      onSelect: (close) => { close(); setClearing(true); },
    },
  ];

  const clearAll = async () => {
    if (notes?.length || index?.sources.length) await clearPlan(projectId);
    usePlanStore.getState().draft(planKey, undefined);
    editor.current?.discard();
    clearPlanAssetCache(planKey);
    setEdits([]);
    setTitleError(null);
    setEditorReset((value) => value + 1);
  };

  const latestEdit = edits.at(-1);

  return (
    <div className={`plan-pane ${wide ? "is-wide" : "is-narrow"} ${listOpen ? "has-list" : ""}`} ref={root} aria-label={`Plan for ${planTitle(projects, planKey)}`}
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === "Enter" && note && view === "note") {
          event.preventDefault();
          event.stopPropagation();
          void discuss().catch(report);
          return;
        }
        if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "o") {
          event.preventDefault();
          event.stopPropagation();
          setSwitching(true);
        }
      }}>
      <header className="plan-head" onContextMenu={context.onContextMenu}>
        <IconButton size="sm" label={listOpen ? "Hide the note list" : "Show the note list"} aria-pressed={listOpen} onClick={() => setListChoice(!listOpen)}>
          <PanelLeft size={15} strokeWidth={1.75} />
        </IconButton>
        <span className="plan-head-title">{planTitle(projects, planKey)}</span>
        <ProgressPill {...progress} />
        <span className="plan-head-tools">
          <IconButton size="sm" label={view === "sources" ? "Back to the note" : "Sources"} tip={view === "sources" ? "Back to the note" : "Sources: reference material Wright may plan from"}
            aria-pressed={view === "sources"} className={view === "sources" ? "plan-head-on" : ""} onClick={() => view === "sources" ? setView("note") : openSources()}>
            <Library size={15} strokeWidth={1.75} />
          </IconButton>
          <IconButton size="sm" label="New note" onClick={() => newNote()}><Plus size={15} strokeWidth={1.75} /></IconButton>
          <ActionMenu context={context} label="Plan options" menuLabel="Plan" items={menu} open={menuOpen} onOpenChange={setMenuOpen} triggerRef={menuTrigger}
            emphasized width={250} icon={<MoreHorizontal size={15} strokeWidth={1.75} />} />
        </span>
      </header>

      <div className="plan-body">
        {listOpen && !wide && <button type="button" className="plan-list-scrim" aria-label="Close the note list" onClick={() => setListChoice(false)} />}
        {listOpen && (
          <aside className="plan-list">
            <div className="plan-list-scroll">
              {notes && notes.length > 0
                ? <NoteList notes={notes} current={view === "note" ? note : null} actions={listActions} />
                : <p className="plan-list-empty">{status === "ready" ? "No notes yet." : ""}</p>}
            </div>
          </aside>
        )}

        <main className="plan-main">
          {view === "sources" && <SourcesView projectId={projectId} planKey={planKey} sources={index?.sources ?? []} onReport={report} />}
          {view === "note" && status === "error" && (
            <div className="changes-pane-empty">
              <p>This plan could not be opened</p>
              <span>{loadError}</span>
              <button type="button" className="plan-button" onClick={() => void load(projectId, planKey)}>Try again</button>
            </div>
          )}
          {view === "note" && note !== null && status !== "error" && (
            <>
              <div className="plan-note-head">
                {currentFolder && <nav className="plan-note-crumb" aria-label="Parent systems" data-tooltip={currentFolder}>
                  {breadcrumbs?.map(({ name, folder, target }, i) => <span key={folder}>
                    {i > 0 && " / "}
                    {target && target !== note
                      ? <a href={`plan:${encodeURIComponent(target)}`} onClick={(event) => { event.preventDefault(); openNote(target); }}>{name}</a>
                      : name}
                  </span>)}
                </nav>}
                <input ref={titleInput} className="plan-note-name" value={title} maxLength={MAX_PLAN_PATH} aria-label="Note name" spellCheck={false}
                  onChange={(event) => { setTitle(event.target.value); setTitleError(null); }}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") { event.preventDefault(); void commitTitle(true).then(() => editor.current?.focus()); }
                    else if (event.key === "Escape") { event.preventDefault(); setTitle(displayedTitle); setTitleError(null); requestAnimationFrame(() => editor.current?.focus()); }
                  }} />
              </div>
              {titleError && <p role="alert" className="plan-note-error">{titleError}</p>}
              {latestEdit && (
                <div className="plan-edit-banner" role="status">
                  <span className="plan-edit-text">Wright: {latestEdit.summary}{edits.length > 1 ? ` (and ${edits.length - 1} earlier)` : ""}</span>
                  <button type="button" className="plan-edit-action" onClick={() => undoEdit(latestEdit)}><Undo2 size={12} strokeWidth={1.75} aria-hidden="true" />Undo</button>
                  <IconButton size="sm" label="Dismiss" onClick={() => { editor.current?.clearEdit(null); setEdits([]); }}><X size={13} strokeWidth={1.75} /></IconButton>
                </div>
              )}
              <NoteEditor key={editorReset} ref={editor} projectId={projectId} planKey={planKey} path={note} notes={notePaths} sourceIds={sourceIds} source={source} studioConnected={studioConnected}
                onDiscuss={note ? discuss : undefined}
                onStatus={(sync) => {
                  if (sync.state === "error") report(sync.message);
                  else if (sync.state === "missing") report("This note is gone");
                }}
                onReady={(savedEdits) => {
                  setEdits(savedEdits);
                  if (takePlanFocus() && first) editor.current?.focus();
                  const jump = pendingJump.current;
                  pendingJump.current = null;
                  if (jump?.heading) editor.current?.goToHeading(jump.heading);
                  else if (jump?.line) editor.current?.goToLine(jump.line);
                }}
                onWrightEdit={(edit) => setEdits((list) => [...list.filter((entry) => entry.id !== edit.id), edit])}
                onOpenNote={followLink}
                onOpenUrl={openUrl}
                onSelectInstance={(path) => hostClient.send({ type: "select_instance", path, ...(projectId ? { projectId } : {}) })}
                onOpenImage={(path, alt) => setImage({ path, alt })}
                onReport={report} />
            </>
          )}
          {notice && <p role="alert" className="plan-notice">{notice}</p>}
        </main>
      </div>

      <input ref={fileInput} type="file" hidden accept=".md,.markdown,.txt,text/markdown,text/plain"
        onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void pickImport(file); }} />
      <DeleteNoteDialog note={deleting} onClose={() => setDeleting(null)} onDelete={(path) => deleteNote(projectId, path)} />
      {clearing && <ClearPlanDialog notes={notes?.length ?? 0} sources={index?.sources.length ?? 0} onClose={() => setClearing(false)} onClear={clearAll} />}
      {inserting && <PlanReferences projectId={projectId} planKey={planKey} onClose={() => setInserting(null)}
        onUse={(sources) => {
          if (inserting === editor.current) inserting.insertSources(sources);
          else report("The note changed. The pictures are saved in Sources.");
          setInserting(null);
        }} />}
      {foldering && <FolderDialog {...foldering} onClose={() => setFoldering(null)} onMove={foldering.branch
        ? async (path, to) => { await flushPlan(planKey); await moveFolder(projectId, path, to); }
        : moveNote} />}
      {system && <SystemDialog parent={system.parent} extract={!!system.selection} onCreate={createSystem} onClose={() => setSystem(null)} />}
      <ImportDialog file={importing} onClose={() => setImporting(null)}
        onImport={async (split) => { if (importing) openNote((await importDocument(projectId, importing.name, importing.text, split))[0] ?? ""); }} />
      <AdoptDialog open={adopting} projects={projects} planKey={planKey} onClose={() => setAdopting(false)} onAdopt={(from) => adoptPlan(projectId, from)} />
      <QuickSwitcher open={switching} notes={notes ?? []} projectId={projectId} onClose={() => setSwitching(false)} onOpen={(path, line) => openNote(path, line ? { line } : undefined)} />
      <ImageLightbox image={image} projectId={projectId} planKey={planKey} onClose={() => setImage(null)} />
    </div>
  );
}
