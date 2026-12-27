// The workspace layout: a tree of splits whose leaves are tab groups. Everything
// here is pure and returns new objects, so the store, the drag preview and the
// tests all share one definition of what a drop does.

/**
 * Panels docked beside the chats. Changes, Tasks and Goal show something about
 * the focused chat; Plan shows the plan of the game that chat belongs to.
 */
export type SidePanelKind = "changes" | "plan" | "tasks" | "goal";
export type PanelKind = "chat" | "newChat" | "newTab" | SidePanelKind;

/** In the order the side group's "+" menu offers them. */
export const SIDE_PANEL_KINDS: readonly SidePanelKind[] = ["plan", "changes", "tasks", "goal"];
export const SIDE_PANEL_TITLES: Record<SidePanelKind, string> = { changes: "Changes", plan: "Plan", tasks: "Tasks", goal: "Goal" };

export type Panel =
  | { id: string; kind: "chat"; threadId: string }
  /**
   * A chat about to be made. `projectId` follows the place open in Studio
   * unless `pinned`: a New chat started from a project's own row stays there.
   */
  | { id: string; kind: "newChat"; projectId: string; pinned?: true }
  /** A blank tab (the tab strip's "+"): it lists what it can become, and turns into what is picked. */
  | { id: string; kind: "newTab" }
  /**
   * A side panel always follows whichever chat is focused. The Plan panel also
   * remembers the game it last showed, so a window with no chat in it (a Plan
   * popped out on its own) still has a plan to show.
   */
  | { id: string; kind: SidePanelKind; projectId?: string };

export type SidePanel = Extract<Panel, { kind: SidePanelKind }>;

export function isSidePanel(panel: Panel | null | undefined): panel is SidePanel {
  return !!panel && (SIDE_PANEL_KINDS as readonly string[]).includes(panel.kind);
}

/** A chat, or the empty composer that becomes one. */
export function isChatPanel(panel: Panel | null | undefined): panel is Extract<Panel, { kind: "chat" | "newChat" }> {
  return panel?.kind === "chat" || panel?.kind === "newChat";
}

export interface GroupNode {
  type: "group";
  id: string;
  tabs: Panel[];
  activeTabId: string | null;
}

export interface SplitNode {
  type: "split";
  id: string;
  /** "row" lays children out left to right, "column" top to bottom. */
  dir: "row" | "column";
  children: LayoutNode[];
  /** One fraction per child, summing to 1. */
  sizes: number[];
}

export type LayoutNode = GroupNode | SplitNode;

export interface WindowLayout {
  /** 2 since the task list became "tasks" and "plan" became the game's plan. */
  version: 2;
  root: LayoutNode;
  focusedGroupId: string;
  maximizedGroupId: string | null;
}

export type Side = "left" | "right" | "top" | "bottom";
export type Zone = "center" | Side;

export type DropTarget =
  | { kind: "group"; groupId: string; zone: Zone }
  | { kind: "tab"; groupId: string; index: number }
  | { kind: "edge"; side: Side };

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export type Preset = "single" | "columns2" | "columns3" | "grid" | "mainStack";

/** Smallest usable size of each panel kind, tab strip included. */
export const MIN_PANEL_SIZE: Record<PanelKind, Size> = {
  chat: { width: 360, height: 280 },
  newChat: { width: 360, height: 280 },
  newTab: { width: 260, height: 200 },
  changes: { width: 280, height: 200 },
  plan: { width: 320, height: 240 },
  tasks: { width: 240, height: 160 },
  goal: { width: 260, height: 220 },
};

/** Width of the line between two panes. */
export const PANE_GAP = 1;

let idCounter = 0;
export function newId(prefix: string): string {
  idCounter += 1;
  const random = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}${idCounter.toString(36)}${random}`;
}

// ── Construction ────────────────────────────────────────────────────────────

export function chatPanel(threadId: string): Panel {
  return { id: newId("panel"), kind: "chat", threadId };
}

export function newChatPanel(projectId: string, pinned = false): Panel {
  return { id: newId("panel"), kind: "newChat", projectId, ...(pinned ? { pinned: true as const } : {}) };
}

export function sidePanel(kind: SidePanelKind): Panel {
  return { id: newId("panel"), kind };
}

export function newTabPanel(): Panel {
  return { id: newId("panel"), kind: "newTab" };
}

function makeGroup(tabs: Panel[], activeTabId?: string | null): GroupNode {
  const active = tabs.some(tab => tab.id === activeTabId) ? activeTabId! : (tabs[0]?.id ?? null);
  return { type: "group", id: newId("group"), tabs, activeTabId: active };
}

function makeSplit(dir: SplitNode["dir"], children: LayoutNode[], sizes?: number[]): SplitNode {
  return {
    type: "split",
    id: newId("split"),
    dir,
    children,
    sizes: normalizeSizes(sizes ?? children.map(() => 1)),
  };
}

export function createLayout(panel?: Panel): WindowLayout {
  const root = makeGroup(panel ? [panel] : []);
  return { version: 2, root, focusedGroupId: root.id, maximizedGroupId: null };
}

// ── Queries ─────────────────────────────────────────────────────────────────

/** Every group, left to right and top to bottom. */
export function listGroups(layout: WindowLayout): GroupNode[] {
  const out: GroupNode[] = [];
  const walk = (node: LayoutNode) => {
    if (node.type === "group") out.push(node);
    else node.children.forEach(walk);
  };
  walk(layout.root);
  return out;
}

export function listPanels(layout: WindowLayout): Panel[] {
  return listGroups(layout).flatMap(group => group.tabs);
}

export function findGroup(layout: WindowLayout, groupId: string): GroupNode | null {
  return listGroups(layout).find(group => group.id === groupId) ?? null;
}

export function findPanel(
  layout: WindowLayout,
  panelId: string,
): { group: GroupNode; panel: Panel; index: number } | null {
  for (const group of listGroups(layout)) {
    const index = group.tabs.findIndex(tab => tab.id === panelId);
    if (index >= 0) return { group, panel: group.tabs[index], index };
  }
  return null;
}

/** The chat panel showing a thread, wherever it is. */
export function findChatPanel(
  layout: WindowLayout,
  threadId: string,
): { group: GroupNode; panel: Panel; index: number } | null {
  for (const group of listGroups(layout)) {
    const index = group.tabs.findIndex(tab => tab.kind === "chat" && tab.threadId === threadId);
    if (index >= 0) return { group, panel: group.tabs[index], index };
  }
  return null;
}

export function activePanel(group: GroupNode | null): Panel | null {
  if (!group) return null;
  return group.tabs.find(tab => tab.id === group.activeTabId) ?? null;
}

export function focusedGroup(layout: WindowLayout): GroupNode {
  return findGroup(layout, layout.focusedGroupId) ?? listGroups(layout)[0];
}

/**
 * The chat the window is "on": the focused group's chat, or, when a side panel
 * has focus, the first chat on screen.
 */
export function focusedThreadId(layout: WindowLayout): string | null {
  const focused = activePanel(focusedGroup(layout));
  if (focused?.kind === "chat") return focused.threadId;
  if (focused?.kind === "newChat") return null;
  return visibleThreadIds(layout)[0] ?? null;
}

/** Chats whose pane is the active tab of a group that is on screen. */
export function visibleThreadIds(layout: WindowLayout): string[] {
  const groups = layout.maximizedGroupId
    ? listGroups(layout).filter(group => group.id === layout.maximizedGroupId)
    : listGroups(layout);
  const out: string[] = [];
  for (const group of groups) {
    const panel = activePanel(group);
    if (panel?.kind === "chat") out.push(panel.threadId);
  }
  return out;
}

/** Chats open in any tab, visible or not. */
export function openThreadIds(layout: WindowLayout): string[] {
  return listPanels(layout).flatMap(panel => (panel.kind === "chat" ? [panel.threadId] : []));
}

// ── Tree helpers ────────────────────────────────────────────────────────────

function normalizeSizes(sizes: number[]): number[] {
  const clean = sizes.map(size => (Number.isFinite(size) && size > 0 ? size : 0));
  const total = clean.reduce((sum, size) => sum + size, 0);
  if (total <= 0) return clean.map(() => 1 / clean.length);
  return clean.map(size => size / total);
}

function mapGroups(node: LayoutNode, fn: (group: GroupNode) => GroupNode): LayoutNode {
  if (node.type === "group") return fn(node);
  let changed = false;
  const children = node.children.map(child => {
    const next = mapGroups(child, fn);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

function replaceNode(node: LayoutNode, id: string, fn: (node: LayoutNode) => LayoutNode): LayoutNode {
  if (node.id === id) return fn(node);
  if (node.type === "group") return node;
  let changed = false;
  const children = node.children.map(child => {
    const next = replaceNode(child, id, fn);
    if (next !== child) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

function findParent(node: LayoutNode, childId: string): SplitNode | null {
  if (node.type === "group") return null;
  if (node.children.some(child => child.id === childId)) return node;
  for (const child of node.children) {
    const found = findParent(child, childId);
    if (found) return found;
  }
  return null;
}

function withoutTab(group: GroupNode, panelId: string): GroupNode {
  const index = group.tabs.findIndex(tab => tab.id === panelId);
  if (index < 0) return group;
  const tabs = group.tabs.filter(tab => tab.id !== panelId);
  const activeTabId =
    group.activeTabId === panelId
      ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? null)
      : group.activeTabId;
  return { ...group, tabs, activeTabId };
}

/**
 * Tidy a tree: drop empty groups, unwrap one-child splits and merge a split into
 * a parent that runs the same way. An empty tree becomes one empty group.
 */
function normalizeNode(node: LayoutNode): LayoutNode | null {
  if (node.type === "group") {
    if (node.tabs.length === 0) return null;
    if (node.tabs.some(tab => tab.id === node.activeTabId)) return node;
    return { ...node, activeTabId: node.tabs[0].id };
  }
  const children: LayoutNode[] = [];
  const sizes: number[] = [];
  const fractions = normalizeSizes(node.sizes.length === node.children.length ? node.sizes : node.children.map(() => 1));
  node.children.forEach((child, index) => {
    const next = normalizeNode(child);
    if (!next) return;
    if (next.type === "split" && next.dir === node.dir) {
      next.children.forEach((grandchild, inner) => {
        children.push(grandchild);
        sizes.push(fractions[index] * next.sizes[inner]);
      });
    } else {
      children.push(next);
      sizes.push(fractions[index]);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  const nextSizes = normalizeSizes(sizes);
  const unchanged =
    children.length === node.children.length &&
    children.every((child, index) => child === node.children[index]) &&
    nextSizes.every((size, index) => Math.abs(size - node.sizes[index]) < 1e-9);
  return unchanged ? node : { ...node, children, sizes: nextSizes };
}

function finalize(layout: WindowLayout, root: LayoutNode, focusGroupId?: string): WindowLayout {
  const tidy = normalizeNode(root) ?? makeGroup([]);
  const next: WindowLayout = { ...layout, root: tidy };
  const groups = listGroups(next);
  const wanted = focusGroupId ?? layout.focusedGroupId;
  next.focusedGroupId = groups.some(group => group.id === wanted) ? wanted : groups[0].id;
  if (next.maximizedGroupId && !groups.some(group => group.id === next.maximizedGroupId)) {
    next.maximizedGroupId = null;
  }
  if (groups.length === 1) next.maximizedGroupId = null;
  return next;
}

// ── Operations ──────────────────────────────────────────────────────────────

export function focusGroup(layout: WindowLayout, groupId: string): WindowLayout {
  if (layout.focusedGroupId === groupId || !findGroup(layout, groupId)) return layout;
  return { ...layout, focusedGroupId: groupId };
}

/** Bring a tab to the front of its group and focus that group. */
export function activatePanel(layout: WindowLayout, panelId: string): WindowLayout {
  const found = findPanel(layout, panelId);
  if (!found) return layout;
  if (found.group.activeTabId === panelId && layout.focusedGroupId === found.group.id) return layout;
  const root = mapGroups(layout.root, group =>
    group.id === found.group.id && group.activeTabId !== panelId ? { ...group, activeTabId: panelId } : group,
  );
  const maximizedGroupId =
    layout.maximizedGroupId && layout.maximizedGroupId !== found.group.id ? null : layout.maximizedGroupId;
  return { ...layout, root, focusedGroupId: found.group.id, maximizedGroupId };
}

export function closePanel(layout: WindowLayout, panelId: string): WindowLayout {
  const found = findPanel(layout, panelId);
  if (!found) return layout;
  const root = mapGroups(layout.root, group => (group.id === found.group.id ? withoutTab(group, panelId) : group));
  return finalize(layout, root);
}

/** Swap a panel for another in place, e.g. a new chat that now has a thread. */
export function replacePanel(layout: WindowLayout, panelId: string, panel: Panel): WindowLayout {
  const found = findPanel(layout, panelId);
  if (!found) return layout;
  const base = panel.kind === "chat" ? removeThread(layout, panel.threadId, panelId) : layout;
  const root = mapGroups(base.root, group => {
    if (!group.tabs.some(tab => tab.id === panelId)) return group;
    return {
      ...group,
      tabs: group.tabs.map(tab => (tab.id === panelId ? panel : tab)),
      activeTabId: group.activeTabId === panelId ? panel.id : group.activeTabId,
    };
  });
  return finalize(base, root);
}

/** Remove any other panel already showing this thread; a chat lives in one pane. */
function removeThread(layout: WindowLayout, threadId: string, exceptPanelId: string): WindowLayout {
  const existing = findChatPanel(layout, threadId);
  if (!existing || existing.panel.id === exceptPanelId) return layout;
  const root = mapGroups(layout.root, group =>
    group.id === existing.group.id ? withoutTab(group, existing.panel.id) : group,
  );
  return { ...layout, root };
}

/**
 * Show a panel in the focused group, the way clicking a chat in the sidebar
 * does: a chat already open anywhere is brought forward; otherwise it takes over
 * the focused group's current chat tab, or joins as a tab beside a side panel.
 */
export function showPanel(layout: WindowLayout, panel: Panel): WindowLayout {
  if (panel.kind === "chat") {
    const existing = findChatPanel(layout, panel.threadId);
    if (existing) return activatePanel(layout, existing.panel.id);
  }
  const group = focusedGroup(layout);
  const current = activePanel(group);
  // The pane keeps its identity, so whatever is mounted there stays mounted
  // and can hold the previous chat on screen until the new one has loaded.
  if (current && (current.kind === "chat" || current.kind === "newChat")) {
    return replacePanel(layout, current.id, { ...panel, id: current.id });
  }
  const chatGroup = listGroups(layout).find(candidate => {
    const active = activePanel(candidate);
    return active?.kind === "chat" || active?.kind === "newChat";
  });
  if (chatGroup) {
    const target = activePanel(chatGroup)!;
    return replacePanel({ ...layout, focusedGroupId: chatGroup.id }, target.id, { ...panel, id: target.id });
  }
  return dropPanel(layout, panel, { kind: "group", groupId: group.id, zone: "center" });
}

/**
 * Put a panel at a drop target. A panel already in the layout is moved. Returns
 * the same layout object when the drop would change nothing.
 */
export function dropPanel(layout: WindowLayout, panel: Panel, target: DropTarget): WindowLayout {
  const source = findPanel(layout, panel.id);

  if (target.kind !== "edge") {
    const targetGroup = findGroup(layout, target.groupId);
    if (!targetGroup) return layout;
    const sameGroup = source?.group.id === targetGroup.id;
    if (sameGroup && target.kind === "group") {
      // Onto itself, or splitting a group away from its only tab.
      if (target.zone === "center") return activatePanel(layout, panel.id);
      if (targetGroup.tabs.length === 1) return layout;
    }
    if (sameGroup && target.kind === "tab") {
      const from = source!.index;
      const to = target.index > from ? target.index - 1 : target.index;
      const clamped = Math.max(0, Math.min(to, targetGroup.tabs.length - 1));
      if (clamped === from) return activatePanel(layout, panel.id);
      const tabs = targetGroup.tabs.filter(tab => tab.id !== panel.id);
      tabs.splice(clamped, 0, panel);
      const root = mapGroups(layout.root, group =>
        group.id === targetGroup.id ? { ...group, tabs, activeTabId: panel.id } : group,
      );
      return finalize({ ...layout, maximizedGroupId: null }, root, targetGroup.id);
    }
  }

  // Lift the panel (and any duplicate of its chat) out before placing it.
  let base = layout;
  if (panel.kind === "chat") base = removeThread(base, panel.threadId, panel.id);
  let root = mapGroups(base.root, group => withoutTab(group, panel.id));

  let focusId: string;
  if (target.kind === "edge") {
    const tidy = normalizeNode(root);
    const group = makeGroup([panel]);
    focusId = group.id;
    if (!tidy) {
      root = group;
    } else {
      const dir = target.side === "left" || target.side === "right" ? "row" : "column";
      const first = target.side === "left" || target.side === "top";
      if (tidy.type === "split" && tidy.dir === dir) {
        const share = 1 / (tidy.children.length + 1);
        const scaled = tidy.sizes.map(size => size * (1 - share));
        root = {
          ...tidy,
          children: first ? [group, ...tidy.children] : [...tidy.children, group],
          sizes: first ? [share, ...scaled] : [...scaled, share],
        };
      } else {
        root = makeSplit(dir, first ? [group, tidy] : [tidy, group], first ? [0.35, 0.65] : [0.65, 0.35]);
      }
    }
  } else if (target.kind === "tab" || target.zone === "center") {
    focusId = target.groupId;
    root = mapGroups(root, group => {
      if (group.id !== target.groupId) return group;
      const tabs = [...group.tabs];
      const index = target.kind === "tab" ? Math.max(0, Math.min(target.index, tabs.length)) : tabs.length;
      tabs.splice(index, 0, panel);
      return { ...group, tabs, activeTabId: panel.id };
    });
  } else {
    const group = makeGroup([panel]);
    focusId = group.id;
    const dir = target.zone === "left" || target.zone === "right" ? "row" : "column";
    const first = target.zone === "left" || target.zone === "top";
    const parent = findParent(root, target.groupId);
    if (parent && parent.dir === dir) {
      root = replaceNode(root, parent.id, node => {
        const split = node as SplitNode;
        const at = split.children.findIndex(child => child.id === target.groupId);
        const children = [...split.children];
        const sizes = [...split.sizes];
        const half = sizes[at] / 2;
        sizes[at] = half;
        children.splice(first ? at : at + 1, 0, group);
        sizes.splice(first ? at : at + 1, 0, half);
        return { ...split, children, sizes };
      });
    } else {
      root = replaceNode(root, target.groupId, node => makeSplit(dir, first ? [group, node] : [node, group]));
    }
  }

  return finalize({ ...base, maximizedGroupId: null }, root, focusId);
}

/**
 * Dock a side panel beside the chats, keeping the keyboard where it was: into
 * the side group if there is one, otherwise on the right at a side panel's
 * share of `width`. A panel already in the layout (a tab behind a chat) is
 * moved. An empty window is the home screen's composer, which is not a panel:
 * `home` takes its place first, so the side panel opens beside it instead of
 * filling the window.
 */
export function dockSidePanel(layout: WindowLayout, panel: Panel, width: number, home?: Panel): WindowLayout {
  const base = home && listPanels(layout).length === 0 ? showPanel(layout, home) : layout;
  const sideGroup = listGroups(base).find(group => group.tabs.some(isSidePanel) && !group.tabs.some(isChatPanel));
  let next = sideGroup
    ? dropPanel(base, panel, { kind: "group", groupId: sideGroup.id, zone: "center" })
    : dropPanel(base, panel, { kind: "edge", side: "right" });
  // A newly docked side panel takes a side panel's share, not an equal one.
  if (!sideGroup && next.root.type === "split" && next.root.dir === "row") {
    // The Plan is written in: it opens wide enough for its note list beside the note, up to half the window.
    const share = panel.kind === "plan" ? Math.min(0.5, Math.max(0.36, 600 / width)) : Math.min(0.36, Math.max(0.22, 360 / width));
    const others = next.root.sizes.slice(0, -1);
    const total = others.reduce((sum, size) => sum + size, 0) || 1;
    next = setSplitSizes(next, next.root.id, [...others.map(size => (size / total) * (1 - share)), share]);
  }
  // Opening a side panel should not take the keyboard away from the chat.
  return focusGroup(next, base.focusedGroupId);
}

/** Set a split's child sizes from fractions or pixel sizes. */
export function setSplitSizes(layout: WindowLayout, splitId: string, sizes: number[]): WindowLayout {
  const root = replaceNode(layout.root, splitId, node => {
    if (node.type !== "split" || sizes.length !== node.children.length) return node;
    return { ...node, sizes: normalizeSizes(sizes) };
  });
  return root === layout.root ? layout : { ...layout, root };
}

export function equalizeSplit(layout: WindowLayout, splitId: string): WindowLayout {
  const root = replaceNode(layout.root, splitId, node =>
    node.type === "split" ? { ...node, sizes: node.children.map(() => 1 / node.children.length) } : node,
  );
  return root === layout.root ? layout : { ...layout, root };
}

export function toggleMaximize(layout: WindowLayout, groupId: string): WindowLayout {
  if (!findGroup(layout, groupId) || listGroups(layout).length < 2) return layout;
  return {
    ...layout,
    focusedGroupId: groupId,
    maximizedGroupId: layout.maximizedGroupId === groupId ? null : groupId,
  };
}

/**
 * Rearrange into a preset. Chats fill the slots in their current order, extras
 * stack as tabs in the last slot, and side panels gather in one group on the right.
 */
export function applyPreset(layout: WindowLayout, preset: Preset): WindowLayout {
  const panels = listPanels(layout);
  const chats = panels.filter(isChatPanel);
  const sides = panels.filter(isSidePanel);
  // A blank tab stays a tab: beside the side panels when there are any, otherwise after the chats.
  const blanks = panels.filter(panel => panel.kind === "newTab");
  if (panels.length === 0) return layout;

  const focused = activePanel(focusedGroup(layout));
  const wasActive = new Set(listGroups(layout).map(group => group.activeTabId));
  const slots = { single: 1, columns2: 2, columns3: 3, grid: 4, mainStack: 3 }[preset];
  const count = Math.min(slots, Math.max(1, chats.length));
  const buckets: Panel[][] = Array.from({ length: count }, () => []);
  chats.forEach((panel, index) => buckets[Math.min(index, count - 1)].push(panel));
  if (sides.length === 0) buckets[count - 1].push(...blanks);
  const pickActive = (tabs: Panel[]) =>
    tabs.find(tab => tab.id === focused?.id)?.id ?? tabs.find(tab => wasActive.has(tab.id))?.id ?? tabs[0]?.id;
  const groups = buckets.filter(bucket => bucket.length > 0).map(bucket => makeGroup(bucket, pickActive(bucket)));

  let root: LayoutNode | null = null;
  if (groups.length === 1) root = groups[0];
  else if (groups.length > 1) {
    if (preset === "grid" && groups.length === 4) {
      root = makeSplit("column", [makeSplit("row", [groups[0], groups[1]]), makeSplit("row", [groups[2], groups[3]])]);
    } else if (preset === "grid" && groups.length === 3) {
      root = makeSplit("row", [groups[0], makeSplit("column", [groups[1], groups[2]])]);
    } else if (preset === "mainStack" && groups.length > 2) {
      root = makeSplit("row", [groups[0], makeSplit("column", groups.slice(1))], [0.6, 0.4]);
    } else if (preset === "mainStack") {
      root = makeSplit("row", groups, [0.6, 0.4]);
    } else {
      root = makeSplit("row", groups);
    }
  }
  if (sides.length > 0) {
    const sideGroup = makeGroup([...sides, ...blanks], pickActive([...sides, ...blanks]));
    root = root ? makeSplit("row", [root, sideGroup], [0.7, 0.3]) : sideGroup;
  }
  if (!root) return layout;

  const next: WindowLayout = { version: 2, root, focusedGroupId: "", maximizedGroupId: null };
  const home = focused ? findPanel(next, focused.id)?.group.id : undefined;
  return finalize(next, root, home);
}

// ── Geometry ────────────────────────────────────────────────────────────────

/** The smallest size a node can be laid out in. */
export function minSize(node: LayoutNode): Size {
  if (node.type === "group") {
    let width = MIN_PANEL_SIZE.plan.width;
    let height = MIN_PANEL_SIZE.plan.height;
    for (const tab of node.tabs) {
      width = Math.max(width, MIN_PANEL_SIZE[tab.kind].width);
      height = Math.max(height, MIN_PANEL_SIZE[tab.kind].height);
    }
    return { width, height };
  }
  const gaps = PANE_GAP * (node.children.length - 1);
  let along = gaps;
  let across = 0;
  for (const child of node.children) {
    const size = minSize(child);
    along += node.dir === "row" ? size.width : size.height;
    across = Math.max(across, node.dir === "row" ? size.height : size.width);
  }
  return node.dir === "row" ? { width: along, height: across } : { width: across, height: along };
}

export function fits(layout: WindowLayout, bounds: Size): boolean {
  const size = minSize(layout.root);
  return size.width <= bounds.width && size.height <= bounds.height;
}

/**
 * Make a layout fit a smaller window: while it cannot, the last pane folds
 * into the one before it as tabs. Nothing is closed, and the focused chat
 * stays in front. Returns the same layout when it already fits.
 */
export function foldToFit(layout: WindowLayout, bounds: Size): WindowLayout {
  let next = layout;
  const focused = activePanel(focusedGroup(layout));
  for (let guard = 0; guard < 32 && !fits(next, bounds); guard += 1) {
    const groups = listGroups(next);
    if (groups.length < 2) break;
    const last = groups[groups.length - 1]!;
    const home = groups[groups.length - 2]!;
    for (const tab of last.tabs) next = dropPanel(next, tab, { kind: "group", groupId: home.id, zone: "center" });
  }
  if (next === layout) return layout;
  return focused && findPanel(next, focused.id) ? activatePanel(next, focused.id) : next;
}

/** Whether a drop would leave every pane at or above its minimum size. */
export function canDrop(layout: WindowLayout, panel: Panel, target: DropTarget, bounds: Size): boolean {
  const next = dropPanel(layout, panel, target);
  if (next === layout) return false;
  // Joining or reordering tabs never makes anything smaller than it is now.
  if (target.kind === "tab" || (target.kind === "group" && target.zone === "center")) return true;
  return fits(next, bounds);
}

/**
 * Share `total` pixels between children by fraction, giving each at least its
 * minimum. When there is not room for every minimum, all shrink in proportion.
 */
export function distribute(fractions: number[], mins: number[], total: number): number[] {
  const count = fractions.length;
  if (count === 0) return [];
  const available = Math.max(0, total);
  const minTotal = mins.reduce((sum, min) => sum + min, 0);
  if (minTotal >= available) {
    return minTotal === 0 ? mins.map(() => available / count) : mins.map(min => (min * available) / minTotal);
  }
  const sizes = normalizeSizes(fractions).map(fraction => fraction * available);
  let deficit = 0;
  const short = sizes.map((size, index) => {
    if (size >= mins[index]) return false;
    deficit += mins[index] - size;
    sizes[index] = mins[index];
    return true;
  });
  if (deficit > 0) {
    const slack = sizes.reduce((sum, size, index) => (short[index] ? sum : sum + size - mins[index]), 0);
    sizes.forEach((size, index) => {
      if (!short[index]) sizes[index] = size - (deficit * (size - mins[index])) / slack;
    });
  }
  return sizes;
}

/**
 * Move the divider after child `index` by `delta` pixels, taking from one
 * neighbour and giving to the other, stopping at either minimum.
 */
export function dragDivider(sizes: number[], mins: number[], index: number, delta: number): number[] {
  if (index < 0 || index >= sizes.length - 1) return sizes;
  const lower = -(sizes[index] - mins[index]);
  const upper = sizes[index + 1] - mins[index + 1];
  if (lower > upper) return sizes;
  const move = Math.max(lower, Math.min(upper, delta));
  const next = [...sizes];
  next[index] += move;
  next[index + 1] -= move;
  return next;
}

export interface SplitGeometry {
  splitId: string;
  dir: "row" | "column";
  rect: Rect;
  /** Size of each child along the split, in pixels. */
  sizes: number[];
  mins: number[];
}

export interface DividerGeometry {
  splitId: string;
  /** The divider sits after this child. */
  index: number;
  dir: "row" | "column";
  rect: Rect;
}

export interface LayoutGeometry {
  /** Where each group sits. Groups hidden behind a maximized one are absent. */
  groups: Map<string, Rect>;
  splits: Map<string, SplitGeometry>;
  dividers: DividerGeometry[];
}

/** Turn the tree into pixel rectangles inside `bounds`. */
export function computeGeometry(layout: WindowLayout, bounds: Rect): LayoutGeometry {
  const geometry: LayoutGeometry = { groups: new Map(), splits: new Map(), dividers: [] };
  if (layout.maximizedGroupId && findGroup(layout, layout.maximizedGroupId)) {
    geometry.groups.set(layout.maximizedGroupId, { ...bounds });
    return geometry;
  }
  const place = (node: LayoutNode, rect: Rect) => {
    if (node.type === "group") {
      geometry.groups.set(node.id, rect);
      return;
    }
    const row = node.dir === "row";
    const length = row ? rect.width : rect.height;
    const mins = node.children.map(child => (row ? minSize(child).width : minSize(child).height));
    const inner = length - PANE_GAP * (node.children.length - 1);
    const sizes = distribute(node.sizes, mins, inner);
    geometry.splits.set(node.id, { splitId: node.id, dir: node.dir, rect, sizes, mins });
    const start = row ? rect.x : rect.y;
    let cursor = 0;
    node.children.forEach((child, index) => {
      const from = Math.round(start + cursor);
      cursor += sizes[index];
      const last = index === node.children.length - 1;
      const to = last ? start + length : Math.round(start + cursor);
      place(
        child,
        row
          ? { x: from, y: rect.y, width: to - from, height: rect.height }
          : { x: rect.x, y: from, width: rect.width, height: to - from },
      );
      if (!last) {
        geometry.dividers.push({
          splitId: node.id,
          index,
          dir: node.dir,
          rect: row
            ? { x: to, y: rect.y, width: PANE_GAP, height: rect.height }
            : { x: rect.x, y: to, width: rect.width, height: PANE_GAP },
        });
        cursor += PANE_GAP;
      }
    });
  };
  place(layout.root, bounds);
  return geometry;
}

// ── Persistence ─────────────────────────────────────────────────────────────

export interface LayoutValidity {
  hasThread(threadId: string): boolean;
  hasProject(projectId: string): boolean;
}

function readPanel(raw: unknown, valid: LayoutValidity, seenThreads: Set<string>, version: number): Panel | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === "string" && value.id ? value.id : newId("panel");
  if (value.kind === "chat" && typeof value.threadId === "string") {
    if (!valid.hasThread(value.threadId) || seenThreads.has(value.threadId)) return null;
    seenThreads.add(value.threadId);
    return { id, kind: "chat", threadId: value.threadId };
  }
  if (value.kind === "newChat" && typeof value.projectId === "string") {
    return valid.hasProject(value.projectId) ? { id, kind: "newChat", projectId: value.projectId, ...(value.pinned === true ? { pinned: true as const } : {}) } : null;
  }
  if (value.kind === "newTab") return { id, kind: "newTab" };
  // Older layouts could pin a side panel to one chat; it follows the focused chat now.
  if (!(SIDE_PANEL_KINDS as readonly unknown[]).includes(value.kind)) return null;
  // What a version 1 layout called "plan" was the chat's task list.
  const kind = version === 1 && value.kind === "plan" ? "tasks" : value.kind as SidePanelKind;
  const remembered = kind === "plan" && typeof value.projectId === "string" && valid.hasProject(value.projectId) ? { projectId: value.projectId } : {};
  return { id, kind, ...remembered };
}

function readNode(
  raw: unknown,
  valid: LayoutValidity,
  seen: { threads: Set<string>; ids: Set<string> },
  depth: number,
  version: number,
): LayoutNode | null {
  if (!raw || typeof raw !== "object" || depth > 12) return null;
  const value = raw as Record<string, unknown>;
  const takeId = (prefix: string) => {
    const id = typeof value.id === "string" && value.id && !seen.ids.has(value.id) ? value.id : newId(prefix);
    seen.ids.add(id);
    return id;
  };
  if (value.type === "group" && Array.isArray(value.tabs)) {
    const tabs: Panel[] = [];
    for (const rawTab of value.tabs) {
      const tab = readPanel(rawTab, valid, seen.threads, version);
      if (!tab) continue;
      if (seen.ids.has(tab.id)) tab.id = newId("panel");
      seen.ids.add(tab.id);
      tabs.push(tab);
    }
    const activeTabId = typeof value.activeTabId === "string" ? value.activeTabId : null;
    return {
      type: "group",
      id: takeId("group"),
      tabs,
      activeTabId: tabs.some(tab => tab.id === activeTabId) ? activeTabId : (tabs[0]?.id ?? null),
    };
  }
  if (value.type === "split" && Array.isArray(value.children) && (value.dir === "row" || value.dir === "column")) {
    const rawSizes = Array.isArray(value.sizes) ? value.sizes : [];
    const children: LayoutNode[] = [];
    const sizes: number[] = [];
    value.children.forEach((rawChild, index) => {
      const child = readNode(rawChild, valid, seen, depth + 1, version);
      if (!child) return;
      children.push(child);
      const size = rawSizes[index];
      sizes.push(typeof size === "number" && Number.isFinite(size) && size > 0 ? size : 1);
    });
    if (children.length === 0) return null;
    return { type: "split", id: takeId("split"), dir: value.dir, children, sizes: normalizeSizes(sizes) };
  }
  return null;
}

/**
 * Rebuild a saved layout, dropping panels whose chat or project is gone. Anything
 * unreadable yields a fresh single-pane layout.
 */
export function sanitizeLayout(raw: unknown, valid: LayoutValidity): WindowLayout {
  if (!raw || typeof raw !== "object") return createLayout();
  const value = raw as Record<string, unknown>;
  if (value.version !== 1 && value.version !== 2) return createLayout();
  const root = readNode(value.root, valid, { threads: new Set(), ids: new Set() }, 0, value.version);
  if (!root) return createLayout();
  const layout: WindowLayout = {
    version: 2,
    root,
    focusedGroupId: typeof value.focusedGroupId === "string" ? value.focusedGroupId : "",
    maximizedGroupId: typeof value.maximizedGroupId === "string" ? value.maximizedGroupId : null,
  };
  return finalize(layout, root);
}
