/**
 * The app's own slash commands answered in a chat: what was typed and what
 * came back, shown in the transcript after the turn that was newest when the
 * command ran. Nothing here reaches the host or the model, and a running task
 * carries on underneath. Kept for the session only.
 */
import { create } from "zustand";
import type { StatusRow } from "@/features/shell/statusRows";

export type CommandResult =
  | { kind: "text"; text: string; failed?: boolean }
  /** `refreshing`: the plan's usage is being asked for again; the rows are filled in once it answers. */
  | { kind: "status"; rows: StatusRow[]; refreshing?: boolean }
  | { kind: "commands" };

export interface CommandEntry {
  id: string;
  /** The message as sent, "/status" or "/goal pause". */
  text: string;
  /** The newest turn when the command ran, or null before any. */
  afterRunId: string | null;
  result: CommandResult;
  /** When it was answered, in ms. */
  at: number;
}

/** Older answers in a chat fall away past this many. */
const MAX_ENTRIES = 40;

interface CommandLogState {
  byThread: Record<string, CommandEntry[]>;
  add: (threadId: string, entry: Omit<CommandEntry, "id" | "at">) => string;
  update: (threadId: string, id: string, result: CommandResult) => void;
}

let sequence = 0;

export const useCommandLog = create<CommandLogState>()((set) => ({
  byThread: {},
  add: (threadId, entry) => {
    const id = `command:${Date.now().toString(36)}:${(sequence += 1)}`;
    set((state) => ({ byThread: { ...state.byThread, [threadId]: [...(state.byThread[threadId] ?? []), { ...entry, id, at: Date.now() }].slice(-MAX_ENTRIES) } }));
    return id;
  },
  update: (threadId, id, result) => set((state) => {
    const entries = state.byThread[threadId];
    if (!entries?.some((entry) => entry.id === id)) return state;
    return { byThread: { ...state.byThread, [threadId]: entries.map((entry) => entry.id === id ? { ...entry, result } : entry) } };
  }),
}));
