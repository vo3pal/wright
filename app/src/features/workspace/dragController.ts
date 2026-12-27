/**
 * Dragging panes.
 *
 * Built on pointer events, not HTML5 drag and drop: the desktop shell's file
 * drop handler swallows in-page drags on Windows, and a pointer drag is what
 * lets the card track the cursor exactly and carry its speed into the landing.
 *
 * A drag has four moments. Lift: after a few pixels of movement the item
 * becomes a floating card. Track: the card follows the cursor one-to-one.
 * Preview: a placeholder glides to where the pane would land. Drop or cancel:
 * the card springs into place, or back to where it came from.
 */
import { Spring, SPRINGS } from "@/lib/spring";
import { hostClient } from "@/bridge/client";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { useLayoutStore } from "./layoutStore";
import {
  type DropTarget,
  type Panel,
  type Rect,
  type Side,
  type WindowLayout,
  canDrop,
  chatPanel,
  computeGeometry,
  dropPanel,
  findChatPanel,
  findPanel,
  isSidePanel,
  listGroups,
  SIDE_PANEL_TITLES,
} from "./layoutModel";

const THRESHOLD = 6;
const EDGE_BAND = 22;
const TOP_EDGE_BAND = 8;
const SIDE_SHARE = 0.28;
const HEADER_HEIGHT = 40;
const HYSTERESIS = 12;
const CARD = { width: 232, height: 40 };

/** Sent on `window` when a chat dropped on a project could not be moved: `{ projectId, message }`. */
export const CHAT_MOVE_FAILED = "wright:chat-move-failed";

/** Called when a pane is released outside the window; set by the window manager. */
let tearOff: ((panel: Panel, screen: { x: number; y: number }, size: { width: number; height: number }) => boolean) | null = null;
export function setTearOffHandler(handler: typeof tearOff): void {
  tearOff = handler;
}

interface Candidate {
  target: DropTarget;
  /** Where the pane would sit, in workspace coordinates. */
  rect: Rect;
}

function titleOf(panel: Panel): string {
  if (isSidePanel(panel)) return SIDE_PANEL_TITLES[panel.kind];
  if (panel.kind === "newChat") return "New chat";
  if (panel.kind === "newTab") return "New tab";
  return useThreadsStore.getState().threads.find((thread) => thread.id === panel.threadId)?.title.trim() || "New chat";
}

function sameTarget(a: DropTarget | null, b: DropTarget | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** The drop the pointer is over, if it is allowed. `point` is in workspace coordinates. */
export function hitTest(
  layout: WindowLayout,
  panel: Panel,
  point: { x: number; y: number },
  bounds: { width: number; height: number },
  tabIndexAt: (groupId: string, x: number) => number | null,
): Candidate | null {
  if (point.x < 0 || point.y < 0 || point.x > bounds.width || point.y > bounds.height) return null;
  const area = { x: 0, y: 0, width: bounds.width, height: bounds.height };
  const geometry = computeGeometry(layout, area);
  const groups = listGroups(layout);
  const preview = (target: DropTarget): Candidate | null => {
    if (!canDrop(layout, panel, target, bounds)) return null;
    const next = dropPanel(layout, panel, target);
    const home = findPanel(next, panel.id);
    const rect = home ? computeGeometry(next, area).groups.get(home.group.id) : undefined;
    return rect ? { target, rect } : null;
  };

  // The outer band of the workspace docks across its full height or width.
  if (groups.length > 1) {
    const distances: Array<[Side, number]> = [
      ["left", point.x], ["right", bounds.width - point.x], ["top", point.y], ["bottom", bounds.height - point.y],
    ];
    const [side, distance] = distances.reduce((best, entry) => (entry[1] < best[1] ? entry : best));
    // Pane headers sit along the top, so the top band stays thin enough to leave them their tabs.
    if (distance <= (side === "top" ? TOP_EDGE_BAND : EDGE_BAND)) {
      const candidate = preview({ kind: "edge", side });
      if (candidate) return candidate;
    }
  }

  for (const group of groups) {
    const rect = geometry.groups.get(group.id);
    if (!rect || point.x < rect.x || point.x > rect.x + rect.width || point.y < rect.y || point.y > rect.y + rect.height) continue;
    // Over the header: join the group, at a position when it shows tabs.
    if (point.y - rect.y <= HEADER_HEIGHT) {
      const index = tabIndexAt(group.id, point.x);
      const target: DropTarget = index === null
        ? { kind: "group", groupId: group.id, zone: "center" }
        : { kind: "tab", groupId: group.id, index };
      return canDrop(layout, panel, target, bounds) ? { target, rect: { ...rect, height: HEADER_HEIGHT } } : null;
    }
    const fromLeft = (point.x - rect.x) / rect.width;
    const fromTop = (point.y - rect.y) / rect.height;
    const sides: Array<[Side, number]> = [["left", fromLeft], ["right", 1 - fromLeft], ["top", fromTop], ["bottom", 1 - fromTop]];
    const [side, share] = sides.reduce((best, entry) => (entry[1] < best[1] ? entry : best));
    if (share <= SIDE_SHARE) {
      const candidate = preview({ kind: "group", groupId: group.id, zone: side });
      if (candidate) return candidate;
    }
    const center: DropTarget = { kind: "group", groupId: group.id, zone: "center" };
    return canDrop(layout, panel, center, bounds) ? { target: center, rect } : null;
  }
  return null;
}

function tabIndexAt(groupId: string, clientX: number): number | null {
  const tabs = [...document.querySelectorAll<HTMLElement>(`[data-pane="${groupId}"] .pane-tab`)];
  if (tabs.length === 0) return null;
  for (let index = 0; index < tabs.length; index += 1) {
    const box = tabs[index]!.getBoundingClientRect();
    if (clientX < box.left + box.width / 2) return index;
  }
  return tabs.length;
}

/**
 * Where a pane released at `point` (client coordinates) would land in this
 * window, for a pane dropped here from another window. Null when the pointer
 * is over no drop zone, or the workspace is not showing.
 */
export function dropTargetAt(panel: Panel, point: { x: number; y: number }): DropTarget | null {
  const workspace = workspaceElement();
  if (!workspace || useUiStore.getState().surface.kind !== "chat") return null;
  const box = workspace.getBoundingClientRect();
  return hitTest(useLayoutStore.getState().layout, panel, { x: point.x - box.left, y: point.y - box.top },
    { width: box.width, height: box.height }, (groupId) => tabIndexAt(groupId, point.x))?.target ?? null;
}

interface Drag {
  pointerId: number;
  panel: Panel;
  source: HTMLElement;
  origin: DOMRect;
  startX: number;
  startY: number;
  grabX: number;
  grabY: number;
  active: boolean;
  ghost: HTMLElement | null;
  ghostSpring: Spring<"scale" | "opacity"> | null;
  placeholder: HTMLElement | null;
  placeholderSpring: Spring<"x" | "y" | "w" | "h" | "o"> | null;
  candidate: Candidate | null;
  switchedAt: { x: number; y: number };
  samples: Array<{ t: number; x: number; y: number }>;
  x: number;
  y: number;
  outside: boolean;
  /** Set when the drag began on a sidebar chat row: it can also be dropped on a project to move it there. */
  threadId: string | null;
  /** The sidebar project header under the pointer that would take the chat. */
  dropProject: { projectId: string; element: HTMLElement } | null;
}

let drag: Drag | null = null;

function workspaceElement(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-workspace]");
}

function writeGhost(current: Drag, scale: number, opacity: number): void {
  if (!current.ghost) return;
  current.ghost.style.transform = `translate3d(${current.x - current.grabX}px, ${current.y - current.grabY}px, 0) scale(${scale})`;
  current.ghost.style.opacity = String(opacity);
}

function lift(current: Drag): void {
  current.active = true;
  // Capture only now: capturing on press would send ordinary clicks to the body.
  // It keeps the drag alive over iframes and beyond the window's edge.
  try { document.body.setPointerCapture(current.pointerId); } catch { /* not capturable */ }
  document.body.classList.add("is-dragging-pane");
  current.source.classList.add("is-drag-source");
  document.querySelector(`[data-pane-panel="${current.panel.id}"]`)?.classList.add("is-drag-origin");

  const ghost = document.createElement("div");
  ghost.className = "drag-ghost";
  ghost.setAttribute("aria-hidden", "true");
  const label = document.createElement("span");
  label.textContent = titleOf(current.panel);
  const hint = document.createElement("small");
  ghost.append(label, hint);
  document.body.append(ghost);
  current.ghost = ghost;
  // The card appears under the cursor where it was grabbed, then lifts.
  current.grabX = Math.min(CARD.width - 24, Math.max(24, current.startX - current.origin.left));
  current.grabY = CARD.height / 2;
  const spring = new Spring({ scale: 0.94, opacity: 0 }, (value) => writeGhost(current, value.scale, value.opacity), { precision: 0.001 });
  current.ghostSpring = spring;
  spring.to({ scale: 1.03, opacity: 1 }, SPRINGS.lift);

  const workspace = workspaceElement();
  if (workspace) {
    const placeholder = document.createElement("div");
    placeholder.className = "drop-placeholder";
    placeholder.setAttribute("aria-hidden", "true");
    workspace.append(placeholder);
    current.placeholder = placeholder;
    current.placeholderSpring = new Spring({ x: 0, y: 0, w: 0, h: 0, o: 0 }, (value) => {
      placeholder.style.left = `${value.x}px`;
      placeholder.style.top = `${value.y}px`;
      placeholder.style.width = `${Math.max(0, value.w)}px`;
      placeholder.style.height = `${Math.max(0, value.h)}px`;
      placeholder.style.opacity = String(Math.max(0, Math.min(1, value.o)));
    }, { precision: 0.05 });
  }
}

function updateCandidate(current: Drag): void {
  const workspace = workspaceElement();
  const store = useLayoutStore.getState();
  let next: Candidate | null = null;
  if (workspace && useUiStore.getState().surface.kind === "chat") {
    const box = workspace.getBoundingClientRect();
    next = hitTest(store.layout, current.panel, { x: current.x - box.left, y: current.y - box.top },
      { width: box.width, height: box.height }, (groupId) => tabIndexAt(groupId, current.x));
  }
  // Hold the current target until the pointer has clearly moved on, so the
  // placeholder never flickers on a boundary.
  if (next && current.candidate && !sameTarget(next.target, current.candidate.target) &&
      Math.hypot(current.x - current.switchedAt.x, current.y - current.switchedAt.y) < HYSTERESIS) return;
  if (sameTarget(next?.target ?? null, current.candidate?.target ?? null)) return;
  const previous = current.candidate;
  current.candidate = next;
  current.switchedAt = { x: current.x, y: current.y };
  const spring = current.placeholderSpring;
  if (!spring) return;
  if (!next) { spring.to({ o: 0 }, SPRINGS.settle); return; }
  const { rect } = next;
  // The first placeholder grows from the pointer; later ones glide between zones.
  if (!previous) {
    const box = workspace!.getBoundingClientRect();
    spring.jump({ x: current.x - box.left, y: current.y - box.top, w: 0, h: 0, o: 0 });
  }
  spring.to({ x: rect.x + 4, y: rect.y + 4, w: rect.width - 8, h: rect.height - 8, o: 1 }, SPRINGS.settle);
}

function velocity(current: Drag): { x: number; y: number } {
  const now = performance.now();
  const recent = current.samples.filter((sample) => now - sample.t <= 90);
  if (recent.length < 2) return { x: 0, y: 0 };
  const first = recent[0]!;
  const last = recent[recent.length - 1]!;
  const seconds = Math.max(0.001, (last.t - first.t) / 1000);
  return { x: (last.x - first.x) / seconds, y: (last.y - first.y) / seconds };
}

/**
 * The sidebar project header under the pointer, when the dragged chat could
 * move there. Measured by geometry: the sidebar takes no pointer events mid-drag.
 */
function projectDropAt(current: Drag): Drag["dropProject"] {
  if (!current.threadId) return null;
  const thread = useThreadsStore.getState().threads.find((candidate) => candidate.id === current.threadId);
  if (!thread || thread.archived) return null;
  for (const element of document.querySelectorAll<HTMLElement>("[data-drop-project]")) {
    const box = element.getBoundingClientRect();
    if (!box.width || current.x < box.left || current.x > box.right || current.y < box.top || current.y > box.bottom) continue;
    const projectId = element.dataset.dropProject;
    return projectId && projectId !== thread.projectId ? { projectId, element } : null;
  }
  return null;
}

function updateDropProject(current: Drag): void {
  const next = projectDropAt(current);
  if (next?.element === current.dropProject?.element) return;
  current.dropProject?.element.classList.remove("is-drop-target");
  current.dropProject = next;
  next?.element.classList.add("is-drop-target");
  const hint = current.ghost?.querySelector("small");
  if (hint && !current.outside) {
    const name = next?.element.querySelector(".sb-group-name")?.textContent?.trim();
    hint.textContent = next ? `Move to ${name || "this place"}` : "";
  }
}

/** Move the dragged chat to the project it was dropped on. */
function moveChat(threadId: string, projectId: string): void {
  const failed = (message: string) => window.dispatchEvent(new CustomEvent(CHAT_MOVE_FAILED, { detail: { projectId, message } }));
  void hostClient.request({ type: "move_thread", threadId, projectId })
    .then((ack) => { if (!ack.ok) failed(ack.error ?? "Wright could not move this chat."); })
    .catch((reason) => failed(reason instanceof Error ? reason.message : "Wright could not move this chat."));
}

function cleanup(current: Drag): void {
  current.dropProject?.element.classList.remove("is-drop-target");
  document.body.classList.remove("is-dragging-pane");
  current.source.classList.remove("is-drag-source");
  document.querySelectorAll(".is-drag-origin").forEach((element) => element.classList.remove("is-drag-origin"));
  const placeholder = current.placeholder;
  if (placeholder && current.placeholderSpring) {
    current.placeholderSpring.to({ o: 0 }, SPRINGS.lift, { onRest: () => placeholder.remove() });
  }
}

/** Fly the card to a rectangle (viewport coordinates) and let it go. */
function land(current: Drag, to: { left: number; top: number; width: number; height: number } | null, speed: { x: number; y: number }): void {
  const ghost = current.ghost;
  if (!ghost) return;
  // From here the flight owns the card; the lift spring must not write to it.
  current.ghost = null;
  const from = { x: current.x - current.grabX, y: current.y - current.grabY };
  const target = to ?? { left: current.origin.left, top: current.origin.top, width: Math.min(current.origin.width, CARD.width), height: CARD.height };
  const flight = new Spring({ x: from.x, y: from.y, w: CARD.width, h: CARD.height, o: 1 }, (value) => {
    ghost.style.transform = `translate3d(${value.x}px, ${value.y}px, 0)`;
    ghost.style.width = `${Math.max(0, value.w)}px`;
    ghost.style.height = `${Math.max(0, value.h)}px`;
    ghost.style.opacity = String(Math.max(0, Math.min(1, value.o)));
  }, { precision: 0.1 });
  ghost.classList.add("is-landing");
  flight.to({ x: target.left, y: target.top, w: target.width, h: target.height, o: 0 }, to ? SPRINGS.release : SPRINGS.settle, {
    velocity: { x: speed.x, y: speed.y },
    onRest: () => ghost.remove(),
  });
}

function finish(current: Drag, commit: boolean): void {
  drag = null;
  window.removeEventListener("pointermove", onMove, true);
  window.removeEventListener("pointerup", onUp, true);
  window.removeEventListener("pointercancel", onCancel, true);
  window.removeEventListener("keydown", onKey, true);
  try { document.body.releasePointerCapture(current.pointerId); } catch { /* already released */ }
  if (!current.active) return;
  // The press that started the drag must not also count as a click.
  const swallow = (event: MouseEvent) => { event.stopPropagation(); event.preventDefault(); };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, true), 0);

  cleanup(current);
  const speed = velocity(current);
  if (commit && current.outside && tearOff) {
    const pane = document.querySelector(`[data-pane-panel="${current.panel.id}"]`)?.getBoundingClientRect();
    const size = { width: Math.round(pane?.width ?? 720), height: Math.round(pane?.height ?? 640) };
    if (tearOff(current.panel, { x: window.screenX + current.x, y: window.screenY + current.y }, size)) {
      current.ghost?.remove();
      current.ghost = null;
      return;
    }
  }
  if (commit && current.dropProject && current.threadId) {
    const box = current.dropProject.element.getBoundingClientRect();
    moveChat(current.threadId, current.dropProject.projectId);
    land(current, { left: box.left, top: box.top, width: box.width, height: box.height }, speed);
    return;
  }
  const candidate = commit ? current.candidate : null;
  if (!candidate) { land(current, null, speed); return; }
  useUiStore.getState().setSurface({ kind: "chat" });
  useLayoutStore.getState().drop(current.panel, candidate.target);
  // Aim at where the pane actually ended up once the layout has rendered.
  requestAnimationFrame(() => {
    const landed = document.querySelector(`[data-pane-panel="${current.panel.id}"]`)?.getBoundingClientRect();
    land(current, landed ? { left: landed.left, top: landed.top, width: landed.width, height: landed.height } : null, speed);
  });
}

function onMove(event: PointerEvent): void {
  const current = drag;
  if (!current || event.pointerId !== current.pointerId) return;
  current.x = event.clientX;
  current.y = event.clientY;
  if (!current.active) {
    if (Math.hypot(current.x - current.startX, current.y - current.startY) < THRESHOLD) return;
    lift(current);
  }
  event.preventDefault();
  current.samples.push({ t: performance.now(), x: current.x, y: current.y });
  if (current.samples.length > 8) current.samples.shift();
  const values = current.ghostSpring?.get() ?? { scale: 1.03, opacity: 1 };
  writeGhost(current, values.scale, values.opacity);
  // Past the window's edge the pane can become its own window.
  const outside = !!tearOff && (current.x < -24 || current.y < -24 || current.x > window.innerWidth + 24 || current.y > window.innerHeight + 24);
  if (outside !== current.outside) {
    current.outside = outside;
    current.ghost?.classList.toggle("is-tear-off", outside);
    const hint = current.ghost?.querySelector("small");
    if (hint) hint.textContent = outside ? "Release to open in a new window" : "";
  }
  updateDropProject(current);
  updateCandidate(current);
}

function onUp(event: PointerEvent): void {
  if (drag && event.pointerId === drag.pointerId) finish(drag, true);
}
function onCancel(event: PointerEvent): void {
  if (drag && event.pointerId === drag.pointerId) finish(drag, false);
}
function onKey(event: KeyboardEvent): void {
  if (drag?.active && event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    finish(drag, false);
  }
}

function onDown(event: PointerEvent): void {
  if (drag || event.button !== 0 || event.ctrlKey || event.metaKey) return;
  const origin = event.target instanceof Element ? event.target : null;
  if (!origin || origin.closest(".pane-tab-close, input, textarea, [contenteditable='true'], .pane-tools")) return;
  const panelSource = origin.closest<HTMLElement>("[data-drag-panel]");
  const threadSource = panelSource ? null : origin.closest<HTMLElement>("[data-drag-thread]");
  const layout = useLayoutStore.getState().layout;
  let panel: Panel | null = null;
  if (panelSource?.dataset.dragPanel) panel = findPanel(layout, panelSource.dataset.dragPanel)?.panel ?? null;
  else if (threadSource?.dataset.dragThread) {
    const threadId = threadSource.dataset.dragThread;
    panel = findChatPanel(layout, threadId)?.panel ?? chatPanel(threadId);
  }
  const source = panelSource ?? threadSource;
  if (!panel || !source) return;
  drag = {
    pointerId: event.pointerId, panel, source, origin: source.getBoundingClientRect(),
    startX: event.clientX, startY: event.clientY, grabX: 0, grabY: 0, active: false,
    ghost: null, ghostSpring: null, placeholder: null, placeholderSpring: null, candidate: null,
    switchedAt: { x: event.clientX, y: event.clientY }, samples: [], x: event.clientX, y: event.clientY, outside: false,
    threadId: panelSource ? null : threadSource?.dataset.dragThread ?? null, dropProject: null,
  };
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("pointerup", onUp, true);
  window.addEventListener("pointercancel", onCancel, true);
  window.addEventListener("keydown", onKey, true);
}

/** Start listening for pane drags. Returns the function that stops. */
export function installPaneDrag(): () => void {
  document.addEventListener("pointerdown", onDown, true);
  return () => {
    document.removeEventListener("pointerdown", onDown, true);
    if (drag) finish(drag, false);
  };
}
