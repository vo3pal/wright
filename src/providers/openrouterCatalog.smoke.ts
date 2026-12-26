import assert from "node:assert/strict";
import { OpenRouterAdapter, DeepSeekAdapter } from "./compatible.js";

const originalFetch = globalThis.fetch;
const requests: URL[] = [];
const requestOptions: Array<(RequestInit & { cache?: string }) | undefined> = [];
const coding = (id: string) => ({
  id,
  architecture: { input_modalities: ["text", "image", "video"], output_modalities: ["text"] },
  supported_parameters: ["tools", "reasoning"],
});
let rows: unknown[] = [
  coding("new-author/new-coder"),
  coding("google/gemini-pro"),
  { ...coding("google/image-generator"), architecture: { input_modalities: ["text"], output_modalities: ["text", "image"] } },
  { ...coding("studio/video-generator"), architecture: { input_modalities: ["text"], output_modalities: ["video"] } },
  { ...coding("studio/audio-generator"), architecture: { input_modalities: ["text"], output_modalities: ["text", "audio"] } },
  { ...coding("studio/embedding"), architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] } },
  { ...coding("studio/chat-only"), supported_parameters: ["temperature"] },
  { ...coding("studio/unknown-tools"), supported_parameters: undefined },
  { ...coding("studio/unknown-modalities"), architecture: undefined },
  { ...coding("studio/empty-outputs"), architecture: { input_modalities: ["text"], output_modalities: [] } },
  { ...coding("studio/audio-input-only"), architecture: { input_modalities: ["audio"], output_modalities: ["text"] } },
  { ...coding("studio/expired-coder"), expiration_date: "2020-01-01" },
];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  requests.push(url);
  requestOptions.push(init);
  // A newly released model has no programming-category ranking yet.
  const data = url.searchParams.has("category") ? rows.slice(1) : rows;
  return new Response(JSON.stringify({ data }), { headers: { "content-type": "application/json" } });
}) as typeof fetch;

try {
  const adapter = new OpenRouterAdapter({ apiKey: "test", displayName: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" });
  const models = await adapter.listModels(new AbortController().signal);
  assert.deepEqual(models.map((model) => model.id), ["new-author/new-coder", "google/gemini-pro"]);
  assert.deepEqual(models[0]!.inputModalities, ["text", "image", "video"], "vision inputs remain available");
  const query = requests[0]!.searchParams;
  assert.equal(query.has("category"), false, "new releases must not depend on programming-category rankings");
  assert.equal(query.get("output_modalities"), "text");
  assert.equal(query.get("sort"), "most-popular");
  assert.equal(query.has("limit"), false, "fetch the full catalog without a fixed model limit");
  assert.equal(query.has("offset"), false);
  assert.equal(requestOptions[0]?.cache, "no-store", "live discovery bypasses HTTP caches");
  rows = [...rows, coding("another-new-author/just-released")];
  assert.deepEqual((await adapter.listModels(new AbortController().signal)).map((model) => model.id),
    ["new-author/new-coder", "google/gemini-pro", "another-new-author/just-released"],
    "new authors and models appear on the next live fetch");
  rows = Array.from({ length: 1_205 }, (_, index) => coding(`author/model-${index}`));
  assert.equal((await adapter.listModels(new AbortController().signal)).length, 1_205, "no local catalog cap");
  rows = [{ id: "studio/chat-only", supported_parameters: [] }];
  assert.deepEqual(await adapter.listModels(new AbortController().signal), [], "never substitute an unfiltered catalog");

  rows = [{ id: "deepseek-chat" }];
  const native = new DeepSeekAdapter({ apiKey: "test", displayName: "DeepSeek", baseUrl: "https://api.deepseek.com" });
  assert.equal((await native.listModels(new AbortController().signal))[0]?.id, "deepseek-chat", "native catalogs need no OpenRouter metadata");
  assert.equal(requests.at(-1)!.search, "");
  console.log("OpenRouter catalog smoke: live releases, uncapped discovery, capability exclusions, vision inputs, and native catalogs passed.");
} finally {
  globalThis.fetch = originalFetch;
}
