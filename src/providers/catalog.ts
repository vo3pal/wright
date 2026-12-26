import { resolveReasoningCapabilities, claudeReasoningCapabilities } from "../host/modelReasoning.js";
import type { ProviderId, ProviderModel } from "./types.js";

interface CatalogHints {
  name?: string;
  createdAt?: number | null;
  contextLength?: number | null;
  maxContextLength?: number | null;
  effectiveContextPercent?: number | null;
  autoCompactTokenLimit?: number | null;
  maxInputTokens?: number | null;
  maxOutputTokens?: number | null;
  thinkingMode?: ProviderModel["thinkingMode"];
  supportsEffortControl?: boolean;
  serviceTiers?: ProviderModel["serviceTiers"];
  defaultServiceTier?: ProviderModel["defaultServiceTier"];
  metadata?: ProviderModel["metadata"];
  inputModalities?: string[];
  outputModalities?: string[];
  pricing?: ProviderModel["pricing"];
  deprecated?: boolean;
  reasoning?: {
    supported?: unknown;
    supported_efforts?: unknown;
    default_effort?: unknown;
    default_enabled?: unknown;
    mandatory?: unknown;
  };
  supportedParameters?: string[];
}

const EMPTY_PRICING: ProviderModel["pricing"] = {
  promptPer1M: null,
  completionPer1M: null,
  cachedPromptPer1M: null,
};

function reasoningFor(provider: ProviderId, model: string, hints: CatalogHints) {
  if (hints.reasoning) return resolveReasoningCapabilities("", hints.reasoning, false);
  if (provider === "openrouter" || provider === "openai" || provider === "chatgpt") {
    return resolveReasoningCapabilities(
      // API model-name defaults cannot establish a subscription/gateway range.
      provider === "openai" ? model : "",
      hints.reasoning,
      hints.supportedParameters?.some((parameter) => parameter === "reasoning" || parameter === "include_reasoning") ?? false,
    );
  }
  const id = model.toLowerCase();
  if (provider === "anthropic") return claudeReasoningCapabilities(model);
  // Until the Antigravity CLI lists its own, every model it offers takes at least these thinking levels.
  if (provider === "antigravity") return { supportsReasoning: true, reasoningEfforts: ["low", "medium", "high"] as const, defaultReasoningEffort: "high" as const, reasoningMandatory: true };
  if (provider === "gemini") {
    const match = /gemini-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
    const major = match ? Number(match[1]) : 0;
    const minor = match?.[2] ? Number(match[2]) : 0;
    if (major >= 3 || (major === 2 && minor === 5)) {
      const pro = id.includes("pro");
      const budget = major === 2 && minor === 5;
      const originalPro = major === 3 && minor === 0 && pro;
      const lite = id.includes("flash-lite");
      const liteImage = lite && id.includes("image");
      const supportsMinimal = !budget && !pro && major === 3 && minor < 7;
      return {
        supportsReasoning: true,
        reasoningEfforts: liteImage ? ["minimal", "high"] as const : originalPro ? ["low", "high"] as const
          : budget ? pro ? ["low", "medium", "high"] as const : ["none", "low", "medium", "high"] as const
            : supportsMinimal ? ["minimal", "low", "medium", "high"] as const : ["low", "medium", "high"] as const,
        defaultReasoningEffort: !budget && lite ? "minimal" as const : pro || (major === 3 && minor === 0 && id.includes("flash")) ? "high" as const : "medium" as const,
        reasoningMandatory: !budget || pro,
      };
    }
  }
  if (provider === "zai") {
    const match = /^glm-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
    const major = match ? Number(match[1]) : 0;
    const minor = match?.[2] ? Number(match[2]) : 0;
    if (major >= 5 || (major === 4 && minor >= 5)) {
      const mandatory = major >= 6 || (major === 5 && minor >= 3);
      const effort = major >= 6 || (major === 5 && minor >= 2);
      return {
        supportsReasoning: true,
        reasoningEfforts: mandatory ? ["low", "high", "max"] as const : effort ? ["none", "high", "max"] as const : ["none", "high"] as const,
        defaultReasoningEffort: effort ? "max" as const : "high" as const,
        reasoningMandatory: mandatory,
      };
    }
  }
  if (provider === "kimi") {
    const match = /^kimi-k(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
    const major = match ? Number(match[1]) : 0;
    const minor = match?.[2] ? Number(match[2]) : 0;
    if (major >= 3) {
      return {
        supportsReasoning: true,
        reasoningEfforts: ["low", "high", "max"] as const,
        defaultReasoningEffort: "max" as const,
        reasoningMandatory: true,
      };
    }
    if (major === 2 && minor >= 5) {
      const mandatory = minor >= 7;
      return {
        supportsReasoning: true,
        reasoningEfforts: mandatory ? [] : ["none", "high"] as const,
        defaultReasoningEffort: "high" as const,
        reasoningMandatory: mandatory,
      };
    }
  }
  if (provider === "deepseek") {
    if (id === "deepseek-flash" || /^deepseek-v(?:[4-9]|\d{2,})(?:\.|-|$)/.test(id)) {
      return {
        supportsReasoning: true,
        reasoningEfforts: ["none", "low", "high", "max"] as const,
        defaultReasoningEffort: "high" as const,
        reasoningMandatory: false,
      };
    }
    if (id === "deepseek-reasoner") {
      return {
        supportsReasoning: true,
        reasoningEfforts: ["high"] as const,
        defaultReasoningEffort: "high" as const,
        reasoningMandatory: true,
      };
    }
    if (id === "deepseek-chat") {
      return {
        supportsReasoning: true,
        reasoningEfforts: ["none", "high"] as const,
        defaultReasoningEffort: "none" as const,
        reasoningMandatory: false,
      };
    }
  }
  return {
    supportsReasoning: false,
    reasoningEfforts: [] as const,
    defaultReasoningEffort: null,
    reasoningMandatory: false,
  };
}

export function providerModel(
  provider: ProviderId,
  providerName: string,
  id: string,
  hints: CatalogHints = {},
): ProviderModel {
  const reasoning = reasoningFor(provider, id, hints);
  return {
    id,
    name: hints.name?.trim() || id,
    provider: provider === "openrouter" && id.includes("/") ? id.split("/")[0]! : providerName,
    createdAt: hints.createdAt ?? null,
    contextLength: hints.contextLength ?? null,
    maxContextLength: hints.maxContextLength,
    effectiveContextPercent: hints.effectiveContextPercent,
    autoCompactTokenLimit: hints.autoCompactTokenLimit,
    maxInputTokens: hints.maxInputTokens ?? null,
    maxOutputTokens: hints.maxOutputTokens ?? null,
    thinkingMode: hints.thinkingMode,
    supportsEffortControl: hints.supportsEffortControl,
    serviceTiers: hints.serviceTiers,
    defaultServiceTier: hints.defaultServiceTier,
    metadata: hints.metadata ?? { source: "unknown", fetchedAt: Date.now(), status: "unknown" },
    inputModalities: hints.inputModalities?.length ? hints.inputModalities : ["text"],
    outputModalities: hints.outputModalities?.length ? hints.outputModalities : ["text"],
    supportsReasoning: reasoning.supportsReasoning,
    reasoningEfforts: [...reasoning.reasoningEfforts],
    defaultReasoningEffort: reasoning.defaultReasoningEffort,
    reasoningMandatory: reasoning.reasoningMandatory,
    pricing: hints.pricing ?? EMPTY_PRICING,
    deprecated: hints.deprecated ?? false,
  };
}

export function isTextGenerationModel(id: string): boolean {
  const value = id.toLowerCase();
  return !/(?:embedding|moderation|whisper|dall-e|gpt-image|sora|tts|realtime|transcri|audio-preview)/.test(value);
}

/** OpenRouter supplies capability metadata; do not guess from a model name.
 * Vision inputs remain useful for coding, but media generation and models
 * without tool calling cannot drive Wright's coding agent. */
export function isOpenRouterCodingModel(model: {
  architecture?: { input_modalities?: string[]; output_modalities?: string[] };
  supported_parameters?: string[];
}): boolean {
  const outputs = model.architecture?.output_modalities;
  return model.architecture?.input_modalities?.includes("text") === true
    && !!outputs?.length
    && outputs.every((modality) => modality === "text")
    && model.supported_parameters?.includes("tools") === true;
}
