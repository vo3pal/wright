/**
 * Keeps the active provider's usage snapshot: plan limits for a subscription,
 * spend for an API key. Snapshots are saved per provider profile so a switch
 * back shows the last numbers with their age instead of nothing.
 */
import type { TurnUsage } from "../agent/types.js";
import type { ProviderAdapter } from "../providers/types.js";
import {
  SUBSCRIPTION_KINDS, addToLedger, ledgerSpend, localDay, mergeClaudeRateLimit, turnCost,
  type TokenPricing, type UsageLedger, type UsageReport, type UsageSnapshot,
} from "../providers/usage.js";

export interface UsageState {
  snapshots: Record<string, UsageSnapshot>;
  ledger: UsageLedger;
}

export interface UsageServiceOptions {
  providerId: string;
  providerKind: string;
  providerName: string;
  adapter: Pick<ProviderAdapter, "usage">;
  /** Persisted by the caller; mutated in place. */
  state: UsageState;
  save: () => void;
  emit: (snapshot: UsageSnapshot) => void;
  now?: () => number;
  /** Least time between two live lookups the user did not ask for. */
  minIntervalMs?: number;
}

const LOCAL_SPEND_NOTE = "Added up from runs in Wright; other apps using this key are not included.";
const CLAUDE_PERCENT_NOTE = "Claude Code sends the percentage from version 2.1.283 on; this version reports only status and reset times.";

export class UsageService {
  private lastLive = 0;
  private inFlight: Promise<UsageSnapshot> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: UsageServiceOptions) {
    this.now = options.now ?? Date.now;
  }

  get kind(): UsageSnapshot["kind"] {
    return SUBSCRIPTION_KINDS.has(this.options.providerKind) ? "subscription" : "spend";
  }

  private get saved(): UsageSnapshot | undefined {
    return this.options.state.snapshots[this.options.providerId];
  }

  private identity() {
    const { providerId, providerKind, providerName } = this.options;
    return { providerId, providerKind, providerName, kind: this.kind };
  }

  private store(snapshot: UsageSnapshot): void {
    this.options.state.snapshots[this.options.providerId] = snapshot;
    this.options.save();
  }

  /** What the UI shows now. Spend falls back to Wright's own ledger when the provider has nothing fresher. */
  current(): UsageSnapshot {
    const saved = this.saved;
    const base: UsageSnapshot = { ...this.identity(), windows: [], source: "none", fetchedAt: 0, ...saved, ...this.identity() };
    if (this.kind === "subscription") return base;
    const now = this.now();
    if (saved?.source === "live" && saved.spend && localDay(saved.fetchedAt) === localDay(now)) return base;
    return {
      ...base,
      spend: { ...ledgerSpend(this.options.state.ledger[this.options.providerId], now), ...(saved?.spend?.limitUsd != null ? { limitUsd: saved.spend.limitUsd } : {}) },
      source: "local",
      fetchedAt: now,
      note: base.note ?? LOCAL_SPEND_NOTE,
    };
  }

  private apply(report: UsageReport): void {
    const previous = this.saved;
    const fresh = report.windows.length > 0 || report.spend !== undefined || report.credits !== undefined;
    this.store({
      ...this.identity(),
      plan: report.plan ?? previous?.plan,
      windows: report.windows.length ? report.windows : previous?.windows ?? [],
      spend: report.spend ?? (previous?.source === "live" ? previous.spend : undefined),
      credits: report.credits ?? previous?.credits,
      source: fresh ? report.source : previous?.source ?? "none",
      fetchedAt: fresh ? this.now() : previous?.fetchedAt ?? 0,
      ...(report.note ? { note: report.note } : {}),
    });
  }

  /** Ask the provider again. Without `force`, at most once per interval. */
  refresh(force = false): Promise<UsageSnapshot> {
    if (this.inFlight) return this.inFlight;
    const { adapter, minIntervalMs = 60_000 } = this.options;
    if (!adapter.usage || (!force && this.now() - this.lastLive < minIntervalMs)) {
      const snapshot = this.current();
      this.options.emit(snapshot);
      return Promise.resolve(snapshot);
    }
    this.inFlight = (async () => {
      this.lastLive = this.now();
      try {
        const report = await adapter.usage!(AbortSignal.timeout(20_000));
        if (report) this.apply(report);
      } catch {
        // A usage lookup never matters enough to surface as an error.
      }
      const snapshot = this.current();
      this.options.emit(snapshot);
      return snapshot;
    })().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  /** Add one model response to the day's spend. Subscriptions have no per-request price. */
  recordTurn(usage: TurnUsage, pricing: TokenPricing | null | undefined): void {
    if (this.kind === "subscription") return;
    const cost = turnCost(usage, pricing);
    if (!cost) return;
    addToLedger(this.options.state.ledger, this.options.providerId, cost, this.now());
    this.options.save();
  }

  /** Claude Code's `rate_limit_info`, seen during a run. */
  recordClaudeRateLimit(info: Record<string, unknown>): void {
    const previous = this.saved;
    const windows = mergeClaudeRateLimit(previous?.windows ?? [], info);
    if (!windows.length || windows === previous?.windows) return;
    const percentKnown = windows.some((window) => window.usedPercent !== null);
    this.store({
      ...this.identity(),
      plan: previous?.plan,
      windows,
      source: "run",
      fetchedAt: this.now(),
      ...(percentKnown ? {} : { note: CLAUDE_PERCENT_NOTE }),
    });
    this.options.emit(this.current());
  }

  /** The plan name when it is learned another way (Claude Code's sign-in status, Antigravity's session). */
  setPlan(plan: string | undefined, note?: string): void {
    if (!plan || (this.saved?.plan === plan && (!note || this.saved.note === note))) return;
    this.store({ ...this.current(), plan, ...(note ? { note } : {}) });
    this.options.emit(this.current());
  }

  get planKnown(): boolean {
    return !!this.saved?.plan;
  }

  /** A run finished: the numbers have moved. */
  runEnded(): Promise<UsageSnapshot> {
    return this.refresh(this.now() - this.lastLive >= 15_000);
  }
}
