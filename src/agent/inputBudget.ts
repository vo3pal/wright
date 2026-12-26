import type { ProviderAdapter, ProviderRequest } from "../providers/types.js";
import { IMAGE_TOKEN_ESTIMATE } from "./toolImages.js";

/** A wire-format picture: Anthropic's source, Gemini's inlineData, or an OpenAI data URL. */
function isImagePayload(value: Record<string, unknown>): boolean {
  return typeof value.data === "string" &&
    (typeof value.media_type === "string" || typeof value.mimeType === "string" || typeof value.mediaType === "string");
}

/** Estimate canonical provider input, never the persisted transcript. Actual
 * usage calibrates this fallback; provider count APIs verify large requests. */
export function estimateInput(adapter: ProviderAdapter, request: ProviderRequest): number {
  const wire = adapter.requestInput?.(request) as Record<string, unknown> | undefined;
  const input = wire ? { instructions: wire.instructions ?? wire.system ?? wire.systemInstruction,
    messages: wire.input ?? wire.messages ?? wire.contents, tools: wire.tools } : {
    messages: request.messages.map(({role, content, tool_calls, tool_call_id, reasoning_details, reasoning, provider_items, images}) =>
      (provider_items?.provider === adapter.id && provider_items.model === request.model
        ? {role, native: provider_items.items} : {role, content, tool_calls, tool_call_id, reasoning_details, reasoning, images})), tools: request.tools,
  };
  const visit = (value: unknown): number => {
    // A picture costs a roughly fixed number of tokens, not its base64 length.
    if (typeof value === "string") return value.startsWith("data:image/") ? IMAGE_TOKEN_ESTIMATE : Buffer.byteLength(value, "utf8") / 3;
    if (Array.isArray(value)) return value.reduce((sum, item) => sum + visit(item) + 4, 0);
    if (value && typeof value === "object") {
      if (isImagePayload(value as Record<string, unknown>)) return IMAGE_TOKEN_ESTIMATE;
      return Object.entries(value).reduce((sum, [key, item]) => sum + (item === undefined ? 0 : visit(item) + key.length / 3 + 2), 0);
    }
    return value === undefined || value === null ? 0 : 1;
  };
  return Math.ceil(visit(input) + 32);
}
