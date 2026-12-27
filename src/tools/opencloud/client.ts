/**
 * Public Creator Store search, details and thumbnails. Authenticated uploads
 * go through the same Roblox Cloud client as shop changes.
 */
import { createHash } from "node:crypto";

const API_HOST = "apis.roblox.com";
const THUMBNAIL_HOST = "thumbnails.roblox.com";
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

export type UploadAssetType = "Decal" | "Model" | "Audio";
export const SEARCH_TYPES = ["Model", "Decal", "Audio", "MeshPart", "Plugin", "Video", "FontFamily"] as const;
export type SearchType = (typeof SEARCH_TYPES)[number];
export const SEARCH_SORTS = ["Relevance", "Trending", "Top", "Ratings", "UpdatedTime", "CreateTime"] as const;

/** File extensions Open Cloud accepts for each uploadable type, with the content type to send. */
export const UPLOAD_FORMATS: Record<UploadAssetType, Record<string, string>> = {
  Decal: { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", bmp: "image/bmp", tga: "image/tga" },
  Model: { fbx: "model/fbx", gltf: "model/gltf+json", glb: "model/gltf-binary", rbxm: "model/x-rbxm", rbxmx: "model/x-rbxm" },
  Audio: { mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", flac: "audio/flac" },
};

export class RobloxApiError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string) {
    super(message);
    this.name = "RobloxApiError";
  }
}

/** Enforce the decoded byte limit even for compressed or chunked responses. */
export async function readRobloxBytes(response: Response, max: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  if (Number(response.headers.get("content-length")) <= max) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, length);
      length += value.byteLength;
      if (length > max) break;
      chunks.push(value);
    }
  }
  await reader.cancel();
  throw new RobloxApiError("Roblox sent an unexpectedly large answer.", response.status);
}

export interface Creator {
  type: "user" | "group";
  id: string;
}

export interface StoreAsset {
  id: number;
  name: string;
  description: string;
  type: string;
  creator: string;
  creatorVerified: boolean;
  upVotePercent: number | null;
  voteCount: number;
  /** Price in US cents; 0 is free. Null when the store did not say. */
  priceCents: number | null;
  hasScripts: boolean;
  scriptCount: number;
  triangles: number | null;
  instanceCounts: Record<string, number>;
  updated: string | null;
}

export type AssetModeration = "Approved" | "Reviewing" | "Rejected" | "Unknown";

export interface UploadResult {
  assetId: string;
  moderation: AssetModeration;
}

type Fetch = typeof fetch;

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, limit) : "";
}

export function moderationOf(value: unknown): AssetModeration {
  switch (text(value, 60).replace(/^MODERATION_STATE_/i, "").toLowerCase()) {
    case "approved": return "Approved";
    case "reviewing": return "Reviewing";
    case "rejected": return "Rejected";
    default: return "Unknown";
  }
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function storeAsset(raw: unknown): StoreAsset | null {
  const entry = (raw ?? {}) as Record<string, Record<string, unknown>>;
  const asset = entry.asset ?? {};
  const id = count(asset.id);
  if (!id) return null;
  const voting = entry.voting ?? {};
  const price = ((entry.creatorStoreProduct ?? {}).purchasePrice ?? {}) as { quantity?: { significand?: number; exponent?: number } };
  const cents = price.quantity && typeof price.quantity.significand === "number"
    ? Math.round(price.quantity.significand * 10 ** (count(price.quantity.exponent) + 2)) : null;
  const mesh = (asset.objectMeshSummary ?? {}) as Record<string, unknown>;
  const instances = (asset.instanceCounts ?? {}) as Record<string, unknown>;
  return {
    id,
    name: text(asset.name, 120),
    description: text(asset.description, 400),
    type: typeof asset.assetTypeId === "number" ? ({ 1: "Image", 3: "Audio", 4: "Mesh", 10: "Model", 13: "Decal", 38: "Plugin", 40: "MeshPart", 62: "Video", 73: "FontFamily" } as Record<number, string>)[asset.assetTypeId] ?? `type ${asset.assetTypeId}` : "",
    creator: text((entry.creator ?? {}).name, 80),
    creatorVerified: (entry.creator ?? {}).verified === true,
    upVotePercent: voting.showVotes === true && count(voting.voteCount) > 0 ? count(voting.upVotePercent) : null,
    voteCount: count(voting.voteCount),
    priceCents: cents,
    hasScripts: asset.hasScripts === true || count(asset.scriptCount) > 0,
    scriptCount: count(asset.scriptCount),
    triangles: typeof mesh.triangles === "number" ? mesh.triangles : null,
    instanceCounts: Object.fromEntries(Object.entries(instances).filter(([, value]) => typeof value === "number" && value > 0)) as Record<string, number>,
    updated: text(asset.updateTime, 40) || null,
  };
}

export class RobloxApi {
  constructor(private readonly fetchImpl: Fetch = fetch) {}

  private async json(url: URL, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(30_000);
    let response: Response;
    try {
      response = await this.fetchImpl(url, { ...init, redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new RobloxApiError(`Roblox could not be reached (${url.host}). Check the connection and try again.`);
    }
    const body = (await readRobloxBytes(response, MAX_JSON_BYTES)).toString("utf8");
    let parsed: unknown = null;
    try { parsed = body ? JSON.parse(body) : null; } catch { /* reported below when it matters */ }
    if (!response.ok) {
      const detail = parsed as { message?: unknown; code?: unknown; errors?: Array<{ message?: unknown }> } | null;
      const message = text(detail?.message, 300) || text(detail?.errors?.[0]?.message, 300);
      const hint = response.status === 429 ? " Roblox is rate limiting requests. Wait a minute and try again." : "";
      throw new RobloxApiError(`Roblox answered ${response.status}${message ? `: ${message}` : "."}${hint}`, response.status, text(detail?.code, 60) || undefined);
    }
    if (parsed === null) throw new RobloxApiError("Roblox sent an answer that could not be read.", response.status);
    return parsed;
  }

  /** Search the Creator Store. Public: no key is sent. */
  async search(options: { query: string; type: SearchType; limit: number; sort?: string; verifiedOnly?: boolean; freeOnly?: boolean; pageToken?: string }, signal?: AbortSignal): Promise<{ assets: StoreAsset[]; nextPageToken: string | null; total: number | null }> {
    const url = new URL(`https://${API_HOST}/toolbox-service/v2/assets:search`);
    url.searchParams.set("searchCategoryType", options.type);
    url.searchParams.set("query", options.query);
    url.searchParams.set("maxPageSize", String(options.limit));
    if (options.sort && options.sort !== "Relevance") url.searchParams.set("sortCategory", options.sort);
    if (options.verifiedOnly) url.searchParams.set("includeOnlyVerifiedCreators", "true");
    if (options.freeOnly) url.searchParams.set("maxPriceCents", "0");
    if (options.pageToken) url.searchParams.set("pageToken", options.pageToken);
    const data = await this.json(url, { method: "GET", headers: { Accept: "application/json" } }, signal) as { creatorStoreAssets?: unknown[]; nextPageToken?: unknown; totalResults?: unknown };
    return {
      assets: (Array.isArray(data.creatorStoreAssets) ? data.creatorStoreAssets : []).flatMap((entry) => storeAsset(entry) ?? []),
      nextPageToken: text(data.nextPageToken, 300) || null,
      total: typeof data.totalResults === "number" ? data.totalResults : null,
    };
  }

  async details(assetId: number, signal?: AbortSignal): Promise<StoreAsset> {
    const data = await this.json(new URL(`https://${API_HOST}/toolbox-service/v2/assets/${assetId}`), { method: "GET", headers: { Accept: "application/json" } }, signal);
    const asset = storeAsset(data);
    if (!asset) throw new RobloxApiError(`Asset ${assetId} is not on the Creator Store.`, 404);
    return asset;
  }

  /** The asset's preview picture as PNG bytes. Only Roblox's own image hosts are fetched. */
  async thumbnail(assetId: number, signal?: AbortSignal): Promise<Buffer> {
    const url = new URL(`https://${THUMBNAIL_HOST}/v1/assets`);
    url.searchParams.set("assetIds", String(assetId));
    url.searchParams.set("size", "420x420");
    url.searchParams.set("format", "Png");
    const data = await this.json(url, { method: "GET", headers: { Accept: "application/json" } }, signal) as { data?: Array<{ targetId?: unknown; state?: unknown; imageUrl?: unknown }> };
    const entry = data.data?.[0];
    if (!entry || Number(entry.targetId) !== assetId || entry.state !== "Completed" || typeof entry.imageUrl !== "string") {
      throw new RobloxApiError(`Asset ${assetId} has no preview picture${entry?.state ? ` (${text(entry.state, 40)})` : ""}.`);
    }
    let image: URL;
    try { image = new URL(entry.imageUrl); } catch { throw new RobloxApiError("Roblox returned a preview address that could not be read."); }
    if (image.protocol !== "https:" || image.port || image.username || image.password || !/(^|\.)rbxcdn\.com$/i.test(image.hostname)) throw new RobloxApiError("Roblox returned a preview on an unexpected host; it was not fetched.");
    const timeout = AbortSignal.timeout(30_000);
    const response = await this.fetchImpl(image, { redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok) throw new RobloxApiError(`The preview picture could not be fetched (${response.status}).`, response.status);
    const bytes = await readRobloxBytes(response, MAX_THUMBNAIL_BYTES);
    if (bytes.length < 8 || bytes.readUInt32BE(0) !== 0x89504e47) throw new RobloxApiError("The preview is not a PNG picture.");
    return bytes;
  }

}

/** A stable fingerprint of a file's bytes, used to avoid uploading the same file twice. */
export function fileHash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
