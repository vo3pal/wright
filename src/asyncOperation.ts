/** A deadline for one non-streaming operation, independent of adapter cooperation.
 * Late settlements are consumed but cannot change the caller's settled outcome. */
export class OperationTimeoutError extends Error {
  readonly code = "operation_timeout";
  constructor(label: string, timeoutMs: number) {
    super(`${label} timed out after ${timeoutMs} ms.`);
    this.name = "TimeoutError";
  }
}

export function operationAbortError(reason: unknown): Error {
  const detail = reason instanceof Error ? reason.message : typeof reason === "string" ? reason : "Operation cancelled.";
  return Object.assign(new Error(detail), {name: "AbortError"});
}

export function withDeadline<T>(operation: (signal: AbortSignal) => T | PromiseLike<T>,
  signal: AbortSignal, timeoutMs: number, label: string): Promise<T> {
  if (signal.aborted) return Promise.reject(operationAbortError(signal.reason));
  const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.min(2_147_483_647, Math.ceil(timeoutMs)) : 60_000;
  const controller = new AbortController();
  const operationSignal = AbortSignal.any([signal, controller.signal]);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortTimer) clearTimeout(abortTimer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const fail = (error: Error) => finish(() => {
      controller.abort(error);
      reject(error);
    });
    // Let already fulfilled operation promises publish their confirmed result
    // before cancellation wins. A hung operation still settles on the next
    // event-loop turn; its signal is already aborted through AbortSignal.any.
    const onAbort = () => {
      if (!settled && !abortTimer) abortTimer = setTimeout(() => fail(operationAbortError(signal.reason)), 0);
    };
    const timer = setTimeout(() => fail(new OperationTimeoutError(label, deadlineMs)), deadlineMs);
    signal.addEventListener("abort", onAbort, {once: true});
    try {
      if (operationSignal.aborted) throw operationAbortError(operationSignal.reason);
      Promise.resolve(operation(operationSignal)).then(value => finish(() => resolve(value)), error => finish(() => reject(error)));
    } catch (error) {finish(() => reject(error));}
  });
}
