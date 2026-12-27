/**
 * uiStore — shell chrome: sidebar, search overlay, settings pane, theme,
 * and back/forward navigation over viewed surfaces.
 */

import { create } from "zustand";

export type Theme = "mocha" | "latte";
export type SettingsSection =
  | "appearance"
  | "notifications"
  | "providers"
  | "agent"
  | "skills"
  | "studio"
  | "integrations"
  | "mcp"
  | "advanced";
export type Surface = { kind: "chat" } | { kind: "settings" };
/** Dialogs opened from the app menu's Help, and by the /status and /help commands. */
export type AppDialog = "shortcuts" | "about" | "status" | "commands";
/** The chat a dialog was opened from; a chat not sent yet has only its place. */
export interface DialogChat { threadId: string | null; projectId?: string }

/** The zoom steps a browser offers; the app menu and Ctrl +/- walk them. */
export const ZOOM_LEVELS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export function stepZoom(current: number, direction: 1 | -1): number {
  const next = direction > 0 ? ZOOM_LEVELS.find((level) => level > current + 0.001) : [...ZOOM_LEVELS].reverse().find((level) => level < current - 0.001);
  return next ?? current;
}

export const normalizeZoom = (value: unknown): number => {
  const zoom = Number(value);
  return Number.isFinite(zoom) && zoom >= ZOOM_LEVELS[0] && zoom <= ZOOM_LEVELS[ZOOM_LEVELS.length - 1]! ? zoom : 1;
};

export const DEFAULT_SIDEBAR_WIDTH = 288;
export const MIN_SIDEBAR_WIDTH = 248;
export const MAX_SIDEBAR_WIDTH = 420;

/** A user-visible location, independent from the active Studio project. */
export interface NavigationLocation {
  surface: Surface;
  threadId: string | null;
}

function sameLocation(a: NavigationLocation, b: NavigationLocation): boolean {
  return a.surface.kind === b.surface.kind && a.threadId === b.threadId;
}

interface UiState {
  theme: Theme;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  searchOpen: boolean;
  surface: Surface;
  settingsSection: SettingsSection;
  settingsQuery: string;
  settingsSidebarWasCollapsed: boolean | null;
  notificationsEnabled: boolean;
  /** Back/forward stack over viewed surfaces (threads + settings). */
  navBack: NavigationLocation[];
  navForward: NavigationLocation[];
  /** Current location as understood by the browser-style history controls. */
  currentLocation: NavigationLocation | null;
  /** Docked Changes pane on the right of the chat. */
  changesPaneOpen: boolean;
  changesPaneWidth: number;
  changesPaneMaximized: boolean;
  /** Webview zoom, shared by every window. */
  zoom: number;
  appDialog: AppDialog | null;
  appDialogChat: DialogChat | null;

  setTheme: (theme: Theme) => void;
  setZoom: (zoom: number) => void;
  setAppDialog: (dialog: AppDialog | null, chat?: DialogChat) => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setSidebarWidth: (width: number) => void;
  toggleSidebar: () => void;
  setChangesPaneOpen: (open: boolean) => void;
  toggleChangesPane: () => void;
  setChangesPaneWidth: (width: number) => void;
  setChangesPaneMaximized: (maximized: boolean) => void;
  setSearchOpen: (open: boolean) => void;
  openSettings: (section?: SettingsSection) => void;
  closeSettings: () => void;
  setSettingsSection: (section: SettingsSection) => void;
  setVisibleSettingsSection: (section: SettingsSection) => void;
  setSettingsQuery: (query: string) => void;
  setSettingsNavigationGuard: (guard: ((proceed: () => void) => void) | null) => void;
  setSurface: (surface: Surface) => void;
  /** Record a normal user-driven location change and clear forward history. */
  recordLocation: (location: NavigationLocation) => void;
  /** Move through local view history. The caller applies the returned route. */
  goBack: () => NavigationLocation | null;
  goForward: () => NavigationLocation | null;
  setNotificationsEnabled: (enabled: boolean) => void;
}

const storedTheme = (): Theme => {
  try {
    const value = localStorage.getItem("wright.theme");
    return value === "latte" ? "latte" : "mocha";
  } catch {
    return "mocha";
  }
};

const storedNotifications = (): boolean => {
  try {
    return localStorage.getItem("wright.notifications") !== "off";
  } catch {
    return true;
  }
};

export const clampSidebarWidth = (width: number): number =>
  Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));

const storedSidebarWidth = (): number => {
  try {
    const width = Number(localStorage.getItem("wright.sidebarWidth"));
    return Number.isFinite(width) && width > 0
      ? clampSidebarWidth(width)
      : DEFAULT_SIDEBAR_WIDTH;
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
};

const SETTINGS_SECTIONS = new Set<SettingsSection>([
  "appearance",
  "notifications",
  "providers",
  "agent",
  "skills",
  "studio",
  "integrations",
  "mcp",
  "advanced",
]);

const MERGED_SECTIONS = new Map<string, SettingsSection>([
  ["mcp", "integrations"],
  ["chat", "appearance"],
  ["data", "advanced"],
]);

export function normalizeSettingsSection(value: string | null | undefined): SettingsSection | null {
  if (!value) return null;
  return MERGED_SECTIONS.get(value) ?? (SETTINGS_SECTIONS.has(value as SettingsSection) ? (value as SettingsSection) : null);
}

const storedSettingsSection = (): SettingsSection => {
  try {
    return normalizeSettingsSection(localStorage.getItem("wright.settingsSection")) ?? "appearance";
  } catch {
    return "appearance";
  }
};

export const MIN_CHANGES_PANE_WIDTH = 320;
export const DEFAULT_CHANGES_PANE_WIDTH = 480;
/** The chat column keeps at least this much room beside the pane. */
const MIN_CHAT_WIDTH = 420;

export const clampChangesPaneWidth = (width: number): number => {
  const viewport = typeof window !== "undefined" ? window.innerWidth : 1600;
  const max = Math.max(MIN_CHANGES_PANE_WIDTH, viewport - MIN_CHAT_WIDTH);
  return Math.min(max, Math.max(MIN_CHANGES_PANE_WIDTH, Math.round(width)));
};

const storedNumber = (key: string, fallback: number): number => {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
};

const storeFlag = (key: string, value: boolean) => {
  try { localStorage.setItem(key, value ? "1" : "0"); } catch { /* session only */ }
};

let settingsReturnFocus: HTMLElement | null = null;
let settingsNavigationGuard: ((proceed: () => void) => void) | null = null;

export const useUiStore = create<UiState>()((set) => ({
  theme: storedTheme(),
  sidebarCollapsed:
    typeof window !== "undefined" ? window.innerWidth < 960 : false,
  sidebarWidth: storedSidebarWidth(),
  searchOpen: false,
  surface: { kind: "chat" },
  settingsSection: storedSettingsSection(),
  settingsQuery: "",
  settingsSidebarWasCollapsed: null,
  notificationsEnabled: storedNotifications(),
  navBack: [],
  navForward: [],
  currentLocation: null,
  changesPaneOpen: (() => { try { return localStorage.getItem("wright.changesPaneOpen") === "1"; } catch { return false; } })(),
  changesPaneWidth: clampChangesPaneWidth(storedNumber("wright.changesPaneWidth", DEFAULT_CHANGES_PANE_WIDTH)),
  changesPaneMaximized: false,
  zoom: (() => { try { return normalizeZoom(localStorage.getItem("wright.zoom") ?? 1); } catch { return 1; } })(),
  appDialog: null,
  appDialogChat: null,

  setZoom: (value) => {
    const zoom = normalizeZoom(value);
    try { localStorage.setItem("wright.zoom", String(zoom)); } catch { /* session only */ }
    set({ zoom });
  },
  setAppDialog: (appDialog, chat) => set({ appDialog, appDialogChat: appDialog ? chat ?? null : null }),

  setChangesPaneOpen: (changesPaneOpen) => {
    storeFlag("wright.changesPaneOpen", changesPaneOpen);
    set(changesPaneOpen ? { changesPaneOpen } : { changesPaneOpen, changesPaneMaximized: false });
  },
  toggleChangesPane: () => set((state) => {
    const changesPaneOpen = !state.changesPaneOpen;
    storeFlag("wright.changesPaneOpen", changesPaneOpen);
    return changesPaneOpen ? { changesPaneOpen } : { changesPaneOpen, changesPaneMaximized: false };
  }),
  setChangesPaneWidth: (width) => {
    const changesPaneWidth = clampChangesPaneWidth(width);
    try { localStorage.setItem("wright.changesPaneWidth", String(changesPaneWidth)); } catch { /* session only */ }
    set({ changesPaneWidth });
  },
  setChangesPaneMaximized: (changesPaneMaximized) => set({ changesPaneMaximized }),

  setTheme: (theme) => {
    try {
      localStorage.setItem("wright.theme", theme);
    } catch {
      // private mode — theme still applies for the session
    }
    document.documentElement.dataset.theme = theme;
    set({ theme });
  },

  setSidebarCollapsed: (sidebarCollapsed) => set({ sidebarCollapsed }),

  setSidebarWidth: (width) => {
    const sidebarWidth = clampSidebarWidth(width);
    try {
      localStorage.setItem("wright.sidebarWidth", String(sidebarWidth));
    } catch {}
    set({ sidebarWidth });
  },

  toggleSidebar: () =>
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),

  setSearchOpen: (open) => set({ searchOpen: open }),

  openSettings: (section) => {
    const normalized = section ? normalizeSettingsSection(section) : null;
    if (normalized) {
      try {
        localStorage.setItem("wright.settingsSection", normalized);
      } catch {}
    }
    if (typeof document !== "undefined") {
      const active = document.activeElement;
      settingsReturnFocus = active instanceof HTMLElement ? active : null;
    }
    set((state) => ({
      surface: { kind: "settings" },
      settingsSection: normalized ?? state.settingsSection,
      settingsQuery: "",
      settingsSidebarWasCollapsed:
        state.surface.kind === "settings"
          ? state.settingsSidebarWasCollapsed
          : state.sidebarCollapsed,
      sidebarCollapsed: false,
    }));
  },
  closeSettings: () => {
    const finish = () => {
      set((state) => {
        const closingRecordedSettings = state.currentLocation?.surface.kind === "settings";
        const returning = closingRecordedSettings ? state.navBack.at(-1) ?? null : null;
        return {
          surface: { kind: "chat" },
          sidebarCollapsed: state.settingsSidebarWasCollapsed ?? state.sidebarCollapsed,
          settingsSidebarWasCollapsed: null,
          settingsQuery: "",
          ...(closingRecordedSettings
            ? {
                currentLocation: returning ?? {
                  surface: { kind: "chat" as const },
                  threadId: state.currentLocation?.threadId ?? null,
                },
                navBack: returning ? state.navBack.slice(0, -1) : state.navBack,
                navForward: [],
              }
            : {}),
        };
      });
      if (typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          if (settingsReturnFocus && document.contains(settingsReturnFocus)) {
            settingsReturnFocus.focus();
          } else {
            (document.querySelector<HTMLElement>('.pane.is-focused textarea[aria-label="Message Wright"]') ?? document.querySelector<HTMLElement>('textarea[aria-label="Message Wright"]'))?.focus();
          }
          settingsReturnFocus = null;
        });
      }
    };
    if (settingsNavigationGuard) settingsNavigationGuard(finish);
    else finish();
  },
  setSettingsSection: (settingsSection) => {
    const normalized = normalizeSettingsSection(settingsSection) ?? "appearance";
    const finish = () => {
      try { localStorage.setItem("wright.settingsSection", normalized); } catch {}
      set({ settingsSection: normalized, settingsQuery: "" });
    };
    if (settingsNavigationGuard && normalized !== useUiStore.getState().settingsSection) settingsNavigationGuard(finish);
    else finish();
  },
  setVisibleSettingsSection: (settingsSection) =>
    set((state) => state.settingsSection === settingsSection ? state : { settingsSection }),
  setSettingsQuery: (settingsQuery) => set({ settingsQuery }),
  setSettingsNavigationGuard: (guard) => {
    settingsNavigationGuard = guard;
  },
  setSurface: (surface) => set({ surface }),

  recordLocation: (location) =>
    set((state) => {
      const current = state.currentLocation;
      if (current && sameLocation(current, location)) return {};
      if (!current) return { currentLocation: location };
      return {
        currentLocation: location,
        navBack: [...state.navBack, current].slice(-100),
        navForward: [],
      };
    }),

  goBack: () => {
    let destination: NavigationLocation | null = null;
    set((state) => {
      const target = state.navBack.at(-1) ?? null;
      if (!target || !state.currentLocation) return {};
      destination = target;
      return {
        currentLocation: target,
        navBack: state.navBack.slice(0, -1),
        navForward: [...state.navForward, state.currentLocation].slice(-100),
      };
    });
    return destination;
  },

  goForward: () => {
    let destination: NavigationLocation | null = null;
    set((state) => {
      const target = state.navForward.at(-1) ?? null;
      if (!target || !state.currentLocation) return {};
      destination = target;
      return {
        currentLocation: target,
        navBack: [...state.navBack, state.currentLocation].slice(-100),
        navForward: state.navForward.slice(0, -1),
      };
    });
    return destination;
  },

  setNotificationsEnabled: (enabled) => {
    try {
      localStorage.setItem("wright.notifications", enabled ? "on" : "off");
    } catch {
      // ignore
    }
    set({ notificationsEnabled: enabled });
  },
}));
