/**
 * Window chrome: top-left navigation/menu cluster and top-right window
 * controls, sitting in the flat 40px top strip above the curved pane card.
 *
 * - Window controls carry no hover tooltips and sit outside any curved card.
 * - Both clusters publish their widths as --chrome-start / --chrome-end on the
 *   app shell so top-row pane headers and Settings keep clear automatically.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Copy,
  Minus,
  PanelLeft,
  Square,
  X,
} from "lucide-react";
import appIconUrl from "../../../src-tauri/icons/64x64.png";
import { IconButton } from "@/ui/IconButton";
import { isTauriRuntime } from "@/lib/tauri";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { IS_MAIN_WINDOW } from "@/features/workspace/windows";
import { AppMenu } from "./AppMenu";
import { UpdatePill } from "./UpdatePill";

export function WindowControls() {
  const isTauri = isTauriRuntime();
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!isTauri) return;

    const win = getCurrentWindow();
    void win.isMaximized().then(setMaximized);
    const unlisten = win.onResized(() => {
      void win.isMaximized().then(setMaximized);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTauri]);

  if (!isTauri) return null;

  return (
    <div className="window-controls">
      <button
        type="button"
        aria-label="Minimize"
        data-tooltip=""
        data-native-tooltip
        className="window-control"
        onClick={() => void getCurrentWindow().minimize()}
      >
        <Minus size={14} strokeWidth={1.5} />
      </button>
      <button
        type="button"
        aria-label={maximized ? "Restore" : "Maximize"}
        data-tooltip=""
        data-native-tooltip
        className="window-control"
        onClick={() => void getCurrentWindow().toggleMaximize()}
      >
        {maximized ? <Copy size={12} strokeWidth={1.5} /> : <Square size={11} strokeWidth={1.5} />}
      </button>
      <button
        type="button"
        aria-label="Close"
        data-tooltip=""
        data-native-tooltip
        className="window-control is-close"
        onClick={() => void getCurrentWindow().close()}
      >
        <X size={15} strokeWidth={1.5} />
      </button>
    </div>
  );
}

export function navigateHistory(direction: "back" | "forward") {
  const ui = useUiStore.getState();
  if (ui.surface.kind === "settings") {
    if (direction === "back") ui.closeSettings();
    return;
  }
  const location = direction === "back" ? ui.goBack() : ui.goForward();
  if (!location) return;
  const threads = useThreadsStore.getState();
  if (location.threadId !== threads.selectedThreadId) threads.selectThread(location.threadId);
  ui.setSurface(location.surface);
}

/** Top-left and top-right window clusters on the 40px outer shell strip. */
export function WindowChrome() {
  const surface = useUiStore((s) => s.surface);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const navBack = useUiStore((s) => s.navBack);
  const navForward = useUiStore((s) => s.navForward);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuAnchor = useRef<HTMLButtonElement>(null);
  const start = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const shell = start.current?.parentElement;
    if (!shell || !start.current || !end.current) return;
    const publish = () => {
      shell.style.setProperty("--chrome-start", `${start.current?.offsetWidth ?? 0}px`);
      shell.style.setProperty("--chrome-end", `${end.current?.offsetWidth ?? 0}px`);
    };
    const observer = new ResizeObserver(publish);
    observer.observe(start.current);
    observer.observe(end.current);
    publish();
    return () => observer.disconnect();
  }, []);

  return (
    <>
      <div ref={start} className="window-chrome is-start" data-tauri-drag-region>
        <button
          ref={menuAnchor}
          type="button"
          className={`titlebar-brand ${menuOpen ? "is-open" : ""}`}
          aria-label="Menu"
          data-tooltip="Menu"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
        >
          <img src={appIconUrl} alt="" aria-hidden="true" />
          <ChevronDown size={11} strokeWidth={2} className="titlebar-brand-chevron" aria-hidden="true" />
        </button>
        <AppMenu open={menuOpen} anchor={menuAnchor.current} onClose={() => setMenuOpen(false)} />

        <IconButton size="sm" label="Toggle sidebar" tip="Toggle sidebar (Ctrl B)" aria-pressed={!sidebarCollapsed} onClick={toggleSidebar}>
          <PanelLeft size={15} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          size="sm"
          label="Back"
          disabled={surface.kind !== "settings" && navBack.length === 0}
          onClick={() => navigateHistory("back")}
        >
          <ArrowLeft size={15} strokeWidth={1.75} />
        </IconButton>
        <IconButton
          size="sm"
          label="Forward"
          disabled={surface.kind === "settings" || navForward.length === 0}
          onClick={() => navigateHistory("forward")}
        >
          <ArrowRight size={15} strokeWidth={1.75} />
        </IconButton>
      </div>

      <div ref={end} className="window-chrome is-end" data-tauri-drag-region>
        {IS_MAIN_WINDOW && surface.kind !== "chat" && <UpdatePill />}
        <WindowControls />
      </div>
    </>
  );
}
