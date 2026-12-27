/**
 * Shared state for checking whether Roblox Studio's built-in MCP server
 * reaches the place Wright is connected to. Both onboarding and Settings >
 * Studio read and trigger this check so one answer serves both without
 * spawning duplicate checks.
 */
import { create } from "zustand";
import { hostClient } from "@/bridge/client";
import type { ConnectionState, StudioMcpStatus } from "@/protocol/messages";

/** The check starts Studio's server, so one answer serves the app for a while. */
const FRESH_MS = 30_000;

let running: { key: string; promise: Promise<StudioMcpStatus> } | null = null;

/** Cache key for a Studio MCP check: the answer depends on which place Wright's plugin is in. */
export function studioMcpKey(connection: ConnectionState): string {
  return `${connection.status}:${connection.info?.placeId ?? ""}:${connection.info?.placeName ?? ""}`;
}

interface StudioMcpStore {
  status: StudioMcpStatus | null;
  key: string | null;
  at: number;
  checking: boolean;
  error: string | null;
  check: (key: string, options?: { force?: boolean }) => Promise<StudioMcpStatus | null>;
}

export const useStudioMcpStore = create<StudioMcpStore>()((set, get) => ({
  status: null,
  key: null,
  at: 0,
  checking: false,
  error: null,
  check: async (key, options) => {
    const state = get();
    if (!options?.force && state.status && state.key === key && Date.now() - state.at < FRESH_MS) {
      return state.status;
    }
    if (running && running.key === key) {
      return running.promise.catch(() => null);
    }
    set({ checking: true, error: null });
    // The server is given 20 s to find Studio, twice when a running one has to be replaced.
    const promise = hostClient.request({ type: "studio_mcp_status" }, 60_000)
      .then((ack) => {
        const status = ack.data as StudioMcpStatus | undefined;
        if (!ack.ok || !status?.state) throw new Error(ack.error ?? "Wright could not check Studio's MCP server.");
        set({ status, key, at: Date.now(), error: null });
        return status;
      });
    running = { key, promise };
    try {
      return await promise;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : String(reason);
      set({ error: message });
      return null;
    } finally {
      if (running?.promise === promise) running = null;
      set({ checking: running !== null });
    }
  },
}));
