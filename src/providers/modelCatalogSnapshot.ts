import type { ProviderModel } from "./types.js";

// Exact IDs only. These dated snapshots supply specifications when discovery is
// unavailable; they never establish which models an account is allowed to use.
const ids = new Set(["gpt-6-luna", "gpt-6-sol", "gpt-6-astra", "gpt-6.1-sol"]);
const publishedAt = Date.parse("2026-10-06T00:00:00Z");
export const CODEX_CATALOG_SOURCE = "https://raw.githubusercontent.com/openai/codex/a956835d020762cb2b570053af06f643a11c0ecc/codex-rs/models-manager/models.json";

export function publishedModelFallback(model: ProviderModel, codexRoute = false, diagnostic?: string): ProviderModel {
  if (!ids.has(model.id)) return {...model, metadata: {...model.metadata,
    source: model.metadata?.source ?? "Provider catalog", fetchedAt: model.metadata?.fetchedAt ?? Date.now(),
    status: model.metadata?.status ?? "unknown", diagnostic}};
  return {...model, contextLength: codexRoute ? 272_000 : 1_050_000,
    maxContextLength: codexRoute ? 872_000 : undefined, effectiveContextPercent: codexRoute ? 95 : undefined,
    maxInputTokens: codexRoute ? null : 922_000, maxOutputTokens: codexRoute ? null : 128_000,
    metadata: {source: codexRoute ? CODEX_CATALOG_SOURCE : `https://developers.openai.com/api/docs/models/${model.id}.md`,
      fetchedAt: publishedAt, status: "stale", scope: codexRoute ? "route" : "model", diagnostic}};
}
