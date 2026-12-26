import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const releaseDir = join(root, "app", "src-tauri", "target", "release");
const executable = join(releaseDir, process.platform === "win32" ? "wright.exe" : "wright");
const host = join(releaseDir, process.platform === "win32" ? "wright-host.exe" : "wright-host");
const hostScript = join(releaseDir, "wright-host.cjs");

if (!existsSync(executable) || !existsSync(host) || !existsSync(hostScript)) {
  console.error("Wright's release build is missing. Run npm run build:desktop first.");
  process.exitCode = 1;
} else {
  const child = spawn(executable, [], {
    cwd: releaseDir,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.once("error", (error) => {
    console.error(`Could not start Wright: ${error.message}`);
    process.exitCode = 1;
  });
  child.once("spawn", () => child.unref());
}
