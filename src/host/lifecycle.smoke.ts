/** Real sidecar IPC with a local fake provider and MockStudio; no credentials or paid API calls. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { ThreadStorage } from "./threadStorage.js";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { HOST_PROTOCOL_VERSION, type HostEvent } from "./protocol.js";
import { PROTOCOL_VERSION as STUDIO_PROTOCOL_VERSION } from "../bridge/protocol.js";
import type { Message } from "../agent/types.js";

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));
  let catalogModel = "test-original";
  let addedModels: string[] = [];
  let catalogRequests = 0;
  let catalogFailure = false;
  const titles: ServerResponse[] = [];
  const openStreams: ServerResponse[] = [];
  const finishLatestStream = () => {
    while (openStreams.length > 0) {
      const stream = openStreams.pop();
      if (!stream || stream.writableEnded || stream.destroyed) continue;
      stream.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " done" }, finish_reason: "stop" }] })}\n\n`);
      stream.write("data: [DONE]\n\n");
      stream.end();
      return;
    }
  };
  const requests: Array<{ model: string; messages: Message[]; reasoning?: {effort: string} }> = [];
  const server = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname.endsWith("/models")) {
      catalogRequests += 1;
      // Leave enough time for simultaneous picker/startup requests to overlap.
      setTimeout(() => {
        response.writeHead(catalogFailure ? 503 : 200, { "Content-Type": "application/json" });
        const ids = new URL(request.url!, "http://localhost").searchParams.has("category")
          ? [catalogModel] : [catalogModel, ...addedModels];
        response.end(JSON.stringify(catalogFailure ? { error: { message: "Catalog temporarily unavailable" } }
          : { data: ids.map((id) => ({ id, name: id,
            architecture: { input_modalities: ["text"], output_modalities: ["text"] },
            supported_parameters: ["tools", "reasoning"],
            reasoning: {supported_efforts: ["low", "high", "max"], default_effort: "low", mandatory: true},
          })) }));
      }, 25);
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      if (!parsed.tools?.length) {
        titles.push(response); // Deliberately withhold metadata while the run ends.
        return;
      }
      requests.push(parsed);
      openStreams.push(response);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Working" }, finish_reason: null }] })}\n\n`);
      // Keep the main model stream open until explicitly finished, cancelled, or shut down.
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-lifecycle-"));
  // A chat saved by a build that did not record a chat's provider.
  writeFileSync(join(dataDir, "wright-index.json"), JSON.stringify({ version: 1, threads: [{
    meta: { id: "saved-earlier", projectId: "place:1001", title: "Saved earlier", createdAt: 1, updatedAt: 1, archived: false, model: "test-original" },
    historyProviderId: "openrouter", messages: [], events: [] }] }));
  // Exercise the shipped Node runtime and host bundle with the same IPC test.
  const packagedHost = process.env.WRIGHT_HOST_TEST_BIN;
  const packagedScript = packagedHost
    ? resolve(process.env.WRIGHT_HOST_TEST_SCRIPT ?? join(dirname(packagedHost), "wright-host.cjs")) : undefined;
  const child = spawn(packagedHost ?? process.execPath, packagedScript ? ["--", packagedScript] : ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir,
      NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      DOTENV_CONFIG_PATH: join(dataDir, "fixture.env") },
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
  function waitFor(predicate: (event: HostEvent) => boolean, label: string, timeoutMs = 5_000): Promise<HostEvent> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out: ${label}\n${stderr}`));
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
    // These frames intentionally share a write: old startup dropped line 2.
    child.stdin.write([
      { type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
        baseUrl: `http://127.0.0.1:${providerPort}`, model: catalogModel }, apiKey: "fake-test-key" },
      { id: "early", type: "new_thread", projectId: "place:1001" },
    ].map((frame) => JSON.stringify(frame)).join("\n") + "\n");
    const early = await ack("early");
    assert(early.type === "ack" && early.ok);
    const threadId = (early.data as { thread: { id: string } }).thread.id;
    console.log("  ok - startup preserves commands pipelined after provider bootstrap");
    const boot = await waitFor((event) => event.type === "bootstrap", "bootstrap");
    assert(boot.type === "bootstrap");
    assert.deepEqual([boot.state.provider, boot.state.providerId, boot.state.providerKind], ["Local fake", "openrouter", "openrouter"],
      "Bootstrap names the provider profile and its kind apart from its display name.");
    console.log("  ok - bootstrap identifies the provider by id and kind, not only by name");
    const ownProvider = { kind: "openrouter", name: "Local fake" };
    assert.deepEqual((early.data as { thread: { provider?: unknown } }).thread.provider, ownProvider, "A new chat records the provider its model belongs to.");
    assert.deepEqual(boot.state.threads.find((thread) => thread.id === "saved-earlier")?.provider, ownProvider,
      "A chat saved before chats recorded their provider is given it when the host starts.");
    console.log("  ok - a chat names its provider: a new one at once, an older one from what was saved with it");
    await waitFor((event) => event.type === "models", "initial catalog");
    send({ id: "skills-1", type: "get_skills" });
    const listed = await ack("skills-1");
    assert(listed.type === "ack" && listed.ok);
    const skillNames = (listed.data as { skills: Array<{ name: string; enabled: boolean }> }).skills;
    assert(skillNames.some((skill) => skill.name === "wright-ui" && skill.enabled) && skillNames.some((skill) => skill.name === "roblox-gui"),
      "The host finds the skills shipped with the app.");
    send({ id: "skills-2", type: "set_integration", name: "skills", settings: { disabled: ["wright-ui", 7] } });
    await ack("skills-2");
    send({ id: "skills-3", type: "get_skills" });
    const relisted = await ack("skills-3");
    assert(relisted.type === "ack" && relisted.ok);
    const after = (relisted.data as { skills: Array<{ name: string; enabled: boolean }> }).skills;
    assert(after.some((skill) => skill.name === "wright-ui" && !skill.enabled) && after.some((skill) => skill.name === "wright-tools" && skill.enabled));
    send({ id: "skills-4", type: "set_integration", name: "skills", settings: { disabled: [] } });
    await ack("skills-4");
    console.log("  ok - the host lists shipped skills and honours the switches saved in Settings");
    send({ id: "studio-mcp", type: "studio_mcp_status" });
    const studioMcp = await ack("studio-mcp");
    assert(studioMcp.type === "ack" && studioMcp.ok);
    assert.equal((studioMcp.data as { state: string }).state, "unavailable", "a host on a stand-in Studio must never start Studio's own MCP server");
    console.log("  ok - Studio's MCP server is reported, and never started beside a stand-in Studio");
    send({ id: "diag-tail", type: "get_diagnostics", logTailBytes: 4096 });
    const diag = await ack("diag-tail");
    assert(diag.type === "ack" && diag.ok);
    const diagData = diag.data as { host?: Record<string, unknown>; logTail?: string };
    assert.equal(diagData.host?.hostProtocolVersion, HOST_PROTOCOL_VERSION, "diagnostics report the host protocol the process really runs");
    assert.equal(diagData.host?.studioProtocolVersion, STUDIO_PROTOCOL_VERSION, "diagnostics report the Studio bridge protocol");
    assert.equal(diagData.host?.minimumPluginVersion, "1.0.0", "diagnostics report the oldest accepted plugin");
    assert(typeof diagData.host?.nodeVersion === "string" && typeof diagData.host?.uptimeMs === "number" && typeof diagData.host?.dataDir === "string",
      "diagnostics report the host runtime and where its data lives");
    assert(typeof diagData.logTail === "string" && diagData.logTail.includes("[host] started") && diagData.logTail.includes("[host] versions wright="),
      "the end of the host log comes with the export when asked");
    send({ id: "diag-plain", type: "get_diagnostics" });
    const plainDiag = await ack("diag-plain");
    assert(plainDiag.type === "ack" && plainDiag.ok);
    assert(!("logTail" in ((plainDiag.data ?? {}) as object)), "the log tail is only read when asked, not on every poll");
    send({ id: "logs-folder", type: "open_logs_folder" });
    const logsFolder = await ack("logs-folder");
    assert(logsFolder.type === "ack" && logsFolder.ok);
    assert((logsFolder.data as { dir: string }).dir.endsWith("logs"), "the logs folder command answers where the logs live");
    console.log("  ok - diagnostics carry host versions and, when asked, the end of the host log");
    addedModels = ["new-author/new-release"];
    const discoveryBoundary = events.length;
    const requestsBeforeRefresh = catalogRequests;
    child.stdin.write([
      { id: "discover-a", type: "get_models", refresh: true },
      { id: "discover-b", type: "get_models", refresh: true },
    ].map((frame) => JSON.stringify(frame)).join("\n") + "\n");
    await Promise.all([ack("discover-a"), ack("discover-b")]);
    const discovery = await waitFor((event) => events.indexOf(event) >= discoveryBoundary &&
      event.type === "models", "live release discovered");
    assert(discovery.type === "models");
    assert.deepEqual(discovery.models.map((model) => model.id), [catalogModel, ...addedModels]);
    assert.equal(catalogRequests, requestsBeforeRefresh + 1, "concurrent discovery shares one provider request");
    console.log("  ok - live discovery adds new models without category rankings and coalesces concurrent requests");
    catalogFailure = true;
    const failureBoundary = events.length;
    send({ id: "offline-catalog", type: "get_models", refresh: true });
    await ack("offline-catalog");
    const offline = await waitFor((event) => events.indexOf(event) >= failureBoundary &&
      event.type === "models", "cached catalog after failure");
    assert(offline.type === "models");
    assert.match(offline.error ?? "", /temporarily unavailable/);
    assert.deepEqual(offline.models.map((model) => model.id), [catalogModel, ...addedModels]);
    assert.equal(offline.fetchedAt, discovery.fetchedAt, "a failed refresh cannot make cached data appear fresh");
    catalogFailure = false;
    console.log("  ok - a failed live refresh retains the last catalog and exposes its error");
    send({id: "unsupported-effort", type: "set_reasoning_effort", reasoningEffort: "ultra"});
    const unsupported = await ack("unsupported-effort");
    assert(unsupported.type === "ack" && !unsupported.ok, "Unsupported route values must be rejected.");
    send({id: "choose-effort", type: "set_reasoning_effort", reasoningEffort: "max", threadId});
    const chosenEffort = await ack("choose-effort");
    assert(chosenEffort.type === "ack" && chosenEffort.ok);
    send({ id: "run-one", type: "run", threadId, text: "first request" });
    const first = await waitFor((event) => event.type === "agent" && event.event.type === "assistant_delta", "first stream");
    assert(first.type === "agent");
    assert.equal(requests.at(-1)?.reasoning?.effort, "max", "The selector command must reach the next provider request.");
    send({id: "busy-effort", type: "set_reasoning_effort", reasoningEffort: "high", threadId});
    const busyEffort = await ack("busy-effort");
    assert(busyEffort.type === "ack" && busyEffort.ok, "A running chat can change its effort; its next request uses it.");
    const retuned = [...events].reverse().find((event) => event.type === "thread" && event.thread.id === threadId);
    assert(retuned?.type === "thread" && retuned.thread.reasoningEffort === "high", "the chat reports its new effort at once");
    console.log("  ok - reasoning selection reaches the provider; unsupported values are rejected and a running chat can change it");
    let firstRunId = first.event.runId;
    assert(!events.some((event) => event.type === "queue" && event.entries.some((entry) => entry.text === "first request")),
      "an immediately admitted run must not flash a queued row");
    send({ id: "queue-a", type: "run", threadId, text: "deferred request A", mode: "queue" });
    await ack("queue-a");
    send({ id: "queue-b", type: "run", threadId, text: "send this now", mode: "queue" });
    await ack("queue-b");
    const queued = await waitFor((event) => event.type === "queue" && event.entries.length === 2, "two pending messages");
    assert(queued.type === "queue");
    assert(!events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId),
      "Enter must preserve the current run");
    send({ id: "other-chat", type: "new_thread", projectId: "place:1001" });
    const other = await ack("other-chat");
    assert(other.type === "ack" && other.ok);
    const otherThreadId = (other.data as { thread: { id: string } }).thread.id;
    // A second chat can start before the first finishes.
    send({ id: "other-run", type: "run", threadId: otherThreadId, text: "other chat", mode: "queue" });
    await ack("other-run");
    const otherStream = await waitFor((event) => event.type === "agent" && event.threadId === otherThreadId &&
      event.event.type === "assistant_delta", "other chat starts beside the first");
    assert(otherStream.type === "agent");
    assert(!events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId),
      "starting another chat must not end the first chat's task");
    assert(events.some((event) => event.type === "queue" && event.entries.length === 2 &&
      event.entries.every((entry) => entry.threadId === threadId)), "the first chat's pending messages stay queued behind it");
    send({ id: "stop-other", type: "stop", threadId: otherThreadId });
    const otherStopped = await ack("stop-other");
    assert(otherStopped.type === "ack" && otherStopped.ok);
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" &&
      event.event.runId === otherStream.event.runId, "other chat stops alone");
    assert(!events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId),
      "stopping another chat must not end the first chat's task");
    send({ id: "promote", type: "send_queued_now", queueId: queued.entries[1]!.queueId });
    const promotion = await ack("promote");
    assert(promotion.type === "ack" && promotion.ok);
    const promotedMessage = await waitFor((event) => event.type === "user_message" && event.threadId === threadId && event.text === "send this now",
      "promoted message appears in transcript immediately");
    assert(promotedMessage.type === "user_message");
    assert(!events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId),
      "Send now lets the active generation finish before handing off");
    finishLatestStream();
    const firstEnded = await waitFor((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId, "first generation finishes cleanly");
    assert(firstEnded.type === "agent" && firstEnded.event.type === "run_end" && firstEnded.event.completed && firstEnded.event.reason === "completed");
    const promoted = await waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "assistant_delta" && event.event.runId !== firstRunId, "promoted message starts");
    assert(promoted.type === "agent");
    firstRunId = promoted.event.runId;
    assert.equal(requests.at(-1)?.messages.filter((message) => message.role === "user").at(-1)?.content, "send this now");
    assert.equal(requests.at(-1)?.reasoning?.effort, "high", "an effort chosen during a run stays with the chat's next run");
    send({ id: "remove-a", type: "cancel_queued", queueId: queued.entries[0]!.queueId });
    const removed = await ack("remove-a");
    assert(removed.type === "ack" && removed.ok, "promotion must preserve the other pending message");
    send({ id: "stale-promotion", type: "send_queued_now", queueId: queued.entries[1]!.queueId });
    const stale = await ack("stale-promotion");
    assert(stale.type === "ack" && !stale.ok, "a stale queue action must not cancel the new task");
    // Mid-generation Ctrl+Enter (mode: "redirect"): user_message lands at once
    // without flashing in the queue shelf, current generation finishes cleanly,
    // and the new message starts on the next turn.
    const steerBoundary = events.length;
    send({ id: "steer-now", type: "run", threadId, text: "steer mid-generation", mode: "redirect" });
    const steeredAck = await ack("steer-now");
    assert(steeredAck.type === "ack" && steeredAck.ok);
    const steeredMessage = await waitFor((event) => events.indexOf(event) >= steerBoundary && event.type === "user_message" && event.text === "steer mid-generation",
      "Ctrl+Enter message appears in transcript immediately");
    assert(steeredMessage.type === "user_message");
    assert(!events.slice(steerBoundary).some((event) => event.type === "queue" && event.entries.some((entry) => entry.text === "steer mid-generation")),
      "a mid-generation Ctrl+Enter send never flashes in the queue shelf");
    assert(!events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === firstRunId),
      "Ctrl+Enter lets the current generation finish before handing off");
    finishLatestStream();
    const steered = await waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "assistant_delta" && event.event.runId === steeredMessage.runId,
      "steered message starts right after current generation finishes");
    assert(steered.type === "agent");
    firstRunId = steered.event.runId;
    assert.equal(requests.at(-1)?.messages.filter((message) => message.role === "user").at(-1)?.content, "steer mid-generation");
    // Stopping while another mid-generation message is waiting settles both.
    send({ id: "steer-cancelled", type: "run", threadId, text: "cancel me on stop", mode: "redirect" });
    await ack("steer-cancelled");
    const cancelledSteer = await waitFor((event) => event.type === "user_message" && event.text === "cancel me on stop", "second steered message appears");
    assert(cancelledSteer.type === "user_message");
    console.log("  ok - idle sends do not flash a queue; Enter queues; Ctrl+Enter and Send now appear immediately and hand off after the current generation");
    catalogModel = "test-replacement";
    send({ id: "refresh", type: "get_models", refresh: true });
    await ack("refresh");
    send({ id: "stop", type: "stop", threadId });
    const stopped = await ack("stop");
    assert(stopped.type === "ack" && stopped.ok, "catalog refresh must not replace the agent being stopped");
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" &&
      event.event.runId === firstRunId && event.event.reason === "stopped", "stop after catalog refresh");
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" &&
      event.event.runId === cancelledSteer.runId && event.event.reason === "stopped", "stop also settles waiting steered messages");
    console.log("  ok - catalog refresh preserves the live agent and Stop cancels it");
    await waitFor((event) => event.type === "run_summary" && event.runId === firstRunId, "first summary");
    const boundary = events.length;
    send({ id: "after-stop", type: "get_bootstrap" });
    const idle = await waitFor((event) => events.indexOf(event) >= boundary && event.type === "bootstrap" &&
      event.state.activeThreadIds.length === 0, "run slot released before title", 2_000);
    assert(idle.type === "bootstrap");
    assert(titles.length > 0 && titles.every((response) => !response.writableEnded));
    console.log("  ok - unfinished titles do not keep the completed run active");
    send({ id: "run-two", type: "run", threadId, text: "second request" });
    const second = await waitFor((event) => events.indexOf(event) >= boundary && event.type === "agent" && event.event.type === "assistant_delta" &&
      event.event.runId !== firstRunId, "second stream");
    assert(second.type === "agent");
    assert.equal(requests.at(-1)?.model, "test-replacement", "deferred catalog choice applies to the next run");
    send({ id: "shutdown", type: "shutdown" });
    await ack("shutdown");
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" &&
      event.event.runId === second.event.runId && event.event.reason === "stopped", "shutdown settles run");
    assert.equal(await exit, 0);
    const index = JSON.parse(readFileSync(join(dataDir, "wright-index.json"), "utf8"));
    const state = index.payload ?? index;
    assert.equal(state.reasoningEffortByModel["test-original"], "high", "Selected reasoning effort must survive shutdown in durable storage.");
    const history = new ThreadStorage(dataDir).readThread<{messages: Message[]}>(threadId)!.messages;
    assert(history.some((message) => message.content === "second request" && message.runId === second.event.runId));
    console.log("  ok - shutdown settles and persists the active run before exiting");
    const hostLog = readFileSync(join(dataDir, "logs", "host.log"), "utf8");
    assert(hostLog.includes(`[run] start thread=${threadId}`), "run starts are written to the host log");
    assert(new RegExp(`\\[run] end thread=${threadId} run=\\S+ reason=\\S+ ms=\\d+ tools=\\d+ iterations=\\d+`).test(hostLog),
      "run ends carry their reason, duration and work done");
    assert(hostLog.includes("[host] versions wright="), "the startup line records every version a report needs");
    console.log("  ok - the host log records run starts, run ends and the install's versions");
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
    output.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
