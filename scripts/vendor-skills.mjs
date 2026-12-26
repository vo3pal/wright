/**
 * Copy the roblox-brain skills (MIT) into skills/roblox-brain at one pinned
 * commit. Only Markdown is copied: a SKILL.md and its references. The upstream
 * licence travels with the copy, and VENDOR.json records the commit and a hash
 * of every file so a later edit or a partial copy is noticed.
 *
 *   node scripts/vendor-skills.mjs           fetch the pinned commit and copy
 *   node scripts/vendor-skills.mjs --check   compare the copy with VENDOR.json
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const REPOSITORY = "https://github.com/TabooHarmony/roblox-brain";
const COMMIT = "ceee4aaa5004502e2a51d78b3c33bba44d84742b";
/**
 * Left out on purpose:
 * - roblox-studio-mcp describes another tool set; skills/wright covers Wright's.
 * - roblox-collaboration-mode tells the agent to stop and propose first, which
 *   is the job of Wright's access modes and approval prompts.
 */
const EXCLUDED = ["tools/roblox-studio-mcp", "core/roblox-collaboration-mode"];
const MAX_FILE_BYTES = 400_000;

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, "skills", "roblox-brain");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const posix = (path) => path.split(sep).join("/");

/** Every Markdown file of every skill under `skillsDir`, as upstream-relative paths. */
function skillFiles(skillsDir) {
  const files = [];
  for (const library of readdirSync(skillsDir).sort()) {
    const libraryDir = join(skillsDir, library);
    if (!lstatSync(libraryDir).isDirectory()) continue;
    for (const skill of readdirSync(libraryDir).sort()) {
      const skillDir = join(libraryDir, skill);
      if (!lstatSync(skillDir).isDirectory() || EXCLUDED.includes(`${library}/${skill}`)) continue;
      const candidates = [join(skillDir, "SKILL.md")];
      const references = join(skillDir, "references");
      if (existsSync(references) && lstatSync(references).isDirectory()) {
        for (const name of readdirSync(references).sort()) if (name.endsWith(".md")) candidates.push(join(references, name));
      }
      for (const file of candidates) {
        const stat = lstatSync(file);
        if (!stat.isFile()) throw new Error(`${file} is not a regular file.`);
        if (stat.size > MAX_FILE_BYTES) throw new Error(`${file} is larger than ${MAX_FILE_BYTES} bytes.`);
        files.push(posix(relative(skillsDir, file)));
      }
    }
  }
  return files;
}

function check() {
  const manifest = JSON.parse(readFileSync(join(target, "VENDOR.json"), "utf8"));
  if (!existsSync(join(target, "LICENSE"))) throw new Error("skills/roblox-brain/LICENSE is missing.");
  const present = skillFiles(target);
  const expected = Object.keys(manifest.files).sort();
  const extra = present.filter((file) => !(file in manifest.files));
  const missing = expected.filter((file) => !present.includes(file));
  const changed = present.filter((file) => file in manifest.files && sha256(readFileSync(join(target, file))) !== manifest.files[file]);
  if (extra.length || missing.length || changed.length) {
    throw new Error(`skills/roblox-brain differs from VENDOR.json.${missing.length ? ` Missing: ${missing.join(", ")}.` : ""}${extra.length ? ` Not recorded: ${extra.join(", ")}.` : ""}${changed.length ? ` Changed: ${changed.join(", ")}.` : ""} Run node scripts/vendor-skills.mjs.`);
  }
  console.log(`skills/roblox-brain matches ${manifest.commit.slice(0, 12)} (${expected.length} files).`);
}

function vendor() {
  const checkout = mkdtempSync(join(tmpdir(), "wright-skills-"));
  const git = (...args) => execFileSync("git", args, { cwd: checkout, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
  try {
    git("init", "--quiet");
    git("remote", "add", "origin", `${REPOSITORY}.git`);
    git("fetch", "--quiet", "--depth", "1", "origin", COMMIT);
    git("-c", "advice.detachedHead=false", "checkout", "--quiet", "FETCH_HEAD");
    const head = git("rev-parse", "HEAD").trim();
    if (head !== COMMIT) throw new Error(`Fetched ${head}, expected ${COMMIT}.`);
    const licence = readFileSync(join(checkout, "LICENSE"), "utf8");
    if (!/^MIT License/.test(licence.trimStart())) throw new Error("The upstream licence is no longer MIT. Stop and review before vendoring.");
    const source = join(checkout, "skills");
    const files = {};
    rmSync(target, { recursive: true, force: true });
    for (const file of skillFiles(source)) {
      // Normalise line endings so the recorded hash does not depend on git's autocrlf.
      const text = readFileSync(join(source, file), "utf8").replace(/\r\n/g, "\n");
      const destination = join(target, file);
      mkdirSync(dirname(destination), { recursive: true });
      writeFileSync(destination, text);
      files[file] = sha256(Buffer.from(text));
    }
    writeFileSync(join(target, "LICENSE"), licence.replace(/\r\n/g, "\n"));
    writeFileSync(join(target, "VENDOR.json"), `${JSON.stringify({
      name: "roblox-brain",
      repository: REPOSITORY,
      commit: COMMIT,
      committed: git("log", "-1", "--format=%cI").trim(),
      licence: "MIT",
      excluded: EXCLUDED,
      files,
    }, null, 2)}\n`);
    console.log(`Vendored ${Object.keys(files).length} files from ${REPOSITORY} at ${COMMIT.slice(0, 12)}.`);
  } finally {
    rmSync(checkout, { recursive: true, force: true });
  }
}

if (process.argv.includes("--check")) check();
else { vendor(); check(); }
