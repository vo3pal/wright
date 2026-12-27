import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createBrandRegistry, modelBrandInitials, resolveModelBrand } from "./modelIcons";

const files = readdirSync(new URL("../../../node_modules/@lobehub/icons-static-svg/icons/", import.meta.url));
const registry = createBrandRegistry(Object.fromEntries(files.map((name) => [name, `/assets/${name}`])));
assert.ok(registry.size > 250, "discover the complete installed library");
for (const [author, icon] of [
  ["arcee-ai", "arcee"], ["allenai", "ai2"], ["microsoft", "microsoft"],
  ["nousresearch", "nousresearch"], ["inception", "inception"], ["liquid", "liquid"],
  ["ibm-granite", "ibm"], ["bytedance-seed", "bytedance"], ["moonshotai", "kimi"],
  ["x-ai", "grok"], ["z-ai", "zai"], ["xiaomi", "xiaomimimo"],
  ["anthropic", "claude"], ["01-ai", "yi"],
]) {
  const brand = resolveModelBrand({ id: `${author}/new-coding-model`, provider: author!, name: "New coding model" }, registry);
  assert.equal(brand?.src, registry.get(icon!)?.src, `${author} resolves to ${icon}`);
}
assert.equal(resolveModelBrand({ id: "nousresearch/llama-finetune", provider: "nousresearch", name: "Llama fine-tune" }, registry)?.src, registry.get("nousresearch")?.src);
assert.equal(resolveModelBrand({ id: "google/gemma-3", provider: "google", name: "Gemma" }, registry)?.src, registry.get("gemma")?.src);
assert.equal(resolveModelBrand({ id: "google/gemini-pro", provider: "google", name: "Gemini" }, registry)?.src, registry.get("gemini")?.src);
assert.equal(resolveModelBrand({ id: "new-author/metamorphic", provider: "new-author", name: "Metamorphic" }, registry), null);
assert.equal(modelBrandInitials({ id: "new-author/coder", provider: "new-author", name: "Coder" }), "NA");
assert.equal(registry.get("deepseek")?.monochrome, false);
assert.equal(registry.get("openai")?.monochrome, true);
assert.equal(resolveModelBrand({ id: "gpt-5.4", provider: "My custom endpoint", name: "GPT" }, registry)?.src, registry.get("openai")?.src);
for (const [id, provider, name, icon] of [
  ["gpt-5.2", "Codex", "GPT-5.2", "openai"], ["gpt-5.1-codex-max", "Codex", "GPT-5.1-Codex-Max", "openai"],
  ["sonnet", "Claude Code", "Sonnet", "claude"], ["default", "Claude Code", "Default (claude-sonnet-5)", "claude"],
]) {
  assert.equal(resolveModelBrand({ id: id!, provider: provider!, name: name! }, registry)?.src, registry.get(icon!)?.src, `${provider}'s ${name} shows ${icon}, not the program's own mark`);
}
for (const [id, name, icon] of [
  ["claude-opus-5.5", "Claude Opus 5.5", "claude"], ["gemini-4-neon", "Gemini 4 Neon", "gemini"],
  ["M26", "Claude Sonnet 5.5", "claude"], ["unknown-model", "Unknown", "antigravity"],
]) {
  assert.equal(resolveModelBrand({ id: id!, provider: "Antigravity", name: name! }, registry)?.src, registry.get(icon!)?.src, `Antigravity's ${name} shows ${icon}`);
}

const future = createBrandRegistry({ "futurebrand.svg": "/future.svg", "futurebrand-color.svg": "/future-color.svg", "futurebrand-text.svg": "/wordmark.svg" });
assert.equal(resolveModelBrand({ id: "futurebrand/new-model", provider: "futurebrand", name: "Future" }, future)?.src, "/future-color.svg", "new artwork needs no resolver change");
console.log(`Model icons smoke: ${registry.size} brands discovered; aliases, author precedence, themes, and future icons passed.`);
