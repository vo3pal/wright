import { withDeadline } from "../asyncOperation.js";
import { ProviderError, type ProviderAdapter, type ProviderRequest } from "./types.js";

/** Auxiliary calls must not inherit a model's long reasoning allowance. */
export async function countProviderInput(adapter: ProviderAdapter, request: ProviderRequest, signal: AbortSignal) {
  if (!adapter.countInputTokens) return undefined;
  const boundedRequest = {...request, timeoutMs: Math.min(request.timeoutMs, 10_000)};
  const count = await withDeadline(operationSignal => adapter.countInputTokens!(boundedRequest, operationSignal),
    signal, boundedRequest.timeoutMs, "Provider token counting");
  if (count !== undefined && (!Number.isSafeInteger(count) || count < 0 || count === 0 && (request.messages.length > 0 || request.tools.length > 0))) {
    throw new ProviderError({provider: adapter.id, code: "invalid_token_count", retryable: false,
      message: "Provider returned an invalid input token count. Wright will use its local estimate."});
  }
  return count;
}

export async function compactProviderContext(adapter: ProviderAdapter, request: ProviderRequest, signal: AbortSignal) {
  if (!adapter.compact) return undefined;
  const boundedRequest = {...request, timeoutMs: Math.min(request.timeoutMs, 60_000)};
  return withDeadline(operationSignal => adapter.compact!(boundedRequest, operationSignal),
    signal, boundedRequest.timeoutMs, "Native context compaction");
}
