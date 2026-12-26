import type { ReasoningEffort } from "@/protocol/messages";

export const REASONING_EFFORT_LABELS: Record<ReasoningEffort, string> = {
  none: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultra: "Ultra",
};

/** For a row of efforts side by side, where "Extra High" would not fit. */
export const REASONING_EFFORT_SHORT_LABELS: Record<ReasoningEffort, string> = {
  none: "Off",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
};
