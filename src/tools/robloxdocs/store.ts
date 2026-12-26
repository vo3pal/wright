import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { buildIndex, guidePaths, type ApiDocs, type ApiDump, type DocsIndex } from "./indexer.js";
import { CREATOR_RAW, DOCS_URL, DUMP_URL, DocsError, TREE_URL, VERSION_URL, fetchText } from "./sources.js";

interface Meta {
  version?: string;
  dumpEtag?: string;
  docsEtag?: string;
  treeEtag?: string;
  treeSha?: string;
  checkedAt?: number;
  downloadedAt?: number;
  treeCheckedAt?: number;
}

export interface StoreOptions {
  dir: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** How often to ask whether Roblox shipped a new client. Default 6 hours. */
  checkIntervalMs?: number;
  /** Guide list refresh interval (GitHub API, 60 req/h anonymous). Default 24 hours. */
  treeIntervalMs?: number;
  /** Cached reference/guide pages expire after this. Default 3 days. */
  pageTtlMs?: number;
  log?: (message: string) => void;
}

/** Disk-backed, self-updating copy of the Roblox engine reference. */
export class RobloxDocsStore {
  private index: DocsIndex | null = null;
  private meta: Meta = {};
  private loading: Promise<DocsIndex> | null = null;
  private refreshing: Promise<void> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private lastError?: string;
  private readonly now: () => number;

  constructor(private readonly options: StoreOptions) { this.now = options.now ?? Date.now; }

  private path(name: string): string { return join(this.options.dir, name); }

  /** Load the cache, refresh in the background, and keep checking for new Roblox releases. */
  start(): void {
    void this.ready().catch(error => this.options.log?.(`Roblox docs unavailable: ${(error as Error).message}`));
    if (!this.timer) {
      this.timer = setInterval(() => { void this.refresh().catch(() => {}); }, Math.min(this.options.checkIntervalMs ?? 6 * 3600_000, 2 ** 31 - 1));
      this.timer.unref?.();
    }
  }

  close(): void { if (this.timer) clearInterval(this.timer); this.timer = undefined; }

  status(): { version?: string; downloadedAt?: number; checkedAt?: number; lastError?: string; entries: number } {
    return { version: this.meta.version, downloadedAt: this.meta.downloadedAt, checkedAt: this.meta.checkedAt, lastError: this.lastError, entries: this.index?.entries.length ?? 0 };
  }

  /** The index, downloading it first if no cached copy exists yet. */
  async ready(signal?: AbortSignal): Promise<DocsIndex> {
    if (this.index) {
      if (this.stale()) void this.refresh().catch(() => {});
      return this.index;
    }
    this.loading ??= (async () => {
      try {
        await this.loadDisk();
        if (this.index) { if (this.stale()) void this.refresh().catch(() => {}); return this.index; }
        await this.refresh(signal, true);
        if (!this.index) throw new DocsError("docs_unavailable", this.lastError ?? "Roblox docs could not be downloaded.");
        return this.index;
      } finally { this.loading = null; }
    })();
    return this.loading;
  }

  private stale(): boolean {
    return this.now() - (this.meta.checkedAt ?? 0) > (this.options.checkIntervalMs ?? 6 * 3600_000);
  }

  private async loadDisk(): Promise<void> {
    try { this.meta = JSON.parse(await readFile(this.path("meta.json"), "utf8")) as Meta; } catch { this.meta = {}; }
    try {
      const [dump, docs] = await Promise.all([readFile(this.path("api-dump.json"), "utf8"), readFile(this.path("api-docs.json"), "utf8")]);
      let guides: string[] = [];
      try { guides = JSON.parse(await readFile(this.path("guides.json"), "utf8")) as string[]; } catch { /* guides are optional */ }
      this.index = buildIndex(JSON.parse(dump) as ApiDump, JSON.parse(docs) as ApiDocs, guides, this.meta.version ?? "unknown");
    } catch {
      this.index = null;
    }
  }

  /** Check the client version; re-download when Roblox shipped a new one. Never throws for a background call. */
  async refresh(signal?: AbortSignal, foreground = false): Promise<void> {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      try {
        await mkdir(this.options.dir, { recursive: true });
        const fetcher = this.options.fetch;
        const version = (await fetchText(VERSION_URL, { fetch: fetcher, signal, timeoutMs: 15_000 })).body.trim();
        let changed = false;
        if (!this.index || version !== this.meta.version) {
          const [dump, docs] = await Promise.all([
            fetchText(DUMP_URL, { fetch: fetcher, signal, timeoutMs: 120_000 }),
            fetchText(DOCS_URL, { fetch: fetcher, signal, timeoutMs: 120_000 }),
          ]);
          const dumpJson = JSON.parse(dump.body) as ApiDump;
          const docsJson = JSON.parse(docs.body) as ApiDocs;
          if (!Array.isArray(dumpJson.Classes) || !Array.isArray(dumpJson.Enums) || typeof docsJson !== "object") {
            throw new DocsError("docs_invalid_response", "Roblox API data had an unexpected shape.");
          }
          await this.writeAtomic("api-dump.json", dump.body);
          await this.writeAtomic("api-docs.json", docs.body);
          // Reference pages describe the previous release; drop them.
          if (this.meta.version && this.meta.version !== version) await rm(this.path("pages"), { recursive: true, force: true });
          this.meta = { ...this.meta, version, dumpEtag: dump.etag, docsEtag: docs.etag, downloadedAt: this.now() };
          changed = true;
        }
        changed = (await this.refreshGuides(signal).catch(error => { this.options.log?.(`Roblox guide list not refreshed: ${(error as Error).message}`); return false; })) || changed;
        this.meta.checkedAt = this.now();
        await this.writeAtomic("meta.json", JSON.stringify(this.meta));
        if (changed) await this.loadDisk();
        this.lastError = undefined;
        if (changed) this.options.log?.(`Roblox docs updated to ${version} (${this.index?.entries.length ?? 0} entries).`);
      } catch (error) {
        this.lastError = (error as Error)?.message ?? String(error);
        this.options.log?.(`Roblox docs refresh failed: ${this.lastError}`);
        if (foreground && !this.index) throw error;
      } finally { this.refreshing = null; }
    })();
    return this.refreshing;
  }

  private async refreshGuides(signal?: AbortSignal): Promise<boolean> {
    const due = this.now() - (this.meta.treeCheckedAt ?? 0) > (this.options.treeIntervalMs ?? 24 * 3600_000);
    let exists = true;
    try { await stat(this.path("guides.json")); } catch { exists = false; }
    if (!due && exists) return false;
    const result = await fetchText(TREE_URL, { fetch: this.options.fetch, signal, etag: exists ? this.meta.treeEtag : undefined, timeoutMs: 60_000 });
    this.meta.treeCheckedAt = this.now();
    if (result.status === 304) return false;
    const tree = JSON.parse(result.body) as { sha?: string; tree?: Array<{ path: string; type?: string }> };
    if (!Array.isArray(tree.tree)) throw new DocsError("docs_invalid_response", "creator-docs tree had an unexpected shape.");
    await this.writeAtomic("guides.json", JSON.stringify(guidePaths(tree.tree)));
    const changed = tree.sha !== this.meta.treeSha;
    if (changed) await rm(join(this.path("pages"), "guides"), { recursive: true, force: true });
    this.meta.treeEtag = result.etag;
    this.meta.treeSha = tree.sha;
    return changed;
  }

  private async writeAtomic(name: string, body: string): Promise<void> {
    const target = this.path(name);
    const temp = `${target}.${process.pid}.tmp`;
    await writeFile(temp, body, "utf8");
    await rename(temp, target);
  }

  /** A creator-docs file (reference YAML or guide markdown), cached on disk. */
  async page(relative: string, signal?: AbortSignal): Promise<string> {
    if (!/^[\w./-]+\.(ya?ml|md)$/.test(relative) || relative.includes("..")) throw new DocsError("docs_invalid_request", "Invalid docs page path.");
    const folder = relative.startsWith("reference/") ? "reference" : "guides";
    const file = join(this.path("pages"), folder, `${createHash("sha1").update(relative).digest("hex").slice(0, 16)}-${relative.split("/").at(-1)}`);
    try {
      const info = await stat(file);
      if (this.now() - info.mtimeMs < (this.options.pageTtlMs ?? 3 * 86400_000)) return await readFile(file, "utf8");
    } catch { /* not cached */ }
    try {
      const result = await fetchText(CREATOR_RAW + relative, { fetch: this.options.fetch, signal, timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 });
      await mkdir(join(this.path("pages"), folder), { recursive: true });
      await writeFile(file, result.body, "utf8");
      await this.prunePages(join(this.path("pages"), folder));
      return result.body;
    } catch (error) {
      // Offline: an expired copy is still better than nothing.
      try { return await readFile(file, "utf8"); } catch { throw error; }
    }
  }

  private async prunePages(folder: string): Promise<void> {
    const names = await readdir(folder).catch(() => [] as string[]);
    if (names.length <= 1500) return;
    const stats = await Promise.all(names.map(async name => ({ name, mtime: (await stat(join(folder, name)).catch(() => null))?.mtimeMs ?? 0 })));
    stats.sort((a, b) => a.mtime - b.mtime);
    await Promise.all(stats.slice(0, names.length - 1200).map(item => rm(join(folder, item.name), { force: true })));
  }
}
