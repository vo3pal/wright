/** The real host on the Antigravity provider, with MockStudio and a stand-in for `agy acp`. No sign-in, no model. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { HostEvent } from "./protocol.js";
import { AGY_TOOL_LISTING_BUDGET } from "../providers/cli/antigravity.js";

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  const dataDir = mkdtempSync(join(tmpdir(), "wright-agy-host-"));
  const fake = join(dirname(fileURLToPath(import.meta.url)), "..", "agent", "fakeAntigravityCli.mjs");
  const recordFile = join(dataDir, "agy-record.jsonl");
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      DOTENV_CONFIG_PATH: join(dataDir, "fixture.env"),
      WRIGHT_TEST_ANTIGRAVITY: JSON.stringify([process.execPath, fake, `--fake-record=${recordFile}`]),
      // A key in the host's own environment must never reach the program.
      GEMINI_API_KEY: "AIza-must-not-leak" },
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
      provider: { id: "antigravity", kind: "antigravity", name: "Antigravity", baseUrl: "https://antigravity.google", model: "gemini-4-hydrogen" } }) + "\n");
    const boot = await waitFor((event) => event.type === "bootstrap", "bootstrap");
    assert(boot.type === "bootstrap");
    assert.deepEqual([boot.state.providerKind, boot.state.providerAuth.configured, boot.state.providerAuth.source], ["antigravity", true, "cli"]);
    console.log("  ok - the host starts on the Antigravity provider without any key");

    const catalog = await waitFor((event) => event.type === "models" && event.models.length > 0, "models from the program");
    assert(catalog.type === "models");
    assert.deepEqual(catalog.models.map((model) => model.id), ["gemini-4-neon", "gemini-4-hydrogen", "claude-sonnet-5-5"]);
    assert.deepEqual(catalog.models[1]!.reasoningEfforts, ["low", "medium", "high", "xhigh"]);
    console.log("  ok - the model list comes from the Antigravity CLI itself");

    send({ id: "status", type: "cli_provider_status", provider: "antigravity" });
    const status = await ack("status");
    assert(status.type === "ack" && status.ok);
    const state = status.data as { installed: boolean; loggedIn: boolean; plan?: string; signingIn: boolean; models?: unknown[] };
    assert.deepEqual([state.installed, state.loggedIn, state.plan, state.signingIn, state.models?.length], [true, true, "Google AI Pro", false, 3]);
    send({ id: "check", type: "check_provider" });
    const checked = await ack("check");
    assert(checked.type === "ack" && checked.ok);
    send({ id: "update", type: "cli_provider_update", provider: "antigravity" });
    const updated = await ack("update");
    assert(updated.type === "ack" && updated.ok);
    send({ id: "cancel-login", type: "cli_provider_cancel_login", provider: "antigravity" });
    const cancelled = await ack("cancel-login");
    assert(cancelled.type === "ack" && cancelled.ok);
    console.log("  ok - status, update, and cancel-login work over host IPC");

    send({ id: "usage", type: "get_usage", refresh: true });
    const usage = await ack("usage");
    assert(usage.type === "ack" && usage.ok);
    const snapshot = usage.data as { plan?: string; source: string; windows: Array<{ id: string; usedPercent: number | null }> };
    assert.deepEqual([snapshot.plan, snapshot.source], ["Google AI Pro", "live"]);
    assert.deepEqual(snapshot.windows.map((window) => [window.id, window.usedPercent]), [["five_hour", 60], ["weekly", 25]]);
    console.log("  ok - usage comes from `agy usage`, with the plan name kept as Google writes it");

    send({ id: "thread", type: "new_thread", projectId: "place:1001" });
    const created = await ack("thread");
    assert(created.type === "ack" && created.ok);
    const threadId = (created.data as { thread: { id: string } }).thread.id;
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");

    const agentEvents = (type: string, from = 0) => events.slice(from).flatMap((event) => event.type === "agent" && event.threadId === threadId && event.event.type === type ? [event.event] : []);
    send({ id: "run-1", type: "run", threadId, text: "SCENARIO:tools", access: "auto" });
    await waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", "first run ends", 40_000);
    const ends = agentEvents("tool_end");
    assert.deepEqual(ends.map((event) => event.type === "tool_end" && [event.name, event.ok]), [["get_tree", true], ["create_instance", true]], JSON.stringify(ends).slice(0, 600));
    const final = agentEvents("final")[0];
    assert(final?.type === "final" && /create worked/.test(final.text), JSON.stringify(final));
    const runEnd = agentEvents("run_end")[0];
    assert(runEnd?.type === "run_end" && runEnd.completed);
    const titled = await waitFor(
      (event) => event.type === "thread" && event.thread.id === threadId && event.thread.title === "Inspect workspace tools",
      "Antigravity generated chat title",
      20_000,
    );
    assert(titled.type === "thread");
    console.log("  ok - an Antigravity run reads and changes the mock Studio through the host's own tools, and generates a chat title");

    // agy leaves the largest tools out of the model's view once the listing is too big (2026-12-07: generate_image, create_ui_tree, multi, search_devforum).
    const record = readFileSync(recordFile, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
    const listing = record.find((entry) => entry.kind === "tools") as { names: string[]; bytes: number; descriptions: Record<string, string> };
    // The model-list probe opens a session of its own, with no tools and no instructions.
    const opened = record.find((entry) => entry.kind === "session/new" && Array.isArray(entry.mcpServers) && entry.mcpServers.length > 0) as { system?: string };
    const system = String(opened.system);
    for (const name of ["generate_image", "create_ui_tree", "multi", "search_devforum", "find_saved_images",
      "read_analytics", "read_feedback", "read_funnel", "read_shop", "change_shop_item",
      "performance_snapshot", "profile_performance", "inspect_performance", "compare_performance"]) {
      assert(listing.names.includes(name), `${name} is listed`);
    }
    assert(!listing.names.includes("plan_step"));
    assert(listing.bytes <= AGY_TOOL_LISTING_BUDGET, `the listing is ${listing.bytes} bytes, over ${AGY_TOOL_LISTING_BUDGET}`);
    const shortened = Object.entries(listing.descriptions).filter(([, text]) => text.endsWith(" See Tool notes."));
    assert(shortened.some(([name]) => name === "generate_image"), "the largest descriptions are the ones shortened");
    for (const [name] of shortened) assert(system.includes(`\n## mcp_wright_${name}\n`), `${name}'s full description is in the instructions, under its full name`);
    assert(system.includes("Example arguments (native JSON)"), "a moved description keeps its example");
    console.log(`  ok - every tool reaches Antigravity in ${listing.bytes} bytes of declarations; ${shortened.length} long descriptions moved whole into the instructions`);

    // Gemini called the bare update_plan four times in one run and agy refused each as an unknown tool (2026-12-14).
    assert(system.startsWith("# Tool names\n"), "the prefix is the first thing the model reads");
    const guidance = system.slice(system.indexOf("\n\n") + 2);
    const compound = listing.names.filter((name) => name.includes("_"));
    const bare = new RegExp(String.raw`(?<![\w./-])(?:${compound.join("|")})(?![\w-])`, "g");
    assert.deepEqual([...new Set(guidance.match(bare) ?? [])], [], "the instructions name no tool without its prefix");
    for (const [name, text] of Object.entries(listing.descriptions)) assert.deepEqual(text.match(bare) ?? [], [], `${name}'s description names no tool without its prefix`);
    assert(guidance.includes("mcp_wright_update_plan") || guidance.includes("mcp_wright_load_skill"), "the guidance's tool names are written in full");
    console.log("  ok - every tool name the model reads carries agy's prefix, so a bare name is never there to copy");

    assert.deepEqual(readdirSync(join(dataDir, "antigravity")).sort(), ["home", "sessions.json", "work"]);
    assert.deepEqual(readdirSync(join(dataDir, "antigravity", "work")), [], "the working folder stays empty");
    assert(!stderr.includes("AIza-must-not-leak"));
    console.log("  ok - Wright's Antigravity folder holds only its profile, its sessions and an empty working folder");

    const boundary = events.length;
    send({ id: "run-2", type: "run", threadId, text: "SCENARIO:tools", access: "ask_first" });
    const asked = await waitFor((event) => events.indexOf(event) >= boundary && event.type === "agent" && event.event.type === "approval_requested", "approval card", 40_000);
    assert(asked.type === "agent" && asked.event.type === "approval_requested" && asked.event.name === "create_instance");
    assert.equal(agentEvents("tool_start", boundary).length, 1, "the change has not started while the card waits");
    send({ id: "answer", type: "resolve_approval", threadId, approvalId: asked.event.approvalId, decision: "deny" });
    await waitFor((event) => events.indexOf(event) >= boundary && event.type === "agent" && event.event.type === "run_end", "second run ends", 40_000);
    const second = agentEvents("final", boundary)[0];
    assert(second?.type === "final" && /create was refused/.test(second.text), JSON.stringify(second));
    console.log("  ok - Ask first shows the approval card for an Antigravity change, and Deny keeps it from running");

    const planStart = events.length;
    send({ id: "planning", type: "run", threadId, text: "SCENARIO:plan", access: "plan", mode: "queue" });
    await waitFor((event) => events.indexOf(event) >= planStart && event.type === "agent" && event.event.type === "run_end", "planning ends", 40_000);
    const step = agentEvents("tool_end", planStart)[0];
    assert(step?.type === "tool_end" && step.name === "update_plan" && step.result.ok);
    assert.equal((step.result.data as { note: string }).note, "Systems/Diving/Oxygen/Warning");
    assert.equal(agentEvents("approval_requested", planStart).length, 0);

    // The chat's slot is released just after run_end.
    await new Promise((resolve) => setTimeout(resolve, 500));
    send({ id: "logout", type: "cli_provider_logout", provider: "antigravity" });
    const loggedOut = await ack("logout");
    assert(loggedOut.type === "ack" && loggedOut.ok, JSON.stringify(loggedOut));
    console.log("  ok - signing out goes through the program");

    const stopBoundary = events.length;
    send({ id: "run-3", type: "run", threadId, text: "SCENARIO:hang", access: "auto" });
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
