/**
 * layoutStore — which panes this window shows and how they are arranged.
 *
 * The tree itself is pure data (layoutModel). This store holds one per window,
 * saves it, and keeps it in step with the thread store in both directions:
 * choosing a chat anywhere in the app (sidebar, search, back/forward) shows it
 * in a pane, and focusing or moving a pane updates which chat is "selected".
 */
import { create } from "zustand";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore, type ThreadsState } from "@/state/threadsStore";
import {
  type DropTarget,
  type Panel,
  type Preset,
  type Side,
  type SidePanelKind,
  type Size,
  type WindowLayout,
  activatePanel,
  activePanel,
  applyPreset,
  chatPanel,
  closePanel,
  createLayout,
  dockSidePanel,
  dropPanel,
  equalizeSplit,
  findChatPanel,
  findGroup,
  findPanel,
  focusGroup,
  focusedGroup,
  foldToFit,
  isChatPanel,
  listGroups,
  listPanels,
  newChatPanel,
  newTabPanel,
  replacePanel,
  sanitizeLayout,
  setSplitSizes,
  showPanel,
  sidePanel,
  toggleMaximize,
  visibleThreadIds,
} from "./layoutModel";

/** Each window keeps its own layout; pop-out windows carry a label in the URL. */
export const WINDOW_LABEL: string =
  typeof window === "undefined" ? "main" : new URLSearchParams(window.location.search).get("window") || "main";
/** Where a window's layout is saved. */
export function layoutStorageKey(label: string): string {
  return `wright.layout.v1.${label}`;
}
const STORAGE_KEY = layoutStorageKey(WINDOW_LABEL);

/**
 * Asks whether another window already shows a chat, and brings that window
 * forward if so. Set by the window manager; absent in a browser preview.
 */
let externalOwner: ((threadId: string) => boolean) | null = null;
export function setExternalOwnerLookup(lookup: typeof externalOwner): void {
  externalOwner = lookup;
}

interface View {
  selectedThreadId: string | null;
  pendingNewChat: { projectId: string; pinned?: boolean } | null;
  visibleThreadIds: string[];
}

/** What the thread store should believe, given a layout. */
function viewOf(layout: WindowLayout, current: Pick<ThreadsState, "selectedThreadId" | "pendingNewChat">): View {
  const visible = visibleThreadIds(layout);
  const panel = activePanel(focusedGroup(layout));
  if (panel?.kind === "chat") return { selectedThreadId: panel.threadId, pendingNewChat: null, visibleThreadIds: visible };
  if (panel?.kind === "newChat") return { selectedThreadId: null, pendingNewChat: { projectId: panel.projectId, ...(panel.pinned ? { pinned: true } : {}) }, visibleThreadIds: visible };
  if (panel) {
    // A side panel has focus: the chat it sits beside stays the selected one.
    const kept = current.selectedThreadId && visible.includes(current.selectedThreadId) ? current.selectedThreadId : visible[0] ?? null;
    return { selectedThreadId: kept, pendingNewChat: null, visibleThreadIds: visible };
  }
  return { selectedThreadId: null, pendingNewChat: current.pendingNewChat, visibleThreadIds: visible };
}

/** What a New tab can turn into. */
export type NewTabChoice = { kind: SidePanelKind } | { kind: "chat"; threadId: string } | { kind: "newChat" };

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

// Opening Plan explicitly means "write"; showing it alongside a chat or restoring it does not.
let requestedPlanFocus: { at: number; active: Element | null } | undefined;
function requestPlanFocus(): void {
  if (typeof document !== "undefined") requestedPlanFocus = { at: Date.now(), active: document.activeElement };
}
export function takePlanFocus(): boolean {
  const request = requestedPlanFocus;
  requestedPlanFocus = undefined;
  // Unless the keyboard has moved since. Where it was may be gone (the home screen's pane is remade): what has it now took it by itself.
  return !!request && Date.now() - request.at < 2000 &&
    (request.active === document.activeElement || document.activeElement === document.body || !request.active?.isConnected);
}

export interface LayoutStore {
  layout: WindowLayout;
  /** Size of the workspace area, for refusing drops that cannot fit. */
  bounds: Size;
  /** False until the saved layout has been read against the real chat list. */
  restored: boolean;
  setBounds: (bounds: Size) => void;
  /** Change the layout. `transient` skips saving, for live drags. */
  apply: (change: (layout: WindowLayout) => WindowLayout, options?: { transient?: boolean }) => void;
  save: () => void;
  restore: () => void;

  focusGroup: (groupId: string) => void;
  activate: (panelId: string) => void;
  close: (panelId: string) => void;
  drop: (panel: Panel, target: DropTarget) => void;
  /** Open a chat in a new pane beside the focused one. */
  openBeside: (threadId: string, side: Side) => void;
  /** Open a chat as a new tab in the focused group. */
  openInTab: (threadId: string) => void;
  /** Split the focused pane, starting a new chat in the new half. */
  splitFocused: (side: Side) => void;
  /** Show or hide a side panel; it docks on the right the first time. */
  toggleSidePanel: (kind: SidePanelKind, focus?: boolean) => void;
  /** Make sure a side panel is open and is the tab showing in its group. */
  showSidePanel: (kind: SidePanelKind) => void;
  /** Open a New tab in a group (the focused one by default), or bring forward the one it already has. */
  openNewTab: (groupId?: string) => void;
  /**
   * Turn a New tab into what was picked on it. Something already open (a side
   * panel, a chat) is brought forward where it is instead, and the New tab closes.
   */
  fillNewTab: (panelId: string, choice: NewTabChoice) => void;
  /** Record the game a Plan panel is showing, so it still has one when no chat is focused. */
  rememberPlanProject: (panelId: string, projectId: string) => void;
  setSizes: (splitId: string, sizes: number[], options?: { transient?: boolean }) => void;
  equalize: (splitId: string) => void;
  toggleMaximize: (groupId: string) => void;
  preset: (preset: Preset) => void;
  /** Move the keyboard to the next (1) or previous (-1) pane. */
  focusNeighbour: (step: 1 | -1) => void;
  reset: () => void;
}

/**
 * Put the keyboard in the focused pane's composer. Deferred two frames: a menu
 * that triggered the change hands focus back to its button as it closes.
 */
/** Put the keyboard in the focused pane's New tab search, deferred as focusPaneComposer is. */
function focusNewTabSearch(): void {
  if (typeof window === "undefined") return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const groupId = useLayoutStore.getState().layout.focusedGroupId;
    document.querySelector<HTMLElement>(`[data-pane="${groupId}"] [data-new-tab-search]`)?.focus();
  }));
}

export function focusPaneComposer(): void {
  if (typeof window === "undefined") return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const groupId = useLayoutStore.getState().layout.focusedGroupId;
    document.querySelector<HTMLElement>(`[data-pane="${groupId}"] [aria-label="Message Wright"]`)?.focus();
  }));
}

/** True while this store is writing to the thread store, to stop the echo. */
let reporting = false;

function report(layout: WindowLayout): void {
  const threads = useThreadsStore.getState();
  const view = viewOf(layout, threads);
  if (view.selectedThreadId === threads.selectedThreadId &&
      view.pendingNewChat?.projectId === threads.pendingNewChat?.projectId &&
      !!view.pendingNewChat?.pinned === !!threads.pendingNewChat?.pinned &&
      sameList(view.visibleThreadIds, threads.visibleThreadIds)) return;
  reporting = true;
  try { threads.setViewed(view); } finally { reporting = false; }
}

/** Where a new chat goes: the place open in Studio, else the place in view, else any. */
function newChatProject(): string | undefined {
  const threads = useThreadsStore.getState();
  const connection = useConnectionStore.getState().connection;
  const focused = threads.threads.find((thread) => thread.id === threads.selectedThreadId)?.projectId;
  return (connection.status === "connected" ? connection.info?.projectKey : undefined) ??
    focused ?? threads.pendingNewChat?.projectId ?? threads.projects[0]?.id;
}

export const useLayoutStore = create<LayoutStore>()((set, get) => ({
  layout: createLayout(),
  bounds: { width: 0, height: 0 },
  restored: false,

  setBounds: (bounds) => {
    const current = get().bounds;
    if (current.width === bounds.width && current.height === bounds.height) return;
    set({ bounds });
    // A window made too small for its panes folds the last ones into tabs.
    if (get().restored && bounds.width > 0 && bounds.height > 0) get().apply((layout) => foldToFit(layout, bounds));
  },

  apply: (change, options) => {
    const current = get().layout;
    const next = change(current);
    if (next === current) return;
    set({ layout: next });
    if (!options?.transient) get().save();
    report(next);
  },

  save: () => {
    if (!get().restored) return;
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(get().layout)); } catch { /* best effort */ }
  },

  restore: () => {
    if (get().restored) return;
    const threads = useThreadsStore.getState();
    let saved: unknown = null;
    try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null"); } catch { /* start fresh */ }
    const valid = {
      hasThread: (id: string) => threads.threads.some((thread) => thread.id === id),
      hasProject: (id: string) => threads.projects.some((project) => project.id === id),
    };
    let layout = saved ? sanitizeLayout(saved, valid) : get().layout;
    // A chat chosen before the saved layout loaded (a deep link, say) wins.
    if (threads.selectedThreadId && valid.hasThread(threads.selectedThreadId)) layout = showPanel(layout, chatPanel(threads.selectedThreadId));
    set({ layout, restored: true });
    report(layout);
  },

  focusGroup: (groupId) => get().apply((layout) => focusGroup(layout, groupId)),
  activate: (panelId) => get().apply((layout) => activatePanel(layout, panelId)),
  close: (panelId) => get().apply((layout) => closePanel(layout, panelId)),
  drop: (panel, target) => get().apply((layout) => dropPanel(layout, panel, target)),

  openBeside: (threadId, side) => { focusPaneComposer(); get().apply((layout) => {
    const existing = findChatPanel(layout, threadId);
    const panel = existing?.panel ?? chatPanel(threadId);
    const anchor = focusedGroup(layout);
    // A chat cannot be opened beside itself when it is alone in its group.
    const target = existing?.group.id === anchor.id && anchor.tabs.length === 1
      ? listGroups(layout).find((group) => group.id !== anchor.id) ?? anchor
      : anchor;
    return dropPanel(layout, panel, { kind: "group", groupId: target.id, zone: side });
  }); },

  openInTab: (threadId) => { focusPaneComposer(); get().apply((layout) => {
    const existing = findChatPanel(layout, threadId);
    if (existing) return activatePanel(layout, existing.panel.id);
    return dropPanel(layout, chatPanel(threadId), { kind: "group", groupId: focusedGroup(layout).id, zone: "center" });
  }); },

  splitFocused: (side) => {
    const projectId = newChatProject();
    if (!projectId) return;
    focusPaneComposer();
    get().apply((layout) => dropPanel(layout, newChatPanel(projectId), { kind: "group", groupId: focusedGroup(layout).id, zone: side }));
  },

  showSidePanel: (kind) => {
    const open = listPanels(get().layout).find((panel) => panel.kind === kind);
    if (!open) return get().toggleSidePanel(kind, false);
    get().apply((layout) => {
      const group = focusedGroup(layout);
      // A tab behind the chat being worked in would cover it if brought forward: it moves beside the chat instead.
      if (group.tabs.some((tab) => tab.id === open.id) && isChatPanel(activePanel(group))) return dockSidePanel(layout, open, get().bounds.width || 1200);
      // Brought to the front of its group without taking the keyboard from the chat.
      return focusGroup(activatePanel(layout, open.id), layout.focusedGroupId);
    });
  },

  openNewTab: (groupId) => {
    focusNewTabSearch();
    get().apply((layout) => {
      const group = (groupId ? findGroup(layout, groupId) : null) ?? focusedGroup(layout);
      const blank = group.tabs.find((tab) => tab.kind === "newTab");
      return blank ? activatePanel(layout, blank.id) : dropPanel(layout, newTabPanel(), { kind: "group", groupId: group.id, zone: "center" });
    });
  },

  fillNewTab: (panelId, choice) => {
    const layout = get().layout;
    if (findPanel(layout, panelId)?.panel.kind !== "newTab") return;
    let panel: Panel;
    if (choice.kind === "chat") {
      const open = findChatPanel(layout, choice.threadId)?.panel;
      // A chat lives in one window: one that another window has comes forward there.
      if (!open && externalOwner?.(choice.threadId)) return get().close(panelId);
      panel = open ?? chatPanel(choice.threadId);
    } else if (choice.kind === "newChat") {
      const projectId = newChatProject();
      if (!projectId) return;
      panel = newChatPanel(projectId);
    } else {
      panel = listPanels(layout).find((candidate) => candidate.kind === choice.kind) ?? sidePanel(choice.kind);
    }
    if (isChatPanel(panel)) focusPaneComposer();
    if (panel.kind === "plan") requestPlanFocus();
    get().apply((current) => findPanel(current, panel.id)
      ? activatePanel(closePanel(current, panelId), panel.id)
      : replacePanel(current, panelId, panel));
  },

  rememberPlanProject: (panelId, projectId) => get().apply((layout) => {
    const found = findPanel(layout, panelId);
    if (!found || found.panel.kind !== "plan" || found.panel.projectId === projectId) return layout;
    return replacePanel(layout, panelId, { ...found.panel, projectId });
  }),

  toggleSidePanel: (kind, focusEditor = true) => get().apply((layout) => {
    const open = listPanels(layout).find((panel) => panel.kind === kind);
    if (open) {
      // A panel hidden behind another tab is brought forward; one already showing is closed.
      const showing = listGroups(layout).some((group) => group.activeTabId === open.id);
      return showing ? closePanel(layout, open.id) : focusGroup(activatePanel(layout, open.id), layout.focusedGroupId);
    }
    // Join an existing side group if there is one, otherwise dock on the right.
    // On the home screen (an empty window) the composer becomes a New chat first, so the panel opens beside it.
    const empty = listPanels(layout).length === 0;
    const home = empty ? newChatProject() : undefined;
    // With no place known yet there is nothing for a side panel to show, and it would cover the setup the home screen shows.
    if (empty && !home) return layout;
    if (kind === "plan" && focusEditor) requestPlanFocus();
    // That remakes the composer's pane: the keyboard goes back to it, unless the Plan was opened to be written in.
    if (home && !(kind === "plan" && focusEditor)) focusPaneComposer();
    return dockSidePanel(layout, sidePanel(kind), get().bounds.width || 1200, home ? newChatPanel(home) : undefined);
  }),

  setSizes: (splitId, sizes, options) => get().apply((layout) => setSplitSizes(layout, splitId, sizes), options),
  equalize: (splitId) => get().apply((layout) => equalizeSplit(layout, splitId)),
  toggleMaximize: (groupId) => get().apply((layout) => toggleMaximize(layout, groupId)),
  // A preset that asks for more columns than the window has room for folds to fit.
  preset: (preset) => get().apply((layout) => {
    const arranged = applyPreset(layout, preset);
    const { bounds } = get();
    return bounds.width > 0 ? foldToFit(arranged, bounds) : arranged;
  }),
  focusNeighbour: (step) => {
    const groups = listGroups(get().layout);
    if (groups.length < 2) return;
    const at = groups.findIndex((group) => group.id === get().layout.focusedGroupId);
    const next = groups[(at + step + groups.length) % groups.length]!;
    focusPaneComposer();
    get().apply((layout) => focusGroup({ ...layout, maximizedGroupId: layout.maximizedGroupId ? next.id : null }, next.id));
  },
  reset: () => get().apply((layout) => applyPreset(layout, "single")),
}));

// ── Thread store → layout ────────────────────────────────────────────────────
// Anything that selects a chat the old way lands in a pane.
useThreadsStore.subscribe((state, previous) => {
  if (reporting) return;
  // Streaming updates this store many times a second; only navigation matters here.
  if (state.selectedThreadId === previous.selectedThreadId && state.pendingNewChat === previous.pendingNewChat &&
      state.threads === previous.threads && state.projects === previous.projects &&
      state.visibleThreadIds === previous.visibleThreadIds) return;
  const store = useLayoutStore.getState();
  if (!store.restored) return;
  const view = viewOf(store.layout, state);
  const exists = (id: string) => state.threads.some((thread) => thread.id === id);

  if (state.selectedThreadId !== view.selectedThreadId) {
    if (state.selectedThreadId) {
      const id = state.selectedThreadId;
      // A chat lives in one window: if another has it, that window comes
      // forward and this one keeps showing what it was showing.
      if (exists(id) && !findChatPanel(store.layout, id) && externalOwner?.(id)) report(store.layout);
      else if (exists(id)) store.apply((layout) => showPanel(layout, chatPanel(id)));
    } else if (state.pendingNewChat) {
      const { projectId, pinned } = state.pendingNewChat;
      store.apply((layout) => showPanel(layout, newChatPanel(projectId, pinned)));
    } else {
      // Replace the last deleted chat before closing its group would expand Plan.
      const deleted = previous.selectedThreadId && !exists(previous.selectedThreadId)
        ? previous.threads.find(thread => thread.id === previous.selectedThreadId)
        : undefined;
      store.apply((layout) => {
        if (deleted && state.projects.some(project => project.id === deleted.projectId) &&
            !listPanels(layout).some(tab => tab.kind === "newChat" || (tab.kind === "chat" && tab.threadId !== deleted.id))) {
          return showPanel(layout, newChatPanel(deleted.projectId));
        }
        const panel = activePanel(focusedGroup(layout));
        return isChatPanel(panel) ? closePanel(layout, panel.id) : layout;
      });
    }
  } else if (!state.selectedThreadId && state.pendingNewChat &&
      (state.pendingNewChat.projectId !== view.pendingNewChat?.projectId || !!state.pendingNewChat.pinned !== !!view.pendingNewChat?.pinned)) {
    const { projectId, pinned } = state.pendingNewChat;
    store.apply((layout) => showPanel(layout, newChatPanel(projectId, pinned)));
  }

  // A deleted chat or place takes its panes with it.
  if (state.threads !== previous.threads || state.projects !== previous.projects) {
    const layout = useLayoutStore.getState().layout;
    const stale = listPanels(layout).some((panel) =>
      (panel.kind === "chat" && !exists(panel.threadId)) ||
      (panel.kind === "newChat" && !state.projects.some((project) => project.id === panel.projectId)));
    if (stale) {
      useLayoutStore.getState().apply((current) => sanitizeLayout(current, {
        hasThread: exists,
        hasProject: (id) => state.projects.some((project) => project.id === id),
      }));
    }
  }
  // The store may have been changed underneath (a reset): keep it reported.
  report(useLayoutStore.getState().layout);
});

// The saved layout can only be checked once the host has listed the chats.
useConnectionStore.subscribe((state, previous) => {
  if (state.bootstrapped && !previous.bootstrapped) useLayoutStore.getState().restore();
});
