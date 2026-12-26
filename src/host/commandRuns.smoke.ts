/** Slash commands that reach the host, over real sidecar IPC with a scripted fake provider and MockStudio. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { BUILTIN_PROMPTS } from "./commands.js";
import type { HostEvent, PromptCommandState } from "./protocol.js";
import type { Message } from "../agent/types.js";

interface Reply { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
type Ack = Extract<HostEvent, { type: "ack" }>;
type AgentFrame = Extract<HostEvent, { type: "agent" }>;

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  /** Main model requests, in order, and what each is answered with (default: a short final answer). */
  const requests: Array<{ messages: Message[]; tools: Array<{ function: { name: string } }> }> = [];
  const replies: Reply[] = [];
  let summaries = 0;
  let failSummary = false;
  let callCounter = 0;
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
      if (summary && failSummary) {
        response.writeHead(500, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ error: { message: "summary unavailable" } }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      const end = (finish: string) => { chunk({}, finish); response.end("data: [DONE]\n\n"); };
      if (summary) {
        summaries += 1;
        chunk({ content: JSON.stringify({ objective: "Build the shop", constraints: [], decisions: ["Use a grid"], progress: ["Shop frame made"], remaining: [], evidence: [] }) });
        return end("stop");
      }
      if (!parsed.tools?.length) { chunk({ content: "Test chat" }); return end("stop"); }
      requests.push(parsed as never);
      const reply = replies.shift() ?? { text: "Done." };
      if (reply.text) chunk({ content: reply.text });
      if (reply.calls?.length) {
        chunk({ tool_calls: reply.calls.map((call, index) => ({ index, id: `call_${++callCounter}`, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) } })) });
        return end("tool_calls");
      }
      end("stop");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-commands-"));
  mkdirSync(join(dataDir, "commands"), { recursive: true });
  writeFileSync(join(dataDir, "commands", "ship-it.md"), "---\ndescription: Final pass before publishing\n---\nDo a final pass on $ARGUMENTS and list what is left.\n");
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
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
  /** The first matching event at or after `from` in the event log. */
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
  /** The next run of the chat to end at or after `from`, once the chat's run slot is free again. */
  async function runEnd(threadId: string, from: number, label: string): Promise<AgentFrame> {
    const ended = await waitFor<AgentFrame>((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", label, from);
    await waitFor((event) => event.type === "run_state" && !event.runs.some((run) => run.threadId === threadId), `${label}: slot released`, events.indexOf(ended));
    return ended;
  }
  /** Send a message and wait for its run to end. */
  async function say(threadId: string, text: string, extra: Record<string, unknown> = {}): Promise<AgentFrame> {
    const from = events.length;
    const sent = await command({ type: "run", threadId, text, ...extra });
    assert(sent.ok, sent.error);
    return runEnd(threadId, from, `run "${text.slice(0, 30)}" ends`);
  }
  const userText = (request: { messages: Message[] } | undefined) => (request?.messages ?? []).filter((message) => message.role === "user").map((message) => String(message.content));
  try {
    send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "test-model" }, apiKey: "fake-test-key" });
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");
    const made = await command({ type: "new_thread", projectId: "place:1001" });
    assert(made.ok);
    const threadId = (made.data as { thread: { id: string } }).thread.id;

    // ── /compact ──
    const empty = await command({ type: "compact_thread", threadId });
    assert(!empty.ok && /nothing to compact/.test(empty.error ?? ""), "A chat with no replies has nothing to compact.");
    const filler = (label: string) => `${label}: ${"The shop grid needs four columns and a close button. ".repeat(160)}`;
    await say(threadId, "Start the shop.");
    await say(threadId, filler("First detail"));
    await say(threadId, filler("Second detail"));
    await say(threadId, "Thanks, that is all for the grid.");
    assert(userText(requests.at(-1)).some((text) => text.startsWith("First detail")), "Before compaction the model is sent every earlier message.");

    let from = events.length;
    failSummary = true;
    assert((await command({ type: "compact_thread", threadId })).ok);
    const failedEnd = await runEnd(threadId, from, "failed compaction ends");
    assert(failedEnd.event.type === "run_end" && !failedEnd.event.completed && failedEnd.event.reason === "provider_incomplete");
    assert(events.slice(from).some((event) => event.type === "agent" && event.event.type === "run_failure" && /context was left as it was/.test(event.event.message)));
    failSummary = false;
    await say(threadId, "Still there?");
    assert(userText(requests.at(-1)).some((text) => text.startsWith("First detail")), "A compaction that fails leaves the history whole.");
    console.log("  ok - /compact refuses an empty chat, and a failed summary changes nothing");

    from = events.length;
    const compacted = await command({ type: "compact_thread", threadId, instructions: "the close button" });
    assert(compacted.ok, compacted.error);
    const shown = await waitFor<Extract<HostEvent, { type: "user_message" }>>((event) => event.type === "user_message" && event.threadId === threadId, "compact row", from);
    assert.equal(shown.command, "compact");
    assert.equal(shown.text, "the close button");
    const busy = await command({ type: "run", threadId, text: "while compacting" });
    assert(busy.ok, "A message sent during compaction waits in the queue.");
    const compactEnd = await runEnd(threadId, from, "compaction ends");
    assert(compactEnd.event.type === "run_end" && compactEnd.event.completed);
    const compactRunId = compactEnd.event.runId;
    assert.equal(compactRunId, shown.runId);
    const outcome = events.slice(from).find((event): event is AgentFrame => event.type === "agent" && event.event.type === "context_compaction" && event.event.phase === "end");
    assert(outcome?.event.type === "context_compaction" && outcome.event.outcome === "completed" && outcome.event.strategy === "summary");
    const budget = events.slice(from).find((event): event is AgentFrame => event.type === "agent" && event.event.type === "context_budget");
    assert(budget?.event.type === "context_budget" && budget.event.compacted, "The context meter is told the new size.");
    await runEnd(threadId, events.indexOf(compactEnd) + 1, "queued message runs after compaction");
    const after = userText(requests.at(-1));
    assert(after.some((text) => text.startsWith("CONTEXT CHECKPOINT")), "The next request carries the summary.");
    assert(!after.some((text) => text.startsWith("First detail") || text.startsWith("Second detail")), "The summarised messages are no longer sent.");
    assert(after.includes("Start the shop.") && after.includes("while compacting"), "The first request and the newest one stay word for word.");
    console.log("  ok - /compact summarises with the user's focus, holds the chat's run slot, and the next run starts from the summary");

    const removed = await command({ type: "delete_turn", threadId, runId: compactRunId });
    assert(removed.ok, removed.error);
    await say(threadId, "And now?");
    assert(userText(requests.at(-1)).some((text) => text.startsWith("CONTEXT CHECKPOINT")), "Deleting the /compact row keeps the summary it made.");
    console.log("  ok - deleting the /compact row does not delete the summary");

    // ── Prompt commands ──
    const listed = await command({ type: "get_commands" });
    assert(listed.ok);
    const known = (listed.data as PromptCommandState).commands;
    assert(known.some((entry) => entry.name === "playtest" && entry.source === "prompt"));
    assert(known.some((entry) => entry.name === "ship-it" && entry.source === "custom" && entry.description === "Final pass before publishing"));
    assert(known.some((entry) => entry.name === "wright-ui" && entry.source === "skill"), "Every enabled skill is a command.");
    const offered = new Set(requests[0]!.tools.map((tool) => tool.function.name));
    for (const prompt of BUILTIN_PROMPTS) for (const tool of prompt.tools) assert(offered.has(tool), `/${prompt.name} names ${tool}, which the agent is not given`);
    console.log("  ok - get_commands lists prompts, the user's files and skills, and every tool a built-in prompt names exists");

    from = events.length;
    await say(threadId, "the shop door", { command: "playtest" });
    const playtest = events.slice(from).find((event): event is Extract<HostEvent, { type: "user_message" }> => event.type === "user_message");
    assert(playtest?.command === "playtest" && playtest.text === "the shop door", "The chat keeps what was typed, not the expanded prompt.");
    const asked = userText(requests.at(-1)).at(-1) ?? "";
    assert(asked.startsWith("Playtest the game and report what happens. Check this in particular: the shop door") && asked.includes("start_playtest"));
    await say(threadId, "the lobby", { command: "ship-it" });
    assert.equal(userText(requests.at(-1)).at(-1), "Do a final pass on the lobby and list what is left.");
    await say(threadId, "", { command: "wright-ui" });
    assert.match(userText(requests.at(-1)).at(-1) ?? "", /Use the skill "wright-ui"/);
    const unknown = await command({ type: "run", threadId, text: "x", command: "no-such-command" });
    assert(!unknown.ok && /no \/no-such-command command/.test(unknown.error ?? ""));
    const needsFact = await command({ type: "run", threadId, text: "", command: "remember" });
    assert(!needsFact.ok && /after \/remember/.test(needsFact.error ?? ""));
    console.log("  ok - a prompt command is expanded for the agent while the chat shows what was typed; unknown and incomplete ones are refused");

    const writers = (request: (typeof requests)[number] | undefined) => (request?.tools ?? []).map((tool) => tool.function.name).filter((name) => ["write_script", "patch_script", "create_instance"].includes(name));
    await say(threadId, "", { command: "explain", access: "full_auto" });
    assert(writers(requests.at(-1)).length === 3, "Other prompts run in the chat's own mode.");
    await say(threadId, "", { command: "review", access: "full_auto" });
    assert.deepEqual(writers(requests.at(-1)), [], "/review runs with no tool that changes Studio, whatever the chat's mode.");
    console.log("  ok - /review is read only in every mode");

    // ── /goal ──
    const goalOf = (from: number) => [...events.slice(from)].reverse().find((event): event is Extract<HostEvent, { type: "thread" }> => event.type === "thread" && event.thread.id === threadId)?.thread.goal;
    const userMessages = (from: number) => events.slice(from).filter((event): event is Extract<HostEvent, { type: "user_message" }> => event.type === "user_message" && event.threadId === threadId);
    assert(offered.has("update_goal"), "The agent always has update_goal.");
    assert(!(await command({ type: "goal", threadId, action: "pause" })).ok, "There is no goal to pause yet.");
    assert(!userText(requests.at(-1)).some((text) => text.includes("GOAL FOR THIS CHAT")));

    from = events.length;
    // First run works (one tool call) without finishing; the second reports the goal complete.
    replies.push({ calls: [{ name: "get_studio_mode", args: {} }] }, { text: "The shop frame is in. More to do." },
      { calls: [{ name: "update_goal", args: { status: "complete", summary: "The shop opens and every item can be bought." } }] }, { text: "The goal is met." });
    const mark = requests.length;
    const set = await command({ type: "goal", threadId, action: "set", objective: "Build a working shop" });
    assert(set.ok, set.error);
    await waitFor((event) => event.type === "thread" && event.thread.id === threadId && event.thread.goal?.status === "complete", "the goal completes", from);
    await runEnd(threadId, events.findIndex((event, index) => index >= from && event.type === "thread" && event.thread.goal?.status === "complete"), "the completing run ends");
    const rows = userMessages(from);
    assert.deepEqual(rows.map((row) => [row.command ?? null, row.origin ?? null, row.text]), [["goal", null, "Build a working shop"], [null, "goal", ""]],
      "The goal's first run is the user's message; Wright started exactly one more by itself.");
    const first = userText(requests[mark]);
    assert(first.at(-1)!.startsWith("Build a working shop") && first.some((text) => text.startsWith("GOAL FOR THIS CHAT")), "The agent is given the goal and its rules.");
    const continued = userText(requests[mark + 2]);
    assert(continued.at(-1)!.startsWith("Continue toward the goal") && continued.some((text) => text.startsWith("GOAL FOR THIS CHAT")));
    assert.equal(continued.filter((text) => text.startsWith("GOAL FOR THIS CHAT")).length, 1, "The goal note is given once per run and never piles up in the history.");
    const done = goalOf(from)!;
    assert.deepEqual([done.status, done.note, done.runs, done.unverified ?? false], ["complete", "The shop opens and every item can be bought.", 2, false]);
    assert(done.tokens >= 0);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(userMessages(from).length, 2, "Nothing more starts once the agent reports the goal complete.");
    assert(!(await command({ type: "goal", threadId, action: "resume" })).ok, "A complete goal is not resumed.");
    await say(threadId, "Anything else?");
    assert(!userText(requests.at(-1)).some((text) => text.includes("GOAL FOR THIS CHAT")), "A goal that is complete is no longer given to the agent.");
    console.log("  ok - /goal starts work, Wright continues by itself, and it stops when the agent reports the goal complete");

    // A read-only prompt in the middle of a goal does not turn the goal read only.
    from = events.length;
    replies.push({ calls: [{ name: "get_studio_mode", args: {} }] }, { text: "Started." }, { calls: [{ name: "get_studio_mode", args: {} }] }, { text: "Reviewed." },
      { calls: [{ name: "update_goal", args: { status: "complete", summary: "Signs are in." } }] }, { text: "Done." });
    const goalMark = requests.length;
    assert((await command({ type: "goal", threadId, action: "set", objective: "Add the signs", access: "full_auto" })).ok);
    // Match Enter in the composer. Omitting mode redirects and can cancel the first run before its provider request.
    assert((await command({ type: "run", threadId, text: "", command: "review", mode: "queue", access: "full_auto" })).ok, "The user's message goes ahead of the goal's next run.");
    await waitFor((event) => event.type === "thread" && event.thread.id === threadId && event.thread.goal?.status === "complete", "the goal completes after the review", from);
    await runEnd(threadId, events.findIndex((event, index) => index >= from && event.type === "thread" && event.thread.goal?.status === "complete"), "the completing run ends");
    assert.deepEqual(userMessages(from).map((row) => row.command ?? row.origin), ["goal", "review", "goal"]);
    assert.deepEqual([writers(requests[goalMark]).length, writers(requests[goalMark + 2]).length, writers(requests[goalMark + 4]).length], [3, 0, 3],
      "The review ran read only; the goal's next run was back in the mode it was set with.");
    console.log("  ok - a message sent during a goal runs first, and a read-only prompt does not make the goal read only");

    from = events.length;
    assert((await command({ type: "goal", threadId, action: "set", objective: "Polish the lobby" })).ok);
    await waitFor((event) => event.type === "thread" && event.thread.id === threadId && event.thread.goal?.status === "paused", "a run that does nothing pauses the goal", from);
    assert.match(goalOf(from)!.note ?? "", /did not do anything new/);
    assert.equal(userMessages(from).length, 1, "No second run follows one that made no tool call.");
    await runEnd(threadId, from, "the idle goal run ends");

    from = events.length;
    replies.push({ calls: [{ name: "update_goal", args: { status: "blocked", summary: "The place must be published first." } }] }, { text: "Blocked." });
    assert((await command({ type: "goal", threadId, action: "resume" })).ok);
    await waitFor((event) => event.type === "thread" && event.thread.id === threadId && event.thread.goal?.status === "blocked", "the agent reports blocked", from);
    await runEnd(threadId, from, "the blocked run ends");
    assert.deepEqual(userMessages(from).map((row) => row.origin), ["goal"], "Resume starts one run; blocked starts none after it.");
    assert.equal(goalOf(from)!.note, "The place must be published first.");
    from = events.length;
    const sentBefore = requests.length;
    assert((await command({ type: "goal", threadId, action: "edit", objective: "  Polish the lobby and the spawn  " })).ok);
    const edited = goalOf(from)!;
    assert.deepEqual([edited.objective, edited.status, edited.note], ["Polish the lobby and the spawn", "blocked", "The place must be published first."],
      "Editing rewords the goal and leaves where it stands alone.");
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(requests.length, sentBefore, "Editing a goal starts no run.");
    console.log("  ok - editing a goal rewords it without starting work");
    from = events.length;
    assert((await command({ type: "goal", threadId, action: "clear" })).ok);
    assert.equal(goalOf(from), undefined);
    assert(!(await command({ type: "goal", threadId, action: "resume" })).ok);
    console.log("  ok - a goal pauses after a run that does nothing, records a block, resumes on request and clears");

    // SECTIONS

    send({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown");
    assert.equal(await exit, 0);
    console.log("\nSlash commands that reach the host passed.");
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
