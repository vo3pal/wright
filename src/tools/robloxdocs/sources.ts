/** Public, anonymous sources for the Roblox engine reference.
 *
 * - The API dump and Studio's own `api-docs/en-us.json` (the file Studio uses
 *   for autocomplete) are mirrored on every client release by
 *   MaximumADHD/Roblox-Client-Tracker; `version.txt` changes with each release
 *   and drives auto-update. The same data powers robloxapi.github.io/ref.
 * - Roblox/creator-docs holds the full reference YAML (descriptions, typed
 *   parameters, enum items) and the engine guides. Those pages are fetched on
 *   demand and cached on disk. */
const TRACKER = "https://raw.githubusercontent.com/MaximumADHD/Roblox-Client-Tracker/roblox";
export const VERSION_URL = `${TRACKER}/version.txt`;
export const DUMP_URL = `${TRACKER}/Full-API-Dump.json`;
export const DOCS_URL = `${TRACKER}/api-docs/en-us.json`;
export const TREE_URL = "https://api.github.com/repos/Roblox/creator-docs/git/trees/main?recursive=1";
export const CREATOR_RAW = "https://raw.githubusercontent.com/Roblox/creator-docs/main/content/en-us/";
export const CREATOR_SITE = "https://create.roblox.com/docs/";

const ALLOWED_HOSTS = new Set(["raw.githubusercontent.com", "api.github.com"]);

export class DocsError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

export interface FetchResult { status: number; body: string; etag?: string }

/** Bounded GET against an allow-listed host. 304 returns an empty body. */
export async function fetchText(
  url: string,
  options: { fetch?: typeof fetch; signal?: AbortSignal; etag?: string; timeoutMs?: number; maxBytes?: number } = {},
): Promise<FetchResult> {
  const target = new URL(url);
  if (target.protocol !== "https:" || !ALLOWED_HOSTS.has(target.hostname)) {
    throw new DocsError("docs_invalid_request", `Unsupported docs source ${target.hostname}.`);
  }
  const signal = AbortSignal.any([
    ...(options.signal ? [options.signal] : []),
    AbortSignal.timeout(options.timeoutMs ?? 60_000),
  ]);
  const headers: Record<string, string> = { "User-Agent": "Wright/0.1 (Roblox docs reader)", Accept: "application/json, text/plain, */*" };
  if (options.etag) headers["If-None-Match"] = options.etag;
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(target, { method: "GET", credentials: "omit", redirect: "follow", headers, signal });
  } catch (error) {
    if (options.signal?.aborted) throw options.signal.reason;
    throw new DocsError((error as Error)?.name === "TimeoutError" ? "docs_timeout" : "docs_network_error",
      `Could not reach ${target.hostname}: ${(error as Error)?.message ?? error}`);
  }
  const etag = response.headers.get("etag") ?? undefined;
  if (response.status === 304) { await response.body?.cancel(); return { status: 304, body: "", etag }; }
  if (!response.ok) {
    await response.body?.cancel();
    throw new DocsError(response.status === 404 ? "docs_not_found" : "docs_unavailable", `${target.hostname} returned HTTP ${response.status}.`);
  }
  const max = options.maxBytes ?? 32 * 1024 * 1024;
  const reader = response.body?.getReader();
  if (!reader) return { status: response.status, body: "", etag };
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) throw new DocsError("docs_response_too_large", `Docs response from ${target.hostname} exceeded ${max} bytes.`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return { status: response.status, body: Buffer.concat(chunks).toString("utf8"), etag };
}
