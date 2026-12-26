/**
 * Reads module code from GitHub, and nothing else. Only raw.githubusercontent.com
 * and api.github.com are reachable, redirects are refused (a moved repository
 * is reported, not followed), and every response is size-capped.
 */
export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export const LIMITS = { fileBytes: 1_000_000, totalBytes: 3_000_000, files: 300, licenceBytes: 200_000 };
const ALLOWED_HOSTS = new Set(["raw.githubusercontent.com", "api.github.com"]);
const TIMEOUT_MS = 20_000;
export const LICENCE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "license", "license.md", "LICENSE.MD"];

export class ModuleFetchError extends Error {}

export async function getAllowed(url: string, fetcher: Fetcher, signal?: AbortSignal, maxBytes = LIMITS.fileBytes): Promise<Buffer> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new ModuleFetchError(`Wright only reads module code from GitHub (raw.githubusercontent.com and api.github.com), not ${parsed.hostname}.`);
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const response = await fetcher(url, {
    redirect: "manual",
    headers: { "User-Agent": "Wright", Accept: parsed.hostname === "api.github.com" ? "application/vnd.github+json" : "*/*" },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.status >= 300 && response.status < 400) {
    throw new ModuleFetchError(`${parsed.hostname} redirected ${parsed.pathname} to ${response.headers.get("location") ?? "another address"}. Wright does not follow redirects for code: the repository has probably moved, so use its new owner/name.`);
  }
  if ((response.status === 403 || response.status === 429) && parsed.hostname === "api.github.com") {
    // GitHub answers 403 for other refusals too; only its own headers say the hourly allowance is gone.
    const used = response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after");
    if (!used) throw new ModuleFetchError(`GitHub refused ${parsed.pathname} (HTTP 403). Nothing was installed.`);
    const reset = Number(response.headers.get("x-ratelimit-reset") ?? 0) * 1000 || Number(response.headers.get("retry-after") ?? 0) * 1000 + Date.now();
    const minutes = reset > Date.now() ? Math.ceil((reset - Date.now()) / 60_000) : 0;
    throw new ModuleFetchError("GitHub's limit of 60 anonymous requests an hour is used up on this network, so the repository could not be listed and nothing was installed. " +
      `${minutes ? `It resets in about ${minutes} minute${minutes === 1 ? "" : "s"}; retry then` : "Retry later"}. Catalog modules (install_module with id) do not use that limit.`);
  }
  if (response.status === 404) throw new ModuleFetchError(`Nothing found at ${parsed.hostname}${parsed.pathname}.`);
  if (!response.ok) throw new ModuleFetchError(`${parsed.hostname} answered HTTP ${response.status} for ${parsed.pathname}.`);
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > maxBytes) throw new ModuleFetchError(`${parsed.pathname} is ${declared.toLocaleString("en-US")} bytes, more than the ${maxBytes.toLocaleString("en-US")} Wright accepts.`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > maxBytes) throw new ModuleFetchError(`${parsed.pathname} is larger than the ${maxBytes.toLocaleString("en-US")} bytes Wright accepts.`);
  return bytes;
}

export function rawUrl(repo: string, commit: string, path: string): string {
  return `https://raw.githubusercontent.com/${repo}/${commit}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

async function apiJson<T>(path: string, fetcher: Fetcher, signal?: AbortSignal): Promise<T> {
  return JSON.parse((await getAllowed(`https://api.github.com${path}`, fetcher, signal, 5_000_000)).toString("utf8")) as T;
}

/** owner/repo from "owner/repo" or a github.com link, with the ref and path a /tree/ or /blob/ link carries. */
export function parseGitHub(value: string): { repo: string; ref?: string; path?: string } | null {
  const text = value.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  const link = /^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.+))?)?$/i.exec(text);
  if (link) return { repo: `${link[1]}/${link[2]}`, ...(link[3] ? { ref: decodeURIComponent(link[3]) } : {}), ...(link[4] ? { path: decodeURIComponent(link[4]) } : {}) };
  const short = /^([\w.-]+)\/([\w.-]+)$/.exec(text);
  return short ? { repo: `${short[1]}/${short[2]}` } : null;
}

export interface ResolvedRepo { repo: string; commit: string; licence: string | null; archived: boolean; paths: string[] }

/** The repository's licence, the commit a ref names, and every file at that commit: three API requests. */
export async function resolveRepo(repo: string, ref: string | undefined, fetcher: Fetcher, signal?: AbortSignal): Promise<ResolvedRepo> {
  const info = await apiJson<{ default_branch?: string; license?: { spdx_id?: string } | null; archived?: boolean }>(`/repos/${repo}`, fetcher, signal);
  const commit = /^[0-9a-f]{40}$/i.test(ref ?? "") ? ref! : (await apiJson<{ sha: string }>(`/repos/${repo}/commits/${encodeURIComponent(ref ?? info.default_branch ?? "main")}`, fetcher, signal)).sha;
  const tree = await apiJson<{ truncated?: boolean; tree?: Array<{ path: string; type: string }> }>(`/repos/${repo}/git/trees/${commit}?recursive=1`, fetcher, signal);
  if (tree.truncated) throw new ModuleFetchError(`${repo} is too large for GitHub to list in one request. Pass path to the module's own folder.`);
  const spdx = info.license?.spdx_id;
  return { repo, commit, licence: spdx && spdx !== "NOASSERTION" ? spdx : spdx === "NOASSERTION" ? "a licence GitHub does not recognise" : null, archived: info.archived === true,
    paths: (tree.tree ?? []).filter((entry) => entry.type === "blob").map((entry) => entry.path) };
}

/** github.com paths that are not repositories. */
const NOT_REPOSITORIES = new Set(["sponsors", "orgs", "user-attachments", "features", "topics", "settings", "marketplace", "apps", "login", "about", "collections", "search", "notifications"]);

/**
 * The repository an author's links point at most often, with the module's
 * folder or file when one link names it. Wiki, issue, release and README links
 * count towards the repository but never become the path.
 */
export function githubTarget(links: readonly string[]): { repo: string; ref?: string; path?: string } | null {
  const repos = new Map<string, { repo: string; ref?: string; path?: string; count: number; first: number }>();
  links.forEach((link, index) => {
    let parts: string[];
    try { parts = new URL(link).pathname.split("/").filter(Boolean).map(decodeURIComponent); } catch { return; }
    if (parts.length < 2 || NOT_REPOSITORIES.has(parts[0]!.toLowerCase()) || !/^[\w.-]+$/.test(parts[0]!) || !/^[\w.-]+$/.test(parts[1]!)) return;
    const repo = `${parts[0]}/${parts[1]!.replace(/\.git$/i, "")}`;
    const entry = repos.get(repo.toLowerCase()) ?? { repo, count: 0, first: index };
    entry.count++;
    const path = parts.slice(4).join("/");
    if (!entry.path && (parts[2] === "tree" || parts[2] === "blob") && path && !/\.(?:md|txt|png|jpe?g|gif|json|toml|rbxm|rbxl)$/i.test(path)) {
      entry.ref = parts[3];
      entry.path = path;
    }
    repos.set(repo.toLowerCase(), entry);
  });
  const best = [...repos.values()].sort((a, b) => b.count - a.count || a.first - b.first)[0];
  return best ? { repo: best.repo, ...(best.path ? { ref: best.ref, path: best.path } : {}) } : null;
}

/** The folder or file a Rojo project file serves as the module, when the repository has one. */
export async function rojoModulePath(repo: ResolvedRepo, fetcher: Fetcher, signal?: AbortSignal): Promise<string | null> {
  if (!repo.paths.includes("default.project.json")) return null;
  let project: { tree?: { $path?: unknown } };
  try { project = JSON.parse((await getAllowed(rawUrl(repo.repo, repo.commit, "default.project.json"), fetcher, signal, 100_000)).toString("utf8")); } catch { return null; }
  const path = typeof project.tree?.$path === "string" ? project.tree.$path.replace(/^\.?\/+|\/+$/g, "") : "";
  if (!path || path.split("/").includes("..")) return null;
  return repo.paths.includes(path) || repo.paths.some((file) => file.startsWith(`${path}/`)) ? path : null;
}
