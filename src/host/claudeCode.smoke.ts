/** The real host on the Claude Code provider, with MockStudio and a stand-in for the program. No sign-in, no model. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { HostEvent } from "./protocol.js";

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  const dataDir = mkdtempSync(join(tmpdir(), "wright-claude-host-"));
  const fake = join(dirname(fileURLToPath(import.meta.url)), "..", "agent", "fakeClaudeCli.mjs");
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      DOTENV_CONFIG_PATH: join(dataDir, "fixture.env"),
      WRIGHT_TEST_CLAUDE_CODE: JSON.stringify([process.execPath, fake, "--fake-signed-in"]),
      // A key in the host's own environment must never reach the program.
      ANTHROPIC_API_KEY: "sk-ant-must-not-leak" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const events: HostEvent[] = [];
  const listeners = new Set<() => void>();
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    events.push(JSON.parse(line) as HostEvent);
    for (const listener of listeners) listener();
  });
  const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const send = (command: Record<string, unknown>) => child.stdin.write(JSON.stringify(command) + "\n");
  function waitFor(predicate: (event: HostEvent) => boolean, label: string, timeoutMs = 20_000): Promise<HostEvent> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out: ${label}\n${stderr.slice(-2_000)}`));
      }, timeoutMs);
      const check = () => {
        const event = events.find(predicate);
        if (!event) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve(event);
      };
      listeners.add(check);
      check();
    });
  }
  const ack = (id: string) => waitFor((event) => event.type === "ack" && event.id === id, id);
  try {
    child.stdin.write(JSON.stringify({ type: "provider_bootstrap", apiKey: null,
      provider: { id: "claude-code", kind: "claude-code", name: "Claude Code", baseUrl: "https://claude.ai", model: "default" } }) + "\n");
    const boot = await waitFor((event) => event.type === "bootstrap", "bootstrap");
    assert(boot.type === "bootstrap");
    assert.deepEqual([boot.state.providerKind, boot.state.providerAuth.configured, boot.state.providerAuth.source], ["claude-code", true, "cli"]);
    console.log("  ok - the host starts on the Claude Code provider without any key");

    const catalog = await waitFor((event) => event.type === "models" && event.models.length > 0, "models from the program");
    assert(catalog.type === "models");
    assert.deepEqual(catalog.models.map((model) => model.id), ["default", "haiku"]);
    assert.deepEqual(catalog.models[0]!.reasoningEfforts, ["low", "medium", "high"]);
    assert.deepEqual(catalog.models[0]!.serviceTiers, ["default", "priority"]);
    assert.equal(catalog.models[1]!.serviceTiers, undefined);
    console.log("  ok - the model list comes from Claude Code itself");

    send({ id: "status", type: "cli_provider_status", provider: "claude-code" });
    const status = await ack("status");
    assert(status.type === "ack" && status.ok);
    const state = status.data as { installed: boolean; loggedIn: boolean; email?: string; plan?: string; signingIn: boolean };
    assert.deepEqual([state.installed, state.loggedIn, state.email, state.plan, state.signingIn], [true, true, "user@example.com", "max", false]);
    send({ id: "check", type: "check_provider" });
    const checked = await ack("check");
    assert(checked.type === "ack" && checked.ok);
    send({ id: "update", type: "cli_provider_update", provider: "claude-code" });
    const updated = await ack("update");
    assert(updated.type === "ack" && updated.ok);
    send({ id: "cancel-login", type: "cli_provider_cancel_login", provider: "claude-code" });
    const cancelled = await ack("cancel-login");
    assert(cancelled.type === "ack" && cancelled.ok);
    console.log("  ok - status, update, and cancel-login work over host IPC");

    const speed = { model: "default", providerId: "claude-code", routeKey: catalog.models[0]!.metadata!.routeKey, tier: "priority" };
    send({ id: "thread", type: "new_thread", projectId: "place:1001", speed });
    const created = await ack("thread");
    assert(created.type === "ack" && created.ok);
    const threadId = (created.data as { thread: { id: string } }).thread.id;
    for (const [id, invalid] of Object.entries({ stale: { routeKey: "other" }, unsupported: { tier: "ultrafast" }, wrong: { model: "haiku" } })) {
      send({ id, type: "set_speed", threadId, speed: { ...speed, ...invalid } });
      const rejected = await ack(id);
      assert(rejected.type === "ack" && !rejected.ok);
    }
    send({ id: "isolated", type: "new_thread", projectId: "place:1001" });
    const other = await ack("isolated");
    assert(other.type === "ack" && other.ok && !(other.data as { thread: { speed?: unknown } }).thread.speed);
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");

    const agentEvents = (type: string, from = 0) => events.slice(from).flatMap((event) => event.type === "agent" && event.threadId === threadId && event.event.type === type ? [event.event] : []);
    send({ id: "run-1", type: "run", threadId, text: "SCENARIO:tools", access: "auto" });
    await waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", "first run ends", 40_000);
    const ends = agentEvents("tool_end");
    assert.deepEqual(ends.map((event) => event.type === "tool_end" && [event.name, event.ok]), [["get_tree", true], ["create_instance", true]], JSON.stringify(ends).slice(0, 600));
    const final = agentEvents("final")[0];
    assert(final?.type === "final" && /create worked/.test(final.text), JSON.stringify(final));
    assert.match(final.text, /^Fast\./, "Only the selected chat starts Claude with paid speed");
    const runEnd = agentEvents("run_end")[0];
    assert(runEnd?.type === "run_end" && runEnd.completed);
    const titled = await waitFor(
      (event) => event.type === "thread" && event.thread.id === threadId && event.thread.title === "Inspect workspace tools",
      "Claude Code generated chat title",
      20_000,
    );
    assert(titled.type === "thread");
    console.log("  ok - a Claude Code run reads and changes the mock Studio through the host's own tools, and generates a chat title");

    assert.deepEqual(readdirSync(join(dataDir, "claude-code", "runs")), [], "the run's token file is removed");
    assert(!stderr.includes("sk-ant-must-not-leak"));
    console.log("  ok - nothing of the run's token is left on disk");

    const boundary = events.length;
    send({ id: "slow", type: "set_speed", threadId, speed: { ...speed, tier: "default" } });
    const changed = await ack("slow");
    assert(changed.type === "ack" && changed.ok);
    send({ id: "run-2", type: "run", threadId, text: "SCENARIO:tools", access: "ask_first" });
    const asked = await waitFor((event) => events.indexOf(event) >= boundary && event.type === "agent" && event.event.type === "approval_requested", "approval card", 40_000);
    assert(asked.type === "agent" && asked.event.type === "approval_requested" && asked.event.name === "create_instance");
    assert.equal(agentEvents("tool_start", boundary).length, 1, "the change has not started while the card waits");
    send({ id: "answer", type: "resolve_approval", threadId, approvalId: asked.event.approvalId, decision: "deny" });
    await waitFor((event) => events.indexOf(event) >= boundary && event.type === "agent" && event.event.type === "run_end", "second run ends", 40_000);
    const second = agentEvents("final", boundary)[0];
    assert(second?.type === "final" && /create was refused/.test(second.text), JSON.stringify(second));
    assert.match(second.text, /^Saw /, "Resuming a session must not restore paid speed");
    console.log("  ok - Ask first shows the approval card for a Claude Code change, and Deny keeps it from running");

    const planStart = events.length;
    send({ id: "planning", type: "run", threadId, text: "SCENARIO:plan", access: "plan", mode: "queue" });
    await waitFor((event) => events.indexOf(event) >= planStart && event.type === "agent" && event.event.type === "run_end", "planning ends", 40_000);
    const step = agentEvents("tool_end", planStart)[0];
    assert(step?.type === "tool_end" && step.name === "update_plan" && step.result.ok);
    assert.equal((step.result.data as { note: string }).note, "Systems/Diving/Oxygen/Warning");
    assert.equal(agentEvents("approval_requested", planStart).length, 0);

    const stopBoundary = events.length;
    send({ id: "run-3", type: "run", threadId, text: "SCENARIO:hangforever", access: "auto" });
    await waitFor((event) => events.indexOf(event) >= stopBoundary && event.type === "agent" && event.event.type === "assistant_delta", "third run streams", 40_000);
    send({ id: "bye", type: "shutdown" });
    assert.equal(await exit, 0);
    console.log("  ok - shutdown ends the program and the host cleanly");
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
    output.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
