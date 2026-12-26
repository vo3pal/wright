import type { ReasoningEffort } from "../agent/types.js";

export const REASONING_EFFORT_ORDER: readonly ReasoningEffort[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra", // Only explicit route metadata can advertise this Codex option.
];

export interface ReasoningCatalogMetadata {
  supported?: unknown;
  supported_efforts?: unknown;
  default_effort?: unknown;
  default_enabled?: unknown;
  mandatory?: unknown;
}

export interface ModelReasoningCapabilities {
  supportsReasoning: boolean;
  reasoningEfforts: ReasoningEffort[];
  defaultReasoningEffort: ReasoningEffort | null;
  reasoningMandatory: boolean;
}

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === "string" && REASONING_EFFORT_ORDER.includes(value as ReasoningEffort);
}

function ordered(values: Iterable<ReasoningEffort>): ReasoningEffort[] {
  const set = new Set(values);
  return REASONING_EFFORT_ORDER.filter((effort) => set.has(effort));
}

function inferredOpenAiCapabilities(model: string): ModelReasoningCapabilities | null {
  const id = model.toLowerCase().replace(/^openai\//, "");
  const optional = (efforts: ReasoningEffort[], fallback: ReasoningEffort): ModelReasoningCapabilities => ({
    supportsReasoning: true,
    reasoningEfforts: ordered(efforts),
    defaultReasoningEffort: fallback,
    reasoningMandatory: false,
  });
  const required = (efforts: ReasoningEffort[], fallback: ReasoningEffort): ModelReasoningCapabilities => ({
    supportsReasoning: true,
    reasoningEfforts: ordered(efforts),
    defaultReasoningEffort: fallback,
    reasoningMandatory: true,
  });

  if (/^gpt-6(?:\.\d+)?-(?:astra|sol)(?:-|$)/.test(id)) {
    return required(["low", "medium", "high", "xhigh", "max"], "medium");
  }
  const gptVersion = /^gpt-(\d+)(?:\.(\d+))?(?:-|$)/.exec(id);
  const gptMajor = gptVersion ? Number(gptVersion[1]) : 0;
  const gptMinor = gptVersion?.[2] ? Number(gptVersion[2]) : 0;
  if (gptMajor >= 6) {
    return optional(["none", "low", "medium", "high", "xhigh", "max"], "medium");
  }
  if (gptMajor === 5 && gptMinor >= 6) {
    return optional(["none", "low", "medium", "high", "xhigh", "max"], "medium");
  }
  if (/^gpt-5\.(?:5|4|2)-pro(?:-|$)/.test(id)) {
    return required(["medium", "high", "xhigh"], id.startsWith("gpt-5.5") ? "high" : "medium");
  }
  if (/^gpt-5-pro(?:-|$)/.test(id)) return required(["high"], "high");
  if (/^gpt-5\.(?:5|4|2)(?:-|$)/.test(id)) {
    return optional(["none", "low", "medium", "high", "xhigh"], id.startsWith("gpt-5.4") ? "none" : "medium");
  }
  if (/^gpt-5\.1(?:-|$)/.test(id)) {
    return optional(["none", "low", "medium", "high"], "none");
  }
  if (/^gpt-5(?:-|$)/.test(id)) {
    return required(["minimal", "low", "medium", "high"], "medium");
  }
  if (/^(?:o1|o3|o4)(?:-|$)/.test(id)) {
    return required(["low", "medium", "high"], "medium");
  }
  return null;
}

/** Fallback Claude capabilities used only when GET /v1/models capabilities are unavailable. */
export function claudeReasoningCapabilities(model: string): ModelReasoningCapabilities {
  const id = model.toLowerCase();
  const parsed = /claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:[-.](\d+))?(?:-|$)/.exec(id);
  const family = parsed?.[1] ?? "";
  const major = parsed ? Number(parsed[2]) : 0;
  const minor = parsed?.[3] ? Number(parsed[3]) : 0;
  const mythosPreview = /claude-mythos-preview/.test(id);
  const mandatory = mythosPreview
    || ((family === "fable" || family === "mythos") && major >= 5)
    || ((family === "opus" || family === "sonnet") && (major > 5 || (major === 5 && minor >= 5)));
  const adaptive = mythosPreview
    || major >= 6
    || (major === 5 && (family !== "haiku" || minor >= 5))
    || (major === 4 && minor >= 6 && (family === "opus" || family === "sonnet"));
  const xhigh = !mythosPreview && adaptive && !(major === 4 && minor === 6);
  const efforts: ReasoningEffort[] = adaptive
    ? ["low", "medium", "high", ...(xhigh ? ["xhigh" as const] : []), "max"]
    : ["low", "medium", "high"];
  return {
    supportsReasoning: true,
    reasoningEfforts: mandatory ? efforts : ["none", ...efforts],
    defaultReasoningEffort: ((family === "opus" || family === "haiku") && major === 5 && minor >= 5)
      ? "medium"
      : adaptive
        ? "high"
        : "none",
    reasoningMandatory: mandatory,
  };
}

/**
 * Converts provider catalog metadata into the exact selector contract. The
 * catalog wins; model-name inference is only for native OpenAI `/models`
 * responses, which do not include OpenRouter's richer `reasoning` object.
 */
export function resolveReasoningCapabilities(
  model: string,
  metadata: ReasoningCatalogMetadata | undefined,
  legacyAdvertised: boolean,
): ModelReasoningCapabilities {
  if (metadata) {
    if (metadata.supported === false) return {supportsReasoning: false, reasoningEfforts: [], defaultReasoningEffort: null, reasoningMandatory: false};
    const mandatory = metadata.mandatory === true;
    let efforts: ReasoningEffort[] = [];
    if (Array.isArray(metadata.supported_efforts)) {
      efforts = ordered(metadata.supported_efforts.filter(isReasoningEffort));
    }
    if (mandatory) {
      efforts = efforts.filter((effort) => effort !== "none");
    } else if (metadata.mandatory === false && efforts.length > 0 && !efforts.includes("none")) {
      efforts = ordered(["none", ...efforts]);
    }

    const declaredDefault = isReasoningEffort(metadata.default_effort)
      ? metadata.default_effort
      : null;
    const enabledDefault =
      declaredDefault && (!mandatory || declaredDefault !== "none") && (!efforts.length || efforts.includes(declaredDefault))
        ? declaredDefault
        : metadata.default_enabled === true
          ? efforts.find((effort) => effort === "medium") ?? efforts.find((effort) => effort !== "none") ?? null
          : mandatory
            ? efforts.find((effort) => effort !== "none") ?? null
            : efforts.includes("none") || !efforts.length ? "none" : efforts[0]!;

    return {
      supportsReasoning: true,
      reasoningEfforts: efforts,
      defaultReasoningEffort: enabledDefault,
      reasoningMandatory: mandatory,
    };
  }

  const inferred = inferredOpenAiCapabilities(model);
  if (inferred) return inferred;
  if (legacyAdvertised) {
    return {
      supportsReasoning: true,
      // A reasoning flag proves support, not which controls this route accepts.
      reasoningEfforts: [],
      defaultReasoningEffort: null,
      reasoningMandatory: false,
    };
  }
  return {
    supportsReasoning: false,
    reasoningEfforts: [],
    defaultReasoningEffort: null,
    reasoningMandatory: false,
  };
}

export function effectiveReasoningEffort(
  requested: ReasoningEffort | undefined,
  capabilities: ModelReasoningCapabilities,
): ReasoningEffort {
  if (!capabilities.supportsReasoning) return "none";
  const efforts = capabilities.reasoningEfforts;
  if (efforts.length === 0) {
    return capabilities.defaultReasoningEffort ?? (capabilities.reasoningMandatory ? "medium" : "none");
  }
  if (requested && efforts.includes(requested)) return requested;
  if (capabilities.defaultReasoningEffort && efforts.includes(capabilities.defaultReasoningEffort)) {
    return capabilities.defaultReasoningEffort;
  }
  return efforts[0] ?? "none";
}
