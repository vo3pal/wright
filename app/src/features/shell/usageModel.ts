/**
 * Presentation for the sidebar's account button and menu: which limit to
 * show at a glance, and how resets, ages and money read.
 */
import type { UsageSnapshot, UsageWindow } from "@/protocol/messages";

export type UsageTone = "normal" | "high" | "full";

/** The main-pool window closest to its limit. Per-model extras never lead. */
export function busiestWindow(windows: UsageWindow[]): UsageWindow | null {
  return windows.reduce<UsageWindow | null>((top, window) => {
    if (window.id.startsWith("extra")) return top;
    if (!top) return window;
    if (window.status === "rejected" && top.status !== "rejected") return window;
    if (top.status === "rejected" && window.status !== "rejected") return top;
    return (window.usedPercent ?? -1) > (top.usedPercent ?? -1) ? window : top;
  }, null);
}

export function windowTone(window: Pick<UsageWindow, "usedPercent" | "status"> | null): UsageTone {
  if (!window) return "normal";
  if (window.status === "rejected" || (window.usedPercent ?? 0) >= 100) return "full";
  if (window.status === "warning" || (window.usedPercent ?? 0) >= 80) return "high";
  return "normal";
}

/** Fraction of the spend limit used, when the provider has one. */
export function spendPercent(snapshot: UsageSnapshot): number | null {
  const spend = snapshot.spend;
  if (!spend?.limitUsd || spend.remainingUsd == null) return null;
  return Math.min(100, Math.max(0, ((spend.limitUsd - spend.remainingUsd) / spend.limitUsd) * 100));
}

export function usd(value: number): string {
  if (value > 0 && value < 0.01) return "<$0.01";
  return `$${value.toFixed(value >= 100 ? 0 : 2)}`;
}

/** "in 2h 14m", "in 3d 4h", "now". */
export function untilText(time: number, now = Date.now()): string {
  const minutes = Math.round((time - now) / 60_000);
  if (minutes <= 0) return "now";
  if (minutes < 60) return `in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ""}`;
  const days = Math.floor(hours / 24);
  return `in ${days}d${hours % 24 ? ` ${hours % 24}h` : ""}`;
}

const SHORT_LABEL: Record<string, string> = { five_hour: "5h", weekly: "weekly" };

/**
 * The muted line under the provider's name: plan and the tightest limit
 * ("Plus · 5h 34%"), or today's spend ("$1.24 today").
 */
export function usageSummary(snapshot: UsageSnapshot | null): string {
  if (!snapshot) return "";
  if (snapshot.kind === "spend") {
    const spend = snapshot.spend;
    const parts = [snapshot.plan, spend ? `${spend.estimated ? "~" : ""}${usd(spend.todayUsd)} today` : null];
    return parts.filter(Boolean).join(" · ");
  }
  const window = busiestWindow(snapshot.windows);
  const limit = window
    ? window.status === "rejected" ? "limit reached"
      : window.usedPercent !== null ? `${SHORT_LABEL[window.id] ?? window.label.toLowerCase()} ${Math.round(window.usedPercent)}%`
      : null
    : null;
  return [snapshot.plan, limit].filter(Boolean).join(" · ");
}

/** The ring's value and tone for the account button. */
export function ringState(snapshot: UsageSnapshot | null): { percent: number | null; tone: UsageTone } {
  if (!snapshot) return { percent: null, tone: "normal" };
  if (snapshot.kind === "spend") {
    const percent = spendPercent(snapshot);
    return { percent, tone: windowTone(percent === null ? null : { usedPercent: percent }) };
  }
  const window = busiestWindow(snapshot.windows);
  return { percent: window?.status === "rejected" ? 100 : window?.usedPercent ?? null, tone: windowTone(window) };
}

/** The credit balance worth showing: none for an empty balance. */
export function creditsValue(snapshot: UsageSnapshot | null): string | null {
  const credits = snapshot?.credits;
  if (credits?.unlimited) return "Unlimited";
  return credits?.balance && Number(credits.balance) !== 0 ? credits.balance : null;
}
