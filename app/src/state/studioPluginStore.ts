import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { isDemoHostEnabled } from "@/bridge/demoMode";
import { isTauriRuntime } from "@/lib/tauri";
import { usePreferencesStore } from "@/state/preferencesStore";
import { shouldAutoUpdatePlugin } from "@/features/updates/updaterModel";

export interface StudioPluginStatus {
  state: "missing" | "outdated" | "installed" | "unavailable";
  version: string | null;
  expectedHash: string | null;
  installedHash: string | null;
  pluginDirectory: string | null;
  installedPath: string | null;
}

interface StudioPluginStore {
  plugin: StudioPluginStatus | null;
  checking: boolean;
  installing: boolean;
  error: string | null;
  notice: string | null;
  check: () => Promise<void>;
  install: () => Promise<void>;
}

const unavailable: StudioPluginStatus = {
  state: "unavailable", version: null, expectedHash: null,
  installedHash: null, pluginDirectory: null, installedPath: null,
};

let demoInstalled = false;
function demoPlugin(): StudioPluginStatus {
  const selected = new URLSearchParams(window.location.search).get("plugin");
  const state = demoInstalled || selected === "installed" ? "installed" : selected === "outdated" ? "outdated" : "missing";
  const hash = "d".repeat(64);
  return {
    state, version: "1.0.0", expectedHash: hash,
    installedHash: state === "installed" ? hash : state === "outdated" ? "a".repeat(64) : null,
    pluginDirectory: "%LOCALAPPDATA%\\Roblox\\Plugins",
    installedPath: state === "missing" ? null : "%LOCALAPPDATA%\\Roblox\\Plugins\\Wright.rbxmx",
  };
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export const useStudioPluginStore = create<StudioPluginStore>()((set, get) => ({
  plugin: null,
  checking: false,
  installing: false,
  error: null,
  notice: null,

  check: async () => {
    if (get().checking || get().installing) return;
    set({ checking: true, error: null });
    try {
      const plugin = isDemoHostEnabled() ? demoPlugin()
        : isTauriRuntime() ? await invoke<StudioPluginStatus>("studio_plugin_status")
          : unavailable;
      if (
        !isDemoHostEnabled() &&
        isTauriRuntime() &&
        plugin.expectedHash &&
        shouldAutoUpdatePlugin(usePreferencesStore.getState().autoDownloadUpdates, plugin.state)
      ) {
        try {
          const updated = await invoke<StudioPluginStatus>("studio_plugin_install", { expectedHash: plugin.expectedHash });
          set({
            plugin: updated,
            notice: updated.version
              ? `Studio plugin automatically updated to v${updated.version}. Save your place and restart Roblox Studio if it is open.`
              : "Studio plugin automatically updated. Save your place and restart Roblox Studio if it is open.",
          });
          return;
        } catch (updateError) {
          set({ plugin, error: errorMessage(updateError) });
          return;
        }
      }
      set({ plugin });
    } catch (error) {
      set({ plugin: unavailable, error: errorMessage(error) });
    } finally {
      set({ checking: false });
    }
  },

  install: async () => {
    const { plugin, checking, installing } = get();
    if (checking || installing || !plugin?.expectedHash || !["missing", "outdated"].includes(plugin.state)) return;
    const updating = plugin.state === "outdated";
    set({ installing: true, error: null, notice: null });
    try {
      let installed: StudioPluginStatus;
      if (isDemoHostEnabled()) {
        demoInstalled = true;
        installed = demoPlugin();
      } else {
        installed = await invoke<StudioPluginStatus>("studio_plugin_install", { expectedHash: plugin.expectedHash });
      }
      set({
        plugin: installed,
        notice: isDemoHostEnabled()
          ? "Preview only: no plugin files were changed. In the desktop app, restart Studio after installing."
          : `Plugin ${updating ? "updated" : "installed"}. Save your place and restart Roblox Studio to load it.`,
      });
    } catch (error) {
      set({ error: errorMessage(error) });
    } finally {
      set({ installing: false });
    }
  },
}));
