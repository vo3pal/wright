import type { OpenRouterModel } from "../../protocol/messages";

/** Use the same advertised capacity as the request budget and composer meter. */
export function modelContextInfo(model: OpenRouterModel) {
  const value = model.maxContextLength ?? model.contextLength ?? model.maxInputTokens ?? null;
  const label = model.maxContextLength || model.contextLength ? "Context window" : model.maxInputTokens ? "Input limit" : "Context window";
  const source = model.metadata?.source ?? "";
  const origin = source === "MODEL_METADATA_OVERRIDES" ? "Configured limits"
    : source === "ChatGPT account model catalog" ? "Account catalog"
    : source.startsWith("https://developers.openai.com/") ? "Official OpenAI docs"
    : source.includes("openai/codex/") ? "Published Codex catalog"
    : "Provider catalog";
  return {value, label, origin, status: value === null ? "Limits unavailable" : model.metadata?.status === "stale" ? "Cached specifications" : model.metadata?.status === "verified" ? origin : "Unverified specifications",
    defaultWindow: model.maxContextLength && model.contextLength && model.maxContextLength !== model.contextLength ? model.contextLength : null};
}

export function modelProviderLabel(model: OpenRouterModel): string {
  const prefix = model.name.match(/^([^:]+):\s/);
  if (prefix) return prefix[1]!.trim();
  const labels: Record<string, string> = {
    openai: "OpenAI", deepseek: "DeepSeek", nvidia: "NVIDIA", xai: "xAI", "x-ai": "xAI",
    "z-ai": "Z.ai", zai: "Z.ai", moonshotai: "Moonshot AI", "meta-llama": "Meta",
    minimax: "MiniMax", stepfun: "StepFun", "bytedance-seed": "ByteDance", "arcee-ai": "Arcee AI",
  };
  const provider = model.provider.trim();
  return labels[provider.toLowerCase()] ?? provider.replace(/(^|[-_\s]+)([a-z])/g, (_, space: string, letter: string) => `${space ? " " : ""}${letter.toUpperCase()}`);
}

export function cleanModelName(model: OpenRouterModel): string {
  const name = model.name.trim();
  const prefix = `${modelProviderLabel(model)}:`;
  return name.toLowerCase().startsWith(prefix.toLowerCase()) ? name.slice(prefix.length).trim() : name;
}

/** A readable stand-in for a model's name while its catalog entry has not arrived. */
export function modelIdLabel(id: string): string {
  const slug = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return slug.replace(/:free$/i, "");
}

/**
 * Optional recommended-model overrides. Kept empty by default so Wright never
 * pins outdated models above newer ones returned by a provider's live catalog.
 */
export const TESTED_MODELS = new Set<string>();

export type ModelTier = "tested" | "standard" | "experimental";

/** Free, stealth and router-chosen models change without notice. */
export function modelTier(model: Pick<OpenRouterModel, "id">): ModelTier {
  const id = model.id.toLowerCase();
  if (id.endsWith(":free") || id.startsWith("stealth/") || id === "openrouter/free" || id.startsWith("openrouter/")) return "experimental";
  const bare = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return TESTED_MODELS.has(bare) ? "tested" : "standard";
}

/** The host additionally requires tool support for OpenRouter's coding catalog. */
export function chatModels(models: OpenRouterModel[], provider: string): OpenRouterModel[] {
  return models.filter((entry) => entry.outputModalities.includes("text") &&
    (provider !== "openrouter" || (entry.inputModalities.includes("text") &&
      entry.outputModalities.every((modality) => modality === "text"))));
}

export function modelRows(models: OpenRouterModel[], options: {
  query: string;
  saved: string[];
  savedOnly: boolean;
  newestFirst: boolean;
}): OpenRouterModel[] {
  const search = options.query.trim().toLowerCase();
  const date = (entry: OpenRouterModel) => entry.createdAt && Number.isFinite(entry.createdAt) ? entry.createdAt : null;
  return models.filter((entry) => (!options.savedOnly || options.saved.includes(entry.id)) &&
    (!search || `${entry.name} ${entry.id} ${entry.provider}`.toLowerCase().includes(search)))
    .sort((a, b) => {
      // Tested models lead and experimental ones trail.
      const rank = (entry: OpenRouterModel) => ({ tested: 0, standard: 1, experimental: 2 })[modelTier(entry)];
      const tier = rank(a) - rank(b);
      if (tier) return tier;
      const author = modelProviderLabel(a).localeCompare(modelProviderLabel(b), undefined, { sensitivity: "base" });
      if (author) return author;
      const aDate = date(a), bDate = date(b);
      // Unknown release dates stay last in either direction.
      if (aDate === null && bDate !== null) return 1;
      if (bDate === null && aDate !== null) return -1;
      return (aDate !== null && bDate !== null ? (aDate - bDate) * (options.newestFirst ? -1 : 1) : 0)
        || Number(a.deprecated) - Number(b.deprecated)
        || cleanModelName(a).localeCompare(cleanModelName(b), undefined, { sensitivity: "base", numeric: true })
        || a.id.localeCompare(b.id);
    });
}
