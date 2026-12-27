/** Parallel chats over real sidecar IPC, with a local fake provider and MockStudio. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { HostEvent } from "./protocol.js";
import type { Message } from "../agent/types.js";

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  const models = ["model-one", "model-two", "model-three"];
  const requests: Array<{ model: string; messages: Message[] }> = [];
  const openByUserText = new Map<string, import("node:http").ServerResponse>();
  const finishStream = (text: string) => {
    const stream = openByUserText.get(text);
    if (!stream || stream.writableEnded || stream.destroyed) return;
    stream.write(`data: ${JSON.stringify({ choices: [{ delta: { content: " done" }, finish_reason: "stop" }] })}\n\n`);
    stream.write("data: [DONE]\n\n");
    stream.end();
  };
  let releaseMidRun: (() => void) | null = null;
  let midRunHeld: () => void = () => undefined;
  const midRunArrived = new Promise<void>((resolve) => { midRunHeld = resolve; });
  const server = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: models.map((id) => ({ id, name: id,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] },
        supported_parameters: ["tools"] })) }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      if (!parsed.tools?.length) return; // Title requests stay open and unanswered.
      requests.push(parsed);
      const sent = parsed.messages as Message[];
      if (String(sent.filter((message) => message.role === "user").at(-1)?.content ?? "").startsWith("MIDRUN") && !sent.some((message) => message.role === "tool")) {
        releaseMidRun = () => {
          const call = { index: 0, id: "call-midrun", type: "function", function: { name: "get_children", arguments: JSON.stringify({ path: "Workspace" }) } };
          response.write(`data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason: null }] })}\n\n`);
          response.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}\n\n`);
          response.end("data: [DONE]\n\n");
        };
        midRunHeld();
        return;
      }
      // Every main stream stays open until finished or stopped.
      const promptText = String(sent.filter((message) => message.role === "user").at(-1)?.content ?? "");
      openByUserText.set(promptText, response);
      response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Working" }, finish_reason: null }] })}\n\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-concurrent-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      WRIGHT_MAX_PARALLEL_RUNS: "2", DOTENV_CONFIG_PATH: join(dataDir, "fixture.env") },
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
  function waitFor(predicate: (event: HostEvent) => boolean, label: string, from = 0, timeoutMs = 8_000): Promise<HostEvent> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(check);
        reject(new Error(`Timed out: ${label}\n${stderr}`));
      }, timeoutMs);
      const check = () => {
        const event = events.slice(from).find(predicate);
        if (!event) return;
        clearTimeout(timer);
        listeners.delete(check);
        resolve(event);
      };
      listeners.add(check);
      check();
    });
  }
  let commandId = 0;
  async function command(body: Record<string, unknown>): Promise<Extract<HostEvent, { type: "ack" }>> {
    const id = `c${(commandId += 1)}`;
    send({ id, ...body });
    const event = await waitFor((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)}`);
    assert(event.type === "ack");
    return event;
  }
  async function newThread(): Promise<string> {
    const made = await command({ type: "new_thread", projectId: "place:1001" });
    assert(made.ok);
    return (made.data as { thread: { id: string } }).thread.id;
  }
  /** Wait for a chat's next stream to begin and return its run id. */
  async function streaming(threadId: string, from: number, label: string): Promise<string> {
    const event = await waitFor((candidate) => candidate.type === "agent" && candidate.threadId === threadId &&
      candidate.event.type === "assistant_delta", label, from);
    assert(event.type === "agent");
    return event.event.runId;
  }
  const ended = (runId: string) => events.some((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === runId);
  const lastUserText = (request: { messages: Message[] }) => request.messages.filter((message) => message.role === "user").at(-1)?.content;
  const runningNow = () => {
    const state = [...events].reverse().find((event) => event.type === "run_state");
    assert(state?.type === "run_state");
    return state.runs.map((run) => run.threadId);
  };

  try {
    child.stdin.write(JSON.stringify({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "model-one" }, apiKey: "fake-test-key" }) + "\n");
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");
    const a = await newThread();
    const b = await newThread();
    const c = await newThread();

    // Two chats at once
    assert((await command({ type: "run", threadId: a, text: "task A" })).ok);
    assert((await command({ type: "run", threadId: b, text: "task B" })).ok);
    const runA = await streaming(a, 0, "chat A streams");
    const runB = await streaming(b, 0, "chat B streams");
    assert.notEqual(runA, runB);
    assert(!ended(runA) && !ended(runB), "both runs are live together");
    assert.deepEqual(runningNow().sort(), [a, b].sort(), "run_state lists every running chat");
    assert(!events.some((event) => event.type === "queue" && event.entries.length > 0), "neither chat waited in the queue");
    const boot = events.length;
    await command({ type: "get_bootstrap" });
    const bootstrap = await waitFor((event) => event.type === "bootstrap", "bootstrap", boot);
    assert(bootstrap.type === "bootstrap");
    assert.deepEqual([...bootstrap.state.activeThreadIds].sort(), [a, b].sort(), "bootstrap lists every running chat");
    console.log("  ok - two chats run at the same time and both are reported as running");

    // The parallel cap holds a third chat back, visibly
    assert((await command({ type: "run", threadId: c, text: "task C" })).ok);
    const waiting = await waitFor((event) => event.type === "queue" && event.entries.some((entry) => entry.threadId === c), "chat C waits for a slot");
    assert(waiting.type === "queue");
    assert.equal(requests.length, 2, "a chat over the cap must not reach the provider yet");

    // A message sent to a busy chat queues behind that chat only
    assert((await command({ type: "run", threadId: a, text: "task A2", mode: "queue" })).ok);
    assert((await command({ type: "run", threadId: a, text: "task A3", mode: "queue" })).ok);
    assert(!ended(runA), "queueing in a chat leaves its task running");

    // Stopping one chat leaves the other alone and frees a slot
    const afterStop = events.length;
    assert((await command({ type: "stop", threadId: b })).ok);
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === runB &&
      event.event.reason === "stopped", "chat B stops");
    assert(!ended(runA), "stopping chat B leaves chat A running");
    const runC = await streaming(c, afterStop, "chat C starts once a slot frees");
    assert.equal(lastUserText(requests.at(-1)!), "task C");
    assert.deepEqual(runningNow().sort(), [a, c].sort());
    console.log("  ok - the parallel cap queues the next chat, and stopping one chat frees a slot without touching the others");

    assert(!(await command({ type: "stop", threadId: b })).ok, "a chat with no task has nothing to stop");

    // Per-chat order: A2 then A3, while C keeps running
    let mark = events.length;
    assert((await command({ type: "stop", threadId: a })).ok);
    const runA2 = await streaming(a, mark, "chat A's next message starts");
    assert.equal(lastUserText(requests.at(-1)!), "task A2", "a chat's queued messages keep their order");
    assert(!ended(runC), "chat C is unaffected by chat A moving on");
    mark = events.length;
    assert((await command({ type: "stop", threadId: a })).ok);
    const runA3 = await streaming(a, mark, "chat A's last message starts");
    assert.equal(lastUserText(requests.at(-1)!), "task A3");
    assert(ended(runA2));
    console.log("  ok - each chat's queue keeps its own order while other chats keep running");

    // A redirect appears immediately, lets the chat's current generation finish,
    // and then runs ahead of its own queue without touching other chats.
    assert((await command({ type: "run", threadId: a, text: "task A queued later", mode: "queue" })).ok);
    mark = events.length;
    assert((await command({ type: "run", threadId: a, text: "task A redirect" })).ok);
    const redirectMsg = await waitFor((event) => event.type === "user_message" && event.threadId === a && event.text === "task A redirect", "redirect user_message arrives at once", mark);
    assert(redirectMsg.type === "user_message");
    assert(!ended(runA3), "a redirect lets the current generation finish before handing off");
    finishStream("task A3");
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === runA3 && event.event.completed, "previous task finishes cleanly", mark);
    const redirectDelta = await waitFor((event) => event.type === "agent" && event.threadId === a && event.event.type === "assistant_delta" && event.event.runId === redirectMsg.runId, "redirect starts", mark);
    assert(redirectDelta.type === "agent");
    const runRedirect = redirectDelta.event.runId;
    assert(ended(runA3), "the previous task finishes cleanly before the redirect starts");
    assert.equal(lastUserText(requests.at(-1)!), "task A redirect", "a redirect runs before that chat's older queued messages");
    assert(!ended(runC), "a redirect in one chat leaves other chats running");
    const pending = [...events].reverse().find((event) => event.type === "queue");
    assert(pending?.type === "queue" && pending.entries.length === 1 && pending.entries[0]!.text === "task A queued later");
    assert((await command({ type: "cancel_queued", queueId: pending.entries[0]!.queueId })).ok);
    console.log("  ok - a redirect goes ahead of the chat's own queue and stays inside that chat");

    // Models belong to chats
    const runningSwitch = await command({ type: "set_model", model: "model-two", threadId: a });
    assert(runningSwitch.ok && (runningSwitch.data as { historyRetained?: boolean }).historyRetained === true, "a running chat can change model and keeps its context");
    const movedA = [...events].reverse().find((event) => event.type === "thread" && event.thread.id === a);
    assert(movedA?.type === "thread" && movedA.thread.model === "model-two", "the running chat reports its new model at once");
    assert(!ended(runRedirect), "changing a running chat's model leaves its task running");
    assert((await command({ type: "set_model", model: "model-two", threadId: b })).ok, "an idle chat can change model while others run");
    const retitled = [...events].reverse().find((event) => event.type === "thread" && event.thread.id === b);
    assert(retitled?.type === "thread" && retitled.thread.model === "model-two", "the chat reports its own model");
    mark = events.length;
    assert((await command({ type: "stop", threadId: c })).ok);
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === runC, "chat C stops", mark);
    mark = events.length;
    assert((await command({ type: "run", threadId: b, text: "MIDRUN task B on model two" })).ok);
    await midRunArrived;
    assert.equal(requests.at(-1)!.model, "model-two", "a chat's own model reaches the provider");
    assert((await command({ type: "set_model", model: "model-three", threadId: b })).ok, "a chat can change model while its request streams");
    releaseMidRun!();
    const switched = await waitFor((event) => event.type === "agent" && event.threadId === b && event.event.type === "model_switch", "chat B reports the switch", mark);
    assert(switched.type === "agent" && switched.event.type === "model_switch" && switched.event.model === "model-three");
    const runB2 = await streaming(b, mark, "chat B carries on after its read");
    assert.equal(requests.at(-1)!.model, "model-three", "the run's next request uses the model chosen mid-run");
    assert(requests.at(-1)!.messages.some((message) => message.role === "tool"), "the next request carries on from the run's own context");
    mark = events.length;
    assert((await command({ type: "stop", threadId: b })).ok);
    await waitFor((event) => event.type === "agent" && event.event.type === "run_end" && event.event.runId === runB2, "chat B stops again", mark);
    mark = events.length;
    assert((await command({ type: "run", threadId: c, text: "task C again" })).ok);
    await streaming(c, mark, "chat C streams again");
    assert.equal(requests.at(-1)!.model, "model-one", "changing one chat's model does not change another's");
    const d = await newThread();
    const created = [...events].reverse().find((event) => event.type === "thread" && event.thread.id === d);
    assert(created?.type === "thread" && created.thread.model === "model-three", "a new chat starts on the last chosen model");
    assert.deepEqual(created.thread.provider, { kind: "openrouter", name: "Local fake" }, "a chat records the provider beside its model");
    console.log("  ok - each chat keeps its own model; a running chat can switch, and its next request uses the new one");

    // Guards are per chat
    assert(!(await command({ type: "delete_thread", threadId: c })).ok, "a running chat cannot be deleted");
    assert((await command({ type: "delete_thread", threadId: d })).ok, "an idle chat can be deleted while others run");
    assert(!(await command({ type: "archive_thread", threadId: a, archived: true })).ok, "a running chat cannot be archived");
    assert((await command({ type: "archive_thread", threadId: b, archived: true })).ok, "an idle chat can be archived while others run");
    console.log("  ok - delete and archive guards apply only to the chat that is running");

    // Shutdown settles every live run
    send({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown ack");
    assert.equal(await exit, 0);
    for (const runId of [runRedirect]) assert(ended(runId), "shutdown ends the remaining runs");
    const liveAtExit = events.filter((event) => event.type === "agent" && event.event.type === "run_end" && event.event.reason === "stopped").length;
    assert(liveAtExit >= 6, "every stopped run reported its end");
    console.log("  ok - shutdown settles every running chat before exiting");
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
