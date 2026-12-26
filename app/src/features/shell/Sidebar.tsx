import { useEffect, useMemo, useRef, useState } from "react";
import { Archive, BookmarkCheck, Check, ChevronLeft, ChevronRight, Clock3, ExternalLink, LoaderCircle, MoreHorizontal, Pencil, Plus, Search, SplitSquareHorizontal, SplitSquareVertical, SquarePlus, Timer, Trash2, X } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { ThreadMeta } from "@/protocol/messages";
import { connectedProjectOf, useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { clampSidebarWidth, DEFAULT_SIDEBAR_WIDTH, MAX_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH, useUiStore } from "@/state/uiStore";
import { ActionMenu } from "@/ui/ActionMenu";
import { Menu, useContextMenu, type MenuEntry } from "@/ui/Menu";
import { IconButton } from "@/ui/IconButton";
import { Modal } from "@/ui/Modal";
import { FadeText } from "@/ui/FadeText";
import { dayStart, isScratchThread, isUntitledPlace, meaningfulName, orderedThreads, projectName, recentSections, scratchDaysLeft, sidebarGroups, sidebarRowMeta, type SidebarGroup, type SidebarRowState } from "./sidebarModel";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { CHAT_MOVE_FAILED } from "@/features/workspace/dragController";
import { chatPanel, findChatPanel } from "@/features/workspace/layoutModel";
import { canPopOut, openPaneWindow } from "@/features/workspace/windows";
import { AccountButton, ProviderGlyph } from "./AccountMenu";
import type { ProviderKind } from "@/bridge/providers";
import { providerDefinition, providerTitle } from "@/features/settings/providers/providerCatalog";

type ExecutionState = SidebarRowState;

const OPEN_GROUPS_KEY = "wright.sidebarOpenGroups";
const VIEW_KEY = "wright.sidebarView";
type SidebarView = "chats" | "projects";
type SpecialView = "archived" | "temporary" | null;

function readView(): SidebarView {
  try { return localStorage.getItem(VIEW_KEY) === "projects" ? "projects" : "chats"; } catch { return "chats"; }
}

function startChatIn(projectId: string) {
  useThreadsStore.getState().startNewChat(projectId, true);
  useUiStore.getState().setSurface({ kind: "chat" });
}

function readOpenGroups(): Record<string, boolean> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(OPEN_GROUPS_KEY) ?? "{}");
    return stored && typeof stored === "object" && !Array.isArray(stored)
      ? Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === "boolean"))
      : {};
  } catch { return {}; }
}

function StateIcon({ state, decorative = false }: { state: ExecutionState; decorative?: boolean }) {
  if (!state && !decorative) return null;
  return <span className="sb-state" aria-hidden={decorative || undefined}>
    {state === "running" ? <LoaderCircle className="animate-spin" size={13} strokeWidth={2} aria-label={decorative ? undefined : "Generating response"} />
      : state === "queued" ? <Clock3 size={13} strokeWidth={1.8} aria-label={decorative ? undefined : "Queued"} />
      : state === "waiting" ? <Clock3 size={13} strokeWidth={1.8} aria-label={decorative ? undefined : "Waiting for Studio"} />
      : state === "activity" ? <span role="img" aria-label={decorative ? undefined : "Unread"} className="sb-unread-dot" />
      : <span className="sb-idle-dot" />}
  </span>;
}

function focusFirstRow() {
  window.requestAnimationFrame(() => document.querySelector<HTMLElement>("[data-sidebar-thread] button")?.focus());
}

function useSidebarClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

function ChatRow({ thread, state, selected, visible, trailing, now, onOpen }: {
  thread: ThreadMeta;
  state: ExecutionState;
  selected: boolean;
  /** On screen in a pane, though not the focused one. */
  visible: boolean;
  /** Muted context after the state — the expiry in Temporary, the place inside multi-place project groups. */
  trailing?: string;
  now: number;
  onOpen: () => void;
}) {
  const openBeside = (side: "right" | "bottom") => { useUiStore.getState().setSurface({ kind: "chat" }); useLayoutStore.getState().openBeside(thread.id, side); };
  const openInTab = () => { useUiStore.getState().setSurface({ kind: "chat" }); useLayoutStore.getState().openInTab(thread.id); };
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(thread.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const title = thread.title || "Untitled chat";
  const meta = sidebarRowMeta(state, thread.updatedAt, trailing, now);
  // A kind this build does not know is drawn as a custom connection and goes by its own name.
  const provider = thread.provider && providerTitle({ kind: providerDefinition(thread.provider.kind as ProviderKind).kind, name: thread.provider.name });
  const live = state === "running" || state === "queued" || state === "waiting";
  const context = useContextMenu();

  const request = async (command: { type: "rename_thread"; threadId: string; title: string } | { type: "archive_thread"; threadId: string; archived: boolean } | { type: "delete_thread"; threadId: string } | { type: "keep_thread"; threadId: string }, onSuccess: () => void) => {
    setBusy(true);
    setError(null);
    try {
      const ack = await hostClient.request(command);
      if (!ack.ok) return setError(ack.error ?? "That chat could not be updated.");
      setMenuOpen(false);
      onSuccess();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "That chat could not be updated.");
    } finally { setBusy(false); }
  };
  const finishRename = () => { setRenaming(false); window.requestAnimationFrame(() => triggerRef.current?.focus()); };
  const saveRename = () => {
    const nextTitle = draft.trim();
    if (!nextTitle || nextTitle === thread.title) return finishRename();
    void request({ type: "rename_thread", threadId: thread.id, title: nextTitle }, finishRename);
  };

  if (renaming) {
    return <div data-sidebar-thread={thread.id} className="sb-row is-editing">
      <form className="sb-rename" onSubmit={(event) => { event.preventDefault(); saveRename(); }}>
        <input autoFocus aria-label="Chat title" maxLength={80} value={draft} onChange={(event) => setDraft(event.target.value)} onBlur={saveRename} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setDraft(thread.title); finishRename(); } }} />
        {error && <p role="alert">{error}</p>}
      </form>
    </div>;
  }

  const items: MenuEntry[] = [
    { key: "open-right", icon: SplitSquareHorizontal, label: "Open to the right", hint: "Ctrl+Click", onSelect: (close) => { close(); openBeside("right"); } },
    { key: "open-below", icon: SplitSquareVertical, label: "Open below", onSelect: (close) => { close(); openBeside("bottom"); } },
    { key: "open-tab", icon: SquarePlus, label: "Open in new tab", onSelect: (close) => { close(); openInTab(); } },
    ...(canPopOut() ? [{ key: "open-window", icon: ExternalLink, label: "Open in new window", onSelect: (close: () => void) => {
      close();
      const layout = useLayoutStore.getState().layout;
      openPaneWindow(findChatPanel(layout, thread.id)?.panel ?? chatPanel(thread.id));
    } }] : []),
    { key: "open-separator", separator: true },
    ...(thread.expiresAt !== undefined ? [{ key: "keep", icon: BookmarkCheck, label: "Keep chat", hint: "K", onSelect: (close: () => void) => void request({ type: "keep_thread", threadId: thread.id }, close) }] : []),
    { key: "rename", icon: Pencil, label: "Rename", hint: "R", onSelect: (close) => { close(); setDraft(thread.title); setError(null); setRenaming(true); } },
    { key: "archive", icon: Archive, label: thread.archived ? "Restore" : "Archive", hint: "A", disabled: live || busy, onSelect: (close) => void request({ type: "archive_thread", threadId: thread.id, archived: !thread.archived }, () => { close(); focusFirstRow(); }) },
    { key: "separator", separator: true },
    { key: "delete", icon: Trash2, label: "Delete", hint: "D", tone: "danger", disabled: live || busy, onSelect: (close) => { close(); setConfirmDelete(true); } },
  ];
  const note = state === "running" ? "Stop the task before changing this chat." : state === "queued" || state === "waiting" ? "Cancel the queued message before changing this chat." : null;

  return <div data-sidebar-thread={thread.id} onContextMenu={context.onContextMenu} data-drag-thread={thread.id} className={`sb-row ${selected ? "is-selected" : visible ? "is-open" : ""} ${state === "activity" ? "is-unread" : ""} ${menuOpen || context.open ? "is-menu-open" : ""}`}>
    {(() => {
      const button = <button type="button" aria-current={selected ? "page" : undefined} aria-label={[title, meta, provider].filter(Boolean).join(", ")} className="sb-row-button"
        onClick={(event) => { if (event.ctrlKey || event.metaKey) openBeside("right"); else onOpen(); }}
        onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); openInTab(); } }}>
        <StateIcon state={state} decorative />
        <span className="sb-row-copy">
          <FadeText className="sb-row-title">{title}</FadeText>
          <span className="sb-row-sub">
            {thread.provider && <ProviderGlyph kind={thread.provider.kind} size={12} className="sb-row-provider" tip={provider} />}
            <FadeText className={`sb-row-meta ${live ? "shimmer-text" : ""}`}>{meta}</FadeText>
          </span>
        </span>
      </button>;
      return <span className="sb-row-hit">{button}</span>;
    })()}
    <ActionMenu label={`Chat actions for ${title}`} tip="" menuLabel="More" side="right" triggerClassName="sb-row-menu" triggerRef={triggerRef} open={menuOpen} onOpenChange={setMenuOpen} note={note} error={error} items={items} />
    <Menu open={context.open} anchor={context.point} onClose={context.close} label={`Chat actions for ${title}`} items={items} note={note} error={error} />
    <Modal open={confirmDelete} onClose={() => setConfirmDelete(false)} title="Delete this chat?" width={420} returnFocus={triggerRef.current}>
      <div className="space-y-4 p-4"><p className="text-sm text-secondary">Delete <span className="font-medium text-primary">{title}</span> and its local history? This cannot be undone.</p>{error && <p role="alert" className="text-xs text-fail">{error}</p>}<div className="flex justify-end gap-2"><button type="button" disabled={busy} onClick={() => setConfirmDelete(false)} className="h-10 rounded-lg border border-surface-hover px-3 text-sm text-secondary hover:bg-hover-wash disabled:opacity-45">Cancel</button><button type="button" disabled={busy} onClick={() => void request({ type: "delete_thread", threadId: thread.id }, () => { setConfirmDelete(false); focusFirstRow(); })} className="h-10 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent disabled:opacity-45">{busy ? "Deleting…" : "Delete chat"}</button></div></div>
    </Modal>
  </div>;
}

function GroupHeader({ group, open, aggregateState, onToggle }: {
  group: SidebarGroup;
  open: boolean;
  aggregateState: ExecutionState;
  onToggle: () => void;
}) {
  // The Untitled group acts on the untitled place open in Studio, if any.
  const project = group.actionProject;
  const isShared = !group.project;
  const label = group.suffix ? `${group.name} · ${group.suffix}` : group.name;
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(group.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const menuTriggerRef = useRef<HTMLButtonElement>(null);
  // A chat dropped here that could not be moved says why under the header.
  useEffect(() => {
    if (!project) return;
    const onFailed = (event: Event) => {
      const detail = (event as CustomEvent<{ projectId: string; message: string }>).detail;
      if (detail.projectId === project.id) setMoveError(detail.message);
    };
    window.addEventListener(CHAT_MOVE_FAILED, onFailed);
    return () => window.removeEventListener(CHAT_MOVE_FAILED, onFailed);
  }, [project?.id]);
  useEffect(() => {
    if (!moveError) return;
    const timer = window.setTimeout(() => setMoveError(null), 6_000);
    return () => window.clearTimeout(timer);
  }, [moveError]);
  const context = useContextMenu();
  const untitled = project ? isUntitledPlace(project) : false;
  const placeName = project ? projectName(project) : group.name;
  const actionLabel = isShared ? "the place open in Studio" : label;
  const chatCount = project ? group.threads.filter((thread) => thread.projectId === project.id).length : 0;

  const finishRename = () => { setRenaming(false); window.requestAnimationFrame(() => menuTriggerRef.current?.focus()); };
  const save = async () => {
    if (!project) return;
    const next = draft.trim();
    // An emptied field clears a custom label; it is a no-op when there is none.
    if (busy || next === placeName || (!next && !project.displayName)) return finishRename();
    setBusy(true); setError(null);
    try { const ack = await hostClient.request({ type: "rename_project", projectId: project.id, name: next }); if (!ack.ok) return setError(ack.error ?? "Wright could not rename this place."); finishRename(); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Wright could not rename this place."); }
    finally { setBusy(false); }
  };
  const remove = async () => {
    if (!project) return;
    setBusy(true); setError(null);
    try { const ack = await hostClient.request({ type: "delete_project", projectId: project.id }); if (!ack.ok) return setError(ack.error ?? "Wright could not remove this place."); setConfirmRemove(false); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Wright could not remove this place."); }
    finally { setBusy(false); }
  };
  const keep = async () => {
    if (!project || busy) return;
    setBusy(true); setError(null);
    try { const ack = await hostClient.request({ type: "keep_project", projectId: project.id }); if (!ack.ok) setError(ack.error ?? "Wright could not keep this place."); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "Wright could not keep this place."); }
    finally { setBusy(false); }
  };

  if (renaming && project) {
    return <div className="sb-group-header is-editing">
      <form className="sb-rename" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <input autoFocus aria-label="Place name" placeholder="Name this place" maxLength={80} value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); finishRename(); } }} />
        <IconButton label="Save place name" size="sm" type="submit" disabled={busy}><Check size={13} /></IconButton>
        <IconButton label="Cancel rename" size="sm" type="button" disabled={busy} onClick={finishRename}><X size={13} /></IconButton>
        {error && <p role="alert">{error}</p>}
      </form>
    </div>;
  }

  const items: MenuEntry[] = project ? [
    { key: "new", label: "New chat", hint: "N", onSelect: (close) => { close(); startChatIn(project.id); } },
    ...(!project.kept ? [{ key: "keep", label: "Keep project", hint: "K", tooltip: "Chats here stop expiring", onSelect: (close: () => void) => { close(); void keep(); } }] : []),
    { key: "rename", label: isShared ? "Name the open place" : untitled ? "Name this place" : "Rename", hint: "R", onSelect: (close) => { close(); setDraft(untitled ? "" : placeName); setError(null); setRenaming(true); } },
    { key: "details", label: "Place details", hint: "I", onSelect: (close) => { close(); setDetailsOpen(true); } },
    ...(group.live || isShared ? [] : [
      { key: "separator", separator: true as const },
      { key: "remove", label: "Remove place", tone: "danger" as const, onSelect: (close: () => void) => { close(); setError(null); setConfirmRemove(true); } },
    ]),
  ] : [];

  return <>
    {/* A chat row dragged onto a group's header moves it to that place (dragController). */}
    <div onContextMenu={project ? context.onContextMenu : undefined} data-drop-project={project?.id}
      className={`sb-group-header ${open ? "is-open" : ""} ${context.open ? "is-menu-open" : ""}`}>
      <button data-sidebar-group={group.key} type="button" aria-expanded={open} onClick={onToggle} className="sb-group-toggle">
        <FadeText className={`sb-group-name ${untitled ? "is-untitled" : ""}`}>{group.name}</FadeText>
        {group.scratch && <Timer size={12} strokeWidth={1.8} className="sb-group-scratch" aria-label="Chats here expire" />}
        <ChevronRight size={12} strokeWidth={2.2} className="sb-group-chevron" aria-hidden />
      </button>
      {!open && <StateIcon state={aggregateState} />}
      {project && <>
        <IconButton label={`New chat in ${actionLabel}`} size="sm" className="sb-group-action sb-group-new" onClick={() => startChatIn(project.id)}><Plus size={14} /></IconButton>
        <Menu open={context.open} anchor={context.point} onClose={context.close} label={`Place actions for ${actionLabel}`} items={items} />
      </>}
    </div>
    {moveError && <p role="alert" className="sb-group-error">{moveError}</p>}
    {project && <>
      <Modal open={detailsOpen} onClose={() => setDetailsOpen(false)} title={group.members.length > 1 ? "Project details" : "Place details"} width={460} returnFocus={menuTriggerRef.current}><dl className="sidebar-project-details">
        <div><dt>Name in Wright</dt><dd>{placeName}</dd></div>
        {meaningfulName(project.placeName) && <div><dt>Name in Studio</dt><dd>{project.placeName}</dd></div>}
        {project.experienceName && <div><dt>Roblox experience</dt><dd>{project.experienceName}</dd></div>}
        {group.members.length > 1 && <div><dt>Places in Wright</dt><dd>{group.members.map((member) => projectName(member)).join(", ")}</dd></div>}
        <div><dt>Status</dt><dd>{project.placeId > 0 ? "Published to Roblox" : "Not published — a local Studio file"}</dd></div>
        <div><dt>Place ID</dt><dd>{project.placeId > 0 ? project.placeId : "None yet"}</dd></div>
        <div><dt>Chats</dt><dd>{group.threads.length}{chatCount !== group.threads.length ? ` in this place (${group.threads.length - chatCount} elsewhere in the project)` : ""}</dd></div>
        <div><dt>Chat storage</dt><dd>{project.kept ? "Kept — chats never expire" : "Temporary — chats expire 7 days after you stop using them"}</dd></div>
        <div><dt>First opened</dt><dd>{new Date(project.createdAt).toLocaleString()}</dd></div>
        <div><dt>Last connected</dt><dd>{new Date(project.lastConnectedAt).toLocaleString()}</dd></div>
        <div><dt>Wright ID</dt><dd>{project.id}</dd></div>
      </dl><p className="sidebar-project-note">Wright saves your chats here, not the place itself — it can't see whether the Studio file is saved. Save or publish the place in Roblox Studio.</p></Modal>
      <Modal open={confirmRemove} onClose={() => setConfirmRemove(false)} title="Remove this place?" width={440} returnFocus={menuTriggerRef.current}>
        <div className="space-y-4 p-4"><p className="text-sm text-secondary">Remove <span className="font-medium text-primary">{label}</span>{chatCount > 0 ? <> and delete {chatCount === 1 ? "its chat" : `all ${chatCount} of its chats`}</> : null} from Wright? Your place in Roblox Studio is not touched. This cannot be undone.</p>{error && <p role="alert" className="text-xs text-fail">{error}</p>}<div className="flex justify-end gap-2"><button type="button" disabled={busy} onClick={() => setConfirmRemove(false)} className="h-10 rounded-lg border border-surface-hover px-3 text-sm text-secondary hover:bg-hover-wash disabled:opacity-45">Cancel</button><button type="button" disabled={busy} onClick={() => void remove()} className="h-10 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent disabled:opacity-45">{busy ? "Removing…" : "Remove place"}</button></div></div>
      </Modal>
    </>}
  </>;
}

export function Sidebar() {
  const [view, setView] = useState<SidebarView>(readView);
  const [special, setSpecial] = useState<SpecialView>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>(readOpenGroups);
  const [resizing, setResizing] = useState(false);
  const liveWidth = useRef<number | null>(null);
  const previousSelected = useRef<string | null>(null);
  const surface = useUiStore((state) => state.surface);
  const sidebarWidth = useUiStore((state) => state.sidebarWidth);
  const setSidebarWidth = useUiStore((state) => state.setSidebarWidth);
  const setSurface = useUiStore((state) => state.setSurface);
  const setSearchOpen = useUiStore((state) => state.setSearchOpen);
  const openSettings = useUiStore((state) => state.openSettings);
  const projects = useThreadsStore((state) => state.projects);
  const threads = useThreadsStore((state) => state.threads);
  const activity = useThreadsStore((state) => state.activity);
  const queue = useThreadsStore((state) => state.queue);
  const runs = useThreadsStore((state) => state.runs);
  const visibleThreadIds = useThreadsStore((state) => state.visibleThreadIds);
  const selectedThreadId = useThreadsStore((state) => state.selectedThreadId);
  const selectThread = useThreadsStore((state) => state.selectThread);
  const pendingNewChat = useThreadsStore((state) => state.pendingNewChat);
  const startNewChat = useThreadsStore((state) => state.startNewChat);
  const connection = useConnectionStore((state) => state.connection);
  const bootstrapped = useConnectionStore((state) => state.bootstrapped);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const now = useSidebarClock();
  // The place open in Studio takes a new chat and is live in the list.
  const connectedProjectId = connectedProjectOf(connection, hostAlive);
  const selectedThread = threads.find((thread) => thread.id === selectedThreadId);
  const viewedProjectId = selectedThread?.projectId ?? pendingNewChat?.projectId ?? null;
  const activeThreads = useMemo(() => threads.filter((thread) => !thread.archived), [threads]);
  const archivedThreads = useMemo(() => orderedThreads(threads.filter((thread) => thread.archived)), [threads]);
  const scratchThreads = useMemo(() => orderedThreads(threads.filter((thread) => !thread.archived && isScratchThread(thread))), [threads]);
  const today = dayStart(now);
  const sections = useMemo(() => recentSections(threads, today), [threads, today]);
  const groups = useMemo(() => sidebarGroups(projects, activeThreads, connectedProjectId), [projects, activeThreads, connectedProjectId]);
  const groupKeyOf = (thread: ThreadMeta) => groups.find((group) => group.threads.some((candidate) => candidate.id === thread.id))?.key;
  const executionState = (thread: ThreadMeta): ExecutionState => {
    if (thread.id in runs) return "running";
    const queued = queue.find((entry) => entry.threadId === thread.id);
    if (queued) return queued.status === "waiting_for_project" ? "waiting" : "queued";
    return activity[thread.id] ? "activity" : null;
  };
  // Live and currently viewed groups start open; anything the user toggled stays as they left it.
  const isOpen = (group: SidebarGroup) => openGroups[group.key] ?? (group.live || group.members.some((project) => project.id === viewedProjectId));

  useEffect(() => { try { localStorage.setItem(OPEN_GROUPS_KEY, JSON.stringify(openGroups)); } catch { /* best effort */ } }, [openGroups]);
  // Opening a chat from search or a notification reveals it; nothing else moves.
  useEffect(() => {
    if (selectedThreadId === previousSelected.current) return;
    if (selectedThreadId && !selectedThread) return;
    previousSelected.current = selectedThreadId;
    const selected = selectedThread;
    if (!selected) { setSpecial(null); return; }
    if (selected.archived) { setSpecial("archived"); return; }
    // Scratch chats are listed in Chats' Temporary mode; in Projects they sit
    // under their own place's group, so only the grouping needs revealing.
    if (isScratchThread(selected) && (view === "chats" || special === "temporary")) { setSpecial("temporary"); return; }
    setSpecial(null);
    const key = groupKeyOf(selected);
    if (key && openGroups[key] === false) setOpenGroups((value) => ({ ...value, [key]: true }));
  }, [selectedThreadId, threads]);
  useEffect(() => { if (!resizing) return; const cursor = document.body.style.cursor; const userSelect = document.body.style.userSelect; document.body.style.cursor = "col-resize"; document.body.style.userSelect = "none"; return () => { document.body.style.cursor = cursor; document.body.style.userSelect = userSelect; }; }, [resizing]);

  // One store update (and one localStorage write) when the drag ends.
  const finishResize = () => {
    setResizing(false);
    if (liveWidth.current !== null && liveWidth.current !== sidebarWidth) setSidebarWidth(liveWidth.current);
    liveWidth.current = null;
  };
  const newChat = () => {
    const projectId = connectedProjectId ?? viewedProjectId ?? groups.find((group) => group.project)?.project?.id ?? projects[0]?.id;
    if (!projectId) return;
    startNewChat(projectId);
    setSurface({ kind: "chat" });
  };
  const openThread = (thread: ThreadMeta) => { selectThread(thread.id); setSurface({ kind: "chat" }); };
  const isSelected = (thread: ThreadMeta) => surface.kind === "chat" && thread.id === selectedThreadId;
  const row = (thread: ThreadMeta, trailing?: string) => <ChatRow key={thread.id} thread={thread} state={executionState(thread)} selected={isSelected(thread)} trailing={trailing} now={now}
    visible={surface.kind === "chat" && visibleThreadIds.includes(thread.id)} onOpen={() => openThread(thread)} />;
  const placeOf = (thread: ThreadMeta) => projects.find((candidate) => candidate.id === thread.projectId);
  const aggregate = (group: SidebarGroup): ExecutionState => {
    const states = group.threads.map(executionState);
    return states.includes("running") ? "running" : states.includes("queued") ? "queued" : states.includes("waiting") ? "waiting" : states.includes("activity") ? "activity" : null;
  };
  const newChatActive = !!pendingNewChat && surface.kind === "chat";
  const chooseView = (next: SidebarView) => {
    setView(next);
    setSpecial(null);
    try { localStorage.setItem(VIEW_KEY, next); } catch { /* session only */ }
  };
  const toggleSpecial = (next: Exclude<SpecialView, null>) =>
    setSpecial((current) => current === next ? null : next);

  return <nav aria-label="Chats" style={{ width: "100%" }} className="project-sidebar sb relative flex h-full shrink-0 flex-col bg-sidebar">
    <div className="sb-top-drag" data-tauri-drag-region />
    <div className="sb-nav">
      <button type="button" data-new-chat onClick={newChat} disabled={projects.length === 0} aria-current={newChatActive ? "page" : undefined} className="sb-nav-item sb-new-chat"><Plus size={15} strokeWidth={1.85} /><span>New chat</span></button>
      <button type="button" aria-label="Search" onClick={() => setSearchOpen(true)} data-tooltip="Search chats (Ctrl K)" className="sb-nav-item"><Search size={15} strokeWidth={1.75} /><span>Search</span></button>
      <button ref={moreRef} type="button" aria-haspopup="menu" aria-expanded={moreOpen} aria-pressed={special !== null} onClick={() => setMoreOpen((value) => !value)} className="sb-nav-item"><MoreHorizontal size={15} strokeWidth={1.75} /><span>More</span></button>
      <Menu open={moreOpen} onClose={() => setMoreOpen(false)} anchor={moreRef.current} side="right" label="More" items={[
        { key: "temporary", icon: Timer, label: "Temporary", hint: scratchThreads.length > 0 ? String(scratchThreads.length) : "T", onSelect: (close) => { close(); toggleSpecial("temporary"); } },
        { key: "archived", icon: Archive, label: "Archived", hint: archivedThreads.length > 0 ? String(archivedThreads.length) : "A", onSelect: (close) => { close(); toggleSpecial("archived"); } },
      ]} />
    </div>

    <div className="sb-scroll">
      {!bootstrapped && <p className="sb-empty">Loading…</p>}
      {bootstrapped && special && <section className="sb-group">
        <div className="sb-group-header is-open"><button type="button" className="sb-group-toggle" onClick={() => setSpecial(null)}><ChevronLeft size={12} strokeWidth={2.2} className="sb-back-chevron" aria-hidden /><span className="sb-group-name">{special === "archived" ? "Archived" : "Temporary"}</span></button></div>
        {(special === "archived" ? archivedThreads : scratchThreads).map((thread) => row(thread,
          special === "temporary" ? `${scratchDaysLeft(thread)}d left` : undefined))}
        {special === "archived" && archivedThreads.length === 0 && <p className="sb-empty">Nothing archived.</p>}
        {special === "temporary" && scratchThreads.length === 0 && <p className="sb-empty">Nothing expiring.</p>}
      </section>}
      {bootstrapped && !special && <>
        {!hostAlive && projects.length === 0 && <div className="sb-empty"><p>Your chats couldn’t load.</p><button type="button" onClick={() => openSettings("advanced")}>Open recovery settings</button></div>}
        <div className="sb-view" role="tablist" aria-label="Sidebar view">
          <button type="button" role="tab" aria-selected={view === "chats"} className="sb-view-tab" onClick={() => chooseView("chats")}>Chats</button>
          <button type="button" role="tab" aria-selected={view === "projects"} className="sb-view-tab" onClick={() => chooseView("projects")}>Projects</button>
        </div>
        {view === "chats" && <>
          {hostAlive && sections.length === 0 && <div className="sb-empty"><p>No chats yet</p></div>}
          {sections.map((section) => <section key={section.key} className="sb-group">
            <h3 className="sb-section-heading">{section.label}</h3>
            <div className="sb-group-rows">
              {section.threads.map((thread) => row(thread))}
            </div>
          </section>)}
        </>}
        {view === "projects" && <>
          {hostAlive && groups.length === 0 && <div className="sb-empty"><p>No projects yet</p></div>}
          {groups.map((group) => {
            const open = isOpen(group);
            return <section key={group.key} className="sb-group">
              <GroupHeader group={group} open={open} aggregateState={aggregate(group)} onToggle={() => setOpenGroups((value) => ({ ...value, [group.key]: !open }))} />
              {open && <div className="sb-group-rows">
                {group.threads.map((thread) => {
                  const subPlace = group.members.length > 1 ? placeOf(thread) : undefined;
                  return row(thread, subPlace ? projectName(subPlace) : undefined);
                })}
              </div>}
            </section>;
          })}
        </>}
      </>}
    </div>

    <footer className="sb-footer">
      <AccountButton />
    </footer>
    <div role="separator" aria-label="Resize sidebar" aria-orientation="vertical" aria-valuemin={MIN_SIDEBAR_WIDTH} aria-valuemax={MAX_SIDEBAR_WIDTH} aria-valuenow={sidebarWidth} tabIndex={0}
      onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId); liveWidth.current = sidebarWidth; setResizing(true); }}
      onPointerMove={(event) => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        // Dragging touches only the frame's width: no React render, no storage write per pixel.
        liveWidth.current = clampSidebarWidth(event.clientX);
        const frame = event.currentTarget.closest<HTMLElement>("[data-sidebar-frame]");
        if (frame) frame.style.width = `${liveWidth.current}px`;
      }}
      onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); finishResize(); }}
      onPointerCancel={finishResize} onLostPointerCapture={finishResize}
      onDoubleClick={() => setSidebarWidth(DEFAULT_SIDEBAR_WIDTH)}
      onKeyDown={(event) => { if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setSidebarWidth(sidebarWidth + (event.key === "ArrowLeft" ? -12 : 12)); } else if (event.key === "Home") { event.preventDefault(); setSidebarWidth(MIN_SIDEBAR_WIDTH); } else if (event.key === "End") { event.preventDefault(); setSidebarWidth(MAX_SIDEBAR_WIDTH); } }}
      className="group absolute top-10 bottom-2 -right-1 z-20 w-2 cursor-col-resize outline-none"><span className={`pointer-events-none absolute top-2.5 bottom-2.5 left-1/2 w-px -translate-x-1/2 rounded-full transition-colors ${resizing ? "bg-muted" : "bg-transparent group-hover:bg-border-strong/85 group-focus-visible:bg-border-strong/85"}`} /></div>
  </nav>;
}
