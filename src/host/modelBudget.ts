import type { ProviderModel } from "../providers/types.js";

export function positiveLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Explicit overrides are ceilings. Unset input limits use the discovered model.
 * Separate-input providers do not pay the output reserve twice. */
export function modelRequestBudget(configuredInput: number | undefined, configuredOutput: number,
  model?: number | null | Pick<ProviderModel, "contextLength" | "maxContextLength" | "effectiveContextPercent" | "autoCompactTokenLimit" | "maxInputTokens" | "maxOutputTokens" | "metadata">) {
  const info = typeof model === "object" && model !== null ? model : { contextLength: model };
  const context = positiveLimit("maxContextLength" in info ? info.maxContextLength : undefined) ?? positiveLimit(info.contextLength);
  const input = "maxInputTokens" in info ? positiveLimit(info.maxInputTokens) : undefined;
  const output = "maxOutputTokens" in info ? positiveLimit(info.maxOutputTokens) : undefined;
  const window = context ?? (input ? input + (output ?? configuredOutput) : 64_000);
  const maxOutputTokens = Math.min(positiveLimit(configuredOutput) ?? 16_000, output ?? Infinity,
    context ? Math.max(1, Math.floor(context / 4)) : Infinity);
  const framingTokens = Math.min(2_000, Math.max(1, Math.floor(window * .02)));
  const percent = "effectiveContextPercent" in info ? positiveLimit(info.effectiveContextPercent) : undefined;
  const usableWindow = context && percent && percent <= 100 ? Math.floor(context * percent / 100) : context;
  const available = Math.max(1, Math.min(input ?? Infinity, usableWindow ? usableWindow - maxOutputTokens : input ?? window - maxOutputTokens) - framingTokens);
  const maxInputTokens = Math.min(positiveLimit(configuredInput) ?? Infinity, available);
  const compactAtTokens = Math.max(1, Math.min(
    Math.floor(Math.min(context ?? input ?? maxInputTokens, positiveLimit(configuredInput) ?? Infinity) * .8),
    Math.floor(maxInputTokens * .9),
    "autoCompactTokenLimit" in info ? positiveLimit(info.autoCompactTokenLimit) ?? Infinity : Infinity));
  return {
    maxInputTokens, maxOutputTokens, compactAtTokens,
    targetTokens: Math.max(1, Math.min(Math.floor(maxInputTokens * .8), Math.floor(compactAtTokens * .8))),
    contextLength: context ?? null, framingTokens,
    source: context || input ? "metadata" in info && info.metadata ? `${info.metadata.source}${info.metadata.status === "stale" ? " (stale)" : ""}` : "provider" : "conservative fallback (unknown model limits)",
    limitsKnown: !!(context || input), inputOverride: positiveLimit(configuredInput) ?? null,
  };
}
