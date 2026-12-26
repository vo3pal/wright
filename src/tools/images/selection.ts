import type { ToolParams } from "../../agent/types.js";

export type ImageProvider = "chatgpt" | "antigravity";
export type ImagePreference = ImageProvider | "auto";
export const IMAGE_PROVIDER_NAMES = { chatgpt: "ChatGPT", antigravity: "Nano Banana (Antigravity)" };
export const NANO_MAX_REFS = 3;

// Keep the existing subscription until the user opts into another plan.
export const imagePreference = (value: unknown): ImagePreference =>
  value === "auto" || value === "antigravity" ? value : "chatgpt";

/** Frozen when a run gets its tools: a settings change cannot redirect an approved prompt or reference. */
export interface ImageSelection {
  preference: ImagePreference;
  gptReady: boolean;
  nanoReady: boolean;
}

export function pickImageProvider(item: ToolParams, selection?: ImageSelection): ImageProvider {
  if (!selection) return "chatgpt";
  if (selection.preference !== "auto") return selection.preference;
  if (!selection.nanoReady || (Array.isArray(item.references) && item.references.length > NANO_MAX_REFS)) return "chatgpt";
  if (!selection.gptReady) return "antigravity";
  if (item.provider === "antigravity" || item.provider === "chatgpt") return item.provider;
  return item.kind === "picture" ? "antigravity" : "chatgpt";
}
