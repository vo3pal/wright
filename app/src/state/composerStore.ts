/**
 * composerStore — per-thread drafts and the composer's local state.
 * Drafts persist per thread for the session; disk persistence is a
 * later shard with the SQLite database.
 */

import { create } from "zustand";
import type { AccessMode, MessageAttachment, MessageReference } from "@/protocol/messages";
import { usePreferencesStore } from "./preferencesStore";

export interface ComposerDraft {
  text: string;
  references: MessageReference[];
}

/** A file in the composer: uploading, ready to send, or failed. */
export interface ComposerAttachment {
  localId: string;
  name: string;
  kind: "image" | "text";
  bytes: number;
  /** A data URL for an image's thumbnail. */
  previewUrl?: string;
  /** Local preview of a passage mentioned from the transcript. */
  mentionText?: string;
  status: "uploading" | "ready" | "error";
  error?: string;
  /** The host's reference, once uploaded. */
  attachment?: MessageAttachment;
}

interface ComposerState {
  drafts: Record<string, ComposerDraft>;
  /** Attached files per chat, by draft key. Kept for the session only. */
  attachments: Record<string, ComposerAttachment[]>;
  updateAttachments: (chatKey: string, update: (current: ComposerAttachment[]) => ComposerAttachment[]) => void;
  /** Access mode per chat, by the same key as its draft. Unset chats use the default. */
  access: Record<string, AccessMode>;
  setAccess: (chatKey: string, mode: AccessMode) => void;
  setDraft: (threadId: string, draft: ComposerDraft) => void;
  clearDraft: (threadId: string) => void;
}

const DRAFTS_KEY = "wright.composerDrafts";

function isReference(value: unknown): value is MessageReference {
  if (!value || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    typeof item.projectId === "string" &&
    (item.kind === "plan" || (typeof item.dataModelId === "string" && typeof item.className === "string")) &&
    typeof item.path === "string" &&
    typeof item.name === "string" &&
    typeof item.parentPath === "string" &&
    typeof item.start === "number" &&
    typeof item.end === "number"
  );
}

function loadDrafts(): Record<string, ComposerDraft> {
  if (!usePreferencesStore.getState().persistDrafts) return {};
  try {
    const value = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const drafts: Record<string, ComposerDraft> = {};
    for (const [key, stored] of Object.entries(value)) {
      if (typeof stored === "string") drafts[key] = { text: stored, references: [] };
      else if (stored && typeof stored === "object") {
        const candidate = stored as Record<string, unknown>;
        if (typeof candidate.text === "string") {
          drafts[key] = {
            text: candidate.text,
            references: Array.isArray(candidate.references)
              ? candidate.references.filter(isReference)
              : [],
          };
        }
      }
    }
    return drafts;
  } catch {
    return {};
  }
}

function saveDrafts(drafts: Record<string, ComposerDraft>): void {
  if (!usePreferencesStore.getState().persistDrafts) return;
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch {}
}

export const useComposerStore = create<ComposerState>()((set) => ({
  drafts: loadDrafts(),
  attachments: {},
  updateAttachments: (chatKey, update) => set((state) => {
    const next = update(state.attachments[chatKey] ?? []);
    const attachments = { ...state.attachments };
    if (next.length) attachments[chatKey] = next;
    else delete attachments[chatKey];
    return { attachments };
  }),
  access: {},
  setAccess: (chatKey, mode) => set((state) => ({ access: { ...state.access, [chatKey]: mode } })),
  setDraft: (threadId, draft) =>
    set((state) => {
      const drafts = { ...state.drafts, [threadId]: draft };
      saveDrafts(drafts);
      return { drafts };
    }),
  clearDraft: (threadId) =>
    set((state) => {
      const drafts = { ...state.drafts };
      delete drafts[threadId];
      saveDrafts(drafts);
      return { drafts };
    }),
}));

usePreferencesStore.subscribe((state, previous) => {
  if (state.persistDrafts === previous.persistDrafts) return;
  try {
    if (state.persistDrafts) saveDrafts(useComposerStore.getState().drafts);
    else localStorage.removeItem(DRAFTS_KEY);
  } catch {}
});
