import { ProviderError, type ProviderId } from "./types.js";

export interface SseEvent {
  event: string;
  data: string;
  id?: string;
}

function retryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}

function requestId(response: Pick<Response, "headers">): string | undefined {
  return response.headers.get("x-request-id") ??
    response.headers.get("request-id") ??
    response.headers.get("x-goog-request-id") ??
    response.headers.get("x-generation-id") ??
    undefined;
}

function errorFields(value: unknown): { message?: string; code?: string } {
  if (!value || typeof value !== "object") return {};
  const source = value as Record<string, unknown>;
  const nested = source.error && typeof source.error === "object"
    ? source.error as Record<string, unknown>
    : source;
  const message = typeof nested.message === "string"
    ? nested.message
    : typeof nested.detail === "string"
      ? nested.detail
      : typeof source.message === "string"
        ? source.message
        : undefined;
  const rawCode = nested.code ?? nested.type ?? source.code;
  return {
    message,
    code: typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : undefined,
  };
}

/** Responses streams use both flat errors and nested error envelopes. Keep
 * the upstream reason so context recovery and bounded retries can classify it. */
export function responseStreamError(provider: ProviderId, displayName: string,
  event: unknown, response?: Pick<Response, "headers">): ProviderError {
  const envelope = event && typeof event === "object" ? event as Record<string, unknown> : {};
  const payload = envelope.response && typeof envelope.response === "object"
    ? envelope.response : envelope;
  const fields = errorFields({...payload, type: undefined});
  const code = fields.code;
  const transient = !code || /^(?:server_error|internal_error|internal_server_error|rate_limit_exceeded|overloaded_error|service_unavailable|request_timeout|timeout|stream_interrupted)$/i.test(code);
  return new ProviderError({
    provider,
    code: code ?? "stream_interrupted",
    message: fields.message?.trim() || `${displayName} interrupted the response without providing an error detail.`,
    retryable: transient,
    requestId: response ? requestId(response) : undefined,
    retryAfterMs: response ? retryAfterMs(response.headers.get("retry-after")) : undefined,
  });
}

function fallbackMessage(provider: string, status: number): string {
  if (status === 401 || status === 403) return `${provider} rejected the saved API key.`;
  if (status === 402) return `${provider} reports that this account has insufficient balance.`;
  if (status === 404) return `${provider} could not find the selected model or endpoint.`;
  if (status === 408) return `${provider} timed out before generation started.`;
  if (status === 429) return `${provider} is rate limiting requests.`;
  if (status >= 500) return `${provider} is temporarily unavailable.`;
  return `${provider} rejected the request.`;
}

export async function providerFetch(
  provider: ProviderId,
  displayName: string,
  url: string | URL,
  init: RequestInit,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<Response> {
  // This deadline covers establishing the response only. Keeping an absolute
  // AbortSignal.timeout attached to fetch after headers arrive also aborts the
  // response body, which used to kill healthy long-running reasoning streams
  // even while they were actively producing data. Stream inactivity is
  // guarded separately by the agent and is reset whenever progress arrives.
  const timeout = new AbortController();
  const timer = setTimeout(
    () => timeout.abort(`${displayName} did not start a response in time.`),
    timeoutMs,
  );
  timer.unref?.();
  const combined = AbortSignal.any([signal, timeout.signal]);
  let response: Response;
  try {
    response = await fetch(url, { ...init, signal: combined });
  } catch (error) {
    if (signal.aborted) {
      const aborted = new Error(typeof signal.reason === "string" ? signal.reason : "Operation cancelled.");
      aborted.name = "AbortError";
      throw aborted;
    }
    if (timeout.signal.aborted) {
      const seconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
      throw new ProviderError({
        provider,
        code: "request_timeout",
        message: `${displayName} did not start a response within ${seconds} seconds.`,
        retryable: true,
      });
    }
    throw error;
  } finally {
    // Detach the connection deadline before anyone starts consuming the body.
    // The caller's cancellation signal remains attached for Stop to work.
    clearTimeout(timer);
  }
  if (response.ok) return response;

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const fields = errorFields(body);
  const detail = fields.message?.replace(/\s+/g, " ").trim();
  const safeDetail = detail && detail.length <= 400 ? detail : undefined;
  throw new ProviderError({
    provider,
    status: response.status,
    code: fields.code,
    message: safeDetail ?? fallbackMessage(displayName, response.status),
    retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
    requestId: requestId(response),
  });
}

export async function* parseSse(response: Response): AsyncGenerator<SseEvent> {
  if (!response.body) throw new Error("The provider returned an unreadable response stream.");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let eventId: string | undefined;
  let dataLines: string[] = [];

  const flush = (): SseEvent | null => {
    if (dataLines.length === 0) {
      eventName = "message";
      return null;
    }
    const event: SseEvent = { event: eventName, data: dataLines.join("\n") };
    if (eventId !== undefined) event.id = eventId;
    eventName = "message";
    dataLines = [];
    return event;
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          const event = flush();
          if (event) yield event;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        let valueText = colon < 0 ? "" : line.slice(colon + 1);
        if (valueText.startsWith(" ")) valueText = valueText.slice(1);
        if (field === "event") eventName = valueText || "message";
        else if (field === "data") dataLines.push(valueText);
        else if (field === "id" && !valueText.includes("\0")) eventId = valueText;
      }
      if (done) break;
    }
    if (buffer.length > 0) {
      let line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (line.startsWith("data:")) {
        line = line.slice(5);
        dataLines.push(line.startsWith(" ") ? line.slice(1) : line);
      }
    }
    const event = flush();
    if (event) yield event;
  } finally {
    reader.releaseLock();
  }
}

export function parseJsonEvent<T>(provider: ProviderId, data: string): T {
  try {
    return JSON.parse(data) as T;
  } catch {
    throw new ProviderError({
      provider,
      message: "The provider returned a malformed streaming event.",
      retryable: false,
    });
  }
}

export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * Merge caller-supplied request headers without allowing them to replace the
 * adapter's authentication or protocol headers. `Headers` performs the merge
 * case-insensitively, which also prevents an `authorization`/`Authorization`
 * duplicate from being serialized into an invalid combined header value.
 */
export function providerHeaders(
  extra: Record<string, string> | undefined,
  required: Record<string, string>,
): Headers {
  const headers = new Headers(extra);
  for (const [name, value] of Object.entries(required)) headers.set(name, value);
  return headers;
}
