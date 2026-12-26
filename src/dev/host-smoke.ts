/**
 * Smoke test for the Wright host sidecar. It verifies startup and proves the
 * durable FIFO rejects the 51st request instead of acknowledging then
 * silently dropping it. Run: npx tsx src/dev/host-smoke.ts
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const MAX_QUEUED = 50;
const dataDir = mkdtempSync(join(tmpdir(), "wright-host-smoke-"));
const bridgePort = 32_000 + (process.pid % 1_000);
const child = spawn(
  process.execPath,
  ["--import", "tsx", "src/host/main.ts"],
  {
    cwd: process.cwd(),
    env: {
      ...process.env,
      WRIGHT_DATA_DIR: dataDir,
      WRIGHT_BRIDGE_PORT: String(bridgePort),
    },
    stdio: ["pipe", "pipe", "inherit"],
  },
);

let started = false;
let queueAcks = 0;
let archiveWhileQueuedChecked = false;
let smokeThreadId: string | null = null;
let failed = false;
let shutdownSent = false;
let timeout: NodeJS.Timeout | null = null;
const rl = createInterface({ input: child.stdout, terminal: false });
rl.on("line", (line) => {
  const parsed = JSON.parse(line) as Record<string, any>;
  const label = parsed.type as string;
  const extra =
    label === "bootstrap"
      ? `projects=${parsed.state.projects.length} threads=${parsed.state.threads.length} model=${parsed.state.model}`
      : label === "ack"
        ? `id=${parsed.id} ok=${parsed.ok}${parsed.error ? ` err=${parsed.error}` : ""}`
        : label === "thread"
          ? `id=${parsed.thread.id}`
          : "";
  if (
    label === "ready" ||
    label === "bootstrap" ||
    label === "thread" ||
    (label === "ack" &&
      (parsed.id === "t1" || parsed.id === `queue-${MAX_QUEUED}` || parsed.id === "bye"))
  ) {
    console.log(`<- ${label} ${extra}`);
  }

  if (label === "bootstrap" && !started) {
    started = true;
    send({ id: "t1", type: "new_thread", projectId: "smoke:project" });
  }
  if (label === "ack" && parsed.id === "t1") {
    const threadId = parsed.data?.thread?.id;
    if (!parsed.ok || typeof threadId !== "string") {
      fail("new_thread did not return a thread ID");
      return;
    }
    smokeThreadId = threadId;
    for (let index = 0; index <= MAX_QUEUED; index++) {
      send({
        id: `queue-${index}`,
        type: "run",
        threadId,
        text: `capacity regression ${index}`,
      });
    }
  }
  if (label === "ack" && typeof parsed.id === "string" && parsed.id.startsWith("queue-")) {
    const index = Number(parsed.id.slice("queue-".length));
    const shouldAccept = index < MAX_QUEUED;
    if (parsed.ok !== shouldAccept) {
      fail(
        `queue-${index} should have been ${shouldAccept ? "accepted" : "rejected"}: ${parsed.error ?? "no error"}`,
      );
      return;
    }
    if (!shouldAccept && !String(parsed.error ?? "").includes("Queue is full")) {
      fail("the capacity rejection did not explain that the queue is full");
      return;
    }
    queueAcks++;
    if (parsed.id === "queue-0" && parsed.ok) {
      if (!smokeThreadId) {
        fail("queue admission was acknowledged without the smoke thread ID");
        return;
      }
      send({ id: "archive-while-queued", type: "archive_thread", threadId: smokeThreadId, archived: true });
    }
    if (queueAcks === MAX_QUEUED + 1 && archiveWhileQueuedChecked && !shutdownSent) {
      shutdownSent = true;
      console.log("host smoke ok — queue capacity is enforced; shutting down");
      send({ id: "bye", type: "shutdown" });
    }
  }
  if (label === "ack" && parsed.id === "archive-while-queued") {
    if (parsed.ok || !String(parsed.error ?? "").includes("Cancel the queued message")) {
      fail("host allowed an acknowledged queued message to be archived");
      return;
    }
    archiveWhileQueuedChecked = true;
    if (queueAcks === MAX_QUEUED + 1 && !shutdownSent) {
      shutdownSent = true;
      console.log("host smoke ok â€” queue capacity and archive safety are enforced; shutting down");
      send({ id: "bye", type: "shutdown" });
    }
  }
  if (label === "ack" && parsed.id === "bye" && timeout) clearTimeout(timeout);
});

child.once("exit", (code) => {
  if (timeout) clearTimeout(timeout);
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignored */ }
  process.exit(failed || code !== 0 ? 1 : 0);
});

function fail(message: string): void {
  if (failed) return;
  failed = true;
  console.error(`host smoke failed: ${message}`);
  if (!shutdownSent) {
    shutdownSent = true;
    send({ id: "bye", type: "shutdown" });
  }
}

function send(cmd: Record<string, unknown>): void {
  if (
    cmd.type !== "run" ||
    cmd.id === "queue-0" ||
    cmd.id === `queue-${MAX_QUEUED}`
  ) {
    console.log(`-> ${cmd.type}`);
  }
  child.stdin.write(JSON.stringify(cmd) + "\n");
}

timeout = setTimeout(() => {
  console.error("smoke timed out");
  failed = true;
  child.kill();
  process.exit(1);
}, 20_000);
