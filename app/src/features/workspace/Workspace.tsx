/**
 * The workspace: every pane of this window, laid out from the layout tree.
 *
 * Panes are flat siblings positioned from computed rectangles, and each is
 * keyed by the panel it shows, not by where it sits. Moving a chat to another
 * split or tab group therefore never remounts it: its scroll position, its
 * streaming state and whatever is typed in its composer all survive.
 */
import { Suspense, lazy, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import {
  ClipboardList,
  ExternalLink,
  FileDiff,
  ListChecks,
  Maximize2,
  MessageSquare,
  Minimize2,
  MoreVertical,
  Plus,
  Search,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Target,
  X,
} from "lucide-react";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { projectName } from "@/features/shell/sidebarModel";
import { ChangesPane, useChatChangeCount } from "@/features/chat/ChangesPanel";
import { PaneFocusContext } from "@/features/chat/ChatContext";
import { ActionMenu } from "@/ui/ActionMenu";
import { IconButton } from "@/ui/IconButton";
import { Menu, useContextMenu, type MenuEntry } from "@/ui/Menu";
import { ChatPane } from "./ChatPane";
import { GoalPanel } from "./GoalPanel";
import { NewTabPage } from "./NewTabPage";
import { TasksPanel } from "./TasksPanel";
import { SIDE_PANEL_ICONS, SIDE_PANEL_SHORTCUTS } from "./panelIcons";
import { useLayoutStore } from "./layoutStore";
import { installPaneDrag } from "./dragController";
import { IS_MAIN_WINDOW, canPopOut, moveToMainWindow, openPaneWindow } from "./windows";
import { UpdatePill } from "@/features/shell/UpdatePill";
import "./workspace.css";
import {
  type DividerGeometry,
  type GroupNode,
  type Panel,
  type Rect,
  type SplitGeometry,
  SIDE_PANEL_TITLES,
  activePanel,
  closePanel,
  computeGeometry,
  dragDivider,
  isChatPanel,
  isSidePanel,
  listGroups,
  listPanels,
} from "./layoutModel";

function usePanelTitle(panel: Panel | null): string {
  const title = useThreadsStore((state) => panel?.kind === "chat" ? state.threads.find((thread) => thread.id === panel.threadId)?.title : undefined);
  if (!panel || panel.kind === "newChat") return "New chat";
  if (panel.kind === "newTab") return "New tab";
  if (isSidePanel(panel)) return SIDE_PANEL_TITLES[panel.kind];
  return title?.trim() || "New chat";
}

// The plan's editor is the heaviest part of the app and many sessions never open it.
const PlanPanel = lazy(() => import("@/features/plan/PlanPanel").then((module) => ({ default: module.PlanPanel })));

/** The chat a side panel shows: always the focused one. */
function useFollowedThread(panel: Panel | null): string | null {
  const focused = useThreadsStore((state) => state.selectedThreadId);
  return isSidePanel(panel) ? focused : null;
}

function TabState({ threadId }: { threadId: string }) {
  const running = useThreadsStore((state) => threadId in state.runs);
  const unread = useThreadsStore((state) => !!state.activity[threadId]);
  if (running) return <span className="pane-tab-state is-running" aria-label="Running" />;
  if (unread) return <span className="pane-tab-state is-unread" aria-label="New activity" />;
  return <MessageSquare size={14} strokeWidth={1.75} aria-hidden="true" className="pane-tab-icon" />;
}

function Tab({ panel, group }: { panel: Panel; group: GroupNode }) {
  const title = usePanelTitle(panel);
  const active = panel.id === group.activeTabId;
  const context = useContextMenu();
  const onActivate = () => useLayoutStore.getState().activate(panel.id);
  const onClose = () => useLayoutStore.getState().close(panel.id);
  const ref = useRef<HTMLDivElement>(null);
  const Icon = isSidePanel(panel) ? SIDE_PANEL_ICONS[panel.kind] : Search;
  useEffect(() => {
    const tab = ref.current;
    const strip = tab?.parentElement;
    if (!active || !tab || !strip) return;
    const box = tab.getBoundingClientRect();
    const view = strip.getBoundingClientRect();
    if (box.left < view.left) strip.scrollLeft -= view.left - box.left;
    else if (box.right > view.right) strip.scrollLeft += box.right - view.right;
  }, [active]);
  return (
    <div ref={ref} className={`pane-tab ${active ? "is-active" : ""} ${panel.kind === "newTab" ? "is-blank" : ""}`} data-drag-panel={panel.id} onContextMenu={context.onContextMenu}>
      <button type="button" role="tab" aria-selected={active} className="pane-tab-button" data-tooltip={title} onClick={onActivate}
        onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); onClose(); } }}>
        <span className="pane-tab-lead">
          {panel.kind === "chat" ? <TabState threadId={panel.threadId} /> : <Icon size={14} strokeWidth={1.75} aria-hidden="true" className="pane-tab-icon" />}
        </span>
        <span className="pane-tab-title">{title}</span>
      </button>
      <button type="button" className="pane-tab-close" aria-label={`Close ${title}`} data-tooltip="Close tab (Ctrl W)" onClick={onClose}>
        <X size={13} strokeWidth={1.75} />
      </button>
      {context.open && <Menu open anchor={context.point} onClose={context.close} label={`Tab actions for ${title}`}
        items={tabActions(group, panel)} />}
    </div>
  );
}

function tabActions(group: GroupNode, panel: Panel): MenuEntry[] {
  const store = useLayoutStore.getState();
  const others = group.tabs.filter((tab) => tab.id !== panel.id);
  const right = group.tabs.slice(group.tabs.findIndex((tab) => tab.id === panel.id) + 1);
  const closeTabs = (tabs: Panel[]) => store.apply((layout) => tabs.reduce((current, tab) => closePanel(current, tab.id), layout));
  const move = (zone: "right" | "bottom") => store.drop(panel, { kind: "group", groupId: group.id, zone });
  return [
    { key: "new", icon: Plus, label: "New tab", hint: "Ctrl+T", onSelect: (close) => { close(); store.openNewTab(group.id); } },
    ...(others.length ? [
      { key: "move", separator: true as const },
      { key: "right", icon: SplitSquareHorizontal, label: "Split right", onSelect: (close: () => void) => { close(); move("right"); } },
      { key: "down", icon: SplitSquareVertical, label: "Split down", onSelect: (close: () => void) => { close(); move("bottom"); } },
    ] : []),
    { key: "closing", separator: true },
    { key: "close", icon: X, label: "Close tab", hint: group.activeTabId === panel.id ? "Ctrl+W" : undefined, onSelect: (close) => { close(); store.close(panel.id); } },
    { key: "others", label: "Close other tabs", disabled: !others.length, onSelect: (close) => { close(); closeTabs(others); } },
    { key: "after", label: "Close tabs to the right", disabled: !right.length, onSelect: (close) => { close(); closeTabs(right); } },
  ];
}

/** A chat pane alone in its group shows its title and place instead of a tab. */
function Breadcrumb({ panel }: { panel: Panel | null }) {
  const title = usePanelTitle(panel);
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const project = useThreadsStore((state) => {
    const threadId = panel?.kind === "chat" ? panel.threadId : null;
    const connected = hostAlive && connection.status === "connected" ? connection.info?.projectKey : undefined;
    const projectId = state.threads.find((thread) => thread.id === threadId)?.projectId ??
      (panel?.kind === "newChat" ? panel.projectId : undefined) ?? state.pendingNewChat?.projectId ?? connected;
    return state.projects.find((candidate) => candidate.id === projectId);
  });
  return (
    <div className="pane-title" data-drag-panel={panel?.id}>
      {project && (
        <>
          <span className="pane-title-place min-w-0 truncate">{projectName(project)}</span>
          <span className="pane-title-sep" aria-hidden="true">/</span>
        </>
      )}
      <span className="pane-title-name min-w-0 truncate">{title}</span>
    </div>
  );
}


function PaneHeader({ group, panel, solo, maximized, top, canClose, showUpdatePill }: { group: GroupNode; panel: Panel | null; solo: boolean; maximized: boolean; top: boolean; canClose: boolean; showUpdatePill: boolean }) {
  const store = useLayoutStore;
  const context = useContextMenu();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const threadId = panel?.kind === "chat" ? panel.threadId : null;
  const changeCount = useChatChangeCount(threadId);
  const changesOpen = useLayoutStore((state) => listPanels(state.layout).some((candidate) => candidate.kind === "changes"));
  const planOpen = useLayoutStore((state) => listPanels(state.layout).some((candidate) => candidate.kind === "plan"));
  const tasksOpen = useLayoutStore((state) => listPanels(state.layout).some((candidate) => candidate.kind === "tasks"));
  const goalOpen = useLayoutStore((state) => listPanels(state.layout).some((candidate) => candidate.kind === "goal"));
  const chatLike = !panel || isChatPanel(panel);
  // Side panels and New tabs always sit in tabs, so there is room for more of them; a chat shows tabs once it shares its group.
  const tabbed = group.tabs.length > 1 || !chatLike;

  const items: MenuEntry[] = [
    ...(chatLike ? [
      {
        key: "split",
        icon: SplitSquareHorizontal,
        label: "Split",
        submenu: [
          { key: "right", icon: SplitSquareHorizontal, label: "Split Right", hint: "Ctrl+\\", onSelect: (close: () => void) => { close(); store.getState().focusGroup(group.id); store.getState().splitFocused("right"); } },
          { key: "down", icon: SplitSquareVertical, label: "Split Down", hint: "Ctrl+Shift+\\", onSelect: (close: () => void) => { close(); store.getState().focusGroup(group.id); store.getState().splitFocused("bottom"); } },
        ],
      },
      { key: "sep-1", separator: true as const },
      { key: "changes", icon: FileDiff, label: "Changes", checked: changesOpen, hint: SIDE_PANEL_SHORTCUTS.changes, onSelect: (close: () => void) => { close(); store.getState().toggleSidePanel("changes"); } },
      { key: "plan", icon: ClipboardList, label: "Plan", checked: planOpen, hint: SIDE_PANEL_SHORTCUTS.plan, onSelect: (close: () => void) => { close(); store.getState().toggleSidePanel("plan"); } },
      { key: "tasks", icon: ListChecks, label: "Tasks", checked: tasksOpen, onSelect: (close: () => void) => { close(); store.getState().toggleSidePanel("tasks"); } },
      { key: "goal", icon: Target, label: "Goal", checked: goalOpen, onSelect: (close: () => void) => { close(); store.getState().toggleSidePanel("goal"); } },
    ] : []),
    ...(panel && canPopOut() ? [
      { key: "sep-window", separator: true as const },
      IS_MAIN_WINDOW
        ? { key: "window", icon: ExternalLink, label: "Move to new window", onSelect: (close: () => void) => { close(); openPaneWindow(panel); } }
        : { key: "window", icon: ExternalLink, label: "Move to main window", onSelect: (close: () => void) => { close(); moveToMainWindow(panel); } },
    ] : []),
    ...(!solo ? [
      ...(chatLike ? [{ key: "sep-2", separator: true as const }] : []),
      { key: "max", icon: maximized ? Minimize2 : Maximize2, label: maximized ? "Restore panes" : "Maximize pane", onSelect: (close: () => void) => { close(); store.getState().toggleMaximize(group.id); } },
    ] : []),
    ...(panel && canClose ? [
      { key: "sep-3", separator: true as const },
      { key: "close", icon: X, label: group.tabs.length > 1 ? "Close tab" : "Close pane", hint: "Ctrl+W", onSelect: (close: () => void) => { close(); store.getState().close(panel.id); } },
    ] : []),
  ];

  return (
    <div className={`workspace-header pane-header ${tabbed ? "is-tabbed" : ""}`} data-tauri-drag-region={top || undefined}
      onContextMenu={!tabbed ? context.onContextMenu : undefined} onDoubleClick={(event) => {
      if (solo || (event.target as HTMLElement).closest("button")) return;
      if (top && event.target === event.currentTarget && isTauriRuntime()) return;
      store.getState().toggleMaximize(group.id);
    }}>
      {tabbed ? <>
        <div className="pane-tabs" role="tablist" aria-label="Tabs in this pane"
          onWheel={(event) => { if (event.deltaY && !event.deltaX) event.currentTarget.scrollLeft += event.deltaY; }}>
          {group.tabs.map((tab) => (
            <Tab key={tab.id} panel={tab} group={group} />
          ))}
        </div>
        <IconButton size="sm" label="New tab" tip="New tab (Ctrl T)" className="pane-tab-add" onClick={() => store.getState().openNewTab(group.id)}>
          <Plus size={15} strokeWidth={1.75} />
        </IconButton>
      </> : <Breadcrumb panel={panel} />}
      {context.open && <Menu open anchor={context.point} onClose={context.close} label="Pane actions" items={items} />}

      <div className="pane-tools">
        {showUpdatePill && <UpdatePill />}
        {threadId && (
          <button type="button" className={`workspace-changes-toggle ${changesOpen ? "is-active" : ""}`} aria-pressed={changesOpen}
            aria-label={`${changesOpen ? "Hide" : "Show"} changes${changeCount ? ` (${changeCount})` : ""}`}
            onClick={() => { store.getState().focusGroup(group.id); store.getState().toggleSidePanel("changes"); }}>
            <FileDiff size={15} strokeWidth={1.75} aria-hidden="true" />
            {changeCount > 0 && !changesOpen && <span className="workspace-changes-dot" aria-hidden="true" />}
          </button>
        )}
        {maximized && (
          <IconButton size="sm" label="Restore panes" onClick={() => store.getState().toggleMaximize(group.id)}>
            <Minimize2 size={14} strokeWidth={1.75} />
          </IconButton>
        )}
        {items.length > 0 && (
          <ActionMenu label="Pane options" menuLabel="Pane" items={items} open={menuOpen} onOpenChange={setMenuOpen}
            triggerRef={menuTrigger} icon={<MoreVertical size={15} strokeWidth={1.75} />} emphasized width={196} />
        )}
      </div>
    </div>
  );
}

function PanelBody({ panel }: { panel: Panel | null }) {
  const followed = useFollowedThread(panel);
  if (panel?.kind === "newTab") return <NewTabPage panelId={panel.id} />;
  if (!isSidePanel(panel)) return <ChatPane panel={panel} />;
  switch (panel.kind) {
    case "changes": return <ChangesPane threadId={followed} docked />;
    case "plan": return <Suspense fallback={<div className="plan-pane" aria-busy="true" />}><PlanPanel panel={panel} threadId={followed} /></Suspense>;
    case "tasks": return <TasksPanel threadId={followed} />;
    case "goal": return <GoalPanel threadId={followed} />;
  }
}

const PaneFrame = memo(function PaneFrame({ group, panel, rect, hidden, top, chrome, edges, focused, solo, dimmed, maximized, canClose, showUpdatePill }: {
  group: GroupNode;
  panel: Panel | null;
  rect: Rect;
  hidden: boolean;
  /** Along the window's top edge, where the header doubles as the title bar. */
  top: boolean;
  /** Which top-row chrome edges this pane touches: "start", "end", both or neither. */
  chrome: string;
  /** Which shared split edges border another pane: "left", "right", "top", "bottom". */
  edges: string;
  focused: boolean;
  solo: boolean;
  /** A chat pane beside the focused chat: shown softened. */
  dimmed: boolean;
  maximized: boolean;
  canClose: boolean;
  showUpdatePill: boolean;
}) {
  const focus = () => { if (!focused) useLayoutStore.getState().focusGroup(group.id); };
  const style: CSSProperties = { left: rect.x, top: rect.y, width: rect.width, height: rect.height };

  return (
    <section
      className={`pane ${focused && !solo ? "is-focused" : ""} ${dimmed ? "is-dimmed" : ""} ${hidden ? "is-hidden" : ""}`}
      style={style}
      data-pane={group.id}
      data-pane-panel={panel?.id}
      data-pane-kind={panel?.kind ?? "empty"}
      data-chrome={chrome || undefined}
      data-split-edges={edges || undefined}
      aria-label={isSidePanel(panel) ? SIDE_PANEL_TITLES[panel.kind] : panel?.kind === "newTab" ? "New tab" : "Chat"}
      inert={hidden}
      onPointerDownCapture={focus}
      onFocusCapture={focus}
    >
      <PaneHeader group={group} panel={panel} solo={solo} maximized={maximized} top={top} canClose={canClose} showUpdatePill={showUpdatePill} />
      <div className="pane-body">
        <PaneFocusContext.Provider value={focused}>
          <PanelBody panel={panel} />
        </PaneFocusContext.Provider>
      </div>
    </section>
  );
});

/** The line between two panes; drag it, or use the arrow keys, to resize. */
function Divider({ divider, split, topEdge }: { divider: DividerGeometry; split: SplitGeometry; topEdge: boolean }) {
  const [dragging, setDragging] = useState(false);
  const start = useRef<{ at: number; sizes: number[] } | null>(null);
  const frame = useRef<number | null>(null);
  const pending = useRef<number[] | null>(null);
  const row = divider.dir === "row";
  const setSizes = useLayoutStore.getState().setSizes;

  const flush = () => {
    frame.current = null;
    if (pending.current) setSizes(divider.splitId, pending.current, { transient: true });
  };
  const finish = () => {
    if (!start.current) return;
    start.current = null;
    setDragging(false);
    if (frame.current !== null) { cancelAnimationFrame(frame.current); flush(); }
    pending.current = null;
    document.body.classList.remove("is-resizing-panes");
    useLayoutStore.getState().save();
  };
  const nudge = (delta: number) => {
    setSizes(divider.splitId, dragDivider(split.sizes, split.mins, divider.index, delta));
  };
  const before = split.sizes[divider.index] ?? 0;

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-label="Resize panes"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-valuenow={Math.round(before)}
      aria-valuemin={Math.round(split.mins[divider.index] ?? 0)}
      className={`pane-divider ${row ? "is-row" : "is-column"} ${topEdge ? "is-top-edge" : ""} ${dragging ? "is-dragging" : ""}`}
      style={{ left: divider.rect.x, top: divider.rect.y, width: divider.rect.width, height: divider.rect.height }}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { at: row ? event.clientX : event.clientY, sizes: split.sizes };
        setDragging(true);
        document.body.classList.add("is-resizing-panes");
      }}
      onPointerMove={(event) => {
        if (!start.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const delta = (row ? event.clientX : event.clientY) - start.current.at;
        // One layout write per frame, however fast the pointer moves.
        pending.current = dragDivider(start.current.sizes, split.mins, divider.index, delta);
        frame.current ??= requestAnimationFrame(flush);
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        finish();
      }}
      onPointerCancel={finish}
      onLostPointerCapture={finish}
      onDoubleClick={() => useLayoutStore.getState().equalize(divider.splitId)}
      onKeyDown={(event) => {
        const back = row ? "ArrowLeft" : "ArrowUp";
        const forward = row ? "ArrowRight" : "ArrowDown";
        if (event.key === back || event.key === forward) { event.preventDefault(); nudge(event.key === back ? -24 : 24); }
        else if (event.key === "Home") { event.preventDefault(); nudge(-100_000); }
        else if (event.key === "End") { event.preventDefault(); nudge(100_000); }
        else if (event.key === "Enter") { event.preventDefault(); useLayoutStore.getState().equalize(divider.splitId); }
      }}
    />
  );
}

export function Workspace() {
  const layout = useLayoutStore((state) => state.layout);
  const container = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ width: 0, height: 0 });
  // Where each pane last was, so one hidden behind a maximized pane keeps its place.
  const lastRects = useRef(new Map<string, Rect>());

  useLayoutEffect(() => {
    const element = container.current;
    if (!element) return;
    const measure = () => {
      const next = { width: element.clientWidth, height: element.clientHeight };
      setBounds((current) => (current.width === next.width && current.height === next.height ? current : next));
      useLayoutStore.getState().setBounds(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const geometry = useMemo(
    () => computeGeometry(layout, { x: 0, y: 0, width: bounds.width, height: bounds.height }),
    [layout, bounds],
  );
  const groups = listGroups(layout);
  const solo = groups.length === 1;
  // Chats the keyboard is not in recede a little. Side panels (Changes, Plan)
  // never do, and while one of them has focus no chat recedes.
  const dimChats = !solo && groups.some((group) => group.id === layout.focusedGroupId && activePanel(group)?.kind === "chat");

  useEffect(() => installPaneDrag(), []);

  const chatGroupCount = groups.filter((group) => {
    const active = activePanel(group);
    return !active || isChatPanel(active);
  }).length;

  // A stable order (by key, not by position) means React never moves a pane's
  // DOM node when the layout changes, which would reset its scroll position.
  const frames = groups.map((group) => {
    const panel = activePanel(group);
    const key = panel?.id ?? `empty:${group.id}`;
    const placed = geometry.groups.get(group.id);
    if (placed) lastRects.current.set(key, placed);
    const top = !!placed && placed.y < 1;
    const atLeft = !!placed && placed.x < 1;
    const atRight = !!placed && placed.x + placed.width > bounds.width - 1;
    const atBottom = !!placed && placed.y + placed.height > bounds.height - 1;
    const chrome = top && placed ? `${atLeft ? "start" : ""} ${atRight ? "end" : ""}`.trim() : "";
    const edges = placed && !solo ? `${!atLeft ? "left" : ""} ${!atRight ? "right" : ""} ${!top ? "top" : ""} ${!atBottom ? "bottom" : ""}`.trim() : "";
    const chatLike = !panel || isChatPanel(panel);
    const canClose = !!panel && (!chatLike || chatGroupCount > 1 || group.tabs.length > 1);
    return { key, group, panel, rect: placed ?? lastRects.current.get(key) ?? { x: 0, y: 0, width: bounds.width, height: bounds.height }, hidden: !placed, top, chrome, edges, canClose };
  }).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const live = new Set(frames.map((frame) => frame.key));
  for (const key of lastRects.current.keys()) if (!live.has(key)) lastRects.current.delete(key);

  // Place the update pill in the main chat pane's top bar (never crowding a narrow side panel).
  const visibleFrames = frames.filter((frame) => !frame.hidden);
  const updatePillGroupId = IS_MAIN_WINDOW
    ? (visibleFrames.find((frame) => frame.group.id === layout.focusedGroupId && (!frame.panel || isChatPanel(frame.panel)))
      ?? visibleFrames.find((frame) => !frame.panel || isChatPanel(frame.panel))
      ?? visibleFrames[0])?.group.id ?? null
    : null;

  return (
    <div ref={container} className="workspace" data-workspace>
      {bounds.width > 0 && frames.map((frame) => (
        <PaneFrame key={frame.key} group={frame.group} panel={frame.panel} rect={frame.rect} hidden={frame.hidden}
          top={frame.top} chrome={frame.chrome} edges={frame.edges} canClose={frame.canClose}
          focused={frame.group.id === layout.focusedGroupId} solo={solo}
          dimmed={dimChats && frame.panel?.kind === "chat" && frame.group.id !== layout.focusedGroupId} maximized={layout.maximizedGroupId === frame.group.id}
          showUpdatePill={frame.group.id === updatePillGroupId} />
      ))}
      {geometry.dividers.map((divider) => {
        const split = geometry.splits.get(divider.splitId);
        return split ? <Divider key={`${divider.splitId}:${divider.index}`} divider={divider} split={split} topEdge={divider.rect.y < 1} /> : null;
      })}
    </div>
  );
}
