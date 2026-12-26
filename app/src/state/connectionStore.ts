/**
 * connectionStore — Studio connection state, provider/model, and the
 * ambient status surfaces (window title, composer placeholder).
 */

import { create } from "zustand";
import type {
  ConnectionState,
  HostEvent,
  IntegrationState,
  OpenRouterModel,
  ProviderAuthState,
  UsageSnapshot,
} from "@/protocol/messages";

export interface ConnectionStore {
  /** The one Studio window Wright works with. */
  connection: ConnectionState;
  hasConnectedOnce: boolean;
  /** Currently selected model id (host-owned; optimistic on switch). */
  model: string;
  reasoningEffort: import("@/protocol/messages").ReasoningEffort;
  /** The provider's display name. Compare `providerKind`, never this. */
  provider: string;
  /** The saved provider profile the host is running. */
  providerId: string;
  /** "openrouter", "chatgpt", "compatible" and so on. */
  providerKind: string;
  /** The host restarted on another provider and its catalog has not arrived. */
  awaitingCatalog: boolean;
  models: OpenRouterModel[];
  modelsFetchedAt: number | null;
  modelsError: string | null;
  /** Provider-level failure surfaced to the composer. */
  providerError: string | null;
  /** Key-presence metadata only; raw credentials never enter frontend state. */
  providerAuth: ProviderAuthState;
  hostAlive: boolean;
  hostError: string | null;
  /** Non-fatal Studio bridge startup problem (e.g. port 48271 already in use). */
  bridgeError: string | null;
  /** True only after the host has supplied the initial persisted app state. */
  bootstrapped: boolean;
  /** The user's project rules, sent with every request. */
  projectRules: string;
  setProjectRules: (rules: string) => void;
  /** Optional integrations: their settings, and which secrets are set. */
  integrations: IntegrationState;
  /** The active provider's plan limits or spend; null until the host reports it. */
  usage: UsageSnapshot | null;

  /** The backend is restarting on purpose (a provider switch): keep showing the last Studio connection. */
  restarting: boolean;
  beginRestartHold: () => void;
  endRestartHold: () => void;
  /** Studio is handing off between Edit and Play/Run DataModels: hold the connected state briefly. */
  playtestTransitioning: boolean;
  endPlaytestHold: () => void;

  applyHostEvent: (event: HostEvent) => void;
  setProviderError: (message: string | null) => void;
  setProviderAuth: (state: ProviderAuthState) => void;
}

/**
 * How long a deliberate restart may hide a lost Studio connection. The new
 * backend's bridge needs a moment before the plugin finds it again; past
 * this, whatever the backend last reported is shown.
 */
const RESTART_HOLD_MS = 15_000;
let holdTimer: number | undefined;
/** What arrived during the hold and is applied if it ends without Studio coming back. */
let held: Partial<ConnectionStore> = {};

/**
 * How long a Studio playtest handoff (Edit <-> Play/Run DataModel) may hide
 * the brief socket drop while the other DataModel takes over the bridge.
 */
const PLAYTEST_HANDOFF_HOLD_MS = 8_000;
let playtestHoldTimer: number | undefined;
let playtestHeldConnection: ConnectionState | null = null;

function clearPlaytestHold(): void {
  window.clearTimeout(playtestHoldTimer);
  playtestHoldTimer = undefined;
  playtestHeldConnection = null;
}

export const useConnectionStore = create<ConnectionStore>()((set, get) => ({
  connection: { status: "disconnected", info: null },
  hasConnectedOnce: false,
  model: "",
  reasoningEffort: "none",
  provider: "openrouter",
  providerId: "openrouter",
  providerKind: "openrouter",
  awaitingCatalog: false,
  models: [],
  modelsFetchedAt: null,
  modelsError: null,
  providerError: null,
  providerAuth: { configured: false, source: "missing" },
  hostAlive: true,
  hostError: null,
  bridgeError: null,
  bootstrapped: false,
  integrations: { settings: {}, secrets: [] },
  usage: null,
  projectRules: "",

  setProjectRules: (projectRules) => set({ projectRules }),
  setProviderError: (message) => set({ providerError: message }),
  setProviderAuth: (providerAuth) => set({ providerAuth, providerError: null }),

  restarting: false,
  beginRestartHold: () => {
    const { connection, hostAlive } = get();
    // Nothing to keep on screen when Studio was not connected anyway.
    if (!hostAlive || connection.status !== "connected") return;
    clearPlaytestHold();
    window.clearTimeout(holdTimer);
    held = {};
    set({ restarting: true, playtestTransitioning: false });
    holdTimer = window.setTimeout(() => get().endRestartHold(), RESTART_HOLD_MS);
  },
  endRestartHold: () => {
    window.clearTimeout(holdTimer);
    const pending = held;
    held = {};
    if (get().restarting) set({ ...pending, restarting: false });
  },
  playtestTransitioning: false,
  endPlaytestHold: () => {
    const pending = playtestHeldConnection;
    clearPlaytestHold();
    if (get().playtestTransitioning) {
      set({ ...(pending ? { connection: pending } : {}), playtestTransitioning: false });
    }
  },

  applyHostEvent: (event) => {
    switch (event.type) {
      case "bootstrap": {
        const providerId = event.state.providerId ?? event.state.provider;
        // The host restarts for many reasons. Its catalog is only out of date
        // when it came back on a different provider.
        const switched = get().bootstrapped && providerId !== get().providerId;
        // A fresh backend reports Studio disconnected until the plugin finds
        // its bridge; during a deliberate restart that is not news.
        const connection = event.state.connection ?? { status: "disconnected", info: null };
        const holding = get().restarting && connection.status !== "connected";
        clearPlaytestHold();
        if (holding) held = { connection };
        else if (get().restarting) get().endRestartHold();
        set({
          ...(holding ? {} : { connection }),
          playtestTransitioning: false,
          hasConnectedOnce: event.state.hasConnectedOnce,
          model: event.state.model,
          reasoningEffort: event.state.reasoningEffort,
          provider: event.state.provider,
          providerId,
          providerKind: event.state.providerKind ?? event.state.provider.toLowerCase(),
          providerAuth: event.state.providerAuth,
          ...(switched ? { models: [], modelsFetchedAt: null } : {}),
          awaitingCatalog: switched ? event.state.providerAuth.configured : get().awaitingCatalog && event.state.providerAuth.configured,
          modelsError: null,
          providerError: null,
          hostAlive: true,
          hostError: null,
          bridgeError: null,
          bootstrapped: true,
          projectRules: event.state.projectRules ?? "",
          integrations: event.state.integrations ?? { settings: {}, secrets: [] },
          usage: event.state.usage ?? null,
        });
        return;
      }
      case "integrations":
        set({ integrations: event.state });
        return;
      case "usage":
        // A snapshot for a profile the host no longer runs is stale.
        if (event.snapshot.providerId === get().providerId) set({ usage: event.snapshot });
        return;
      case "connection": {
        const connection = event.connection;
        if (get().restarting) {
          if (connection.status !== "connected") { held = { ...held, connection }; return; }
          get().endRestartHold();
        }
        if (get().playtestTransitioning) {
          if (connection.status === "connected" || connection.status === "rejected") {
            clearPlaytestHold();
          } else {
            if (!playtestHeldConnection || connection.status === "disconnected") {
              playtestHeldConnection = connection;
            }
            return;
          }
        } else {
          const prev = get().connection;
          if (
            connection.status === "disconnected" &&
            prev.status === "connected" &&
            prev.info !== null &&
            (connection.info?.playtestTransition === true ||
              prev.info.mode === "play" ||
              prev.info.mode === "run" ||
              prev.info.mode === "transitioning")
          ) {
            clearPlaytestHold();
            playtestHeldConnection = connection;
            playtestHoldTimer = window.setTimeout(() => get().endPlaytestHold(), PLAYTEST_HANDOFF_HOLD_MS);
            set({
              connection: { status: "connected", info: { ...prev.info, mode: "transitioning" } },
              playtestTransitioning: true,
              bridgeError: null,
            });
            return;
          }
        }
        set({
          connection,
          playtestTransitioning: false,
          bridgeError: null,
          ...(connection.status === "connected" ? { hasConnectedOnce: true } : {}),
        });
        return;
      }
      case "model":
        set({ model: event.model, providerError: null });
        return;
      case "reasoning_effort":
        set({ reasoningEffort: event.reasoningEffort, providerError: null });
        return;
      case "models":
        set({
          models: event.models,
          modelsFetchedAt: event.fetchedAt,
          modelsError: event.error ?? null,
          awaitingCatalog: false,
        });
        return;
      case "error": {
        // Provider-level errors surface through the composer.
        const message = event.message;
        if (
          /rate.?limit|429|401|403|unauthorized|invalid api key|expired/i.test(message)
        ) {
          set({ providerError: message });
        }
        if (get().restarting && /backend stopped|host process/i.test(message)) {
          // The old backend exiting is the restart itself; only a backend that never comes back is a failure.
          held = { ...held, hostAlive: false, hostError: message, bootstrapped: true };
          return;
        }
        if (/backend stopped|host process|protocol mismatch/i.test(message)) {
          // Do not leave the loading shell up forever if the host dies before
          // it can answer bootstrap. Settings can then show the recovery UI.
          clearPlaytestHold();
          set({ hostAlive: false, hostError: message, bootstrapped: true, playtestTransitioning: false });
        } else if (/port \d+ is in use|Studio connection/i.test(message)) {
          set({ bridgeError: message });
        }
        return;
      }
      default:
        return;
    }
  },
}));

/** The place open in Studio, by the key chats are filed under; null while none is. */
export function connectedProjectOf(connection: ConnectionState, hostAlive = true): string | null {
  if (!hostAlive || connection.status !== "connected" || !connection.info) return null;
  return connection.info.projectKey ?? connection.info.projectId;
}

/** The place open in Studio right now, by the key chats are filed under. */
export function useConnectedProjectId(): string | null {
  return useConnectionStore((s) => connectedProjectOf(s.connection, s.hostAlive));
}
