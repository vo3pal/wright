import type { ServiceTier } from "../agent/types.js";
import type { ProviderModel } from "./types.js";

export type SpeedSelection = { model: string; providerId: string; routeKey: string; tier: ServiceTier };

export function isSpeedSelection(value: unknown): value is SpeedSelection {
  if (!value || typeof value !== "object") return false;
  const { model, providerId, routeKey, tier } = value as SpeedSelection;
  return typeof model === "string" && typeof providerId === "string" && typeof routeKey === "string"
    && ["auto", "default", "flex", "priority", "ultrafast"].includes(tier);
}

function tierId(value: unknown) {
  const id = value && typeof value === "object" ? (value as { id?: unknown }).id : value;
  return id === "fast" ? "priority" : id;
}

/** Read only priced rows under a recognized speed heading. Batch and other
 * tables share this page; an unfamiliar section must not grant a paid tier. */
export function parseOpenAiPricing(text: string): Map<string, Set<ServiceTier>> {
  const prices = new Map<string, Set<ServiceTier>>();
  let tier: ServiceTier | undefined;
  let inTable = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#")) {
      const name = /^#+\s+(fast|priority|ultrafast|flex)(?: pricing data)?\s*$/i.exec(line)?.[1]?.toLowerCase();
      tier = name === "fast" || name === "priority" ? "priority" : name === "ultrafast" || name === "flex" ? name : undefined;
      inTable = false;
    } else if (!line.startsWith("|")) {
      inTable = false;
    } else if (tier && /^\|\s*Model\s*\|/i.test(line)) {
      inTable = true;
    } else if (tier && inTable) {
      const id = /^\|\s*`?([\w.-]+)`?(?:\s+\([^|]*context length\))?\s*\|\s*\$\d/i.exec(line)?.[1];
      if (!id) continue;
      const tiers = prices.get(id) ?? new Set<ServiceTier>();
      tiers.add(tier);
      prices.set(id, tiers);
    }
  }
  return prices;
}

/** One public lookup per API catalog, never through the authenticated client. */
export async function openAiPricingTiers(signal: AbortSignal) {
  try {
    const response = await fetch("https://developers.openai.com/api/docs/pricing.md", {
      signal: AbortSignal.any([signal, AbortSignal.timeout(3_000)]), redirect: "error",
    });
    if (response.ok) {
      const text = await response.text();
      if (text.length <= 512_000) return parseOpenAiPricing(text);
    }
  } catch {
    // Pricing is optional: keep every account model, but don't guess speeds.
    signal.throwIfAborted();
  }
  return new Map<string, Set<ServiceTier>>();
}

/** Only the API route supplies a pricing table. Account metadata, including
 * an explicit empty list, always wins over public pricing. */
export function openAiSpeeds(raw: Record<string, unknown>, pricing?: ReadonlyMap<string, Set<ServiceTier>>): Pick<ProviderModel, "serviceTiers" | "defaultServiceTier"> {
  const advertised = raw.service_tiers ?? raw.additional_speed_tiers;
  const ids = advertised === undefined && typeof raw.id === "string" ? pricing?.get(raw.id)
    : new Set(Array.isArray(advertised) ? advertised.map(tierId) : []);
  if (!ids?.size) return {};
  const serviceTiers: ServiceTier[] = pricing ? ["auto", "default"] : ["default"];
  if (pricing && ids.has("flex")) serviceTiers.push("flex");
  if (ids.has("priority")) serviceTiers.push("priority");
  if (ids.has("ultrafast")) serviceTiers.push("ultrafast");
  if (serviceTiers.length === (pricing ? 2 : 1)) return {};
  return { serviceTiers, defaultServiceTier: serviceTiers.find((tier) => tier === tierId(raw.default_service_tier)) ?? serviceTiers[0] };
}
