/**
 * providersStore — the connected provider profiles and which one is in use,
 * so the model picker can switch between them without opening Settings.
 * Profile metadata only; keys and sign-ins stay in Rust.
 */

import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { hostClient } from "@/bridge/client";
import { canManageProviders, providerClient, type ProviderState, type ProviderSummary } from "@/bridge/providers";
import { isTauriRuntime } from "@/lib/tauri";
import type { CliProviderId, CliProviderStatus, HostEvent } from "@/protocol/messages";
import { useConnectionStore } from "./connectionStore";

/** A restart that never reports in must not leave the picker waiting forever. */
const SWITCH_TIMEOUT_MS = 20_000;

interface ProvidersStore {
  providers: ProviderSummary[];
  activeId: string | null;
  /** Last known status of each local CLI provider (Claude Code, Antigravity), cached across Settings visits. */
  cli: Partial<Record<CliProviderId, CliProviderStatus>>;
  /** The provider the backend is restarting on, until it reports in. */
  switchingTo: string | null;
  /** Load the profiles once and follow later changes. Safe to call repeatedly. */
  init: () => void;
  apply: (state: ProviderState) => void;
  setCliStatus: (provider: CliProviderId, status: CliProviderStatus) => void;
  applyHostEvent: (event: HostEvent) => void;
  /** Use another connected provider. Restarts the backend. */
  select: (id: string) => Promise<void>;
}

let started = false;
let switchTimer: number | undefined;

export const useProvidersStore = create<ProvidersStore>()((set, get) => {
  const endSwitch = () => {
    window.clearTimeout(switchTimer);
    if (get().switchingTo !== null) set({ switchingTo: null });
  };
  const beginSwitch = (id: string) => {
    window.clearTimeout(switchTimer);
    switchTimer = window.setTimeout(endSwitch, SWITCH_TIMEOUT_MS);
    // The backend restarts on the new provider; Studio is still there, so the screen should not say otherwise.
    useConnectionStore.getState().beginRestartHold();
    set({ switchingTo: id });
  };

  return {
    providers: [],
    activeId: null,
    cli: {},
    switchingTo: null,

    init: () => {
      if (started || !canManageProviders()) return;
      started = true;
      // The restarted backend's bootstrap is what ends a switch.
      hostClient.subscribe((event) => {
        if (event.type === "bootstrap") endSwitch();
        else if (event.type === "cli_provider") get().setCliStatus(event.provider, event.status);
      });
      void providerClient.list().then((state) => get().apply(state)).catch(() => { started = false; });
      if (isTauriRuntime()) void listen<ProviderState>("provider-state", (event) => get().apply(event.payload));
    },

    apply: (state) => {
      const changed = !!state.activeId && state.activeId !== get().activeId;
      set({ providers: state.providers, activeId: state.activeId });
      // Changed from Settings or from here: either way the backend is on its way down.
      const host = useConnectionStore.getState();
      if (changed && host.bootstrapped && state.activeId !== host.providerId) beginSwitch(state.activeId!);
    },

    setCliStatus: (provider, status) => {
      set((state) => ({ cli: { ...state.cli, [provider]: status } }));
    },

    applyHostEvent: (event) => {
      if (event.type === "cli_provider") get().setCliStatus(event.provider, event.status);
    },

    select: async (id) => {
      if (id === get().activeId) return;
      beginSwitch(id);
      try {
        get().apply(await providerClient.select(id));
      } catch (error) {
        endSwitch();
        useConnectionStore.getState().endRestartHold();
        throw error;
      }
    },
  };
});
