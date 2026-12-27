/** Bundle the host's JavaScript and ship an unmodified Node runtime beside it.
 * Tauri copies the runtime via externalBin and the script via resources.
 * Keeping Node byte-for-byte intact preserves its publisher signature and
 * avoids creating a new executable whenever the application code changes. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, version as esbuildVersion } from "esbuild";
import * as tls from "node:tls";

if (typeof tls.getCACertificates !== "function" || typeof tls.setDefaultCACertificates !== "function") {
  throw new Error("Building the desktop host requires Node 22.19 or later with system certificate support.");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const binaries = join(root, "app", "src-tauri", "binaries");
const extension = process.platform === "win32" ? ".exe" : "";

async function fileHash(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function hostTriple() {
  try {
    return execFileSync("rustc", ["--print", "host-tuple"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    }).trim();
  } catch {
    const version = execFileSync("rustc", ["-Vv"], {
      cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"],
    });
    const match = /^host:\s*(\S+)$/m.exec(version);
    if (!match) throw new Error("Unable to determine the Rust target triple.");
    return match[1];
  }
}

const triple = hostTriple();
const runtimePath = join(binaries, `wright-host-${triple}${extension}`);
const scriptPath = join(binaries, "wright-host.cjs");
const licenseSource = process.env.WRIGHT_NODE_LICENSE ?? [
  join(dirname(process.execPath), "LICENSE"),
  join(dirname(process.execPath), "..", "LICENSE"),
  "/usr/share/doc/nodejs/copyright",
].find((path) => existsSync(path));
if (!licenseSource) throw new Error("Node's redistribution license was not found. Set WRIGHT_NODE_LICENSE to the LICENSE file from this Node release.");
const licensePath = join(binaries, "node-LICENSE.txt");
const licenseSHA256 = await fileHash(licenseSource);
const manifestPath = `${runtimePath}.build.json`;
const bundle = await build({
  absWorkingDir: root,
  entryPoints: [join(root, "src", "host", "main.ts")],
  outfile: "wright-host.cjs",
  write: false,
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node22",
  minify: true,
  keepNames: true,
  sourcemap: false,
  legalComments: "none",
});
const bundledBytes = bundle.outputFiles[0].contents;
const runtimeSHA256 = await fileHash(process.execPath);
const scriptSHA256 = createHash("sha256").update(bundledBytes).digest("hex");
const fingerprint = createHash("sha256").update(JSON.stringify({
  schema: 2, triple, runtimeSHA256, scriptSHA256, licenseSHA256, esbuildVersion,
  builder: await fileHash(fileURLToPath(import.meta.url)),
})).digest("hex");
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch {
  // A missing or unreadable cache is rebuilt.
}
if (!process.argv.includes("--force") && manifest?.fingerprint === fingerprint &&
    existsSync(runtimePath) && await fileHash(runtimePath) === runtimeSHA256 &&
    existsSync(scriptPath) && await fileHash(scriptPath) === scriptSHA256 &&
    existsSync(licensePath) && await fileHash(licensePath) === licenseSHA256) {
  console.log("Reusing Node runtime and host bundle (unchanged)");
  process.exit(0);
}

mkdirSync(binaries, { recursive: true });
async function publish(path, sha256, prepare) {
  if (existsSync(path) && await fileHash(path) === sha256) {
    console.log(`Preserved ${basename(path)} (identical bytes)`);
    return;
  }
  const pending = join(binaries, `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    prepare(pending);
    if (await fileHash(pending) !== sha256) throw new Error(`Copy verification failed for ${basename(path)}.`);
    // Windows scanners and sync clients can briefly hold the destination.
    // Retry the atomic replacement without deleting a usable existing file.
    for (let attempt = 0; ; attempt += 1) {
      if (existsSync(path) && await fileHash(path) === sha256) return;
      try {
        await rename(pending, path);
        break;
      } catch (error) {
        if (attempt >= 19 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        await delay(100);
      }
    }
    console.log(`Built ${basename(path)}`);
  } finally {
    rmSync(pending, { force: true });
  }
}
await publish(runtimePath, runtimeSHA256, (pending) => copyFileSync(process.execPath, pending));
await publish(scriptPath, scriptSHA256, (pending) => writeFileSync(pending, bundledBytes));
await publish(licensePath, licenseSHA256, (pending) => copyFileSync(licenseSource, pending));
writeFileSync(manifestPath, JSON.stringify({schema: 2, fingerprint, runtimeSHA256, scriptSHA256, licenseSHA256}, null, 2) + "\n");
