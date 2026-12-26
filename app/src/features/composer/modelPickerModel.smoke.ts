import assert from "node:assert/strict";
import type { OpenRouterModel } from "../../protocol/messages";
import { modelIdLabel } from "./modelCatalog";
import { EMPTY_PICKER_MEMORY, costPosition, isFreeModel, isNewModel, loadPickerMemory, modelRates, pickerSections, priceTier, rememberRecent, savePickerMemory } from "./modelPickerModel";

const fixture = (id: string, overrides: Partial<OpenRouterModel> = {}): OpenRouterModel => ({
  id, name: id, provider: "Anthropic", createdAt: 100, contextLength: 200_000,
  inputModalities: ["text"], outputModalities: ["text"], supportsReasoning: false,
  pricing: { promptPer1M: null, cachedPromptPer1M: null, completionPer1M: null }, deprecated: false,
  ...overrides,
});
const price = (promptPer1M: number | null, completionPer1M: number | null) => ({ pricing: { promptPer1M, completionPer1M, cachedPromptPer1M: null } });
const ids = (models: OpenRouterModel[]) => models.map((entry) => entry.id);

const catalog = [
  fixture("openai/gpt-6-luna", { provider: "OpenAI" }), fixture("anthropic/sonnet"), fixture("anthropic/opus"),
  fixture("google/gemini", { provider: "Google" }), fixture("deepseek/chat", { provider: "DeepSeek" }),
  fixture("meta-llama/llama:free", { provider: "Meta" }), fixture("x-ai/grok", { provider: "xAI" }),
];
const memory = { recent: ["anthropic/opus", "gone/model", "openai/gpt-6-luna", "google/gemini", "x-ai/grok"], saved: ["anthropic/opus", "x-ai/grok"], newestFirst: true };

const sections = pickerSections(catalog, { query: "", ...memory });
assert.deepEqual(sections.map((section) => section.id), ["recent", "saved", "all", "experimental"],
  "Sections keep their order, and one whose models all sit higher up is left out.");
assert.deepEqual(ids(sections[0]!.models), ["anthropic/opus", "openai/gpt-6-luna", "google/gemini"], "Recent keeps its order, skips ids that left the catalog and stops at three.");
assert.deepEqual(ids(sections[1]!.models), ["x-ai/grok"], "A saved model already under Recent is not repeated.");
assert.deepEqual(ids(sections[2]!.models), ["anthropic/sonnet", "deepseek/chat"]);
assert.deepEqual(ids(sections[3]!.models), ["meta-llama/llama:free"]);
const shown = sections.flatMap((section) => ids(section.models));
assert.equal(new Set(shown).size, shown.length, "Each model appears once.");
assert.equal(shown.length, catalog.length, "No model is dropped.");

const fresh = pickerSections(catalog, { query: "", ...EMPTY_PICKER_MEMORY });
assert.deepEqual(fresh.map((section) => [section.id, section.label]), [["all", "All models"], ["experimental", "Experimental"]]);
assert.equal(fresh[0]!.models.length, catalog.length - 1, "No hardcoded model is pinned above the live catalog.");

const small = catalog.slice(1, 5);
assert.deepEqual(pickerSections(small, { query: "", ...memory, saved: [] }).map((section) => [section.id, section.label]), [["all", null]],
  "A short catalog gets no Recent section, and a single group gets no heading.");

const found = pickerSections(catalog, { query: " ANTHROPIC ", ...memory });
assert.deepEqual(found.map((section) => [section.id, section.label]), [["results", null]], "A search is one flat list.");
assert.deepEqual(ids(found[0]!.models), ["anthropic/opus", "anthropic/sonnet"]);
assert.deepEqual(pickerSections(catalog, { query: "no such model", ...memory }), []);
assert.deepEqual(ids(catalog), ["openai/gpt-6-luna", "anthropic/sonnet", "anthropic/opus", "google/gemini", "deepseek/chat", "meta-llama/llama:free", "x-ai/grok"], "The catalog is not mutated.");

assert.equal(priceTier(fixture("a", price(0.27, 0.4))), 1);
assert.equal(priceTier(fixture("a", price(1.25, 10))), 2);
assert.equal(priceTier(fixture("a", price(3, 15))), 3);
assert.equal(priceTier(fixture("a", price(15, 75))), 4);
assert.equal(priceTier(fixture("a", price(1, 1))), 2, "Tier boundaries belong to the dearer tier.");
assert.equal(priceTier(fixture("a", price(null, 20))), 4, "One published rate is still a price.");
assert.equal(priceTier(fixture("a", price(null, null))), null, "An unknown price draws no meter.");
assert.equal(priceTier(fixture("a", price(0, 0))), null, "Free is a label, not the cheapest tier.");
assert(isFreeModel(fixture("a", price(0, 0))) && isFreeModel(fixture("author/model:free")));
assert(!isFreeModel(fixture("a", price(null, null))), "An unknown price is not free.");
assert(!isFreeModel(fixture("a", price(0, 2))));

const plan = fixture("a", { listPricing: price(15, 75).pricing });
assert.deepEqual(modelRates(plan), { rates: price(15, 75).pricing, kind: "list" }, "A plan's model shows the API price, named as such.");
assert.equal(modelRates(fixture("a", { ...price(3, 15), listPricing: price(15, 75).pricing }))?.kind, "charged", "What the provider bills comes first.");
assert.equal(modelRates(fixture("a")), null);
assert.equal(priceTier(plan), 4, "A list price still places a model on the meter.");
assert(!isFreeModel(plan));
assert.equal(costPosition(fixture("a")), null);
assert.equal(costPosition(fixture("a", price(0, 0))), null);
assert.equal(costPosition(fixture("a", price(0.01, 0.01))), 0);
assert.equal(costPosition(fixture("a", price(500, 500))), 1);
const cheap = costPosition(fixture("a", price(0.27, 0.4)))!, mid = costPosition(fixture("a", price(3, 15)))!, dear = costPosition(fixture("a", price(15, 75)))!;
assert(0 < cheap && cheap < mid && mid < dear && dear < 1, "Dearer models sit further along.");

const now = 1_800_000_000_000, day = 86_400_000;
assert(isNewModel(fixture("a", { createdAt: now - 29 * day }), now));
assert(!isNewModel(fixture("a", { createdAt: now - 31 * day }), now));
assert(!isNewModel(fixture("a", { createdAt: null }), now) && !isNewModel(fixture("a", { createdAt: NaN }), now));
assert(!isNewModel(fixture("a", { createdAt: now + day }), now), "A date in the future is a bad date, not a new model.");

assert.deepEqual(rememberRecent(["a", "b", "c"], "b"), ["b", "a", "c"]);
assert.equal(rememberRecent(Array.from({ length: 12 }, (_, index) => `m${index}`), "new").length, 8);
assert.deepEqual(rememberRecent(["a"], ""), ["a"]);

const values = new Map<string, string>([["wright.favoriteModels", JSON.stringify(["old-saved", 7])]]);
const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } };
assert.deepEqual(loadPickerMemory(storage, "openrouter"), { recent: [], saved: ["old-saved"], newestFirst: true }, "The earlier saved list carries over.");
savePickerMemory(storage, "openrouter", { recent: ["a"], saved: [], newestFirst: false });
savePickerMemory(storage, "chatgpt", { recent: ["b"], saved: ["b"], newestFirst: true });
assert.deepEqual(loadPickerMemory(storage, "openrouter"), { recent: ["a"], saved: [], newestFirst: false }, "Each provider keeps its own list, and an emptied saved list stays empty.");
assert.deepEqual(loadPickerMemory(storage, "chatgpt"), { recent: ["b"], saved: ["b"], newestFirst: true });
values.set("wright.modelPicker", "not json");
assert.deepEqual(loadPickerMemory(storage, "chatgpt").recent, [], "Unreadable storage is an empty memory, not an error.");

assert.equal(modelIdLabel("anthropic/claude-sonnet-5"), "claude-sonnet-5");
assert.equal(modelIdLabel("meta-llama/llama-4:free"), "llama-4");
assert.equal(modelIdLabel("qwen3-coder:30b"), "qwen3-coder:30b", "A local model's tag is part of its name.");
assert.equal(modelIdLabel(""), "");
console.log("Model picker smoke passed: sections, one row per model, search, price tiers, new marks, recents and per-provider memory.");
