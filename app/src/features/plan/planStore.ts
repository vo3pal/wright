/**
 * planStore: what this window knows about each game's plan. The index (notes,
 * sources, progress) lives here; a note's text lives in the editor that has it
 * open, which listens for that note's changes through `listenToPlan`.
 *
 * Deliberately free of the editor's code, so the plan's index can be kept up
 * to date without loading it.
 */
import { create } from "zustand";
import { hostClient } from "@/bridge/client";
import type { HostEvent, PlanIndex } from "@/protocol/messages";
import { homeNote } from "./planModel";

export type PlanEvent = Extract<HostEvent, { type: "plan" }>;

interface LocalDraft {
  title: string;
  text: string;
  /** Retry only against the exact revision we edited, never over someone else's changes. */
  reserved?: { path: string; epoch: string; version: number };
}

const OPEN_NOTES_KEY = "wright.plan.openNotes";

function rememberedNotes(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(OPEN_NOTES_KEY) ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, string> : {};
  } catch {
    return {};
  }
}

function rememberNote(key: string, note: string | null): void {
  try {
    const all = rememberedNotes();
    if (note) all[key] = note; else delete all[key];
    localStorage.setItem(OPEN_NOTES_KEY, JSON.stringify(all));
  } catch { /* best effort */ }
}

const listeners = new Map<string, Set<(event: PlanEvent) => void>>();
const editors = new Map<string, Set<() => Promise<void>>>();

/** Chat actions need the last keystroke, even when the editor's debounce has not fired yet. */
export function registerPlanEditor(key: string, flush: () => Promise<void>): () => void {
  const set = editors.get(key) ?? new Set();
  set.add(flush);
  editors.set(key, set);
  return () => {
    set.delete(flush);
    if (!set.size) editors.delete(key);
  };
}

export async function flushPlan(key: string): Promise<void> {
  await Promise.all(Array.from(editors.get(key) ?? [], (flush) => flush()));
  if (usePlanStore.getState().drafts[key]) throw new Error("Save the note before continuing.");
}

/** Hear every change to one plan: the editor uses it for the note it has open. */
export function listenToPlan(key: string, listener: (event: PlanEvent) => void): () => void {
  const set = listeners.get(key) ?? new Set();
  listeners.set(key, set);
  set.add(listener);
  return () => { set.delete(listener); };
}

export interface PlanState {
  indexes: Record<string, PlanIndex>;
  status: Record<string, "loading" | "ready" | "error">;
  errors: Record<string, string>;
  /** The note each plan is showing. */
  current: Record<string, string | null>;
  /** A first page awaiting creation, or an unsaved editor closed while the host was unavailable. */
  drafts: Record<string, LocalDraft | undefined>;
  draft: (key: string, value: LocalDraft | undefined) => void;
  applyHostEvent: (event: HostEvent) => void;
  /** Ask the host for a plan's index, through one of its places. */
  load: (projectId: string, key: string) => Promise<void>;
  show: (key: string, note: string | null) => void;
  /** A link from outside the panel (a `plan:` link in a reply), waiting for the panel to follow it. */
  link: { target: string; heading: string } | null;
  follow: (target: string, heading: string) => void;
  clearLink: () => void;
}

export const usePlanStore = create<PlanState>()((set, get) => ({
  indexes: {},
  status: {},
  errors: {},
  current: {},
  drafts: {},
  draft: (key, value) => set((state) => ({ drafts: { ...state.drafts, [key]: value } })),
  link: null,
  follow: (target, heading) => set({ link: { target, heading } }),
  clearLink: () => set({ link: null }),

  applyHostEvent: (event) => {
    if (event.type === "bootstrap") {
      // A new backend has not been asked yet; what is on screen stays until it answers.
      set({ status: {} });
      return;
    }
    if (event.type !== "plan") return;
    const { key } = event;
    if (event.index) {
      const index = event.index;
      set((state) => {
        const shown = state.current[key];
        const still = shown && index.notes.some((note) => note.path === shown) ? shown : homeNote(index.notes, shown ?? rememberedNotes()[key]);
        if (still === null) rememberNote(key, null);
        return { indexes: { ...state.indexes, [key]: index }, current: { ...state.current, [key]: still } };
      });
    }
    if (event.renamed && get().current[key] === event.renamed.from) {
      // A branch move can emit many renames before its final index. Keep this editor mounted.
      const { from, to } = event.renamed;
      const index = get().indexes[key];
      if (index) {
        const notes = index.notes.map((entry) => entry.path === from ? { ...entry, path: to } : entry);
        set((state) => ({ indexes: { ...state.indexes, [key]: { ...index, notes } }, current: { ...state.current, [key]: to } }));
        rememberNote(key, to);
      } else get().show(key, to);
    }
    if (event.removed && get().current[key] === event.removed) {
      set((state) => ({ current: { ...state.current, [key]: homeNote((state.indexes[key]?.notes ?? []).filter((note) => note.path !== event.removed)) } }));
    }
    for (const listener of listeners.get(key) ?? []) listener(event);
  },

  load: async (projectId, key) => {
    if (get().status[key] === "loading") return;
    set((state) => ({ status: { ...state.status, [key]: "loading" } }));
    try {
      const ack = await hostClient.request({ type: "plan", projectId, action: "open" });
      if (!ack.ok) throw new Error(ack.error ?? "Wright could not open this plan.");
      const index = ack.data as PlanIndex;
      set((state) => ({
        indexes: { ...state.indexes, [key]: index },
        status: { ...state.status, [key]: "ready" },
        current: { ...state.current, [key]: homeNote(index.notes, state.current[key] ?? rememberedNotes()[key]) },
      }));
    } catch (error) {
      set((state) => ({
        status: { ...state.status, [key]: "error" },
        errors: { ...state.errors, [key]: error instanceof Error ? error.message : "Wright could not open this plan." },
      }));
    }
  },

  show: (key, note) => {
    rememberNote(key, note);
    set((state) => ({ current: { ...state.current, [key]: note } }));
  },
}));
