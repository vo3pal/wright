import { setTimeout as delay } from "node:timers/promises";

export const FORUM_ORIGIN = "https://devforum.roblox.com";
export class ForumError extends Error {
  constructor(public readonly code: string, message: string, public readonly retryAfterMs?: number) { super(message); }
}
export interface RequestScope { signal: AbortSignal; runId: string; deadline: number }
export interface Cached<T> { value: T; fetchedAt: number; hit: boolean; ageMs: number }
export interface HttpOptions {
  fetch?: typeof fetch;
  now?: () => number;
  attemptMs?: number;
  searchPacingMs?: number;
  maxBytes?: number;
  cacheEntries?: number;
  cacheBytes?: number;
  requestBudget?: number;
}
type QueueEntry = { search: boolean; signal: AbortSignal; resolve: () => void; reject: (error: unknown) => void; cancel: () => void };

export function retryAfter(value: string | null, now: number): number {
  if (!value) return 1000;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 1000;
}

/** One host-owned transport. No coalescing: cancellation always owns its fetch. */
export class ForumHttp {
  private readonly fetcher: typeof fetch;
  readonly now: () => number;
  private active = 0;
  private queue: QueueEntry[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private nextSearchAt = 0;
  private cooldown = 0;
  private closed = new AbortController();
  private cache = new Map<string, { value: unknown; fetchedAt: number; bytes: number; ttl: number }>();
  private cacheSize = 0;
  private budgets = new Map<string, number>();

  constructor(private readonly options: HttpOptions = {}) { this.fetcher = options.fetch ?? fetch; this.now = options.now ?? Date.now; }
  endRun(runId: string): void { this.budgets.delete(runId); }
  close(): void {
    this.closed.abort(new Error("DevForum client closed."));
    if (this.timer) clearTimeout(this.timer);
    this.cache.clear(); this.cacheSize = 0; this.budgets.clear();
  }
  private pump(): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.closed.signal.aborted || this.active >= 2 || !this.queue.length) return;
    const now = this.now();
    const index = this.queue.findIndex(q => Math.max(this.cooldown, q.search ? this.nextSearchAt : 0) <= now);
    if (index < 0) {
      const at = Math.min(...this.queue.map(q => Math.max(this.cooldown, q.search ? this.nextSearchAt : 0)));
      this.timer = setTimeout(() => this.pump(), Math.max(1, at - now)); return;
    }
    const entry = this.queue.splice(index, 1)[0]!;
    entry.signal.removeEventListener("abort", entry.cancel);
    this.active++;
    if (entry.search) this.nextSearchAt = now + (this.options.searchPacingMs ?? 800);
    entry.resolve(); this.pump();
  }
  private acquire(search: boolean, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.queue.length >= 20) throw new ForumError("devforum_queue_full", "DevForum request queue is full. Try again after current reads finish.");
    return new Promise((resolve, reject) => {
      const entry: QueueEntry = { search, signal, resolve, reject, cancel: () => {
        this.queue = this.queue.filter(item => item !== entry); reject(signal.reason); this.pump();
      } };
      signal.addEventListener("abort", entry.cancel, { once: true }); this.queue.push(entry); this.pump();
    });
  }
  private spend(scope: RequestScope): void {
    const used = this.budgets.get(scope.runId) ?? 0;
    const budget = this.options.requestBudget ?? 48;
    if (used >= budget) throw new ForumError("devforum_budget_exceeded", `This run used its ${budget}-request DevForum allowance. Use the evidence already retrieved or continue in a new run.`);
    this.budgets.set(scope.runId, used + 1);
  }
  async get<T>(path: string, ttl: number, validate: (value: unknown) => T, scope: RequestScope): Promise<Cached<T>> {
    const url = new URL(path, FORUM_ORIGIN);
    if (url.origin !== FORUM_ORIGIN || !/^\/(?:search\.json|site\.json|t\/\d+(?:\/posts)?\.json|posts\/by_number\/\d+\/\d+\.json)$/.test(url.pathname)) {
      throw new ForumError("devforum_invalid_request", "Unsupported DevForum endpoint.");
    }
    const signal = AbortSignal.any([scope.signal, this.closed.signal]); signal.throwIfAborted();
    const key = url.href, cached = this.cache.get(key), now = this.now();
    if (cached && now - cached.fetchedAt < cached.ttl) {
      this.cache.delete(key); this.cache.set(key, cached);
      return {value: cached.value as T, fetchedAt: cached.fetchedAt, hit: true, ageMs: Math.max(0, now - cached.fetchedAt)};
    }
    if (cached) { this.cache.delete(key); this.cacheSize -= cached.bytes; }
    let last: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      if (this.cooldown >= scope.deadline) throw new ForumError("devforum_rate_limited", `DevForum is rate limited. Try again after ${new Date(this.cooldown).toISOString()}.`, this.cooldown - this.now());
      await this.acquire(url.pathname === "/search.json", signal);
      try {
        const attemptSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(this.options.attemptMs ?? 10_000, scope.deadline - this.now())))]);
        const value = validate(await this.request(url, attemptSignal, scope));
        const fetchedAt = this.now(), bytes = Buffer.byteLength(JSON.stringify(value));
        if (bytes <= (this.options.cacheBytes ?? 16 * 1024 * 1024)) {
          const previous = this.cache.get(key);
          if (previous) this.cacheSize -= previous.bytes;
          this.cache.delete(key); this.cache.set(key, {value, fetchedAt, bytes, ttl}); this.cacheSize += bytes;
          while (this.cache.size > (this.options.cacheEntries ?? 100) || this.cacheSize > (this.options.cacheBytes ?? 16 * 1024 * 1024)) {
            const oldest = this.cache.keys().next().value!; this.cacheSize -= this.cache.get(oldest)!.bytes; this.cache.delete(oldest);
          }
        }
        return {value, fetchedAt, hit: false, ageMs: 0};
      } catch (error) { last = error; }
      finally { this.active--; this.pump(); }
      signal.throwIfAborted();
      if ((last as Error)?.name === "TimeoutError") last = new ForumError("devforum_timeout", "DevForum timed out. Try fewer terms or a title-focused search.");
      if (last instanceof ForumError && !["devforum_rate_limited", "devforum_unavailable", "devforum_timeout"].includes(last.code)) throw last;
      if (attempt === 0) {
        const wait = Math.max(300, this.cooldown - this.now());
        if (this.now() + wait >= scope.deadline) break;
        await delay(wait, undefined, {signal});
      }
    }
    if (last instanceof ForumError) throw last;
    throw new ForumError("devforum_network_error", "Could not reach the public DevForum. Check your connection and try again.");
  }
  private async request(initial: URL, signal: AbortSignal, scope: RequestScope): Promise<unknown> {
    let url = initial;
    for (let redirect = 0; redirect <= 2; redirect++) {
      this.spend(scope);
      const response = await this.fetcher(url, {method: "GET", redirect: "manual", credentials: "omit", signal,
        headers: {Accept: "application/json", "User-Agent": "Wright/0.1 (public DevForum reader)"}});
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        const next = location ? new URL(location, url) : null;
        if (!next || next.origin !== FORUM_ORIGIN || next.username || next.password || redirect === 2) throw new ForumError("devforum_access_denied", "DevForum redirected outside its public HTTPS origin. Access is unavailable.");
        url = next; continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) {
          const wait = retryAfter(response.headers.get("retry-after"), this.now());
          this.cooldown = Math.max(this.cooldown, this.now() + wait);
          throw new ForumError("devforum_rate_limited", `DevForum is rate limited. Retry after ${new Date(this.cooldown).toISOString()}.`, wait);
        }
        if (response.status === 401 || response.status === 403) throw new ForumError("devforum_access_denied", "DevForum denied anonymous access. Public content is unavailable; no sign-in or challenge bypass was attempted.");
        if (response.status === 404) throw new ForumError("devforum_not_found", "This DevForum topic or post is unavailable, removed, or private. Try a public source link.");
        throw new ForumError(response.status >= 500 ? "devforum_unavailable" : "devforum_invalid_response", `DevForum returned HTTP ${response.status}. Try again later or narrow the query.`);
      }
      const max = this.options.maxBytes ?? 2 * 1024 * 1024;
      if (Number(response.headers.get("content-length")) > max) { await response.body?.cancel(); throw new ForumError("devforum_response_too_large", "DevForum response exceeds the 2 MiB limit. Read a specific post instead."); }
      if (!response.headers.get("content-type")?.includes("application/json")) { await response.body?.cancel(); throw new ForumError("devforum_invalid_response", "DevForum returned a non-JSON page, possibly an access challenge. Try again later."); }
      const reader = response.body?.getReader();
      if (!reader) throw new ForumError("devforum_invalid_response", "DevForum returned an empty response body.");
      let size = 0; const chunks: Uint8Array[] = [];
      const abort = () => { void reader.cancel().catch(() => {}); };
      signal.addEventListener("abort", abort, {once: true});
      try {
        for (;;) {
          signal.throwIfAborted(); const {done, value} = await reader.read(); signal.throwIfAborted(); if (done) break;
          size += value.byteLength;
          if (size > max) throw new ForumError("devforum_response_too_large", "DevForum response exceeds the 2 MiB limit. Read a specific post instead.");
          chunks.push(value);
        }
        try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { throw new ForumError("devforum_invalid_response", "DevForum returned malformed JSON. Try again later."); }
      } finally { signal.removeEventListener("abort", abort); await reader.cancel().catch(() => {}); reader.releaseLock(); }
    }
    throw new ForumError("devforum_invalid_response", "Too many DevForum redirects.");
  }
}
