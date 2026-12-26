import { emptyUsage, type ProviderUsage } from "./types.js";

export function nativeCompactionResult(raw: unknown): {items: Record<string, unknown>[]; usage?: ProviderUsage} {
  if (!raw || typeof raw !== "object") throw new Error("Invalid native compaction response.");
  const body = raw as {output?: unknown; usage?: Record<string, any>};
  if (!Array.isArray(body.output) || !body.output.length || !body.output.every((item) => item && typeof item === "object" && !Array.isArray(item)) ||
    !body.output.some((item) => item.type === "compaction" && typeof item.encrypted_content === "string" && item.encrypted_content.length > 0)) throw new Error("Native compaction returned no canonical checkpoint.");
  const u = body.usage;
  return {items: body.output, ...(u ? {usage: {...emptyUsage(), promptTokens: u.input_tokens ?? 0,
    completionTokens: u.output_tokens ?? 0, totalTokens: u.total_tokens ?? 0,
    cachedTokens: u.input_tokens_details?.cached_tokens ?? 0, reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0}} : {})};
}
