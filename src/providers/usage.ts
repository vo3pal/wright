/**
 * How much of a plan or budget the user has used, in one shape for every
 * provider. Subscriptions report windows (a 5-hour and a weekly limit);
 * API-key providers report spend. Nothing here is a credential: snapshots
 * hold numbers, plan names and times, and may be shown in the UI.
 *
 * The ChatGPT usage endpoint and Claude Code's rate-limit event are not
 * documented, so every parser here is lenient and returns what it can.
 */
import type { TurnUsage } from "../agent/types.js";

export type UsageStatus = "allowed" | "warning" | "rejected";

export interface UsageWindow {
  /** Stable key: "five_hour", "weekly", or a provider-specific one. */
  id: string;
  label: string;
  /** 0-100, or null when the provider gave a status but no number. */
  usedPercent: number | null;
  /** Unix milliseconds. */
  resetsAt: number | null;
  status?: UsageStatus;
}

export interface UsageSpend {
  todayUsd: number;
  monthUsd: number;
  /** Some of the total comes from token counts and catalog prices, not the provider's bill. */
  estimated: boolean;
  limitUsd?: number | null;
  remainingUsd?: number | null;
  /** "daily", "weekly", "monthly" when the provider resets the limit. */
  limitReset?: string | null;
  resetsAt?: number | null;
}

export interface UsageCredits {
  balance?: string;
  unlimited?: boolean;
}

/** What an adapter can say about its own account. */
export interface UsageReport {
  plan?: string;
  windows: UsageWindow[];
  spend?: UsageSpend;
  credits?: UsageCredits;
  /** "live" asked the provider just now; "run" came with a model response. */
  source: "live" | "run";
  note?: string;
}

export interface UsageSnapshot {
  providerId: string;
  providerKind: string;
  providerName: string;
  kind: "subscription" | "spend";
  plan?: string;
  windows: UsageWindow[];
  spend?: UsageSpend;
  credits?: UsageCredits;
  /** "local" means Wright added it up from its own runs. */
  source: "live" | "run" | "local" | "none";
  /** Unix milliseconds of the newest data, 0 when there is none yet. */
  fetchedAt: number;
  note?: string;
}

export const SUBSCRIPTION_KINDS = new Set(["chatgpt", "claude-code", "antigravity"]);

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const finite = (value: unknown): number | null => {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isFinite(number) ? number : null;
};

const percent = (value: number | null): number | null =>
  value === null ? null : Math.min(100, Math.max(0, Math.round(value * 10) / 10));

/** Seconds, milliseconds or an ISO string to Unix milliseconds. */
export function toMillis(value: unknown): number | null {
  if (typeof value === "string" && value.trim() && !/^\d+(\.\d+)?$/.test(value.trim())) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  const number = finite(value);
  if (number === null || number <= 0) return null;
  return number < 1e12 ? Math.round(number * 1_000) : Math.round(number);
}

/** "5-hour", "Weekly", "3-day" from a window length in seconds. */
export function windowLabel(seconds: number | null): string {
  if (!seconds || seconds <= 0) return "Limit";
  if (seconds === 604_800) return "Weekly";
  if (seconds % 86_400 === 0) return `${seconds / 86_400}-day`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}-hour`;
  return `${Math.round(seconds / 60)}-minute`;
}

function windowId(seconds: number | null, fallback: string): string {
  if (seconds === 18_000) return "five_hour";
  if (seconds === 604_800) return "weekly";
  return fallback;
}

// ─── ChatGPT (Codex) ──────────────────────────────────────────────────────────

function codexWindow(raw: unknown, fallbackId: string, now: number, prefix = ""): UsageWindow | null {
  if (!isRecord(raw)) return null;
  const used = percent(finite(raw.used_percent));
  const seconds = finite(raw.limit_window_seconds) ?? ((finite(raw.window_minutes) ?? 0) * 60 || null);
  const resetAfter = finite(raw.reset_after_seconds);
  const resetsAt = toMillis(raw.reset_at) ?? (resetAfter !== null ? now + resetAfter * 1_000 : null);
  if (used === null && resetsAt === null) return null;
  const id = windowId(seconds, fallbackId);
  return {
    id: prefix ? `${prefix}:${id}` : id,
    label: windowLabel(seconds),
    usedPercent: used,
    resetsAt,
    status: used !== null && used >= 100 ? "rejected" : used !== null && used >= 80 ? "warning" : "allowed",
  };
}

function codexWindows(rateLimit: unknown, now: number, prefix = "", name = ""): UsageWindow[] {
  if (!isRecord(rateLimit)) return [];
  const windows = [
    codexWindow(rateLimit.primary_window ?? rateLimit.primary, "primary", now, prefix),
    codexWindow(rateLimit.secondary_window ?? rateLimit.secondary, "secondary", now, prefix),
  ].filter((window): window is UsageWindow => window !== null);
  if (name) for (const window of windows) window.label = `${name} · ${window.label}`;
  if (rateLimit.limit_reached === true || rateLimit.allowed === false) {
    const worst = windows.reduce<UsageWindow | null>((top, window) => (window.usedPercent ?? 0) >= (top?.usedPercent ?? -1) ? window : top, null);
    if (worst) worst.status = "rejected";
  }
  return windows;
}

function codexCredits(raw: unknown): UsageCredits | undefined {
  if (!isRecord(raw)) return undefined;
  const balance = typeof raw.balance === "string" && raw.balance.trim() ? raw.balance.trim().slice(0, 40)
    : finite(raw.balance) !== null ? String(finite(raw.balance)) : undefined;
  const unlimited = raw.unlimited === true;
  if (!balance && !unlimited && raw.has_credits !== true) return undefined;
  return { ...(balance ? { balance } : {}), ...(unlimited ? { unlimited } : {}) };
}

const PLAN_NAMES: Record<string, string> = {
  free: "Free", go: "Go", plus: "Plus", pro: "Pro", team: "Team", business: "Business",
  enterprise: "Enterprise", edu: "Edu", max: "Max",
};

/** "plus" or "max_20x" becomes "Plus" or "Max 20x"; a name that already has capitals ("Google AI Pro") is kept as given. */
export function planName(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const key = trimmed.toLowerCase();
  if (Object.hasOwn(PLAN_NAMES, key)) return PLAN_NAMES[key];
  if (/[A-Z]/.test(trimmed)) return trimmed.slice(0, 40);
  return (key.charAt(0).toUpperCase() + key.slice(1)).replace(/_/g, " ").slice(0, 40);
}

// ─── Antigravity ──────────────────────────────────────────────────────────────

const AGY_WINDOW_SECONDS: Record<string, number> = { "5h": 18_000, weekly: 604_800, daily: 86_400 };

/**
 * The JSON `agy usage --json` prints. Each model group has a weekly and a
 * 5-hour bucket given as the fraction remaining. The Gemini group leads; the
 * others are extras, shown once they have been drawn on.
 */
export function parseAntigravityUsage(raw: unknown): UsageReport | null {
  const data = isRecord(raw) && isRecord(raw.command) && isRecord(raw.command.data) ? raw.command.data : null;
  const groups = data && Array.isArray(data.groups) ? data.groups.filter(isRecord) : [];
  if (!groups.length) return null;
  const named = (group: Json) => typeof group.name === "string" && group.name.trim() ? group.name.trim().slice(0, 40) : "Other models";
  const mainIndex = Math.max(0, groups.findIndex((group) => /gemini/i.test(named(group))));
  const windows: UsageWindow[] = [];
  const windowSeconds = (bucket: Json) => typeof bucket.window === "string" && Object.hasOwn(AGY_WINDOW_SECONDS, bucket.window)
    ? AGY_WINDOW_SECONDS[bucket.window]! : null;
  for (const [index, group] of groups.entries()) {
    const main = index === mainIndex;
    const raw = Array.isArray(group.buckets) ? group.buckets.filter(isRecord) : [];
    // Shortest window first, as the other subscriptions list them.
    raw.sort((a, b) => (windowSeconds(a) ?? Infinity) - (windowSeconds(b) ?? Infinity));
    const buckets = raw.flatMap((bucket, position) => {
      const remaining = finite(bucket.remaining_fraction);
      if (remaining === null) return [];
      const reset = toMillis(bucket.reset_time);
      const seconds = windowSeconds(bucket);
      const used = percent((1 - remaining) * 100);
      const id = windowId(seconds, seconds === 86_400 ? "daily" : `bucket${position}`);
      return [{
        id: main ? id : `extra${index}:${id}`,
        label: main ? windowLabel(seconds) : `${named(group).replace(/\s+models$/i, "")} · ${windowLabel(seconds)}`,
        usedPercent: used,
        // An untouched bucket reports the Unix epoch as its reset.
        resetsAt: reset && reset > 86_400_000 ? reset : null,
        status: used !== null && used >= 100 ? "rejected" : used !== null && used >= 80 ? "warning" : "allowed",
      } satisfies UsageWindow];
    });
    if (main) windows.unshift(...buckets);
    else if (buckets.some((window) => (window.usedPercent ?? 0) > 0 || window.resetsAt !== null)) windows.push(...buckets);
  }
  return windows.length ? { windows, source: "live" } : null;
}

/** The body of GET chatgpt.com/backend-api/wham/usage. */
export function parseCodexUsage(raw: unknown, now = Date.now()): UsageReport | null {
  if (!isRecord(raw)) return null;
  const windows = codexWindows(raw.rate_limit, now);
  if (Array.isArray(raw.additional_rate_limits)) {
    for (const [index, entry] of raw.additional_rate_limits.entries()) {
      if (!isRecord(entry)) continue;
      const name = [entry.limit_name, entry.title, entry.metered_feature, entry.id]
        .find((value): value is string => typeof value === "string" && value.trim() !== "")?.trim().slice(0, 40) ?? "Other";
      windows.push(...codexWindows(isRecord(entry.rate_limit) ? entry.rate_limit : entry, now, `extra${index}`, name));
    }
  }
  const credits = codexCredits(raw.credits);
  if (!windows.length && !credits) return null;
  return { plan: planName(raw.plan_type), windows, ...(credits ? { credits } : {}), source: "live" };
}

/** The x-codex-* headers ChatGPT may send with a model response. */
export function parseCodexHeaders(headers: { get(name: string): string | null }, now = Date.now()): UsageReport | null {
  const window = (slot: "primary" | "secondary") => {
    const used = headers.get(`x-codex-${slot}-used-percent`);
    if (used === null) return null;
    const minutes = finite(headers.get(`x-codex-${slot}-window-minutes`));
    return codexWindow({
      used_percent: used,
      limit_window_seconds: minutes !== null ? minutes * 60 : null,
      reset_at: headers.get(`x-codex-${slot}-reset-at`),
      reset_after_seconds: headers.get(`x-codex-${slot}-reset-after-seconds`),
    }, slot, now);
  };
  const windows = [window("primary"), window("secondary")].filter((entry): entry is UsageWindow => entry !== null);
  const credits = codexCredits({
    balance: headers.get("x-codex-credits-balance") ?? undefined,
    unlimited: headers.get("x-codex-credits-unlimited") === "true",
    has_credits: headers.get("x-codex-credits-has-credits") === "true",
  });
  if (!windows.length) return null;
  return { windows, ...(credits ? { credits } : {}), source: "run" };
}

// ─── Claude Code ──────────────────────────────────────────────────────────────

const CLAUDE_WINDOWS: Record<string, { id: string; label: string }> = {
  five_hour: { id: "five_hour", label: "5-hour" },
  seven_day: { id: "weekly", label: "Weekly" },
  seven_day_opus: { id: "weekly_opus", label: "Weekly · Opus" },
  seven_day_sonnet: { id: "weekly_sonnet", label: "Weekly · Sonnet" },
};

function claudeStatus(value: unknown): UsageStatus | undefined {
  if (value === "allowed") return "allowed";
  if (value === "allowed_warning") return "warning";
  if (value === "rejected") return "rejected";
  return undefined;
}

/** Claude reports utilization as a fraction of the limit. */
const claudePercent = (value: unknown): number | null => {
  const number = finite(value);
  return number === null ? null : percent(number * 100);
};

/**
 * Fold one `rate_limit_event.rate_limit_info` into the windows known so far.
 * Newer Claude Code sends every window with its utilization; older versions
 * name one window and give a status, and a percentage only near the limit.
 * A window keeps its last known percentage when an event carries none.
 */
export function mergeClaudeRateLimit(previous: UsageWindow[], info: unknown): UsageWindow[] {
  if (!isRecord(info)) return previous;
  const windows = new Map(previous.map((window) => [window.id, window]));
  let updated = false;
  const update = (key: string, data: { utilization?: unknown; resetsAt?: unknown; status?: UsageStatus }) => {
    if (!Object.hasOwn(CLAUDE_WINDOWS, key)) return;
    const known = CLAUDE_WINDOWS[key]!;
    const current = windows.get(known.id) ?? { ...known, usedPercent: null, resetsAt: null };
    const used = claudePercent(data.utilization);
    const resetsAt = toMillis(data.resetsAt);
    if (used === null && resetsAt === null && !data.status) return;
    updated = true;
    // A fresh reading supersedes a previous rejection even when another window owns the top-level status.
    const status = data.status ?? (used === null ? current.status : undefined);
    windows.set(known.id, {
      ...known,
      usedPercent: used ?? current.usedPercent,
      resetsAt: resetsAt ?? current.resetsAt,
      ...(status ? { status } : {}),
    });
  };
  if (isRecord(info.unifiedWindows)) {
    for (const [key, value] of Object.entries(info.unifiedWindows)) {
      if (isRecord(value)) update(key, { utilization: value.utilization, resetsAt: value.resetsAt, status: claudeStatus(value.status) });
    }
  }
  if (typeof info.rateLimitType === "string") {
    update(info.rateLimitType, { utilization: info.utilization, resetsAt: info.resetsAt, status: claudeStatus(info.status) });
  }
  if (!updated) return previous;
  const order = Object.values(CLAUDE_WINDOWS).map((entry) => entry.id);
  return [...windows.values()].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
}

// ─── OpenRouter ───────────────────────────────────────────────────────────────

/** The body of GET openrouter.ai/api/v1/key. */
export function parseOpenRouterKey(raw: unknown): UsageReport | null {
  const data = isRecord(raw) && isRecord(raw.data) ? raw.data : null;
  if (!data) return null;
  const today = finite(data.usage_daily);
  const month = finite(data.usage_monthly);
  if (today === null && month === null) return null;
  const budget = isRecord(data.effective_budget) ? data.effective_budget : null;
  const limit = finite(budget?.limit_usd) ?? finite(data.limit);
  const remaining = finite(budget?.remaining_usd) ?? finite(data.limit_remaining);
  const reset = budget?.reset_interval ?? data.limit_reset;
  return {
    plan: data.is_free_tier === true ? "Free tier" : undefined,
    windows: [],
    spend: {
      todayUsd: today ?? 0,
      monthUsd: month ?? 0,
      estimated: false,
      limitUsd: limit,
      remainingUsd: remaining,
      limitReset: typeof reset === "string" && reset.trim() ? reset.trim().slice(0, 20) : null,
      resetsAt: toMillis(budget?.resets_at),
    },
    source: "live",
  };
}

// ─── Local spend ledger ───────────────────────────────────────────────────────

export interface LedgerDay {
  usd: number;
  /** Part of this day's total was estimated from catalog prices. */
  estimated: boolean;
}

/** Provider profile → local day ("2026-11-20") → spend. */
export type UsageLedger = Record<string, Record<string, LedgerDay>>;

export interface TokenPricing {
  promptPer1M: number | null;
  completionPer1M: number | null;
  cachedPromptPer1M: number | null;
}

/**
 * What one model response cost. The provider's own figure wins; otherwise
 * tokens times the route's catalog price. Never a subscription's list price:
 * that is not what a request cost.
 */
export function turnCost(usage: TurnUsage, pricing: TokenPricing | null | undefined): LedgerDay | null {
  if (usage.costUsd > 0) return { usd: usage.costUsd, estimated: false };
  if (usage.totalTokens <= 0 && usage.promptTokens <= 0 && usage.completionTokens <= 0) return null;
  if (!pricing || pricing.promptPer1M === null || pricing.completionPer1M === null) return null;
  const cached = Math.min(usage.cachedTokens, usage.promptTokens);
  const usd = ((usage.promptTokens - cached) * pricing.promptPer1M
    + cached * (pricing.cachedPromptPer1M ?? pricing.promptPer1M)
    + usage.completionTokens * pricing.completionPer1M) / 1_000_000;
  return usd > 0 ? { usd, estimated: true } : null;
}

export function localDay(time: number): string {
  const date = new Date(time);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

const LEDGER_DAYS = 62;

export function addToLedger(ledger: UsageLedger, providerId: string, cost: LedgerDay, now = Date.now()): void {
  const days = ledger[providerId] ??= {};
  const key = localDay(now);
  const day = days[key] ?? { usd: 0, estimated: false };
  days[key] = { usd: day.usd + cost.usd, estimated: day.estimated || cost.estimated };
  const oldest = localDay(now - LEDGER_DAYS * 86_400_000);
  for (const existing of Object.keys(days)) if (existing < oldest) delete days[existing];
}

export function ledgerSpend(days: Record<string, LedgerDay> | undefined, now = Date.now()): UsageSpend {
  const today = localDay(now);
  const month = today.slice(0, 8);
  let todayUsd = 0, monthUsd = 0, estimated = false;
  for (const [key, day] of Object.entries(days ?? {})) {
    if (!key.startsWith(month)) continue;
    monthUsd += day.usd;
    if (key === today) todayUsd += day.usd;
    estimated ||= day.estimated;
  }
  return { todayUsd, monthUsd, estimated };
}
