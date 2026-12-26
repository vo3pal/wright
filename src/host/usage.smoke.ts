import assert from "node:assert/strict";
import { OpenRouterAdapter } from "../providers/compatible.js";
import { translateClaudeLine } from "../providers/cli/claudeCode.js";
import {
  addToLedger, ledgerSpend, localDay, mergeClaudeRateLimit, parseAntigravityUsage, parseCodexHeaders, parseCodexUsage, parseOpenRouterKey, planName, toMillis, turnCost,
  type UsageLedger, type UsageReport, type UsageSnapshot,
} from "../providers/usage.js";
import { UsageService, type UsageState } from "./usage.js";

let failed = 0;
async function check(name: string, run: () => void | Promise<void>): Promise<void> {
  try { await run(); console.log(`  ok   - ${name}`); }
  catch (error) { failed++; console.error(`  FAIL - ${name}\n${error instanceof Error ? error.stack : String(error)}`); }
}

const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
const usage = (extra: Partial<import("../agent/types.js").TurnUsage> = {}) => ({
  promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, costUsd: 0, ...extra,
});

await check("times in seconds, milliseconds and ISO all become milliseconds", () => {
  assert.equal(toMillis(1_784_530_149), 1_784_530_149_000);
  assert.equal(toMillis(1_784_530_149_000), 1_784_530_149_000);
  assert.equal(toMillis("2026-11-06T03:59:59Z"), Date.parse("2026-11-06T03:59:59Z"));
  assert.equal(toMillis(null), null);
  assert.equal(toMillis("soon"), null);
});

await check("wham/usage maps the 5-hour and weekly windows, plan and credits", () => {
  const report = parseCodexUsage({
    plan_type: "plus",
    rate_limit: {
      allowed: true, limit_reached: false,
      primary_window: { used_percent: 34, limit_window_seconds: 18_000, reset_after_seconds: 3_600 },
      secondary_window: { used_percent: 58.26, limit_window_seconds: 604_800, reset_at: 1_784_530_149 },
    },
    additional_rate_limits: [{ limit_name: "Codex Spark", rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18_000 } } }],
    credits: { has_credits: true, unlimited: false, balance: "4.20" },
  }, NOW);
  assert.ok(report);
  assert.equal(report.plan, "Plus");
  assert.equal(report.source, "live");
  assert.deepEqual(report.windows.map((window) => [window.id, window.label, window.usedPercent]), [
    ["five_hour", "5-hour", 34], ["weekly", "Weekly", 58.3], ["extra0:five_hour", "Codex Spark · 5-hour", 5],
  ]);
  assert.equal(report.windows[0]!.resetsAt, NOW + 3_600_000);
  assert.equal(report.windows[1]!.resetsAt, 1_784_530_149_000);
  assert.deepEqual(report.credits, { balance: "4.20" });
});

await check("plan names: known keys are spelled out, names with capitals are kept", () => {
  assert.equal(planName("plus"), "Plus");
  assert.equal(planName("max_20x"), "Max 20x");
  assert.equal(planName("Google AI Pro"), "Google AI Pro");
  assert.equal(planName("  Google  AI Ultra "), "Google AI Ultra");
  assert.equal(planName(""), undefined);
});

await check("agy usage maps the Gemini group's windows and shows other groups once drawn on", () => {
  const bucket = (window: string, remaining: number, reset: string) => ({ window, remaining_fraction: remaining, reset_time: reset });
  const raw = (claude: number, reset: string) => ({ command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [bucket("weekly", 0.9896, "2026-12-09T18:45:19Z"), bucket("5h", 0.15, "2026-12-02T23:45:19Z")] },
    { name: "Claude and GPT models", buckets: [bucket("5h", claude, reset)] },
  ] } } });
  const fresh = parseAntigravityUsage(raw(1, "1970-01-01T00:00:00Z"));
  assert.ok(fresh);
  assert.deepEqual(fresh.windows.map((window) => [window.id, window.label, window.usedPercent, window.status]), [
    ["five_hour", "5-hour", 85, "warning"], ["weekly", "Weekly", 1, "allowed"],
  ]);
  assert.equal(fresh.windows[1]!.resetsAt, Date.parse("2026-12-09T18:45:19Z"));
  const used = parseAntigravityUsage(raw(0, "2026-12-02T20:00:00Z"));
  assert.deepEqual(used?.windows.at(-1), { id: "extra1:five_hour", label: "Claude and GPT · 5-hour", usedPercent: 100, resetsAt: Date.parse("2026-12-02T20:00:00Z"), status: "rejected" });
  assert.equal(parseAntigravityUsage({ status: "ERROR" }), null);
  assert.equal(parseAntigravityUsage("nope"), null);
});

await check("a reached limit is marked rejected, and junk is ignored", () => {
  const report = parseCodexUsage({ rate_limit: { limit_reached: true, primary_window: { used_percent: 100, limit_window_seconds: 18_000 }, secondary_window: null } }, NOW);
  assert.equal(report?.windows[0]?.status, "rejected");
  assert.equal(parseCodexUsage("<html>blocked</html>"), null);
  assert.equal(parseCodexUsage({ rate_limit: {} }), null);
});

await check("Gemini leads even when another group comes first, with distinct keys for unfamiliar buckets", () => {
  const buckets = ["daily", "season", "monthly"].map((window) => ({ window, remaining_fraction: 0.6 }));
  const report = parseAntigravityUsage({ command: { data: { groups: [
    { name: "Other models", buckets }, { name: "Gemini", buckets },
  ] } } });
  assert.equal(report?.windows[0]?.id, "daily");
  assert.equal(new Set(report?.windows.map((window) => window.id)).size, 6);
});

await check("x-codex headers give the same windows after a run", () => {
  const headers = new Headers({
    "x-codex-primary-used-percent": "12.5", "x-codex-primary-window-minutes": "300", "x-codex-primary-reset-at": "1784530149",
    "x-codex-secondary-used-percent": "81", "x-codex-secondary-window-minutes": "10080",
  });
  const report = parseCodexHeaders(headers, NOW);
  assert.equal(report?.source, "run");
  assert.deepEqual(report?.windows.map((window) => [window.id, window.usedPercent, window.status]), [["five_hour", 12.5, "allowed"], ["weekly", 81, "warning"]]);
  assert.equal(parseCodexHeaders(new Headers()), null);
});

await check("Claude's rate_limit_event becomes a translated event", () => {
  const line = JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", resetsAt: 1_790_578_200, rateLimitType: "five_hour" }, session_id: "s" });
  assert.deepEqual(translateClaudeLine(line), [{ type: "rate_limit", info: { status: "allowed", resetsAt: 1_790_578_200, rateLimitType: "five_hour" } }]);
  assert.deepEqual(translateClaudeLine(JSON.stringify({ type: "rate_limit_event", rate_limit_info: "bad" })), []);
});

await check("newer Claude Code reports every window with its utilization", () => {
  const windows = mergeClaudeRateLimit([], {
    status: "allowed", resetsAt: 1_790_578_200, rateLimitType: "five_hour",
    unifiedWindows: { five_hour: { utilization: 0.09, resetsAt: 1_790_578_200 }, seven_day: { utilization: 0.15, resetsAt: 1_791_036_000 } },
  });
  assert.deepEqual(windows.map((window) => [window.id, window.label, window.usedPercent, window.resetsAt]), [
    ["five_hour", "5-hour", 9, 1_790_578_200_000], ["weekly", "Weekly", 15, 1_791_036_000_000],
  ]);
  assert.equal(windows[0]!.status, "allowed");
});

await check("older Claude Code keeps the last percentage and updates status and reset", () => {
  const known = mergeClaudeRateLimit([], { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.86, resetsAt: 1_791_036_000 });
  assert.equal(known[0]!.usedPercent, 86);
  assert.equal(known[0]!.status, "warning");
  const later = mergeClaudeRateLimit(known, { status: "allowed", rateLimitType: "seven_day", resetsAt: 1_791_040_000 });
  assert.equal(later[0]!.usedPercent, 86);
  assert.equal(later[0]!.status, "allowed");
  assert.equal(later[0]!.resetsAt, 1_791_040_000_000);
  assert.equal(mergeClaudeRateLimit(known, { rateLimitType: "overage", status: "rejected" }).length, 1, "overage is not a plan window");
});

await check("a new Claude window clears a stale limit even when the event leads with a different window", () => {
  const blocked = mergeClaudeRateLimit([], { rateLimitType: "five_hour", status: "rejected", utilization: 1, resetsAt: 1_800_000_000 });
  const fresh = mergeClaudeRateLimit(blocked, {
    rateLimitType: "seven_day", status: "allowed",
    unifiedWindows: { five_hour: { utilization: 0.02, resetsAt: 1_800_018_000 }, seven_day: { utilization: 0.15 } },
  });
  assert.equal(fresh[0]?.usedPercent, 2);
  assert.notEqual(fresh[0]?.status, "rejected");
  assert.equal(blocked[0]?.status, "rejected");
});

await check("OpenRouter's key page gives real spend and the budget", () => {
  const report = parseOpenRouterKey({ data: {
    usage_daily: 1.24, usage_monthly: 18.6, limit: 100, limit_remaining: 74.5, limit_reset: "monthly", is_free_tier: false,
    effective_budget: { limit_usd: 50, remaining_usd: 31.4, reset_interval: "weekly", resets_at: "2026-11-23T00:00:00.000Z" },
  } });
  assert.deepEqual(report?.spend, {
    todayUsd: 1.24, monthUsd: 18.6, estimated: false, limitUsd: 50, remainingUsd: 31.4, limitReset: "weekly", resetsAt: Date.parse("2026-11-23T00:00:00.000Z"),
  });
  assert.equal(parseOpenRouterKey({ error: "nope" }), null);
});

await check("a response's cost: the provider's figure, else tokens times catalog price", () => {
  assert.deepEqual(turnCost(usage({ costUsd: 0.02, totalTokens: 10 }), null), { usd: 0.02, estimated: false });
  const pricing = { promptPer1M: 2, completionPer1M: 10, cachedPromptPer1M: 0.1 };
  const cost = turnCost(usage({ promptTokens: 1_000_000, cachedTokens: 500_000, completionTokens: 100_000, totalTokens: 1_100_000 }), pricing);
  assert.equal(cost?.estimated, true);
  assert.ok(Math.abs(cost!.usd - (1 + 0.05 + 1)) < 1e-9);
  assert.equal(turnCost(usage({ promptTokens: 10, totalTokens: 10 }), { promptPer1M: null, completionPer1M: null, cachedPromptPer1M: null }), null);
  assert.equal(turnCost(usage(), pricing), null);
});

await check("the ledger adds up today and this month and forgets old days", () => {
  const ledger: UsageLedger = { p: { "2026-01-01": { usd: 9, estimated: false } } };
  addToLedger(ledger, "p", { usd: 1, estimated: false }, NOW);
  addToLedger(ledger, "p", { usd: 0.5, estimated: true }, NOW);
  addToLedger(ledger, "p", { usd: 2, estimated: false }, NOW - 3 * 86_400_000);
  assert.equal(ledger.p!["2026-01-01"], undefined);
  const spend = ledgerSpend(ledger.p, NOW);
  assert.equal(spend.todayUsd, 1.5);
  assert.equal(spend.monthUsd, 3.5);
  assert.equal(spend.estimated, true);
  assert.equal(localDay(NOW).length, 10);
});

function service(kind: string, report: () => UsageReport | null | Promise<UsageReport | null>, state: UsageState = { snapshots: {}, ledger: {} }) {
  const emitted: UsageSnapshot[] = [];
  let now = NOW;
  let calls = 0;
  const instance = new UsageService({
    providerId: `${kind}-profile`, providerKind: kind, providerName: kind,
    adapter: { usage: async () => { calls++; return report(); } },
    state, save: () => undefined, emit: (snapshot) => emitted.push(snapshot), now: () => now,
  });
  return { instance, emitted, state, advance: (ms: number) => { now += ms; }, calls: () => calls };
}

await check("a subscription refresh stores live windows and throttles repeats", async () => {
  const live = service("chatgpt", () => ({ plan: "Pro", windows: [{ id: "five_hour", label: "5-hour", usedPercent: 40, resetsAt: null }], source: "live" }));
  const first = await live.instance.refresh();
  assert.equal(first.plan, "Pro");
  assert.equal(first.source, "live");
  assert.equal(first.kind, "subscription");
  assert.equal(first.fetchedAt, NOW);
  await live.instance.refresh();
  assert.equal(live.calls(), 1, "a second refresh within a minute does not ask again");
  await live.instance.refresh(true);
  assert.equal(live.calls(), 2);
  assert.equal(live.emitted.length, 3);
  assert.ok(live.state.snapshots["chatgpt-profile"], "the snapshot is saved under its profile");
});

await check("concurrent usage requests share the fresh answer rather than emitting stale limits", async () => {
  const live = service("chatgpt", () => ({ plan: "Pro", windows: [], source: "live" }));
  const snapshots = await Promise.all([live.instance.refresh(true), live.instance.refresh(), live.instance.refresh(true)]);
  assert.deepEqual(snapshots.map((snapshot) => snapshot.plan), ["Pro", "Pro", "Pro"]);
  assert.equal(live.calls(), 1);
  assert.equal(live.emitted.length, 1);
});

await check("a failed lookup keeps the last numbers and shows the note", async () => {
  let answer: UsageReport | null = { windows: [{ id: "weekly", label: "Weekly", usedPercent: 70, resetsAt: null }], source: "live" };
  const flaky = service("chatgpt", () => answer);
  await flaky.instance.refresh(true);
  answer = { windows: [], source: "live", note: "unreachable" };
  flaky.advance(5 * 60_000);
  const after = await flaky.instance.refresh(true);
  assert.equal(after.windows[0]!.usedPercent, 70);
  assert.equal(after.fetchedAt, NOW, "the age stays that of the real data");
  assert.equal(after.note, "unreachable");
  const thrown = service("chatgpt", () => { throw new Error("boom"); });
  assert.equal((await thrown.instance.refresh(true)).source, "none");
});

await check("Claude events fill the snapshot, with a note when no percentage came", () => {
  const claude = service("claude-code", () => null);
  claude.instance.recordClaudeRateLimit({ status: "allowed", rateLimitType: "five_hour", resetsAt: 1_790_578_200 });
  let current = claude.instance.current();
  assert.equal(current.source, "run");
  assert.equal(current.windows[0]!.usedPercent, null);
  assert.match(current.note ?? "", /2\.1\.283/);
  claude.instance.recordClaudeRateLimit({ unifiedWindows: { five_hour: { utilization: 0.4, resetsAt: 1_790_578_200 } } });
  claude.instance.setPlan("Max");
  current = claude.instance.current();
  assert.equal(current.windows[0]!.usedPercent, 40);
  assert.equal(current.note, undefined);
  assert.equal(current.plan, "Max");
  claude.advance(60_000);
  claude.instance.recordClaudeRateLimit({ rateLimitType: "overage", status: "rejected" });
  assert.equal(claude.instance.current().fetchedAt, NOW, "unrelated events cannot make old limits look fresh");
  claude.instance.recordTurn(usage({ costUsd: 5, totalTokens: 10 }), null);
  assert.deepEqual(claude.state.ledger, {}, "a subscription keeps no spend ledger");
});

await check("API-key spend comes from the ledger until the provider answers for today", async () => {
  let live: UsageReport | null = null;
  const spend = service("anthropic", () => live);
  spend.instance.recordTurn(usage({ promptTokens: 1_000_000, totalTokens: 1_000_000 }), { promptPer1M: 3, completionPer1M: 15, cachedPromptPer1M: null });
  let current = spend.instance.current();
  assert.equal(current.kind, "spend");
  assert.equal(current.source, "local");
  assert.equal(current.spend?.todayUsd, 3);
  assert.equal(current.spend?.estimated, true);
  live = { windows: [], spend: { todayUsd: 7, monthUsd: 20, estimated: false }, source: "live" };
  current = await spend.instance.refresh(true);
  assert.equal(current.source, "live");
  assert.equal(current.spend?.todayUsd, 7);
  spend.advance(86_400_000);
  assert.equal(spend.instance.current().source, "local", "yesterday's live figure is not today's");
});

await check("OpenRouter usage is asked of openrouter.ai only, never a custom base URL", async () => {
  const original = globalThis.fetch;
  const urls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(String(input));
    assert.equal(init?.redirect, "error");
    return new Response(JSON.stringify({ data: { usage_daily: 2, usage_monthly: 3 } }), { status: 200 });
  }) as typeof fetch;
  try {
    const proxied = new OpenRouterAdapter({ apiKey: "sk-or-test", baseUrl: "https://proxy.example.com/api/v1", displayName: "OpenRouter" });
    assert.equal(await proxied.usage(AbortSignal.timeout(1_000)), null);
    assert.equal(urls.length, 0);
    const direct = new OpenRouterAdapter({ apiKey: "sk-or-test", baseUrl: "https://openrouter.ai/api/v1", displayName: "OpenRouter" });
    const report = await direct.usage(AbortSignal.timeout(1_000));
    assert.equal(report?.spend?.todayUsd, 2);
    assert.deepEqual(urls, ["https://openrouter.ai/api/v1/key"]);
  } finally {
    globalThis.fetch = original;
  }
});

process.exit(failed === 0 ? 0 : 1);
