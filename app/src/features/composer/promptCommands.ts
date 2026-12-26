/**
 * The slash commands the host knows: built-in prompts, enabled skills and the
 * user's own files. Asked for when a command list opens, and kept for a few
 * seconds so typing does not ask again on every letter.
 */
import { create } from "zustand";
import { hostClient } from "@/bridge/client";
import type { PromptCommandInfo, PromptCommandState } from "@/protocol/messages";

const FRESH_MS = 5_000;
const NONE: PromptCommandInfo[] = [];

interface PromptCommandsStore {
  commands: PromptCommandInfo[];
  problems: string[];
  userDir: string | null;
  fetchedAt: number;
  loading: boolean;
  /** Ask the host again unless the answer is fresh. `force` asks regardless (a file was just added). */
  refresh: (force?: boolean) => Promise<void>;
}

export const usePromptCommands = create<PromptCommandsStore>()((set, get) => ({
  commands: NONE,
  problems: [],
  userDir: null,
  fetchedAt: 0,
  loading: false,
  refresh: async (force = false) => {
    if (get().loading || (!force && Date.now() - get().fetchedAt < FRESH_MS)) return;
    set({ loading: true });
    try {
      const ack = await hostClient.request({ type: "get_commands" });
      const state = ack.ok ? ack.data as PromptCommandState | undefined : undefined;
      // A host that cannot answer leaves the last list in place.
      if (state && Array.isArray(state.commands)) set({ commands: state.commands, problems: state.problems ?? [], userDir: state.userDir ?? null, fetchedAt: Date.now() });
    } catch {
      // The app's own commands still work without the host's.
    } finally {
      set({ loading: false });
    }
  },
}));
