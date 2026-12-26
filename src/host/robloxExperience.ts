/**
 * Public Roblox catalog lookup for a published experience: its display name
 * and icon. Unauthenticated and best effort — every failure resolves to an
 * empty result so a connection never depends on it.
 */
import { readRobloxBytes } from "../tools/opencloud/client.js";

export interface ExperienceInfo {
  name?: string;
  iconUrl?: string;
  /** Resolved from `placeId` when Studio has not populated `game.GameId` yet. */
  universeId?: number;
  creator?: { type: "group" | "user"; id: string; name: string };
}

const TIMEOUT_MS = 6_000;

/**
 * Roblox answers a private, moderated or removed experience with a stand-in
 * ("[TITLE UNAVAILABLE]", "[ Content Deleted ]", "#####"). Those are not names.
 */
const STAND_IN_NAME = /^(#+|\[\s*(title unavailable|content deleted)\s*\])$/i;

/**
 * Roblox allocates a newly published place slot with an auto-generated
 * temporary name like "Creator's Place: 12252026_1" for a few seconds before
 * applying the user's chosen title. Never lock the 6-hour lookup cache on it.
 */
const TEMPORARY_AUTO_PLACE_NAME = /^.+?'s Place:\s*\d+_\d+$/i;

export function isTemporaryAutoPlaceName(value: string | undefined): boolean {
  return typeof value === "string" && TEMPORARY_AUTO_PLACE_NAME.test(value.trim());
}

async function getJson(url: string, fetchImpl: typeof fetch): Promise<unknown> {
  const response = await fetchImpl(url, {
    redirect: "error",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return JSON.parse((await readRobloxBytes(response, 2 * 1024 * 1024)).toString("utf8"));
}

function firstRow(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const data = (payload as { data?: unknown }).data;
  const row = Array.isArray(data) ? data[0] : null;
  return row && typeof row === "object" ? (row as Record<string, unknown>) : null;
}

/** Only Roblox's own image CDN is ever handed to the UI. */
export function isRobloxCdnUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname.endsWith(".rbxcdn.com");
  } catch {
    return false;
  }
}

/**
 * `placeId` is the place Studio has open. If `universeId` is not known yet
 * (`game.GameId` can arrive after `game.PlaceId`), resolves it from
 * `apis.roblox.com/universes/v1/places/{placeId}/universe` first.
 * Roblox answers `games/v1` with "[TITLE UNAVAILABLE]" for private and
 * unlisted experiences, so `economy/v2/assets/{placeId}/details` is asked next.
 */
export async function lookupExperience(
  universeId: number,
  fetchImpl: typeof fetch = fetch,
  placeId = 0,
): Promise<ExperienceInfo> {
  const validPlace = Number.isSafeInteger(placeId) && placeId > 0;
  let resolvedUniverseId = Number.isSafeInteger(universeId) && universeId > 0 ? universeId : 0;
  if (resolvedUniverseId <= 0 && validPlace) {
    const mapped = await getJson(`https://apis.roblox.com/universes/v1/places/${placeId}/universe`, fetchImpl).catch(() => null);
    const uid = mapped && typeof mapped === "object" ? Number((mapped as { universeId?: unknown }).universeId) : 0;
    if (Number.isSafeInteger(uid) && uid > 0) resolvedUniverseId = uid;
  }
  if (resolvedUniverseId <= 0 && !validPlace) return {};

  const info: ExperienceInfo = {};
  if (resolvedUniverseId > 0) {
    info.universeId = resolvedUniverseId;
    const [game, icon] = await Promise.allSettled([
      getJson(`https://games.roblox.com/v1/games?universeIds=${resolvedUniverseId}`, fetchImpl),
      getJson(
        `https://thumbnails.roblox.com/v1/games/icons?universeIds=${resolvedUniverseId}&size=150x150&format=Png&isCircular=false`,
        fetchImpl,
      ),
    ]);
    if (game.status === "fulfilled") {
      const row = firstRow(game.value);
      const name = row?.name;
      const creator = row?.creator as Record<string, unknown> | undefined;
      const owner = String(creator?.type).toLowerCase();
      if (row?.id === resolvedUniverseId && (owner === "user" || owner === "group") && Number.isSafeInteger(creator?.id) &&
          Number(creator?.id) > 0 && typeof creator?.name === "string" && creator.name.trim() && !STAND_IN_NAME.test(creator.name.trim())) {
        info.creator = { type: owner, id: String(creator.id), name: creator.name.trim().slice(0, 100) };
      }
      if (typeof name === "string" && name.trim() && !STAND_IN_NAME.test(name.trim())) info.name = name.trim().slice(0, 120);
    }
    if (icon.status === "fulfilled") {
      const row = firstRow(icon.value);
      if (row?.state === "Completed" && isRobloxCdnUrl(row.imageUrl)) info.iconUrl = row.imageUrl;
    }
  }
  if (!info.name && validPlace) {
    const details = await getJson(`https://economy.roblox.com/v2/assets/${placeId}/details`, fetchImpl).catch(() => null);
    const name = details && typeof details === "object" ? (details as { Name?: unknown }).Name : undefined;
    if (typeof name === "string" && name.trim() && !STAND_IN_NAME.test(name.trim())) info.name = name.trim().slice(0, 120);
  }
  return info;
}
