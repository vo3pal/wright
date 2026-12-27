import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { MockStudio } from "../bridge/mockStudio.js";
import type { HostEvent } from "./protocol.js";

const socket = createServer();
await new Promise<void>(resolve => socket.listen(0, "127.0.0.1", resolve));
const port = (socket.address() as { port: number }).port;
await new Promise<void>(resolve => socket.close(() => resolve()));
const dir = mkdtempSync(join(tmpdir(), "wright-account-"));
const projectId = "place:12", threadId = "account-test", link = "demo".repeat(10);
const cloud = { projectId, link, universeId: 77 };
const meta = { projectId, id: threadId, title: "Read game", createdAt: Date.now(), updatedAt: Date.now(), archived: false };
const ordinary = { projectId, threadId, queueId: "studio", text: "edit", status: "queued", enqueuedAt: Date.now() };
writeFileSync(join(dir, "wright-store.json"), JSON.stringify({
  version: 1, threads: [{ meta, messages: [], events: [] }],
  projects: [{ id: projectId, placeId: 12, universeId: 77, placeName: "Example" }],
  queue: [ordinary, { ...ordinary, queueId: "restored", text: "Visits", cloud, access: "full_auto" }],
}));
const child = spawn(process.execPath, ["--import", "tsx", "--import", "./src/host/robloxAccount.fixture.mjs", "src/host/main.ts"], {
  env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dir, NODE_OPTIONS: "", NODE_PATH: "", MOCK_STUDIO: "0",
    DOTENV_CONFIG_PATH: join(dir, "fixture.env"), WRIGHT_BRIDGE_PORT: String(port), WRIGHT_REQUIRE_PAIRING: "false" },
  stdio: ["pipe", "pipe", "pipe"],
});
const exit = new Promise(resolve => child.once("exit", resolve));
const other = new MockStudio({ pluginVersion: "1.0.0", placeId: 33, universeId: 88, placeName: "Other" });
let diagnostics = "";
child.stderr.on("data", chunk => { diagnostics += String(chunk); });
const events: HostEvent[] = [];
const send = (frame: object) => child.stdin.write(`${JSON.stringify(frame)}\n`);
let hold = false, accesses = 0;
createInterface({ input: child.stdout }).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.type === "roblox_access_request") {
    assert.equal(frame.link, link);
    accesses++;
    if (!hold) send({ type: "roblox_access_result", id: frame.id, access: "test-access" });
  } else events.push(frame);
});
async function until(check: () => boolean) {
  for (let n = 0; n < 500; n++) {
    if (check()) return;
    if (child.exitCode !== null) break;
    await delay(20);
  }
  assert.fail(`Sidecar did not reach expected state: ${diagnostics.slice(-500)} ${JSON.stringify(events.at(-1))?.slice(0,300)}`);
}
let seq = 0;
async function command(frame: object) {
  const id = String(++seq);
  send({ ...frame, id });
  const ack = () => events.find(e => e.type === "ack" && e.id === id);
  await until(() => !!ack());
  const reply = ack();
  assert(reply?.type === "ack");
  return reply;
}
try {
  send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Stand-in", baseUrl: "http://127.0.0.1:1", model: "fixture" },
    apiKey: "fake", roblox: { configured: true, name: "Creator", link } });
  await until(() => events.some(e => e.type === "agent" && e.event.type === "run_end"));
  const final = events.find(e => e.type === "agent" && e.event.type === "final");
  assert(final?.type === "agent" && final.event.type === "final");
  assert.equal(final.event.text, "read_analytics,read_feedback,read_funnel,read_shop / verified");
  assert.equal(final.event.runId, "restored");
  assert(!events.some(e => e.type === "user_message" && e.runId === "studio"));
  assert(events.some(e => e.type === "queue" && e.entries.some(q => q.queueId === "studio" && q.status === "waiting_for_project")));
  const ask = { type: "run", threadId, text: "Check my game", mode: "queue", cloud };
  assert(!(await command(ask)).ok, "a new selection needs a check after restart");
  assert(!(await command({ type: "set_integration", name: "opencloud", settings: { "game:77": link } })).ok);
  assert((await command({ type: "cloud_check", projectId, target: "saved" })).ok);
  assert(!(await command({ ...ask, cloud: { ...cloud, universeId: 88 } })).ok);
  assert(!(await command({ ...ask, command: "build" })).ok);
  hold = true;
  const prior = accesses;
  assert((await command(ask)).ok);
  await until(() => accesses > prior);
  const queued = await command({ ...ask, text: "Waiting question" });
  assert(queued.ok);
  const waiting = events.flatMap(e => e.type === "queue" ? e.entries : []).find(q => q.text === "Waiting question");
  assert.deepEqual(waiting?.cloud, cloud);
  await other.connect(`ws://127.0.0.1:${port}/ws`);
  await until(() => events.some(e => e.type === "connection" && e.connection.info?.projectKey === "place:33"));
  assert(!(await command({ type: "move_thread", threadId, projectId: "place:33" })).ok);
  assert(!events.some(e => e.type === "user_message" && e.runId === "studio"), "opening another game did not unblock Studio work");
  send({ type: "roblox_account_status", account: { configured: true } });
  await until(() => events.some(e => e.type === "integrations" && !e.state.roblox?.link));
  assert(!(await command(ask)).ok, "logout invalidates a previously checked selection");
  assert(!(await command({ type: "send_queued_now", queueId: waiting!.queueId })).ok, "no Studio fallback after logout");
  assert((await command({ type: "cancel_queued", queueId: waiting!.queueId })).ok);
  assert.equal(events.filter(e => e.type === "user_message").length, 1, "logout cancels in-flight authorization");
  const open = { type: "cloud_check", projectId: "place:33", target: "open" };
  assert(!(await command(open)).ok, "Studio alone cannot authorize Cloud");
  hold = false;
  send({ type: "roblox_account_status", account: { configured: true, name: "Creator", link } });
  assert(!(await command({ ...open, projectId })).ok, "the signed-in account cannot override an open place mismatch");
  const verified = await command(open);
  assert(verified.ok, verified.error);
  assert.deepEqual(verified.data, { game: "Other", owner: "Workshop (group)", universeId: 88 });
  assert(events.some(e => e.type === "integrations" && e.state.settings.opencloud?.["game:88"] === link),
    "consent to share reports is bound to this game and account link");
  assert(!JSON.stringify(events).includes("test-access") && !diagnostics.includes("test-access"));
  console.log("Saved-game sidecar restore, read-only capabilities, queue isolation and logout passed.");
} finally {
  other.close();
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 5000);
  await exit;
  clearTimeout(timer);
  rmSync(dir, { recursive: true, force: true });
}
