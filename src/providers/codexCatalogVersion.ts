// Version negotiation affects which fields/models the Codex route advertises.
// Keep a dated offline value and refresh from the official package registry.
export const BUNDLED_CODEX_CATALOG_VERSION = "0.160.0";
let cached = BUNDLED_CODEX_CATALOG_VERSION;
let expiresAt = 0;
export function currentCodexCatalogVersion(): string {return cached;}
export async function codexCatalogVersion(signal: AbortSignal): Promise<string> {
  if (Date.now() < expiresAt) return cached;
  try {
    const response = await fetch("https://registry.npmjs.org/@openai/codex/latest", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: "error"});
    if (!response.ok) throw new Error("Version discovery unavailable");
    const body = await response.text();
    if (body.length > 256_000) throw new Error("Version metadata too large");
    const version = (JSON.parse(body) as {version?: unknown}).version;
    if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Invalid version");
    cached = version; expiresAt = Date.now() + 6 * 60 * 60_000;
  } catch (error) {
    if (signal.aborted) throw error;
    expiresAt = Date.now() + 5 * 60_000;
  }
  return cached;
}
