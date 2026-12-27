/**
 * Pure row-status logic for the Providers settings list, kept asset-free so
 * smoke tests can verify it without bundling SVGs.
 */
import type { ProviderKind, ProviderSummary } from "@/bridge/providers";

export type ProviderStatus = "active" | "connected" | "signin" | "none";
export type ProviderRowStatus = ProviderStatus | "checking" | "check_error";
export type CliStatusCheckState = "idle" | "checking" | "ready" | "error";

const isCliKind = (kind: ProviderKind) => kind === "claude-code" || kind === "antigravity";
const isSubscriptionKind = (kind: ProviderKind) => kind === "chatgpt" || isCliKind(kind);

export function providerStatus(summary: ProviderSummary): ProviderStatus {
  if (summary.configured) return summary.active ? "active" : "connected";
  // A selected subscription with no session is one that expired or was signed out elsewhere.
  return summary.active && isSubscriptionKind(summary.kind) ? "signin" : "none";
}

/**
 * What one row in Settings -> Providers should show. A CLI provider whose first
 * status check has not answered yet must not flash "Sign in needed" or "Connect":
 * if the running host already has it working, show "In use"; otherwise show a
 * neutral checking/error state until the CLI reports its real sign-in state.
 */
export function providerRowStatus(
  summary: ProviderSummary,
  options: {
    cliKnown?: boolean;
    cliCheck?: CliStatusCheckState;
    canCheck?: boolean;
    activeWorking?: boolean;
  } = {},
): ProviderRowStatus {
  if (isCliKind(summary.kind) && !options.cliKnown) {
    if (summary.active && options.activeWorking) return "active";
    if (options.cliCheck === "error") return "check_error";
    if (options.cliCheck === "checking" || (options.cliCheck === "idle" && options.canCheck)) return "checking";
  }
  return providerStatus(summary);
}

export const STATUS_LABEL: Record<ProviderRowStatus, string> = {
  active: "In use",
  connected: "Connected",
  signin: "Sign in needed",
  none: "Not connected",
  checking: "Checking…",
  check_error: "Couldn’t check",
};
