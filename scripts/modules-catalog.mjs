#!/usr/bin/env node
// Pin the community module catalog.
//
// Reads src/tools/modules/sources.json, resolves each module's ref to a
// commit, reads the module's source files at that commit with git, and writes
// src/tools/modules/catalog.json with every file's SHA-256 and the
// repository's licence file. Wright ships only these pointers and hashes; the
// code is fetched from the author's repository when a user installs it, and
// refused if a byte differs.
//
//   npm run modules:catalog
//
// Needs git on PATH. It uses git's smart HTTP (no GitHub API, so no hourly
// limit) and a shallow fetch of exactly the pinned commit.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isExcludedPath, isSourcePath, isUnsupportedInstanceFile } from "../src/tools/modules/sourceFiles.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sourcesPath = resolve(root, "src/tools/modules/sources.json");
const catalogPath = resolve(root, "src/tools/modules/catalog.json");
const sources = JSON.parse(readFileSync(sourcesPath, "utf8"));
const LICENCE_FILES = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENCE", "LICENCE.md", "license", "license.md", "LICENSE.MD"];

const git = (args, cwd, encoding = "utf8") =>
  execFileSync("git", args, { cwd, encoding, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const work = mkdtempSync(join(tmpdir(), "wright-modules-"));

/** The commit a tag or branch points at, without following a renamed repository. */
function resolveRef(repo, ref) {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref;
  const listed = git(["ls-remote", `https://github.com/${repo}.git`, `refs/tags/${ref}`, `refs/tags/${ref}^{}`, `refs/heads/${ref}`]);
  const rows = listed.trim().split("\n").filter(Boolean).map((line) => line.split("\t"));
  // An annotated tag lists the tag object and, with ^{}, the commit it names.
  const peeled = rows.find(([, name]) => name === `refs/tags/${ref}^{}`) ?? rows.find(([, name]) => name === `refs/tags/${ref}`) ?? rows.find(([, name]) => name === `refs/heads/${ref}`);
  if (!peeled) throw new Error(`${repo}: no tag or branch named ${ref}.`);
  return peeled[0];
}

const fetched = new Map();
/** A bare repository holding exactly one commit of `repo`. */
function checkout(repo, sha) {
  const key = `${repo}@${sha}`;
  if (fetched.has(key)) return fetched.get(key);
  const dir = join(work, `${repo.replace("/", "__")}-${sha.slice(0, 7)}`);
  git(["init", "--bare", "--quiet", dir], work);
  git(["fetch", "--quiet", "--depth", "1", `https://github.com/${repo}.git`, sha], dir);
  fetched.set(key, dir);
  return dir;
}

const modules = [];
try {
  for (const source of sources.modules) {
    const sha = resolveRef(source.repo, source.ref);
    const dir = checkout(source.repo, sha);
    const blobs = git(["ls-tree", "-r", "--name-only", sha], dir).split("\n").filter(Boolean);
    const single = blobs.includes(source.root);
    const under = single ? [source.root] : blobs.filter((path) => path.startsWith(`${source.root}/`));
    if (!under.length) throw new Error(`${source.id}: nothing at ${source.root} in ${source.repo}@${sha.slice(0, 7)}.`);
    const relative = (path) => single ? path.split("/").at(-1) : path.slice(source.root.length + 1);
    const unsupported = under.filter((path) => !isExcludedPath(relative(path)) && isUnsupportedInstanceFile(relative(path)));
    if (unsupported.length) throw new Error(`${source.id}: contains instance files Wright cannot install from source: ${unsupported.join(", ")}`);
    const files = under.filter((path) => isSourcePath(relative(path)) && !isExcludedPath(relative(path))).sort().map((path) => {
      const bytes = git(["cat-file", "blob", `${sha}:${path}`], dir, "buffer");
      return { path: relative(path), sha256: sha256(bytes), bytes: bytes.length };
    });
    if (!files.length) throw new Error(`${source.id}: no Luau files under ${source.root}.`);
    const licencePath = LICENCE_FILES.find((name) => blobs.includes(name));
    if (!licencePath) throw new Error(`${source.id}: ${source.repo} has no licence file at its root.`);
    const licenceBytes = git(["cat-file", "blob", `${sha}:${licencePath}`], dir, "buffer");
    const committedAt = git(["log", "-1", "--format=%cI", sha], dir).trim() || null;
    const tagLike = /^v?\d+(\.\d+)*([-+].*)?$/.test(source.ref);
    modules.push({
      ...source,
      commit: sha,
      committedAt,
      version: tagLike ? source.ref.replace(/^v/, "") : `${source.ref}@${sha.slice(0, 7)}`,
      files,
      licenceFile: { path: licencePath, sha256: sha256(licenceBytes), bytes: licenceBytes.length },
    });
    console.log(`${source.id.padEnd(12)} ${source.repo}@${sha.slice(0, 7)}  ${files.length} file(s), ${files.reduce((sum, file) => sum + file.bytes, 0).toLocaleString("en-US")} bytes, licence ${licencePath}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

writeFileSync(catalogPath, JSON.stringify({
  about: "Generated by `npm run modules:catalog` from sources.json. Do not edit by hand.",
  generatedAt: new Date().toISOString(),
  modules,
}, null, 2) + "\n");
console.log(`Wrote ${modules.length} modules to ${catalogPath}.`);
