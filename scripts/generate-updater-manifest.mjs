/**
 * Signs the NSIS installer with Tauri's Ed25519 updater key (if `.sig` is not
 * already present) and generates Tauri v2's `latest.json` updater manifest and
 * `SHA256SUMS.txt` next to `Wright_<version>_x64-setup.exe`.
 *
 * Reads the private key from `TAURI_SIGNING_PRIVATE_KEY`,
 * `TAURI_SIGNING_PRIVATE_KEY_PATH`, or `%USERPROFILE%\.wright-release\updater.key`.
 *
 * Usage: node scripts/generate-updater-manifest.mjs [--repo owner/name] [--notes "..."]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("../", import.meta.url)));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const version = pkg.version;

const args = process.argv.slice(2);
let repo = "vo3pal/wright";
let notes = `Wright v${version}: see GitHub Releases for full changelog.`;
let forceSign = false;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--repo" && args[i + 1]) repo = args[++i];
  else if (args[i] === "--notes" && args[i + 1]) notes = args[++i];
  else if (args[i] === "--sign") forceSign = true;
}

const nsisDir = join(root, "app", "src-tauri", "target", "release", "bundle", "nsis");
const installerName = `Wright_${version}_x64-setup.exe`;
const installerPath = join(nsisDir, installerName);
const sigPath = `${installerPath}.sig`;

if (!statSync(installerPath, { throwIfNoEntry: false })?.isFile()) {
  throw new Error(`Missing installer: ${installerPath}`);
}

function loadPrivateKey() {
  if (process.env.TAURI_SIGNING_PRIVATE_KEY?.trim()) {
    return process.env.TAURI_SIGNING_PRIVATE_KEY.trim();
  }
  const candidate =
    process.env.TAURI_SIGNING_PRIVATE_KEY_PATH ||
    join(homedir(), ".wright-release", "updater.key");
  if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
    return readFileSync(candidate, "utf8").trim();
  }
  return null;
}

const exeStat = statSync(installerPath);
const sigStat = statSync(sigPath, { throwIfNoEntry: false });
const needsSign = forceSign || !sigStat?.isFile() || sigStat.mtimeMs < exeStat.mtimeMs;

if (needsSign) {
  const key = loadPrivateKey();
  if (!key) {
    throw new Error(
      `Missing updater signature (${sigPath}) and no private key found in TAURI_SIGNING_PRIVATE_KEY, TAURI_SIGNING_PRIVATE_KEY_PATH, or ~/.wright-release/updater.key`,
    );
  }
  const tauriCli = join(root, "app", "node_modules", "@tauri-apps", "cli", "tauri.js");
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "";
  const signed = spawnSync(
    process.execPath,
    [tauriCli, "signer", "sign", "-k", key, "-p", password, installerPath],
    { cwd: join(root, "app"), stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" },
  );
  if (signed.status !== 0) {
    throw new Error(`tauri signer sign failed (${signed.status}): ${signed.stderr || signed.stdout}`);
  }
  console.log(`Signed ${installerName} -> ${installerName}.sig`);
}

if (!statSync(sigPath, { throwIfNoEntry: false })?.isFile()) {
  throw new Error(`Missing updater signature: ${sigPath}`);
}

const exeBytes = readFileSync(installerPath);
const sha256 = createHash("sha256").update(exeBytes).digest("hex");
const signature = readFileSync(sigPath, "utf8").trim();
if (!signature) throw new Error(`Empty signature file: ${sigPath}`);

const manifest = {
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    "windows-x86_64": {
      signature,
      url: `https://github.com/${repo}/releases/download/v${version}/${installerName}`,
    },
  },
};

const manifestPath = join(nsisDir, "latest.json");
const sumsPath = join(nsisDir, "SHA256SUMS.txt");

writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
writeFileSync(sumsPath, `${sha256}  ${installerName}\n`, "utf8");

console.log(`Generated ${manifestPath}`);
console.log(`Generated ${sumsPath} (${sha256})`);
