import { create } from "zustand";

export interface ActivityUiState {
  open?: boolean;
  expanded?: boolean;
  wrap?: boolean;
  /** Wright undid this change. In-memory; Studio stays the truth. */
  reverted?: boolean;
}

interface ChatUiStore {
  activities: Record<string, ActivityUiState>;
  updateActivity: (activityId: string, patch: ActivityUiState) => void;
}

/** Interaction state is deliberately separate from replayable domain state. */
export const useChatUiStore = create<ChatUiStore>()((set) => ({
  activities: {},
  updateActivity: (activityId, patch) => set((state) => ({
    activities: {
      ...state.activities,
      [activityId]: { ...state.activities[activityId], ...patch },
    },
  })),
}));
