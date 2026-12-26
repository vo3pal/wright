import { create } from "zustand";
import { normalizeAccessMode, type AccessMode } from "@/protocol/messages";

export type UiDensity = "compact" | "default" | "comfortable";
export type ChatWidth = "narrow" | "default" | "wide";
export type SendKey = "enter" | "mod-enter";
export type ReasoningDisplay = "auto" | "expanded" | "collapsed" | "hidden";
export type ChangeCardDefault = "collapsed" | "expanded";
export type ExpansionDefault = "collapsed" | "expanded";
export type TodoExpansionDefault = "smart" | "collapsed" | "expanded";
export type NotificationThreshold = 0 | 10 | 30 | 60;

export interface PreferenceValues {
  density: UiDensity;
  chatWidth: ChatWidth;
  sendKey: SendKey;
  autoFocusComposer: boolean;
  persistDrafts: boolean;
  autoFollow: boolean;
  reasoningDisplay: ReasoningDisplay;
  changeCardDefault: ChangeCardDefault;
  bulkCardDefault: ExpansionDefault;
  todoCardDefault: TodoExpansionDefault;
  playtestCardDefault: ExpansionDefault;
  showContextMeter: boolean;
  showEstimatedCost: boolean;
  /** The microphone in the composer, for dictating a message. */
  showVoiceButton: boolean;
  modelSwitchHistory: boolean;
  notificationCompleted: boolean;
  notificationAttention: boolean;
  notificationMinSeconds: NotificationThreshold;
  /** What new chats start with: Read only, Ask first, Auto or Full auto. */
  accessMode: AccessMode;
  /** Download signed Wright updates in the background and prompt to restart when ready. */
  autoDownloadUpdates: boolean;
}

interface PreferencesState extends PreferenceValues {
  setPreference: <K extends keyof PreferenceValues>(key: K, value: PreferenceValues[K]) => void;
  resetPreferences: () => void;
}

const STORAGE_KEY = "wright.preferences.v1";

export const DEFAULT_PREFERENCES: PreferenceValues = {
  density: "default",
  chatWidth: "default",
  sendKey: "enter",
  autoFocusComposer: true,
  persistDrafts: true,
  autoFollow: true,
  reasoningDisplay: "auto",
  changeCardDefault: "expanded",
  bulkCardDefault: "expanded",
  todoCardDefault: "smart",
  playtestCardDefault: "expanded",
  showContextMeter: true,
  showEstimatedCost: true,
  showVoiceButton: true,
  modelSwitchHistory: true,
  notificationCompleted: true,
  notificationAttention: true,
  notificationMinSeconds: 10,
  accessMode: "auto",
  autoDownloadUpdates: true,
};

function oneOf<T extends string | number>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.includes(value as T) ? (value as T) : fallback;
}

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function loadPreferences(): PreferenceValues {
  let stored: Partial<PreferenceValues> = {};
  try {
    stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<PreferenceValues>;
  } catch {}

  let legacyModelSwitchHistory = DEFAULT_PREFERENCES.modelSwitchHistory;
  try {
    legacyModelSwitchHistory = localStorage.getItem("wright.startWithHistory") !== "off";
  } catch {}

  return {
    density: oneOf(stored.density, ["compact", "default", "comfortable"], DEFAULT_PREFERENCES.density),
    chatWidth: oneOf(stored.chatWidth, ["narrow", "default", "wide"], DEFAULT_PREFERENCES.chatWidth),
    sendKey: oneOf(stored.sendKey, ["enter", "mod-enter"], DEFAULT_PREFERENCES.sendKey),
    autoFocusComposer: boolean(stored.autoFocusComposer, DEFAULT_PREFERENCES.autoFocusComposer),
    persistDrafts: boolean(stored.persistDrafts, DEFAULT_PREFERENCES.persistDrafts),
    autoFollow: boolean(stored.autoFollow, DEFAULT_PREFERENCES.autoFollow),
    reasoningDisplay: oneOf(stored.reasoningDisplay, ["auto", "expanded", "collapsed", "hidden"], DEFAULT_PREFERENCES.reasoningDisplay),
    // The former "preview" mode is now a full source view. Keep existing
    // collapsed preferences, and open every other saved view in full.
    changeCardDefault: stored.changeCardDefault === "collapsed" ? "collapsed" : "expanded",
    bulkCardDefault: oneOf(stored.bulkCardDefault, ["collapsed", "expanded"], DEFAULT_PREFERENCES.bulkCardDefault),
    todoCardDefault: oneOf(stored.todoCardDefault, ["smart", "collapsed", "expanded"], DEFAULT_PREFERENCES.todoCardDefault),
    playtestCardDefault: oneOf(stored.playtestCardDefault, ["collapsed", "expanded"], DEFAULT_PREFERENCES.playtestCardDefault),
    showContextMeter: boolean(stored.showContextMeter, DEFAULT_PREFERENCES.showContextMeter),
    showEstimatedCost: boolean(stored.showEstimatedCost, DEFAULT_PREFERENCES.showEstimatedCost),
    showVoiceButton: boolean(stored.showVoiceButton, DEFAULT_PREFERENCES.showVoiceButton),
    modelSwitchHistory: boolean(stored.modelSwitchHistory, legacyModelSwitchHistory),
    notificationCompleted: boolean(stored.notificationCompleted, DEFAULT_PREFERENCES.notificationCompleted),
    notificationAttention: boolean(stored.notificationAttention, DEFAULT_PREFERENCES.notificationAttention),
    notificationMinSeconds: oneOf(stored.notificationMinSeconds, [0, 10, 30, 60], DEFAULT_PREFERENCES.notificationMinSeconds),
    // The two-mode build saved "ask"; it reads as Read only.
    accessMode: normalizeAccessMode(stored.accessMode, DEFAULT_PREFERENCES.accessMode),
    autoDownloadUpdates: boolean(stored.autoDownloadUpdates, DEFAULT_PREFERENCES.autoDownloadUpdates),
  };
}

function savePreferences(values: PreferenceValues): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(values));
  } catch {}
}

export const usePreferencesStore = create<PreferencesState>()((set) => ({
  ...loadPreferences(),
  setPreference: (key, value) =>
    set((state) => {
      const next = { ...state, [key]: value } as PreferencesState;
      const values = Object.fromEntries(
        Object.keys(DEFAULT_PREFERENCES).map((preference) => [
          preference,
          next[preference as keyof PreferenceValues],
        ]),
      ) as unknown as PreferenceValues;
      savePreferences(values);
      return { [key]: value } as Pick<PreferencesState, typeof key>;
    }),
  resetPreferences: () => {
    savePreferences(DEFAULT_PREFERENCES);
    set(DEFAULT_PREFERENCES);
  },
}));
