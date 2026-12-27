/**
 * Pop-out windows.
 *
 * A live webview cannot be moved between windows, so a pop-out is a new window
 * that loads the same chat. That is cheap here: the host is the source of
 * truth, and every window hears every host event. What a window keeps to
 * itself is its layout, saved under its own label so the same chats come back
 * in the same places next launch.
 *
 * Moving a pane between windows is a request the other window answers: the
 * sender closes its pane only once the receiver says it has it, so a pane is
 * never lost on the way. Only the main window may open windows (the `pane`
 * capability has no right to), so a pop-out asks the main window to.
 */
import { emit, listen } from "@tauri-apps/api/event";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { type PhysicalPosition, cursorPosition, getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "@/lib/tauri";
import { useUiStore } from "@/state/uiStore";
import { dropTargetAt, setTearOffHandler } from "./dragController";
import { WINDOW_LABEL, focusPaneComposer, layoutStorageKey, setExternalOwnerLookup, useLayoutStore } from "./layoutStore";
import { type Panel, createLayout, dropPanel, findPanel, focusedGroup, listPanels } from "./layoutModel";

const REGISTRY_KEY = "wright.windows.v1";
/** Set while the whole app is closing, so pop-outs are kept for next launch. */
const QUITTING_KEY = "wright.quitting";
/** When each window last had focus, to tell which of two overlapping windows is on top. */
const FOCUS_KEY = "wright.windows.focus.v1";
const TRANSFER_EVENT = "wright://transfer-panel";
const TRANSFERRED_EVENT = "wright://panel-transferred";
/** How long a sender waits to hear that its pane arrived before keeping it. */
const TRANSFER_TIMEOUT_MS = 3000;

interface Placement { x: number; y: number; width: number; height: number }
type Registry = Record<string, Placement>;

/**
 * A pane on its way to another window. `adopt` docks it in window `to`, at
 * `point` (physical screen pixels) when it was dropped there; `open` asks the
 * main window to open it in a new window at `place`.
 */
type TransferRequest = { to: string; panel: Panel } & (
  | { action: "adopt"; point?: { x: number; y: number } }
  | { action: "open"; place: Placement }
);
type Transfer = TransferRequest & { id: string };

export const IS_MAIN_WINDOW = WINDOW_LABEL === "main";

function readRegistry(): Registry {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(REGISTRY_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Registry : {};
  } catch {
    return {};
  }
}

function writeRegistry(change: (registry: Registry) => void): boolean {
  const registry = readRegistry();
  change(registry);
  try {
    localStorage.setItem(REGISTRY_KEY, JSON.stringify(registry));
    return true;
  } catch { return false; }
}

function readFocusTimes(): Record<string, number> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(FOCUS_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, number> : {};
  } catch {
    return {};
  }
}

function noteFocus(): void {
  const times = readFocusTimes();
  times[WINDOW_LABEL] = Date.now();
  // Closed pop-outs drop out of the record.
  const registry = readRegistry();
  for (const label of Object.keys(times)) if (label !== "main" && label !== WINDOW_LABEL && !(label in registry)) delete times[label];
  try { localStorage.setItem(FOCUS_KEY, JSON.stringify(times)); } catch { /* best effort */ }
}

function forget(label: string): void {
  writeRegistry((registry) => { delete registry[label]; });
  try { localStorage.removeItem(layoutStorageKey(label)); } catch { /* best effort */ }
}

function create(label: string, place: Placement, onCreated?: () => void): void {
  const theme = (() => {
    try { return localStorage.getItem("wright.theme") === "latte" ? "latte" : "mocha"; } catch { return "mocha"; }
  })();
  const window = new WebviewWindow(label, {
    url: `index.html?window=${encodeURIComponent(label)}`,
    title: "Wright",
    x: Math.round(place.x),
    y: Math.round(place.y),
    width: Math.round(place.width),
    height: Math.round(place.height),
    minWidth: 420,
    minHeight: 360,
    decorations: false,
    resizable: true,
    backgroundColor: theme === "latte" ? "#eceef0" : "#141416",
  });
  if (onCreated) void window.once("tauri://created", onCreated);
  void window.once("tauri://error", (event) => {
    console.error("[wright] could not open a window", event.payload);
    forget(label);
  });
}

/** The constructor only starts the request. Keep the source pane until Tauri confirms creation. */
function openWindowWith(panel: Panel, place: Placement, onCreated: () => void): boolean {
  const label = `pane-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  try {
    // The new window reads its layout from storage as it starts.
    localStorage.setItem(layoutStorageKey(label), JSON.stringify(createLayout(panel)));
  } catch {
    return false;
  }
  if (!writeRegistry((registry) => { registry[label] = place; })) {
    forget(label);
    return false;
  }
  create(label, place, onCreated);
  return true;
}

function closeTransferred(panel: Panel): void {
  const store = useLayoutStore.getState();
  // Selecting a different chat can reuse this tab's id while a transfer is pending.
  if (findPanel(store.layout, panel.id)?.panel === panel) store.close(panel.id);
}

/** Send a pane to another window; this window closes it once that window has it. */
function transfer(request: TransferRequest): void {
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  let done = false;
  let stop: (() => void) | undefined;
  const end = () => { done = true; window.clearTimeout(timer); stop?.(); };
  const timer = window.setTimeout(end, TRANSFER_TIMEOUT_MS);
  void listen<{ id: string }>(TRANSFERRED_EVENT, (event) => {
    if (done || event.payload.id !== id) return;
    end();
    closeTransferred(request.panel);
  }).then((unlisten) => {
    if (done) { unlisten(); return; }
    stop = unlisten;
    return emit<Transfer>(TRANSFER_EVENT, { ...request, id });
  }).catch(end);
}

/** Whether pop-out windows exist here (the desktop app, not a browser preview). */
export function canPopOut(): boolean {
  return isTauriRuntime();
}

/**
 * Move a panel into its own window. `screen` is where the pointer let go, in
 * screen coordinates; without it the window opens offset from this one.
 */
export function openPaneWindow(panel: Panel, screen?: { x: number; y: number }, size?: { width: number; height: number }): boolean {
  if (!canPopOut()) return false;
  const width = Math.max(480, Math.min(size?.width ?? 760, 1400));
  const height = Math.max(420, Math.min(size?.height ?? 720, 1100));
  const place: Placement = screen
    ? { x: screen.x - Math.min(160, width / 3), y: screen.y - 20, width, height }
    : { x: window.screenX + 60, y: window.screenY + 60, width, height };
  if (!IS_MAIN_WINDOW) {
    transfer({ to: "main", panel, action: "open", place });
    return true;
  }
  return openWindowWith(panel, place, () => closeTransferred(panel));
}

/** The other window showing a chat, if any, from the layouts windows have saved. */
function windowShowing(threadId: string): string | null {
  for (const label of ["main", ...Object.keys(readRegistry())]) {
    if (label === WINDOW_LABEL) continue;
    try {
      const saved = localStorage.getItem(layoutStorageKey(label));
      if (saved && saved.includes(`"threadId":${JSON.stringify(threadId)}`) && saved.includes('"kind":"chat"')) {
        const layout = JSON.parse(saved) as Parameters<typeof listPanels>[0];
        if (listPanels(layout).some((panel) => panel.kind === "chat" && panel.threadId === threadId)) return label;
      }
    } catch { /* unreadable layouts own nothing */ }
  }
  return null;
}

/**
 * The other Wright window under a point of the screen (physical pixels).
 * Windows cannot be asked their stacking order, so where windows overlap the
 * one focused most recently wins: Windows raises a window when it is focused.
 */
async function windowAt(point: PhysicalPosition): Promise<string | null> {
  const others = (await getAllWindows()).filter((other) => other.label !== WINDOW_LABEL && (other.label === "main" || other.label.startsWith("pane-")));
  const hits = await Promise.all(others.map(async (other) => {
    const [visible, minimized, position, size] = await Promise.all([other.isVisible(), other.isMinimized(), other.outerPosition(), other.outerSize()]);
    const inside = point.x >= position.x && point.x < position.x + size.width && point.y >= position.y && point.y < position.y + size.height;
    return visible && !minimized && inside ? other.label : null;
  }));
  const focusedAt = readFocusTimes();
  const labels = hits.filter((label): label is string => !!label);
  return labels.sort((a, b) => (focusedAt[b] ?? 0) - (focusedAt[a] ?? 0))[0] ?? null;
}

/** A pane released outside this window: over another Wright window it docks there, elsewhere it opens a window of its own. */
async function tearOff(panel: Panel, screen: { x: number; y: number }, size: { width: number; height: number }): Promise<void> {
  const point = await cursorPosition().catch(() => null);
  const target = point ? await windowAt(point).catch(() => null) : null;
  if (target && point) transfer({ to: target, panel, action: "adopt", point: { x: point.x, y: point.y } });
  else openPaneWindow(panel, screen, size);
}

/** Send a panel from a pop-out back to the main window. */
export function moveToMainWindow(panel: Panel): void {
  if (!canPopOut() || IS_MAIN_WINDOW) return;
  transfer({ to: "main", panel, action: "adopt" });
}

/** Wire this window into the set. Returns the function that undoes it. */
export function installWindows(): () => void {
  if (!canPopOut()) return () => {};
  const current = getCurrentWindow();
  const stops: Array<() => void> = [];
  let disposed = false;
  const later = (promise: Promise<() => void>) => {
    void promise.then((stop) => {
      if (disposed) stop();
      else stops.push(stop);
    }).catch(() => {});
  };

  setTearOffHandler((panel, screen, size) => { void tearOff(panel, screen, size); return true; });
  // A chat that is open in another window is brought forward there, not duplicated here.
  setExternalOwnerLookup((threadId) => {
    const label = windowShowing(threadId);
    if (!label) return false;
    void WebviewWindow.getByLabel(label).then((other) => other?.setFocus()).catch(() => {});
    return true;
  });

  if (document.hasFocus()) noteFocus();
  later(current.onFocusChanged(({ payload: focused }) => { if (focused) noteFocus(); }));

  // Panes sent here from other windows.
  later(listen<Transfer>(TRANSFER_EVENT, (event) => {
    const request = event.payload;
    if (disposed || request.to !== WINDOW_LABEL) return;
    const answer = () => { void emit(TRANSFERRED_EVENT, { id: request.id }); };
    if (request.action === "open") {
      if (IS_MAIN_WINDOW) openWindowWith(request.panel, request.place, answer);
      return;
    }
    void (async () => {
      const { panel, point } = request;
      let target = null;
      if (point) {
        // The drop point in this page's coordinates; devicePixelRatio carries both the display scale and the page zoom.
        const inner = await current.innerPosition().catch(() => null);
        if (inner) target = dropTargetAt(panel, { x: (point.x - inner.x) / window.devicePixelRatio, y: (point.y - inner.y) / window.devicePixelRatio });
      }
      if (disposed || !useLayoutStore.getState().restored) return;
      useUiStore.getState().setSurface({ kind: "chat" });
      useLayoutStore.getState().apply((layout) => dropPanel(layout, panel, target ?? { kind: "group", groupId: focusedGroup(layout).id, zone: "center" }));
      answer();
      focusPaneComposer();
      void current.setFocus();
    })();
  }));

  if (IS_MAIN_WINDOW) {
    try { localStorage.removeItem(QUITTING_KEY); } catch { /* best effort */ }
    // Reopen the pop-outs that were open when the app last closed.
    for (const [label, place] of Object.entries(readRegistry())) {
      const saved = localStorage.getItem(layoutStorageKey(label));
      if (!saved) { forget(label); continue; }
      void WebviewWindow.getByLabel(label).then((existing) => { if (!disposed && !existing) create(label, place); }).catch(() => {});
    }
    later(current.onCloseRequested(() => {
      try { localStorage.setItem(QUITTING_KEY, "1"); } catch { /* best effort */ }
    }));
  } else {
    // Remember where this window is, for next launch.
    let timer: number | undefined;
    const remember = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void Promise.all([current.outerPosition(), current.innerSize(), current.scaleFactor()]).then(([position, size, scale]) => {
          writeRegistry((registry) => {
            if (!(WINDOW_LABEL in registry)) return;
            registry[WINDOW_LABEL] = { x: position.x / scale, y: position.y / scale, width: size.width / scale, height: size.height / scale };
          });
        }).catch(() => {});
      }, 400);
    };
    later(current.onMoved(remember));
    later(current.onResized(remember));
    stops.push(() => window.clearTimeout(timer));
    // Closing a pop-out forgets it; the app quitting keeps it for next time.
    later(current.onCloseRequested(() => {
      if (!localStorage.getItem(QUITTING_KEY)) forget(WINDOW_LABEL);
    }));
    // A pop-out with nothing left in it has no reason to stay open.
    stops.push(useLayoutStore.subscribe((state, previous) => {
      if (state.restored && previous.restored && listPanels(state.layout).length === 0 && listPanels(previous.layout).length > 0) {
        forget(WINDOW_LABEL);
        void current.close();
      }
    }));
  }

  return () => {
    disposed = true;
    setTearOffHandler(null);
    setExternalOwnerLookup(null);
    for (const stop of stops) stop();
  };
}
