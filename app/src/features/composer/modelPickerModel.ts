/**
 * What the model picker shows, kept apart from how it is drawn: the sections a
 * catalog is split into, the price tier and "new" marks on a row, and what is
 * remembered per provider between sessions.
 */
import type { OpenRouterModel } from "../../protocol/messages";
import { modelRows, modelTier } from "./modelCatalog";

export type PickerSectionId = "results" | "recent" | "saved" | "recommended" | "all" | "experimental";

export interface PickerSection {
  id: PickerSectionId;
  /** Null when the list needs no heading: search results, or a catalog with one group. */
  label: string | null;
  models: OpenRouterModel[];
}

/** Remembered for one provider: ids from another provider's catalog mean nothing here. */
export interface PickerMemory {
  recent: string[];
  saved: string[];
  newestFirst: boolean;
}

export const EMPTY_PICKER_MEMORY: PickerMemory = { recent: [], saved: [], newestFirst: true };

/** A short catalog is its own shortlist; Recent would only repeat it. */
const RECENT_MIN_CATALOG = 7;
const RECENT_SHOWN = 3;
const RECENT_KEPT = 8;
const NEW_FOR_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Every model once, under the first heading it qualifies for. A search is one
 * flat list, because a match's group no longer matters once it has been found.
 */
export function pickerSections(models: OpenRouterModel[], options: { query: string } & PickerMemory): PickerSection[] {
  const ordered = modelRows(models, { query: options.query, saved: options.saved, savedOnly: false, newestFirst: options.newestFirst });
  if (options.query.trim()) return ordered.length ? [{ id: "results", label: null, models: ordered }] : [];

  const byId = new Map(ordered.map((entry) => [entry.id, entry]));
  const taken = new Set<string>();
  const take = (entries: OpenRouterModel[]) => entries.filter((entry) => !taken.has(entry.id) && !!taken.add(entry.id));
  const known = (ids: string[]) => ids.map((id) => byId.get(id)).filter((entry): entry is OpenRouterModel => !!entry);

  const recent = take(models.length >= RECENT_MIN_CATALOG ? known(options.recent).slice(0, RECENT_SHOWN) : []);
  const savedIds = new Set(options.saved);
  const saved = take(ordered.filter((entry) => savedIds.has(entry.id)));
  const recommended = take(ordered.filter((entry) => modelTier(entry) === "tested"));
  const all = take(ordered.filter((entry) => modelTier(entry) === "standard"));
  const experimental = take(ordered);

  const sections: PickerSection[] = [
    { id: "recent", label: "Recent", models: recent },
    { id: "saved", label: "Saved", models: saved },
    { id: "recommended", label: "Recommended", models: recommended },
    { id: "all", label: "All models", models: all },
    { id: "experimental", label: "Experimental", models: experimental },
  ];
  const shown = sections.filter((section) => section.models.length > 0);
  // One group needs no name.
  return shown.length === 1 && shown[0]!.id === "all" ? [{ ...shown[0]!, label: null }] : shown;
}

/** Listed at no cost: an explicit zero rate, or a provider's free variant. */
export function isFreeModel(model: Pick<OpenRouterModel, "id" | "pricing">): boolean {
  return model.id.toLowerCase().endsWith(":free") || (model.pricing.promptPer1M === 0 && model.pricing.completionPer1M === 0);
}

type Priced = Pick<OpenRouterModel, "id" | "pricing" | "listPricing">;

/**
 * The rates to show for a model. "charged" is what this provider bills;
 * "list" is the lab's API price on a route with none of its own (a plan),
 * which still says which model is the dear one. Null when neither is known.
 */
export function modelRates(model: Priced): { rates: OpenRouterModel["pricing"]; kind: "charged" | "list" } | null {
  const known = (rates?: OpenRouterModel["pricing"]) => !!rates && (rates.promptPer1M !== null || rates.completionPer1M !== null);
  return known(model.pricing) ? { rates: model.pricing, kind: "charged" }
    : known(model.listPricing) ? { rates: model.listPricing!, kind: "list" } : null;
}

/** Dollars per million tokens, three parts input to one part output: roughly how an agent spends. */
function blendedRate(model: Priced): number | null {
  const rates = modelRates(model)?.rates;
  if (!rates || isFreeModel(model)) return null;
  const { promptPer1M: input, completionPer1M: output } = rates;
  return input === null ? output : output === null ? input : (input * 3 + output) / 4;
}

/**
 * Relative cost as 1 (cheapest) to 4. Null when no price is known (local
 * servers) or the model is free: neither should draw a meter.
 */
export function priceTier(model: Priced): 1 | 2 | 3 | 4 | null {
  const blended = blendedRate(model);
  return blended === null ? null : blended < 1 ? 1 : blended < 4 ? 2 : blended < 12 ? 3 : 4;
}

/** Where a model sits from cheapest (0) to dearest (1). Prices span orders of magnitude, so the scale is logarithmic. */
export function costPosition(model: Priced): number | null {
  const blended = blendedRate(model);
  if (blended === null) return null;
  const low = Math.log10(0.1), high = Math.log10(60);
  return Math.max(0, Math.min(1, (Math.log10(Math.max(blended, 0.01)) - low) / (high - low)));
}

/** Added to the provider's catalog within the last 30 days. */
export function isNewModel(model: Pick<OpenRouterModel, "createdAt">, now: number): boolean {
  const created = model.createdAt;
  return created !== null && Number.isFinite(created) && created <= now && now - created < NEW_FOR_MS;
}

/** Most recent first, each id once. */
export function rememberRecent(recent: string[], id: string): string[] {
  return id ? [id, ...recent.filter((entry) => entry !== id)].slice(0, RECENT_KEPT) : recent;
}

const MEMORY_KEY = "wright.modelPicker";
/** The saved list from before it was kept per provider. */
const LEGACY_SAVED_KEY = "wright.favoriteModels";

type PickerStorage = Pick<Storage, "getItem" | "setItem">;

const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];

function readJson(storage: PickerStorage, key: string): unknown {
  try { return JSON.parse(storage.getItem(key) ?? "null"); } catch { return null; }
}

function readAll(storage: PickerStorage): Record<string, unknown> {
  const value = readJson(storage, MEMORY_KEY);
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function loadPickerMemory(storage: PickerStorage, providerId: string): PickerMemory {
  const stored = readAll(storage)[providerId];
  if (!stored || typeof stored !== "object") {
    // Ids that are not in this provider's catalog are simply never shown.
    return { ...EMPTY_PICKER_MEMORY, saved: stringList(readJson(storage, LEGACY_SAVED_KEY)) };
  }
  const entry = stored as Record<string, unknown>;
  return { recent: stringList(entry.recent), saved: stringList(entry.saved), newestFirst: entry.newestFirst !== false };
}

export function savePickerMemory(storage: PickerStorage, providerId: string, memory: PickerMemory): void {
  try { storage.setItem(MEMORY_KEY, JSON.stringify({ ...readAll(storage), [providerId]: memory })); } catch { /* best effort */ }
}
