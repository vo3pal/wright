import { setTimeout as wait } from "node:timers/promises";
import type { ToolResult } from "../../agent/types.js";
import { readRobloxBytes, RobloxApiError } from "../opencloud/client.js";

export interface Game {
  id: string;
  placeId: number;
  placeName: string;
  universeId: number;
  experienceName?: string;
}
export type Row = Record<string, unknown>;
export const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
export const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(row) : [];
export const label = (value: unknown, max = 100) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").trim().slice(0, max) : "";
export const idOf = (value: unknown) => /^[1-9]\d{0,15}$/.test(String(value)) && Number.isSafeInteger(Number(value)) ? String(value) : "";
export class CloudProblem extends Error {
  constructor(message: string, readonly code = "cloud_access", readonly indeterminate = false) { super(message); }
}
export function problem(error: unknown): Extract<ToolResult, { ok: false }> {
  const e = error instanceof CloudProblem ? error : new CloudProblem("Roblox did not respond. Check your connection and try a smaller request.", "cloud_unavailable");
  return { ok: false, code: e.code, error: e.message, ...(e.indeterminate ? { indeterminate: true } : {}) };
}
export function isPublishedGame(game?: Game): game is Game {
  return !!game && !!idOf(game.universeId) && !!idOf(game.placeId) && game.id === `place:${game.placeId}`;
}
export function published(game?: Game): asserts game is Game {
  if (!isPublishedGame(game)) throw new CloudProblem("Open a published game first. Local places can still use Wright in Studio.");
}
const MAX_BYTES = 2 * 1024 * 1024;
const OWNER_NAME_TTL_MS = 15 * 60_000;
const OWNER_NAME_STALE_MS = 24 * 60 * 60_000;
const OWNER_NAME_CACHE_MAX = 200;
interface OwnerNameEntry { name: string; until: number; staleUntil: number }
interface OwnerNameStore { entries: Map<string, OwnerNameEntry>; inflight: Map<string, Promise<string>> }
// Keyed by fetch implementation so production clients share verified names across uploads while isolated test fakes do not.
const ownerNameStores = new WeakMap<typeof fetch, OwnerNameStore>();
function ownerNameStore(http: typeof fetch): OwnerNameStore {
  let store = ownerNameStores.get(http);
  if (!store) ownerNameStores.set(http, store = { entries: new Map(), inflight: new Map() });
  return store;
}
function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener("abort", onAbort); resolve(value); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}
const analytics = "universe.analytics:read";
type Family = "game-pass" | "developer-product";
const subscriptions = "universe.subscription-product";
export const subscriptionId = (id: unknown): id is string => typeof id === "string" && /^EXP-[A-Za-z0-9_-]{1,64}$/.test(id);
type Scope = typeof analytics | "universe:read" | `${Family | "asset" | typeof subscriptions}:${"read" | "write"}`;
export type CloudFile = { name: "imageFile" | "fileContent"; fileName: string; contentType: string; read: () => Buffer };
interface Request {
  method: "GET" | "POST" | "PATCH";
  endpoint: string;
  scope: Scope;
  body?: Row;
  file?: CloudFile;
}
interface Reply { status: number; body: Row }
type Send = (request: Request, signal: AbortSignal) => Promise<Reply>;

function permission(scope: Scope) {
  const [service, action] = scope.split(":");
  const task = service === "universe" ? "game information" : scope === analytics ? "analytics" :
    service === "asset" ? "assets" : service === "game-pass" ? "game passes" : "developer products";
  return `${action === "write" ? "changes to" : "read access to"} ${task}`;
}

function failure(scope: Scope, status: number, text = ""): never {
  if (/9009|WAF Blocked/i.test(text)) throw new CloudProblem("Roblox blocked this request. Changing permissions will not fix it.", "cloud_blocked");
  if (status === 403) throw new CloudProblem(`Check the linked account and group role. In Settings > Extensions > Roblox Cloud, sign in again and grant ${permission(scope)} for this game.`);
  if (status === 401) throw new CloudProblem("The Roblox account link expired or was revoked. Sign in again in Settings > Extensions > Roblox Cloud.");
  if (status === 429) throw new CloudProblem("Roblox limited this request. Wait or narrow the date range.", "cloud_rate");
  if (status === 400 || status === 415) throw new CloudProblem("Roblox rejected these fields or this format. Check the selected metric, dimensions or listing.", "cloud_invalid");
  if (status === 404) throw new CloudProblem("Roblox could not find that resource for this game.", "cloud_missing");
  throw new CloudProblem("Roblox did not confirm the request. Check Creator Dashboard before trying again.", "cloud_unavailable", scope.endsWith(":write"));
}

function multipart(body: Row, file?: CloudFile) {
  const form = new FormData();
  for (const [name, value] of Object.entries(body)) {
    form.set(name, typeof value === "string" ? value : JSON.stringify(value));
  }
  if (file) {
    const bytes = file.read();
    form.set(file.name, new Blob([new Uint8Array(bytes)], { type: file.contentType }), file.fileName);
  }
  return form;
}

export async function boundedJson(response: Response): Promise<Row> {
  try {
    const bytes = await readRobloxBytes(response, MAX_BYTES);
    return row(JSON.parse(bytes.toString("utf8")));
  } catch (e) {
    if (e instanceof RobloxApiError) throw new CloudProblem("Roblox returned too much data. Narrow the request.", "cloud_limit");
    throw new CloudProblem("Roblox returned an incomplete response.", "cloud_unavailable");
  }
}

export function oauthClient(game: Game, access: (signal: AbortSignal, rejected?: string) => Promise<string>,
  guard: () => void, purpose: "read" | "write", http = fetch): CloudClient {
  published(game);
  return new CloudClient(game, async ({ scope, endpoint, method, body, file }, signal) => {
    if (scope.startsWith(`${subscriptions}:`)) throw new CloudProblem("Roblox sign-in supports subscription analytics only. Use Creator Dashboard > Monetization > Subscriptions for listings.");
    const write = scope.endsWith(":write");
    if (write && purpose !== "write") throw new CloudProblem("This chat is read only. Open the published game in Studio to make changes.");
    const send = (token: string) => {
      signal.throwIfAborted();
      guard();
      const headers = new Headers({ Authorization: `Bearer ${token}` });
      if (body && !write) headers.set("Content-Type", "application/json");
      return http(`https://apis.roblox.com${endpoint}`, {
        method, signal, redirect: "error", headers,
        body: body ? write ? multipart(body, file) : JSON.stringify(body) : undefined,
      });
    };
    guard();
    const token = await access(signal);
    let response = await send(token);
    // Refresh reads once. A mutation must never be replayed automatically.
    if (!write && response.status === 401) {
      await response.body?.cancel();
      signal.throwIfAborted();
      guard();
      const refreshed = await access(signal, token);
      if (refreshed !== token) response = await send(refreshed);
    }
    if (!response.ok) {
      // Inspect a bounded error for Roblox's WAF code, never return server text.
      const detail = await readRobloxBytes(response, 8192).catch(() => undefined);
      failure(scope, response.status, response.status === 403 ? detail?.toString("utf8") : undefined);
    }
    const data = response.status === 204 ? {} : await boundedJson(response).catch(e => {
      if (write) failure(scope, 0);
      throw e;
    });
    return { status: response.status, body: data };
  }, guard, http);
}

export class CloudClient {
  constructor(readonly game: Game, private readonly send: Send,
    readonly check: () => void = () => {}, private readonly publicFetch = fetch) {}
  get universe() { return this.game.universeId; }
  get title() { return label(this.game.experienceName) || label(this.game.placeName) || `Game ${this.universe}`; }
  private async request(req: Request, signal: AbortSignal): Promise<Row> {
    signal.throwIfAborted();
    try {
      this.check();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
      const { body, status } = await this.send(req, deadline);
      try {
        deadline.throwIfAborted();
        this.check();
      } catch (e) {
        // An approval that went stale after dispatch is not proof the write failed.
        if (req.scope.endsWith(":write")) failure(req.scope, 0);
        throw e;
      }
      if (status === 202 && req.scope === analytics && body.done !== false) throw new CloudProblem("Roblox did not return a trackable analytics operation.");
      if (body.error) failure(req.scope, Number(row(body.error).code) === 3000 ? 429 : 400);
      return body;
    } catch (e) {
      if (e instanceof CloudProblem) throw e;
      if (req.scope.endsWith(":write")) failure(req.scope, 0);
      throw new CloudProblem("Could not read Roblox Cloud. Check the connection and try again.", "cloud_unavailable");
    }
  }
  async metadata(signal: AbortSignal) {
    const data = await this.request({ method: "GET", endpoint: `/cloud/v2/universes/${this.universe}`, scope: "universe:read" }, signal);
    if (data.path !== `universes/${this.universe}`) throw new CloudProblem("Could not verify the selected game.");
    return data;
  }
  private async ownerName(type: "group" | "user", id: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const store = ownerNameStore(this.publicFetch);
    const key = `${type}:${id}`;
    const cached = store.entries.get(key);
    if (cached && cached.until > Date.now()) return cached.name;
    let pending = store.inflight.get(key);
    if (!pending) {
      pending = (async () => {
        const response = await this.publicFetch(`https://${type}s.roblox.com/v1/${type}s/${id}`, {
          redirect: "error", signal: AbortSignal.timeout(6000),
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          if (response.status === 429) throw new CloudProblem("Roblox rate-limited the owner lookup. Wait a moment and try again.", "cloud_rate");
          if (response.status >= 500) throw new CloudProblem("Roblox could not verify the owner's name right now. Try again shortly.", "cloud_unavailable");
          throw new CloudProblem("Could not verify the owner's name. Check Creator Dashboard.");
        }
        const owner = await boundedJson(response);
        const name = idOf(owner.id) === id ? label(owner.name) : "";
        if (!name) throw new CloudProblem("Could not verify the owner's name. Check Creator Dashboard.");
        store.entries.delete(key);
        if (store.entries.size >= OWNER_NAME_CACHE_MAX) {
          const oldest = store.entries.keys().next().value;
          if (oldest !== undefined) store.entries.delete(oldest);
        }
        const now = Date.now();
        store.entries.set(key, { name, until: now + OWNER_NAME_TTL_MS, staleUntil: now + OWNER_NAME_STALE_MS });
        return name;
      })().catch(error => {
        if (cached && cached.staleUntil > Date.now() &&
            (!(error instanceof CloudProblem) || error.code === "cloud_rate" || error.code === "cloud_unavailable")) {
          return cached.name;
        }
        throw error;
      }).finally(() => {
        if (store.inflight.get(key) === pending) store.inflight.delete(key);
      });
      store.inflight.set(key, pending);
    }
    return withSignal(pending, signal);
  }
  async owner(signal: AbortSignal) {
    const data = await this.metadata(signal);
    const type: "group" | "user" = data.group ? "group" : "user";
    const id = idOf(new RegExp(`^${type}s/(\\d+)$`).exec(String(data[type]))?.[1]);
    if (!id || (data.group && data.user)) throw new CloudProblem("Could not verify the owner of this game.");
    const name = await this.ownerName(type, id, signal);
    this.check();
    return { type, id, name, game: label(data.displayName) || this.title } as const;
  }
  async query(kind: "metrics" | "dimension-values", body: Row, signal: AbortSignal): Promise<Row[]> {
    const root = `v1/universes/${this.universe}`;
    let result = await this.request({ method: "POST", endpoint: `/analytics-query-api/${root}/${kind}`, scope: analytics, body }, signal);
    const path = result.path;
    for (let n = 0; result.done === false; n++) {
      if (typeof path !== "string" || result.path !== path || !new RegExp(`^${root}/operations/${kind}/[a-zA-Z0-9_-]{1,160}$`).test(path)) throw new CloudProblem("Roblox returned an unexpected operation for this game.");
      if (n >= 6) throw new CloudProblem("This query is taking too long. Use a shorter range.", "cloud_timeout");
      await wait(Math.min(300 * 2 ** n, 2000), undefined, { signal });
      result = await this.request({ method: "GET", endpoint: `/analytics-query-api/${path}`, scope: analytics }, signal);
    }
    const values = row(result.response).values;
    if (result.done !== true || (result.path && result.path !== path) || !result.response || (values !== undefined && !Array.isArray(values))) throw new CloudProblem("Roblox returned an incomplete analytics result.");
    return rows(values);
  }
  async feedback(days: 7 | 28, signal: AbortSignal) {
    const type = `INSIGHT_TYPE_PLAYER_FEEDBACK_REPORT_${days}_DAYS`;
    const base = `/universe-analytics-insights/v2/universes/${this.universe}/insights`;
    const list = await this.request({ method: "GET", endpoint: `${base}?insightTypes=${type}&limit=5`, scope: analytics }, signal);
    const matches = (item: Row) => item.insightType === type && Number(item.universeId) === this.universe;
    let report = rows(list.insights).filter(matches)
      .sort((a, b) => label(b.createdUtcTime).localeCompare(label(a.createdUtcTime)))[0];
    if (report && !report.summaryReportEvidence && /^[\w-]{1,100}$/.test(String(report.id ?? ""))) {
      report = row((await this.request({ method: "GET", endpoint: `${base}/${report.id}/detail`, scope: analytics }, signal)).insight);
    }
    return report && matches(report) ? report : undefined;
  }
  private get subscriptionRoot() {
    return `/experience-subscriptions/v1/experiences/${this.universe}/experience-subscriptions`;
  }
  subscriptionAnalytics(body: Row, signal: AbortSignal) {
    return this.request({ method: "POST", endpoint: `${this.subscriptionRoot}/analytics`, scope: analytics, body }, signal);
  }
  async subscriptionCatalog(signal: AbortSignal, options: { id?: string; cursor?: string; description?: string } = {}) {
    const { id, cursor, description } = options;
    if ((id !== undefined || description !== undefined) && !subscriptionId(id)) throw new CloudProblem("Use the existing EXP- subscription ID.");
    const endpoint = id ? `${this.subscriptionRoot}/${id}` :
      `${this.subscriptionRoot}?ResultsPerPage=50${cursor ? `&Cursor=${encodeURIComponent(cursor)}` : ""}`;
    return description === undefined
      ? this.request({ method: "GET", endpoint, scope: `${subscriptions}:read` }, signal)
      : this.request({ method: "PATCH", endpoint, scope: `${subscriptions}:write`, body: { description } }, signal);
  }
  shop(family: Family, signal: AbortSignal, options: { id?: string; page?: string; change?: Row; file?: CloudFile } = {}) {
    const { id, page, change, file } = options;
    if (id !== undefined && !idOf(id)) throw new CloudProblem("Invalid item ID.");
    const version = family === "game-pass" ? "v1" : "v2";
    const base = family === "game-pass" ? "/game-passes" : "/developer-products";
    const root = `${base}/${version}/universes/${this.universe}${base}${id ? `/${id}` : ""}`;
    if (change) return this.request({ method: id ? "PATCH" : "POST", endpoint: root, body: change, file, scope: `${family}:write` }, signal);
    const query = id ? "" : `?pageSize=50${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`;
    return this.request({ method: "GET", endpoint: `${root}/creator${query}`, scope: `${family}:read` }, signal);
  }
  asset(request: Row, file: CloudFile, signal: AbortSignal) {
    return this.request({ method: "POST", endpoint: "/assets/v1/assets", scope: "asset:write", body: { request }, file }, signal);
  }
  assetStatus(kind: "operations" | "assets", id: string, signal: AbortSignal) {
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(id)) throw new CloudProblem("Invalid asset operation.");
    return this.request({ method: "GET", endpoint: `/assets/v1/${kind}/${id}`, scope: "asset:read" }, signal);
  }
}
