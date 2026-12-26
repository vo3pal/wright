import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lockId = createHash("sha256").update(root.toLowerCase()).digest("hex").slice(0, 16);
const lockPath = join(tmpdir(), `wright-desktop-dev-${lockId}.lock`);
let ownsLock = false;

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

function acquireLock() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, root, startedAt: Date.now() }));
      closeSync(fd);
      ownsLock = true;
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let owner = null;
      try {
        owner = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {}
      if (processExists(owner?.pid)) {
        throw new Error(`Wright desktop development is already running (launcher PID ${owner.pid}). Close it before starting another copy.`);
      }
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
  throw new Error("Could not acquire the Wright desktop development lock.");
}

function releaseLock() {
  if (!ownsLock) return;
  ownsLock = false;
  try {
    const owner = JSON.parse(readFileSync(lockPath, "utf8"));
    if (owner?.pid === process.pid) unlinkSync(lockPath);
  } catch {}
}

function checkPort(port) {
  return new Promise((resolveCheck, rejectCheck) => {
    const server = createServer();
    server.unref();
    server.once("error", (error) => {
      if (error?.code === "EADDRINUSE" || error?.code === "EACCES") {
        resolveCheck(false);
      } else {
        rejectCheck(error);
      }
    });
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolveCheck(true));
    });
  });
}

async function main() {
  acquireLock();
  process.once("exit", releaseLock);

  const requiredPorts = [
    { port: 1420, purpose: "Vite UI" },
    { port: 48271, purpose: "Studio bridge" },
  ];
  const availability = await Promise.all(
    requiredPorts.map(async (entry) => ({ ...entry, available: await checkPort(entry.port) })),
  );
  const conflicts = availability.filter((entry) => !entry.available);
  if (conflicts.length > 0) {
    const details = conflicts.map((entry) => `  - ${entry.port}: ${entry.purpose}`).join("\n");
    throw new Error(
      `Wright desktop cannot start because a previous development process is still using:\n${details}\nClose the existing Wright window/dev terminal, then run npm run dev:desktop again. No new processes were started.`,
    );
  }

  const command = process.platform === "win32" ? process.env.ComSpec ?? "cmd.exe" : "npm";
  const args = process.platform === "win32"
    ? ["/d", "/s", "/c", "npm --prefix app run tauri:dev"]
    : ["--prefix", "app", "run", "tauri:dev"];
  const child = spawn(command, args, {
    cwd: root,
    stdio: "inherit",
    windowsHide: false,
  });
  const code = await new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (exitCode) => resolveExit(exitCode ?? 1));
  });
  process.exitCode = code;
}

main().catch((error) => {
  console.error(`\n[wright dev] ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}).finally(releaseLock);
