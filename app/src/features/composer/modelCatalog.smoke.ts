import assert from "node:assert/strict";
import type { OpenRouterModel } from "../../protocol/messages";
import { chatModels, cleanModelName, modelContextInfo, modelProviderLabel, modelRows } from "./modelCatalog";
import { formatContextLength, formatCost } from "../../lib/format";

const fixture = (id: string, overrides: Partial<OpenRouterModel> = {}): OpenRouterModel => ({
  id, name: id, provider: "Anthropic", createdAt: 100, contextLength: 200_000,
  inputModalities: ["text"], outputModalities: ["text"], supportsReasoning: false,
  pricing: { promptPer1M: null, cachedPromptPer1M: null, completionPer1M: null }, deprecated: false,
  ...overrides,
});
const catalog = [
  fixture("unknown", { createdAt: null }), fixture("old", { createdAt: 10 }),
  fixture("new", { createdAt: 200 }), fixture("invalid-date", { createdAt: NaN }),
  fixture("gpt", { provider: "openai", name: "OpenAI: GPT-5" }),
  fixture("gemini", { provider: "google", name: "Google: Gemini", inputModalities: ["text", "image", "video"] }),
  fixture("image-generator", { outputModalities: ["image", "text"] }),
  fixture("video-generator", { outputModalities: ["video"] }),
  fixture("transcriber", { inputModalities: ["audio"] }),
];
assert.equal(modelContextInfo(fixture("extended", {maxContextLength: 872_000})).value, 872_000);
assert.equal(modelContextInfo(fixture("input-only", {contextLength: null, maxInputTokens: 1_000_000})).label, "Input limit");
assert.equal(modelContextInfo(fixture("unknown", {contextLength: null})).status, "Limits unavailable");
assert.equal(modelContextInfo(fixture("cached", {metadata: {source: "fixture", status: "stale", fetchedAt: 1}})).status, "Cached specifications");
assert.equal(formatContextLength(1_050_000), "1.05M", "Preserve published window precision.");
const coding = chatModels(catalog, "openrouter");
assert.deepEqual(coding.map((entry) => entry.id), ["unknown", "old", "new", "invalid-date", "gpt", "gemini"]);
assert.equal(cleanModelName(catalog[4]!), "GPT-5");
assert.equal(modelProviderLabel(catalog[4]!), "OpenAI");
const options = { query: "", saved: ["new", "unavailable-saved-id"], savedOnly: false, newestFirst: true };
const newest = modelRows(coding, options);
assert.deepEqual(newest.map((entry) => entry.id), ["new", "old", "invalid-date", "unknown", "gemini", "gpt"]);
assert.deepEqual(modelRows(coding, { ...options, newestFirst: false }).map((entry) => entry.id),
  ["old", "new", "invalid-date", "unknown", "gemini", "gpt"]);
assert.deepEqual(modelRows(coding, { ...options, savedOnly: true }).map((entry) => entry.id), ["new"]);
assert.deepEqual(modelRows(coding, { ...options, query: "  GOOGLE " }).map((entry) => entry.id), ["gemini"]);
assert.deepEqual(modelRows(coding, { ...options, query: "unavailable" }), []);
assert.deepEqual(modelRows(coding, { ...options, saved: [], savedOnly: true }), []);
assert.equal(formatCost(null), "—", "Unknown rates must not be presented as free");
assert.equal(formatCost(0), "free");
assert.deepEqual(coding.map((entry) => entry.id), ["unknown", "old", "new", "invalid-date", "gpt", "gemini"], "Sorting must not mutate the host catalog");
console.log("Model catalog smoke passed: coding modalities, provider/age ordering, unknown dates, search and saved IDs.");
