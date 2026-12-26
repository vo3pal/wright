/**
 * The hamburger dropdown: a Windows-style cascading menu (File, View, Window,
 * Help) on the shared Menu. It holds the app-level commands and what has no
 * other home on screen; search, the sidebar and pane arrangement keep their own
 * buttons and are not repeated here. Shortcuts shown are real app shortcuts.
 */
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore, type ChatWidth, type UiDensity } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import { stepZoom, useUiStore, ZOOM_LEVELS, type Theme } from "@/state/uiStore";
import { Menu, type MenuEntry } from "@/ui/Menu";
import { focusPaneComposer, useLayoutStore } from "@/features/workspace/layoutStore";
import { SIDE_PANEL_TITLES, activePanel, listGroups, newChatPanel, type Panel } from "@/features/workspace/layoutModel";
import { canPopOut, IS_MAIN_WINDOW, openPaneWindow } from "@/features/workspace/windows";

const THEMES: Array<[Theme, string]> = [["mocha", "Dark"], ["latte", "Light"]];
const CHAT_WIDTHS: Array<[ChatWidth, string]> = [["narrow", "Narrow"], ["default", "Default"], ["wide", "Wide"]];
const DENSITIES: Array<[UiDensity, string]> = [["compact", "Compact"], ["default", "Default"], ["comfortable", "Comfortable"]];

function paneTitle(panel: Panel | null, chatTitle: (threadId: string) => string): string {
  if (!panel) return "Empty pane";
  if (panel.kind === "chat") return chatTitle(panel.threadId);
  if (panel.kind === "newTab") return "New tab";
  return panel.kind === "newChat" ? "New chat" : SIDE_PANEL_TITLES[panel.kind];
}

export function AppMenu({
  open,
  anchor,
  onClose,
}: {
  open: boolean;
  anchor: HTMLElement | null;
  onClose: () => void;
}) {
  const desktop = isTauriRuntime();
  const openSettings = useUiStore((s) => s.openSettings);
  const setAppDialog = useUiStore((s) => s.setAppDialog);
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  const zoom = useUiStore((s) => s.zoom);
  const setZoom = useUiStore((s) => s.setZoom);
  const onChat = useUiStore((s) => s.surface.kind === "chat");
  const chatWidth = usePreferencesStore((s) => s.chatWidth);
  const density = usePreferencesStore((s) => s.density);
  const setPreference = usePreferencesStore((s) => s.setPreference);
  const threads = useThreadsStore((s) => s.threads);
  const projects = useThreadsStore((s) => s.projects);
  const selectedThreadId = useThreadsStore((s) => s.selectedThreadId);
  const pendingNewChat = useThreadsStore((s) => s.pendingNewChat);
  const connection = useConnectionStore((s) => s.connection);
  const layout = useLayoutStore((s) => s.layout);
  const [studioError, setStudioError] = useState<string | null>(null);

  useEffect(() => { if (open) setStudioError(null); }, [open]);

  const act = (action: () => void) => (close: () => void) => { close(); action(); };
  const choices = <T extends string>(options: Array<[T, string]>, current: T, choose: (value: T) => void, prefix: string): MenuEntry[] =>
    options.map(([value, label]) => ({ key: `${prefix}-${value}`, label, checked: value === current, onSelect: act(() => choose(value)) }));

  // A new window starts a chat in the place Studio has open, else the one being viewed.
  const newWindowProject = connection.status === "connected" ? connection.info?.projectKey
    : threads.find((thread) => thread.id === selectedThreadId)?.projectId ?? pendingNewChat?.projectId ?? projects[0]?.id;
  const switchToStudio = (close: () => void) => {
    setStudioError(null);
    void invoke("focus_roblox_studio").then(close, (error: unknown) => setStudioError(error instanceof Error ? error.message : String(error)));
  };

  const file: MenuEntry[] = [
    ...(IS_MAIN_WINDOW && canPopOut() ? [{
      key: "new-window", label: "New window", tooltip: newWindowProject ? undefined : "Open a place in Studio first",
      disabled: !newWindowProject, onSelect: act(() => { if (newWindowProject) openPaneWindow(newChatPanel(newWindowProject)); }),
    }] : []),
    ...(desktop ? [
      { key: "studio", label: "Switch to Roblox Studio", detail: studioError ?? undefined, onSelect: switchToStudio },
      { key: "file-separator-1", separator: true as const },
    ] : []),
    { key: "settings", label: "Settings", hint: "Ctrl+,", onSelect: act(() => openSettings()) },
    ...(desktop ? [
      { key: "file-separator-2", separator: true as const },
      { key: "exit", label: IS_MAIN_WINDOW ? "Exit" : "Close window", hint: "Alt+F4", onSelect: act(() => void getCurrentWindow().close()) },
    ] : []),
  ];

  const view: MenuEntry[] = [
    { key: "theme", label: "Theme", submenu: choices(THEMES, theme, setTheme, "theme") },
    { key: "chat-width", label: "Chat width", submenu: choices(CHAT_WIDTHS, chatWidth, (value) => setPreference("chatWidth", value), "width") },
    { key: "density", label: "Density", submenu: choices(DENSITIES, density, (value) => setPreference("density", value), "density") },
    ...(desktop ? [
      { key: "view-separator", separator: true as const },
      { key: "zoom-in", label: "Zoom in", hint: "Ctrl++", disabled: zoom >= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]!, onSelect: () => setZoom(stepZoom(zoom, 1)) },
      { key: "zoom-out", label: "Zoom out", hint: "Ctrl+-", disabled: zoom <= ZOOM_LEVELS[0], onSelect: () => setZoom(stepZoom(zoom, -1)) },
      { key: "zoom-reset", label: zoom === 1 ? "Reset zoom" : `Reset zoom (${Math.round(zoom * 100)}%)`, hint: "Ctrl+0", disabled: zoom === 1, onSelect: () => setZoom(1) },
    ] : []),
  ];

  const groups = listGroups(layout);
  const several = onChat && groups.length > 1;
  const chatTitle = (threadId: string) => threads.find((thread) => thread.id === threadId)?.title || "Untitled chat";
  const panes: MenuEntry[] = [
    { key: "next-pane", label: "Next pane", hint: "Ctrl+Alt+→", disabled: !several, onSelect: act(() => useLayoutStore.getState().focusNeighbour(1)) },
    { key: "previous-pane", label: "Previous pane", hint: "Ctrl+Alt+←", disabled: !several, onSelect: act(() => useLayoutStore.getState().focusNeighbour(-1)) },
    ...(several ? [
      { key: "panes-separator", separator: true as const },
      ...groups.map((group, index) => ({
        key: `pane-${group.id}`,
        label: paneTitle(activePanel(group), chatTitle),
        checked: group.id === layout.focusedGroupId,
        hint: index < 9 ? `Ctrl+${index + 1}` : undefined,
        onSelect: act(() => { useLayoutStore.getState().focusGroup(group.id); focusPaneComposer(); }),
      })),
    ] : []),
  ];

  const help: MenuEntry[] = [
    { key: "shortcuts", label: "Keyboard shortcuts", hint: "Ctrl+/", onSelect: act(() => setAppDialog("shortcuts")) },
    { key: "about", label: "About Wright", onSelect: act(() => setAppDialog("about")) },
  ];

  const items: MenuEntry[] = [
    { key: "file", label: "File", submenu: file },
    { key: "view", label: "View", submenu: view },
    { key: "window", label: "Window", submenu: panes },
    { key: "help", label: "Help", submenu: help },
  ];

  return <Menu open={open} onClose={onClose} anchor={anchor} items={items} label="Application menu" minWidth={160} />;
}
