import assert from "node:assert/strict";
import type { ThreadMeta, ThreadProvider } from "./protocol.js";
import { backfillThreadProviders, knownProfiles } from "./threadProvider.js";

const chat = (model: string | undefined, historyProviderId?: string | null, provider?: ThreadProvider) => ({
  meta: { id: "chat", projectId: "place:1", title: "chat", createdAt: 0, updatedAt: 0, archived: false, model, provider } as ThreadMeta,
  historyProviderId,
});

const profiles = knownProfiles(
  ["openrouter", "chatgpt", "antigravity", "gemini", "compatible"],
  { chatgpt: { providerKind: "chatgpt", providerName: "Codex" }, "compatible-01": { providerKind: "compatible", providerName: "Ollama" } },
  { providerId: "antigravity", provider: "antigravity", providerName: "Antigravity" },
);
assert.deepEqual(profiles.gemini, { kind: "gemini", name: "gemini" }, "a built-in profile's id is its kind");
assert.deepEqual(profiles.chatgpt, { kind: "chatgpt", name: "Codex" }, "a usage snapshot gives the profile's name");
assert.deepEqual(profiles["compatible-01"], { kind: "compatible", name: "Ollama" }, "a custom connection is known by its snapshot");
assert.deepEqual(profiles.antigravity, { kind: "antigravity", name: "Antigravity" }, "the profile in use comes from the config");
assert.equal(profiles.compatible, undefined, "\"compatible\" is a kind, never a built-in profile");
console.log("  ok - the host names built-in profiles, profiles that reported usage, and the one in use");

const catalogs = {
  antigravity: { models: [{ id: "gemini-4-neon" }, { id: "claude-opus-5.5" }] },
  gemini: { models: [{ id: "gemini-4-neon" }, { id: "gemini-3.6-flash" }] },
  chatgpt: { models: [{ id: "gpt-6.3-astra" }] },
  "compatible-99": { models: [{ id: "private-model" }] },
};
const given = (model: string | undefined, last?: string | null, provider?: ThreadProvider) => {
  const thread = chat(model, last, provider);
  backfillThreadProviders([thread], profiles, catalogs);
  return thread.meta.provider;
};

assert.deepEqual(given("gemini-4-neon", "antigravity"), { kind: "antigravity", name: "Antigravity" }, "two profiles list the model: the one that owned the history decides");
assert.deepEqual(given("gemini-4-neon", "gemini"), { kind: "gemini", name: "gemini" });
assert.deepEqual(given("gpt-6.3-astra", "antigravity"), { kind: "chatgpt", name: "Codex" },
  "a chat only opened after a switch carries the new profile's id, and its model still says where it ran");
assert.deepEqual(given("gpt-6.3-astra", "compatible-01"), { kind: "chatgpt", name: "Codex" });
assert.deepEqual(given("llama3", "compatible-01"), { kind: "compatible", name: "Ollama" }, "a profile with no catalog is taken at its word");
console.log("  ok - a saved chat's provider is its history's owner when the catalogs agree, else the one profile listing its model");

assert.equal(given("gemini-4-neon", null), undefined, "two profiles list the model and nothing chooses between them");
assert.equal(given("retired-model", "chatgpt"), undefined, "the owner's catalog does not list the model and no other does");
assert.equal(given("private-model", null), undefined, "the only profile listing the model is one the host cannot name");
assert.equal(given(undefined, "chatgpt"), undefined, "a chat with no model of its own has nothing to check");
assert.deepEqual(given("gpt-6.3-astra", "chatgpt", { kind: "openrouter", name: "OpenRouter" }), { kind: "openrouter", name: "OpenRouter" }, "a recorded provider is never replaced");
console.log("  ok - a chat that cannot be told stays unmarked, and a recorded provider is kept");
