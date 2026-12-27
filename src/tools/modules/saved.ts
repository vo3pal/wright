/**
 * Modules the user installed from GitHub, kept as catalog entries of their own
 * in `<data>/modules/saved.json`. Each is pinned to the commit the user
 * approved, with a hash for every file, so installing it again (in this place
 * or another) fetches exactly those bytes and asks nothing; any other bytes are
 * refused like a catalog file that changed.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CatalogFile, InstallableModule } from "./catalog.js";

const MAX_SAVED = 200;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const HASH = /^[0-9a-f]{64}$/;

function validFile(file: unknown): file is CatalogFile {
  const value = file as CatalogFile | null;
  return !!value && typeof value.path === "string" && value.path.length > 0 && !value.path.split("/").includes("..") && HASH.test(value.sha256) && Number.isSafeInteger(value.bytes);
}

function valid(entry: unknown): entry is InstallableModule {
  const value = entry as InstallableModule | null;
  return !!value && typeof value.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value.id) && typeof value.instanceName === "string" && /^[\w-]+$/.test(value.instanceName) &&
    REPO.test(value.repo ?? "") && /^[0-9a-f]{40}$/.test(value.commit ?? "") && typeof value.root === "string" && !value.root.split("/").includes("..") &&
    Array.isArray(value.files) && value.files.length > 0 && value.files.every(validFile) && (value.licenceFile === null || validFile(value.licenceFile)) &&
    typeof value.saved?.metaId === "string" && Array.isArray(value.tags);
}

export class SavedModules {
  constructor(private readonly path: string) {}

  list(): InstallableModule[] {
    let parsed: unknown;
    try { parsed = JSON.parse(readFileSync(this.path, "utf8")); } catch { return []; }
    const modules = (parsed as { modules?: unknown } | null)?.modules;
    return Array.isArray(modules) ? modules.filter(valid) : [];
  }

  /**
   * Keep an install. The same repository folder replaces its earlier entry and
   * keeps its id; otherwise the id is the module's name, made unique.
   */
  save(entry: Omit<InstallableModule, "id">, wantedId: string, taken: ReadonlySet<string>): InstallableModule {
    const all = this.list();
    const same = all.find((existing) => existing.saved?.metaId === entry.saved?.metaId);
    const used = new Set([...taken, ...all.filter((existing) => existing !== same).map((existing) => existing.id)]);
    const base = wantedId.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "module";
    let id = same?.id ?? base;
    if (!same && used.has(id)) id = `${entry.author.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}-${base}`.slice(0, 60);
    for (let index = 2; !same && used.has(id); index++) id = `${base}-${index}`;
    const saved = { ...entry, id } as InstallableModule;
    const next = [saved, ...all.filter((existing) => existing !== same)].slice(0, MAX_SAVED);
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, modules: next }, null, 1));
    renameSync(temporary, this.path);
    return saved;
  }
}
