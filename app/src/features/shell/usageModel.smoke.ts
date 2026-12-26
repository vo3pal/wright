import assert from "node:assert/strict";
import type { UsageSnapshot } from "@/protocol/messages";
import { busiestWindow, creditsValue, ringState, untilText, usageSummary, usd } from "./usageModel";

const NOW = 1_800_000_000_000;
const base: UsageSnapshot = { providerId: "p", providerKind: "chatgpt", providerName: "ChatGPT", kind: "subscription", windows: [], source: "live", fetchedAt: NOW };

const fiveHour = { id: "five_hour", label: "5-hour", usedPercent: 34, resetsAt: NOW + 2 * 3_600_000 + 14 * 60_000 };
const weekly = { id: "weekly", label: "Weekly", usedPercent: 58, resetsAt: NOW + 4 * 86_400_000 };
const extra = { id: "extra0:five_hour", label: "Spark · 5-hour", usedPercent: 99, resetsAt: null };

assert.equal(busiestWindow([fiveHour, weekly, extra])?.id, "weekly", "per-model extras never lead");
assert.equal(busiestWindow([{ ...fiveHour, status: "rejected" as const }, weekly])?.id, "five_hour", "a reached limit leads");
assert.equal(usageSummary({ ...base, plan: "Plus", windows: [fiveHour, weekly] }), "Plus · weekly 58%");
assert.equal(usageSummary({ ...base, plan: "Plus", windows: [{ ...fiveHour, status: "rejected" }] }), "Plus · limit reached");
assert.equal(usageSummary({ ...base, windows: [], fetchedAt: 0, source: "none" }), "", "no placeholder text before the first answer");
assert.equal(usageSummary({ ...base, kind: "spend", spend: { todayUsd: 1.236, monthUsd: 9, estimated: true } }), "~$1.24 today");
assert.deepEqual(ringState({ ...base, windows: [{ ...weekly, usedPercent: 85 }] }), { percent: 85, tone: "high" });
assert.deepEqual(ringState({ ...base, kind: "spend", spend: { todayUsd: 1, monthUsd: 1, estimated: false, limitUsd: 10, remainingUsd: 0 } }), { percent: 100, tone: "full" });
assert.deepEqual(ringState({ ...base, windows: [{ ...fiveHour, usedPercent: null }] }), { percent: null, tone: "normal" });
assert.equal(untilText(fiveHour.resetsAt, NOW), "in 2h 14m");
assert.equal(untilText(weekly.resetsAt, NOW), "in 4d");
assert.equal(untilText(NOW - 1, NOW), "now");
assert.equal(usd(0.004), "<$0.01");
assert.equal(usd(123.4), "$123");
assert.equal(creditsValue({ ...base, credits: { balance: "4.20" } }), "4.20");
assert.equal(creditsValue({ ...base, credits: { balance: "0" } }), null, "an empty balance is not worth a line");
assert.equal(creditsValue({ ...base, credits: { balance: "0.00" } }), null);
assert.equal(creditsValue({ ...base, credits: { unlimited: true } }), "Unlimited");
assert.equal(creditsValue(base), null);
console.log("  ok   - usage presentation");
