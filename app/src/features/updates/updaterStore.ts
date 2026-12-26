import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isDemoHostEnabled } from "@/bridge/demoMode";
import { isTauriRuntime } from "@/lib/tauri";
import { usePreferencesStore } from "@/state/preferencesStore";
import { clampPercent, shouldAutoDownloadUpdate, type UpdateSnapshot } from "./updaterModel";

interface UpdateCheckResponse {
  currentVersion: string;
  available: boolean;
  version: string | null;
  body: string | null;
  date: string | null;
  ready: boolean;
}

interface UpdateProgressPayload {
  version: string;
  receivedBytes: number;
  totalBytes: number | null;
  percent: number | null;
}

interface UpdaterStoreState extends UpdateSnapshot {
  initialized: boolean;
  start: () => () => void;
  check: (options?: { silent?: boolean }) => Promise<void>;
  download: (options?: { silent?: boolean }) => Promise<void>;
  install: () => Promise<void>;
}

const STARTUP_CHECK_DELAY_MS = 3_500;
const PERIODIC_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1_000;

function readDemoUpdateParam(): "available" | "downloading" | "ready" | null {
  if (!isDemoHostEnabled() || typeof window === "undefined") return null;
  const raw = new URLSearchParams(window.location.search).get("update");
  if (raw === "available" || raw === "downloading" || raw === "ready") return raw;
  return null;
}

function demoInitialState(): Partial<UpdateSnapshot> {
  const mode = readDemoUpdateParam();
  if (!mode) return { currentVersion: "0.1.1" };
  if (mode === "available") {
    return {
      currentVersion: "0.1.1",
      status: "available",
      availableVersion: "0.1.2",
      percent: null,
      lastCheckedAt: Date.now(),
    };
  }
  if (mode === "downloading") {
    return {
      currentVersion: "0.1.1",
      status: "downloading",
      availableVersion: "0.1.2",
      percent: 48,
      lastCheckedAt: Date.now(),
    };
  }
  return {
    currentVersion: "0.1.1",
    status: "ready",
    availableVersion: "0.1.2",
    percent: 100,
    lastCheckedAt: Date.now(),
  };
}

let demoTimer: number | null = null;

function clearDemoTimer() {
  if (demoTimer !== null) {
    window.clearInterval(demoTimer);
    demoTimer = null;
  }
}

export const useUpdaterStore = create<UpdaterStoreState>()((set, get) => ({
  initialized: false,
  status: "idle",
  currentVersion: null,
  availableVersion: null,
  percent: null,
  error: null,
  lastCheckedAt: null,
  ...demoInitialState(),

  start: () => {
    if (get().initialized) return () => {};
    set({ initialized: true });

    if (!isTauriRuntime()) {
      return () => {
        clearDemoTimer();
      };
    }

    let unlisten: UnlistenFn | null = null;
    let disposed = false;

    void invoke<string>("app_version")
      .then((version) => {
        if (!disposed) set({ currentVersion: version });
      })
      .catch(() => {});

    void listen<UpdateProgressPayload>("wright-update-progress", (event) => {
      if (disposed) return;
      const pct = clampPercent(event.payload.percent);
      set((state) => {
        if (state.status !== "downloading") return state;
        return {
          availableVersion: event.payload.version || state.availableVersion,
          percent: pct ?? state.percent,
        };
      });
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    const startupTimer = window.setTimeout(() => {
      void get().check({ silent: true });
    }, STARTUP_CHECK_DELAY_MS);

    const periodicTimer = window.setInterval(() => {
      void get().check({ silent: true });
    }, PERIODIC_CHECK_INTERVAL_MS);

    return () => {
      disposed = true;
      window.clearTimeout(startupTimer);
      window.clearInterval(periodicTimer);
      unlisten?.();
    };
  },

  check: async (options) => {
    const silent = options?.silent ?? false;
    const current = get().status;
    if (current === "checking" || current === "downloading" || current === "installing") return;

    if (!isTauriRuntime()) {
      if (isDemoHostEnabled()) {
        set({ status: "checking", error: null });
        await new Promise((r) => window.setTimeout(r, 350));
        const mode = readDemoUpdateParam();
        if (mode) {
          set({
            status: mode === "ready" ? "ready" : "available",
            availableVersion: "0.1.2",
            percent: mode === "ready" ? 100 : null,
            lastCheckedAt: Date.now(),
          });
          if (shouldAutoDownloadUpdate(usePreferencesStore.getState().autoDownloadUpdates, get().status)) {
            void get().download({ silent: true });
          }
        } else {
          set({ status: "idle", lastCheckedAt: Date.now(), error: null });
        }
      }
      return;
    }

    // Keep an already-downloaded ready update visible if a periodic silent check runs.
    const previousReady = current === "ready";
    if (!previousReady) {
      set({ status: "checking", error: null });
    }

    try {
      const result = await invoke<UpdateCheckResponse>("update_check");
      if (!result.available || !result.version) {
        set({
          currentVersion: result.currentVersion,
          status: "idle",
          availableVersion: null,
          percent: null,
          error: null,
          lastCheckedAt: Date.now(),
        });
        return;
      }

      const nextStatus = result.ready ? "ready" : "available";
      set({
        currentVersion: result.currentVersion,
        status: nextStatus,
        availableVersion: result.version,
        percent: result.ready ? 100 : null,
        error: null,
        lastCheckedAt: Date.now(),
      });

      if (shouldAutoDownloadUpdate(usePreferencesStore.getState().autoDownloadUpdates, nextStatus)) {
        void get().download({ silent: true });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set((state) => ({
        status: previousReady ? "ready" : "idle",
        error: silent ? state.error : message || "Could not check for updates.",
      }));
    }
  },

  download: async (options) => {
    const silent = options?.silent ?? false;
    const { status, availableVersion } = get();
    if (status !== "available" || !availableVersion) return;

    if (!isTauriRuntime()) {
      if (isDemoHostEnabled()) {
        clearDemoTimer();
        set({ status: "downloading", percent: 8, error: null });
        let pct = 8;
        demoTimer = window.setInterval(() => {
          pct = Math.min(100, pct + 18);
          if (pct >= 100) {
            clearDemoTimer();
            set({ status: "ready", percent: 100, error: null });
          } else {
            set({ status: "downloading", percent: pct });
          }
        }, 280);
      }
      return;
    }

    set({ status: "downloading", percent: 0, error: null });
    try {
      await invoke<{ version: string }>("update_download");
      set({ status: "ready", percent: 100, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Fall back cleanly to "available" so the user can retry with one click.
      set({
        status: "available",
        percent: null,
        error: silent ? null : message || "Could not download update.",
      });
    }
  },

  install: async () => {
    if (get().status !== "ready") return;
    set({ status: "installing", error: null });

    if (!isTauriRuntime()) {
      await new Promise((r) => window.setTimeout(r, 700));
      set({ status: "idle", availableVersion: null, percent: null, currentVersion: "0.1.2" });
      return;
    }

    try {
      await invoke("update_install");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({
        status: "ready",
        error: message || "Could not install update.",
      });
    }
  },
}));
