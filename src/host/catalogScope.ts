import { createHash } from "node:crypto";
import type { ProviderModel } from "../providers/types.js";
import { modelRequestBudget } from "./modelBudget.js";

/** Persist only an opaque scope, never credential text or account identifiers. */
export function catalogScope(provider: string, endpoint: string, credential: string | null): string {
  let identity = credential ?? "anonymous";
  if (provider === "chatgpt" && credential) {
    try {
      const session = JSON.parse(credential) as {accountId?: string; subject?: string; flow?: string; clientId?: string; isFedRamp?: boolean};
      if (session.accountId || session.subject) identity = JSON.stringify([session.accountId, session.subject, session.flow ?? "codex", session.clientId, session.isFedRamp === true]);
    } catch { /* API credentials are scoped by a digest of the key. */ }
  }
  return createHash("sha256").update(JSON.stringify([provider, endpoint.replace(/\/$/, ""), identity])).digest("hex");
}

export function restoreScopedCatalog(cache: {models: ProviderModel[]; fetchedAt: number; scope?: string} | undefined,
  scope: string, input: number | undefined, output: number) {
  if (cache?.scope !== scope) return null;
  return {fetchedAt: 0, models: cache.models.map((entry) => {
    // Old caches included guessed tiers. Show the models immediately, but wait
    // for this account's fresh catalog before offering premium speeds.
    const model = {...entry, serviceTiers: undefined, defaultServiceTier: undefined, fastModeUnavailable: undefined,
      metadata: {source: entry.metadata?.source ?? "Cached provider catalog",
      fetchedAt: entry.metadata?.fetchedAt ?? cache.fetchedAt,
      status: entry.metadata?.status === "unknown" ? "unknown" as const : "stale" as const,
      scope: entry.metadata?.scope, routeKey: scope, diagnostic: "Cached route metadata; live discovery pending."}};
    return {...model, requestBudget: modelRequestBudget(input, output, model)};
  })};
}
