import {ProviderError, type ProviderId, type ProviderStreamEvent} from "./types.js";

function abortError(reason?: unknown): Error {
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Operation cancelled.",
  );
  error.name = "AbortError";
  return error;
}

function isAbortError(err: unknown): boolean {
  return (err as { name?: string })?.name === "AbortError";
}

function isTimeoutError(err: unknown): boolean {
  const name = (err as { name?: string })?.name?.toLowerCase() ?? "";
  const text = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return name === "timeouterror" || /\b(?:timed out|timeout)\b/.test(text);
}

/**
 * Apply an inactivity deadline to a provider stream. The deadline starts over
 * after every parsed provider event, so a response may think or stream for as
 * long as it needs while still recovering from a genuinely stuck connection.
 * The explicit race also protects Wright from an adapter that fails to settle
 * its pending iterator read after cancellation.
 */
export async function* withInactivityTimeout(
  createStream: (signal: AbortSignal) => AsyncIterable<ProviderStreamEvent>,
  signal: AbortSignal,
  timeoutMs: number,
  provider: ProviderId,
  displayName: string,
  firstEventTimeoutMs = timeoutMs,
): AsyncGenerator<ProviderStreamEvent> {
  const streamController = new AbortController();
  let received = false;
  const streamSignal = AbortSignal.any([signal, streamController.signal]);
  const iterator = createStream(streamSignal)[Symbol.asyncIterator]();
  let completed = false;

  try {
    for (;;) {
      const next = await new Promise<IteratorResult<ProviderStreamEvent>>((resolve, reject) => {
        let settled = false;
        const finish = (callback: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onAbort);
          callback();
        };
        const onAbort = () => finish(() => reject(abortError(signal.reason)));
        const allowance = received ? timeoutMs : firstEventTimeoutMs;
        const timer = setTimeout(() => {
          finish(() => {
            streamController.abort(`${displayName} stopped sending progress.`);
            const seconds = Math.max(1, Math.ceil(allowance / 1_000));
            reject(new ProviderError({
              provider,
              code: "request_timeout",
              message: received
                ? `${displayName} sent no response progress for ${seconds} seconds.`
                : `${displayName} did not start responding within ${seconds} seconds.`,
              retryable: true,
            }));
          });
        }, allowance);

        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve().then(() => iterator.next()).then(
          (value) => finish(() => resolve(value)),
          (error) => finish(() => reject(error)),
        );
      });

      if (next.done) {
        completed = true;
        return;
      }
      received = true;
      yield next.value;
    }
  } catch (error) {
    if (signal.aborted) throw abortError(signal.reason);
    if (!(error instanceof ProviderError) && isTimeoutError(error)) {
      throw new ProviderError({
        provider,
        code: "request_timeout",
        message: `${displayName} ended the response stream because it timed out.`,
        retryable: true,
      });
    }
    if (isAbortError(error)) {
      throw new ProviderError({
        provider,
        code: "stream_interrupted",
        message: `${displayName} interrupted the response stream before it finished.`,
        retryable: true,
      });
    }
    throw error;
  } finally {
    if (!streamController.signal.aborted) streamController.abort("Model stream closed.");
    if (!completed) {
      // Do not await an uncooperative iterator during failure cleanup.
      void Promise.resolve().then(() => iterator.return?.()).catch(() => undefined);
    }
  }
}

