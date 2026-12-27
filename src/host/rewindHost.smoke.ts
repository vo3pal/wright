/** Rewind host commands over real sidecar IPC with a scripted provider and MockStudio. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { HostEvent, RewindPreview } from "./protocol.js";
import type { Message } from "../agent/types.js";

interface Reply { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
type Ack = Extract<HostEvent, { type: "ack" }>;
type AgentFrame = Extract<HostEvent, { type: "agent" }>;

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  const requests: Array<{ messages: Message[]; tools: Array<{ function: { name: string } }> }> = [];
  const replies: Reply[] = [];
  let callCounter = 0;
  let heldRequests = 0;
  const releaseHeld: Array<() => void> = [];
  const server = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model", name: "test-model", context_length: 200_000,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] }] }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
      const last = parsed.messages.at(-1);
      const lastText = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? "");
      const summary = lastText.includes("Summarize the earlier conversation");
      const answer = () => {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
          response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
        const end = (finish: string) => { chunk({}, finish); response.end("data: [DONE]\n\n"); };
        if (summary) {
          chunk({ content: JSON.stringify({ objective: "Keep the compacted work", constraints: [], decisions: [], progress: ["Earlier turns happened"], remaining: [], evidence: [] }) });
          return end("stop");
        }
        if (!parsed.tools?.length) { chunk({ content: "Test chat" }); return end("stop"); }
        const reply = replies.shift() ?? { text: "Done." };
        if (reply.text) chunk({ content: reply.text });
        if (reply.calls?.length) {
          chunk({ tool_calls: reply.calls.map((call, index) => ({ index, id: `call_${++callCounter}`, type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) } })) });
          return end("tool_calls");
        }
        end("stop");
      };
      if (!summary && parsed.tools?.length) requests.push(parsed as never);
      if (!summary && parsed.tools?.length && heldRequests > 0) {
        heldRequests -= 1;
        releaseHeld.push(answer);
      } else {
        answer();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-rewind-host-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false", WRIGHT_MAX_PARALLEL_RUNS: "2",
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
  function waitUntil(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const timer = setInterval(() => {
        if (predicate()) { clearInterval(timer); resolve(); return; }
        if (Date.now() - started > timeoutMs) { clearInterval(timer); reject(new Error(`Timed out: ${label}
${stderr}`)); }
      }, 20);
    });
  }
  function waitFor<T extends HostEvent = HostEvent>(predicate: (event: HostEvent) => boolean, label: string, from = 0, timeoutMs = 10_000): Promise<T> {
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
        resolve(event as T);
      };
      listeners.add(check);
      check();
    });
  }
  let commandId = 0;
  async function command(body: Record<string, unknown>): Promise<Ack> {
    const id = `c${(commandId += 1)}`;
    send({ id, ...body });
    return waitFor<Ack>((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)}`);
  }
  async function runEnd(threadId: string, from: number, label: string): Promise<AgentFrame> {
    const ended = await waitFor<AgentFrame>((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", label, from);
    await waitFor((event) => event.type === "run_state" && !event.runs.some((run) => run.threadId === threadId), `${label}: slot released`, events.indexOf(ended));
    return ended;
  }
  async function say(threadId: string, text: string, extra: Record<string, unknown> = {}): Promise<AgentFrame> {
    const from = events.length;
    const sent = await command({ type: "run", threadId, text, ...extra });
    assert(sent.ok, sent.error);
    return runEnd(threadId, from, `run "${text.slice(0, 30)}" ends`);
  }
  async function mutationTurn(threadId: string, text: string, call: { name: string; args: Record<string, unknown> }): Promise<string> {
    replies.push({ calls: [call] }, { text: "Done." });
    const ended = await say(threadId, text);
    return ended.event.runId;
  }
  async function newThread(projectId = "place:1001"): Promise<string> {
    const made = await command({ type: "new_thread", projectId });
    assert(made.ok, made.error);
    return (made.data as { thread: { id: string } }).thread.id;
  }
  const userText = (request: { messages: Message[] } | undefined) => (request?.messages ?? []).filter((message) => message.role === "user").map((message) => String(message.content));
  const releaseProvider = () => {
    heldRequests = 0;
    for (const release of releaseHeld.splice(0)) release();
  };

  try {
    send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "test-model" }, apiKey: "fake-test-key" });
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");

    // Three turns, then an onward rewind from the second.
    const core = await newThread();
    const coreRun1 = await mutationTurn(core, "turn one", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CoreOne" } } });
    const coreRun2 = await mutationTurn(core, "turn two", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CoreTwo" } } });
    const coreRun3 = await mutationTurn(core, "turn three", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CoreThree" } } });
    const previewAck = await command({ type: "rewind_preview", threadId: core, runId: coreRun2, scope: "onward" });
    assert(previewAck.ok, previewAck.error);
    const preview = previewAck.data as RewindPreview;
    assert.equal(preview.studio, "ready");
    assert.deepEqual(preview.runIds, [coreRun2, coreRun3]);
    assert(preview.items.length >= 2 && preview.items.every((item) => item.state === "undo"), `core preview items: ${JSON.stringify(preview.items)}`);
    let from = events.length;
    const rewindAck = await command({ type: "rewind", threadId: core, runId: coreRun2, scope: "onward", token: preview.token, studio: true, removeChat: true });
    assert(rewindAck.ok, rewindAck.error);
    const rewound = rewindAck.data as { undone: number; removed: string[] };
    assert.deepEqual(rewound.removed, [coreRun2, coreRun3]);
    assert.equal(rewound.undone, 2);
    const removedEvents = events.slice(from).filter((event) => event.type === "turn_removed" && event.threadId === core).map((event) => event.type === "turn_removed" ? event.runId : "");
    assert.deepEqual(removedEvents, [coreRun2, coreRun3]);
    from = events.length;
    assert((await command({ type: "replay_thread", threadId: core })).ok);
    const replay = await waitFor<Extract<HostEvent, { type: "replay" }>>((event) => event.type === "replay" && event.threadId === core, "core replay", from);
    const replayRunIds = new Set(replay.events.map((event) => event.kind === "agent" ? event.event.runId : event.kind === "place" ? "" : event.runId));
    assert(replayRunIds.has(coreRun1) && !replayRunIds.has(coreRun2) && !replayRunIds.has(coreRun3), "replay keeps turn one and drops turns two and three");
    await say(core, "after rewind");
    const coreHistory = userText(requests.at(-1));
    assert(coreHistory.includes("turn one") && !coreHistory.includes("turn two") && !coreHistory.includes("turn three"), `provider history after rewind: ${coreHistory.join("|")}`);
    replies.push({ calls: [{ name: "get_children", args: { path: "Workspace" } }] }, { text: "Checked." });
    const checkRun = await say(core, "check the place");
    const childrenCall = events.find((event): event is AgentFrame => event.type === "agent" && event.threadId === core && event.event.type === "tool_end" && event.event.runId === checkRun.event.runId && event.event.name === "get_children");
    const childrenText = childrenCall?.event.type === "tool_end" ? JSON.stringify(childrenCall.event.result.data ?? {}) : "";
    assert(childrenText.includes("CoreOne") && !childrenText.includes("CoreTwo") && !childrenText.includes("CoreThree"), `Workspace after rewind: ${childrenText}`);
    console.log("  ok - onward rewind removes later turns from events and provider history and restores Studio");

    // A wrong token changes nothing.
    const stalePreview = (await command({ type: "rewind_preview", threadId: core, runId: coreRun1, scope: "turn" })).data as RewindPreview;
    const wrong = await command({ type: "rewind", threadId: core, runId: coreRun1, scope: "turn", token: "wrong", studio: true, removeChat: true });
    assert(!wrong.ok && /Studio changed since this was shown/.test(wrong.error ?? ""));
    assert((wrong.data as { preview?: RewindPreview } | undefined)?.preview?.token === stalePreview.token);
    assert((await command({ type: "rewind_preview", threadId: core, runId: coreRun1, scope: "turn" })).ok, "the turn is still there after a wrong token");
    console.log("  ok - a wrong rewind token is refused with a fresh preview and removes nothing");

    // Another chat's later edit makes the created script changed; the chat still rewinds and the script stays.
    const crossA = await newThread();
    const crossB = await newThread();
    const crossRun = await mutationTurn(crossA, "make cross script", { name: "create_script", args: { parentPath: "ServerScriptService", name: "CrossScript", scriptType: "Script", source: "print('cross start')\n" } });
    await mutationTurn(crossB, "edit cross script", { name: "patch_script", args: { path: "ServerScriptService.CrossScript", patches: [{ old: "cross start", new: "cross other" }] } });
    const crossPreviewAck = await command({ type: "rewind_preview", threadId: crossA, runId: crossRun, scope: "turn" });
    assert(crossPreviewAck.ok, crossPreviewAck.error);
    const crossPreview = crossPreviewAck.data as RewindPreview;
    const crossItem = crossPreview.items.find((item) => item.path === "ServerScriptService.CrossScript");
    assert.equal(crossItem?.state, "changed", `cross preview: ${JSON.stringify(crossPreview.items)}`);
    const crossRewind = await command({ type: "rewind", threadId: crossA, runId: crossRun, scope: "turn", token: crossPreview.token, studio: true, removeChat: true });
    assert(crossRewind.ok, crossRewind.error);
    assert.deepEqual((crossRewind.data as { removed: string[] }).removed, [crossRun]);
    replies.push({ calls: [{ name: "read_script", args: { path: "ServerScriptService.CrossScript" } }] }, { text: "Read." });
    const readCross = await say(crossB, "read cross script");
    const readCrossCall = events.find((event): event is AgentFrame => event.type === "agent" && event.threadId === crossB && event.event.type === "tool_end" && event.event.runId === readCross.event.runId && event.event.name === "read_script");
    const crossSource = readCrossCall?.event.type === "tool_end" ? JSON.stringify(readCrossCall.event.result.data ?? {}) : "";
    assert(crossSource.includes("cross other"), `cross script source after rewind: ${crossSource}`);
    console.log("  ok - a script another chat edited is changed, left alone, and the chat still rewinds");

    // scope=turn without removeChat changes Studio only; a later preview is done.
    const scoped = await newThread();
    const scopeRun1 = await mutationTurn(scoped, "scope one", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "ScopeOne" } } });
    const scopeRun2 = await mutationTurn(scoped, "scope two", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "ScopeTwo" } } });
    const scopePreviewAck = await command({ type: "rewind_preview", threadId: scoped, runId: scopeRun2, scope: "turn" });
    const scopePreview = scopePreviewAck.data as RewindPreview;
    const scopeRewind = await command({ type: "rewind", threadId: scoped, runId: scopeRun2, scope: "turn", token: scopePreview.token, studio: true, removeChat: false });
    assert(scopeRewind.ok, scopeRewind.error);
    assert.deepEqual((scopeRewind.data as { removed: string[] }).removed, []);
    from = events.length;
    assert((await command({ type: "replay_thread", threadId: scoped })).ok);
    const scopedReplay = await waitFor<Extract<HostEvent, { type: "replay" }>>((event) => event.type === "replay" && event.threadId === scoped, "scoped replay", from);
    assert(scopedReplay.events.some((event) => event.kind === "user" && event.runId === scopeRun2), "removeChat false leaves the turn in the chat");
    const donePreviewAck = await command({ type: "rewind_preview", threadId: scoped, runId: scopeRun2, scope: "onward" });
    const donePreview = donePreviewAck.data as RewindPreview;
    assert(donePreview.items.length > 0 && donePreview.items.every((item) => item.state === "done"), `scope preview after apply: ${JSON.stringify(donePreview.items)}`);
    assert(scopeRun1 !== scopeRun2);
    console.log("  ok - scope turn with removeChat false undoes Studio, keeps the chat, and later previews done");

    // studio=false removes the chat turn but leaves Studio alone.
    const chatOnly = await newThread();
    const chatOnlyRun = await mutationTurn(chatOnly, "chat only", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "ChatOnlyPart" } } });
    const chatOnlyPreview = (await command({ type: "rewind_preview", threadId: chatOnly, runId: chatOnlyRun, scope: "turn" })).data as RewindPreview;
    const chatOnlyRewind = await command({ type: "rewind", threadId: chatOnly, runId: chatOnlyRun, scope: "turn", token: chatOnlyPreview.token, studio: false, removeChat: true });
    assert(chatOnlyRewind.ok, chatOnlyRewind.error);
    assert.equal((chatOnlyRewind.data as { undone: number }).undone, 0);
    assert.deepEqual((chatOnlyRewind.data as { removed: string[] }).removed, [chatOnlyRun]);
    replies.push({ calls: [{ name: "get_children", args: { path: "Workspace" } }] }, { text: "Checked." });
    const checkChatOnly = await say(core, "check chat-only rewind");
    const chatOnlyCall = events.find((event): event is AgentFrame => event.type === "agent" && event.threadId === core && event.event.type === "tool_end" && event.event.runId === checkChatOnly.event.runId && event.event.name === "get_children");
    const chatOnlyChildren = chatOnlyCall?.event.type === "tool_end" ? JSON.stringify(chatOnlyCall.event.result.data ?? {}) : "";
    assert(chatOnlyChildren.includes("ChatOnlyPart") && !chatOnlyChildren.includes("ScopeTwo"), `chat-only Studio state: ${chatOnlyChildren}`);
    console.log("  ok - studio false removes the chat turn and leaves Studio untouched");

    // A rewind into a compacted range expands the checkpoint instead of dropping every kept turn with it.
    const compactedChat = await newThread();
    const filler = (label: string) => `${label}: ${"The shop layout needs exact spacing and a reliable close button. ".repeat(160)}`;
    const compactText1 = filler("compact turn one");
    const compactText2 = filler("compact turn two");
    const compactText3 = filler("compact turn three");
    await mutationTurn(compactedChat, compactText1, { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CompactOne" } } });
    const compactRun2 = await mutationTurn(compactedChat, compactText2, { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CompactTwo" } } });
    await mutationTurn(compactedChat, compactText3, { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "CompactThree" } } });
    const compactFrom = events.length;
    assert((await command({ type: "compact_thread", threadId: compactedChat })).ok);
    await runEnd(compactedChat, compactFrom, "rewind compaction ends");
    await say(compactedChat, "compact tail");
    assert(userText(requests.at(-1)).some((text) => text.startsWith("CONTEXT CHECKPOINT")), "compaction did not produce a checkpoint");
    const compactPreview = (await command({ type: "rewind_preview", threadId: compactedChat, runId: compactRun2, scope: "onward" })).data as RewindPreview;
    const compactRewind = await command({ type: "rewind", threadId: compactedChat, runId: compactRun2, scope: "onward", token: compactPreview.token, studio: true, removeChat: true });
    assert(compactRewind.ok, compactRewind.error);
    await say(compactedChat, "after compact rewind");
    const compactHistory = userText(requests.at(-1));
    assert(compactHistory.some((text) => text.startsWith("compact turn one")), `kept turn missing: ${compactHistory.join("|").slice(0, 500)}`);
    assert(!compactHistory.some((text) => text.startsWith("compact turn two") || text.startsWith("compact turn three")), "removed compacted turns are still sent");
    assert(!compactHistory.some((text) => text.startsWith("CONTEXT CHECKPOINT")), "an intersecting checkpoint survived the rewind");
    console.log("  ok - rewinding into a compacted range expands the checkpoint and keeps the memory of kept turns");

    // Shared refusals: the chat itself running, another chat working in the place, and a queued message.
    const busyTarget = await newThread();
    const busyRun = await mutationTurn(busyTarget, "busy setup", { name: "create_instance", args: { className: "Part", parentPath: "Workspace", properties: { Name: "BusySetup" } } });
    const startHeldRun = async (threadId: string, text: string): Promise<number> => {
      const before = events.length;
      const count = requests.length;
      heldRequests += 1;
      const sent = await command({ type: "run", threadId, text });
      assert(sent.ok, sent.error);
      await waitUntil(() => requests.length > count, `provider request for ${text}`);
      return before;
    };
    const busyTargetFrom = await startHeldRun(busyTarget, "busy target is running");
    const runningPreview = await command({ type: "rewind_preview", threadId: busyTarget, runId: busyRun, scope: "turn" });
    assert(!runningPreview.ok && /Stop the task in this chat first/.test(runningPreview.error ?? ""), runningPreview.error);
    const runningRewind = await command({ type: "rewind", threadId: busyTarget, runId: busyRun, scope: "turn", token: "x", studio: true, removeChat: true });
    assert(!runningRewind.ok && /Stop the task in this chat first/.test(runningRewind.error ?? ""), runningRewind.error);
    releaseProvider();
    await runEnd(busyTarget, busyTargetFrom, "busy target finishes");

    const busyOther = await newThread();
    const otherFrom = await startHeldRun(busyOther, "busy other chat");
    const placeBusy = await command({ type: "rewind_preview", threadId: busyTarget, runId: busyRun, scope: "turn" });
    assert(placeBusy.ok, placeBusy.error);
    assert.equal((placeBusy.data as RewindPreview).studio, "busy");
    const busyToken = (placeBusy.data as RewindPreview).token;
    const placeBusyRewind = await command({ type: "rewind", threadId: busyTarget, runId: busyRun, scope: "turn", token: busyToken, studio: true, removeChat: true });
    assert(!placeBusyRewind.ok && /Another chat is working in this place/.test(placeBusyRewind.error ?? ""), `busy rewind ack ok=${String(placeBusyRewind.ok)} error=${placeBusyRewind.error ?? ""}`);
    releaseProvider();
    await runEnd(busyOther, otherFrom, "busy other finishes");

    const blockerOne = await newThread();
    const blockerTwo = await newThread();
    const blockerOneFrom = await startHeldRun(blockerOne, "blocker one");
    const blockerTwoFrom = await startHeldRun(blockerTwo, "blocker two");
    const queueFrom = events.length;
    const queuedSend = await command({ type: "run", threadId: busyTarget, text: "queued busy target", mode: "queue" });
    assert(queuedSend.ok, queuedSend.error);
    await waitFor((event) => event.type === "queue" && event.entries.some((entry) => entry.threadId === busyTarget && entry.text === "queued busy target"), "busy target queued", queueFrom);
    const queuedPreview = await command({ type: "rewind_preview", threadId: busyTarget, runId: busyRun, scope: "turn" });
    assert(!queuedPreview.ok && /Cancel the queued message first/.test(queuedPreview.error ?? ""), queuedPreview.error);
    const queueEvent = [...events].reverse().find((event): event is Extract<HostEvent, { type: "queue" }> => event.type === "queue" && event.entries.some((entry) => entry.threadId === busyTarget && entry.text === "queued busy target"));
    const queueId = queueEvent?.entries.find((entry) => entry.threadId === busyTarget && entry.text === "queued busy target")?.queueId;
    assert(queueId, "queue id");
    assert((await command({ type: "cancel_queued", queueId })).ok);
    releaseProvider();
    await runEnd(blockerOne, blockerOneFrom, "blocker one finishes");
    await runEnd(blockerTwo, blockerTwoFrom, "blocker two finishes");
    console.log("  ok - rewind refuses while the chat runs, while its place is busy, and while a message is queued");

    // Rewinding the user turn that set a goal clears that goal.
    const goalThread = await newThread();
    const goalFrom = events.length;
    const goalAck = await command({ type: "goal", threadId: goalThread, action: "set", objective: "Make a tiny test change" });
    assert(goalAck.ok, goalAck.error);
    const goalEnd = await runEnd(goalThread, goalFrom, "goal opening run finishes");
    const goalRunId = goalEnd.event.runId;
    const goalPreview = (await command({ type: "rewind_preview", threadId: goalThread, runId: goalRunId, scope: "turn" })).data as RewindPreview;
    const goalRewind = await command({ type: "rewind", threadId: goalThread, runId: goalRunId, scope: "turn", token: goalPreview.token, studio: false, removeChat: true });
    assert(goalRewind.ok, goalRewind.error);
    const goalThreadEvents = events.filter((event): event is Extract<HostEvent, { type: "thread" }> => event.type === "thread" && event.thread.id === goalThread);
    assert.equal(goalThreadEvents.at(-1)?.thread.goal, undefined, `goal events: ${JSON.stringify(goalThreadEvents.map((event) => event.thread.goal))}`);
    console.log("  ok - rewinding a goal-setting turn clears the goal");

    console.log("rewindHost smoke passed");
  } finally {
    child.stdin.end();
    await Promise.race([exit, new Promise((resolve) => setTimeout(resolve, 3000))]);
    if (child.exitCode === null) child.kill();
    server.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exitCode = 1;
});
