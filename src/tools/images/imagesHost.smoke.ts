// generate_image through the host, in a chat that does not run on ChatGPT: the run is given the tool, a call made
// with no ChatGPT sign-in waits for one, the sign-in arrives the way the desktop shell sends it, and the setting
// takes the tool away. No picture is ever requested, so nothing here reaches OpenAI.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { HostEvent } from "../../host/protocol.js";

let passed = 0;
function check(name: string, condition: boolean): void {
  assert.ok(condition, name);
  passed++;
  console.log(`  ok   - ${name}`);
}

interface Reply { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
type Ack = Extract<HostEvent, { type: "ack" }>;
type AgentFrame = Extract<HostEvent, { type: "agent" }>;

const TOKEN = "test-access-token-never-sent-anywhere";
const SESSION = JSON.stringify({ accessToken: TOKEN, accountId: "test-account" });
const COIN = { name: "generate_image", args: { prompt: "a gold coin with a star", name: "coin-icon" } };

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  const requests: Array<{ messages: unknown[]; tools: Array<{ function: { name: string } }> }> = [];
  const replies: Reply[] = [];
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
      const parsed = JSON.parse(body) as { messages: unknown[]; tools?: Array<{ function: { name: string } }> };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      const end = (finish: string) => { chunk({}, finish); response.end("data: [DONE]\n\n"); };
      // The title request carries no tools.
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
  const dataDir = mkdtempSync(join(tmpdir(), "wright-images-host-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      WRIGHT_TEST_ANTIGRAVITY: JSON.stringify([process.execPath, resolve("src/agent/fakeAntigravityCli.mjs")]),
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
  const send = (body: Record<string, unknown>) => child.stdin.write(JSON.stringify(body) + "\n");
  function waitFor<T extends HostEvent = HostEvent>(predicate: (event: HostEvent) => boolean, label: string, from = 0, timeoutMs = 15_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(look);
        reject(new Error(`Timed out: ${label}\n${stderr}`));
      }, timeoutMs);
      const look = () => {
        const event = events.slice(from).find(predicate);
        if (!event) return;
        clearTimeout(timer);
        listeners.delete(look);
        resolve(event as T);
      };
      listeners.add(look);
      look();
    });
  }
  let commandId = 0;
  async function request(body: Record<string, unknown>): Promise<Ack> {
    const id = `c${(commandId += 1)}`;
    send({ id, ...body });
    return waitFor<Ack>((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)}`);
  }
  const ofThread = (threadId: string, from: number) => events.slice(from).flatMap((event) => event.type === "agent" && event.threadId === threadId ? [event.event] : []);
  /** The card a run is waiting on: an approval, or a sign-in. */
  async function card(threadId: string, from: number) {
    const frame = await waitFor<AgentFrame>((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "approval_requested", "the run waits for the user", from);
    if (frame.event.type !== "approval_requested") throw new Error("unreachable");
    return frame.event;
  }
  async function runEnd(threadId: string, from: number): Promise<void> {
    const ended = await waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", "the run ends", from);
    await waitFor((event) => event.type === "run_state" && !event.runs.some((run) => run.threadId === threadId), "the chat is free again", events.indexOf(ended));
  }
  const answer = (threadId: string, approvalId: string, decision: "approve" | "deny") => request({ type: "resolve_approval", threadId, approvalId, decision });
  const toolNames = (index: number) => (requests.at(index)?.tools ?? []).map((entry) => entry.function.name);
  const sent = (index: number) => JSON.stringify(requests.at(index)?.messages ?? []);
  const ends = (threadId: string, from: number) => ofThread(threadId, from).flatMap((event) => event.type === "tool_end" && event.name === "generate_image" ? [event] : []);

  try {
    // The chats run on a key provider; the saved ChatGPT sign-in comes along for pictures.
    send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "test-model" }, apiKey: "fake-test-key", chatgptSession: SESSION });
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");
    const made = await request({ type: "new_thread", projectId: "place:1001" });
    assert(made.ok);
    const threadId = (made.data as { thread: { id: string } }).thread.id;

    // Connected: the usual approval, on a provider that is not ChatGPT.
    let from = events.length;
    replies.push({ text: "A coin icon first.", calls: [COIN] }, { text: "Left it." });
    assert((await request({ type: "run", threadId, text: "Make the shop icons." })).ok);
    let waiting = await card(threadId, from);
    check("a chat on another provider is given generate_image", toolNames(0).includes("generate_image") && toolNames(0).includes("find_saved_images"));
    check("with ChatGPT connected the call asks its usual approval", waiting.connect === undefined && waiting.risk === "irreversible" && /^Generate an icon with ChatGPT$/.test(waiting.summary.title));
    assert((await answer(threadId, waiting.approvalId, "deny")).ok);
    await runEnd(threadId, from);

    // Not connected: the call waits for the sign-in, and Cancel makes no picture.
    send({ type: "chatgpt_session", session: null });
    from = events.length;
    replies.push({ calls: [COIN] }, { calls: [{ name: "generate_image", args: { prompt: "a blue gem", name: "gem-icon" } }] }, { text: "No pictures, then." });
    assert((await request({ type: "run", threadId, text: "Try the icons again." })).ok);
    waiting = await card(threadId, from);
    check("the run is still given the tool with no ChatGPT sign-in", toolNames(-1).includes("generate_image"));
    check("the call waits for a ChatGPT sign-in instead of a yes", waiting.connect === "chatgpt" && /^Connect ChatGPT to generate an icon$/.test(waiting.summary.title) &&
      /coin-icon\.png/.test(waiting.summary.detail ?? "") && (waiting.summary.preview?.text ?? "").startsWith("a gold coin with a star."));
    const early = await answer(threadId, waiting.approvalId, "approve");
    check("it cannot be waved through before the sign-in arrives", !early.ok && /not connected yet/.test(early.error ?? "") &&
      !ofThread(threadId, from).some((event) => event.type === "approval_resolved"));
    assert((await answer(threadId, waiting.approvalId, "deny")).ok);
    await runEnd(threadId, from);
    const refused = ends(threadId, from);
    check("Cancel makes no picture and the model is told why", refused.length === 2 && refused.every((event) => !event.result.ok && event.result.code === "permission_denied") &&
      sent(-1).includes("chose not to connect a ChatGPT subscription"));
    check("the rest of that run's pictures are refused without asking again",
      ofThread(threadId, from).filter((event) => event.type === "approval_requested").length === 1 && !ofThread(threadId, from).some((event) => event.type === "tool_start" && event.name === "generate_image"));

    // Not connected, then connected while the card waits: the call goes ahead with no second card.
    from = events.length;
    // The reference does not exist, so the call fails before any picture is requested.
    replies.push({ calls: [{ name: "generate_image", args: { prompt: "a blue gem", name: "gem-icon", reference: "missing-reference.png" } }] }, { text: "The reference is missing." });
    assert((await request({ type: "run", threadId, text: "Once more." })).ok);
    waiting = await card(threadId, from);
    check("a new run asks again", waiting.connect === "chatgpt");
    send({ type: "chatgpt_session", session: SESSION });
    const taken = await answer(threadId, waiting.approvalId, "approve");
    await runEnd(threadId, from);
    const ran = ends(threadId, from);
    check("once the sign-in has arrived the call runs, with no second card", taken.ok && ran.length === 1 && !ran[0]!.result.ok && ran[0]!.result.code === "bad_reference" &&
      ofThread(threadId, from).some((event) => event.type === "tool_start" && event.name === "generate_image") &&
      ofThread(threadId, from).filter((event) => event.type === "approval_requested").length === 1);

    // The setting.
    assert((await request({ type: "set_integration", name: "images", settings: { anyModel: false } })).ok);
    from = events.length;
    assert((await request({ type: "run", threadId, text: "Keep going." })).ok);
    await runEnd(threadId, from);
    check("switched off, a chat on another provider gets no generate_image, connected or not", !toolNames(-1).includes("generate_image") && toolNames(-1).includes("find_saved_images"));
    assert((await request({ type: "set_integration", name: "images", settings: { anyModel: true } })).ok);
    from = events.length;
    assert((await request({ type: "run", threadId, text: "And again." })).ok);
    await runEnd(threadId, from);
    check("switched on again, it is back", toolNames(-1).includes("generate_image"));

    assert((await request({ type: "set_integration", name: "images", settings: { anyModel: true, provider: "antigravity" } })).ok);
    from = events.length;
    replies.push({ calls: [COIN] }, { text: "Left it." });
    assert((await request({ type: "run", threadId, text: "Make an icon on the selected plan." })).ok);
    waiting = await card(threadId, from);
    check("the next run on the same chat gets the pinned Nano Banana route", !waiting.connect && waiting.summary.title.includes("Nano Banana") &&
      waiting.summary.detail?.includes("Antigravity plan") === true);
    assert((await answer(threadId, waiting.approvalId, "deny")).ok);
    await runEnd(threadId, from);

    assert((await request({ type: "set_integration", name: "images", settings: { anyModel: true, provider: "auto" } })).ok);
    from = events.length;
    replies.push({ calls: [{ name: "generate_image", args: { kind: "picture", images: [
      { name: "map", prompt: "A precisely lettered map", provider: "chatgpt" },
      { name: "island", prompt: "A tropical island at dawn", provider: "antigravity" },
    ] } }] }, { text: "Left them." });
    assert((await request({ type: "run", threadId, text: "Choose the generator for each picture." })).ok);
    waiting = await card(threadId, from);
    check("Auto forwards per-image choices through tool argument coercion, routing and approval", !waiting.connect &&
      /map\.png - ChatGPT/.test(waiting.summary.preview?.text ?? "") && /island\.png - Nano Banana/.test(waiting.summary.preview?.text ?? ""));
    assert((await answer(threadId, waiting.approvalId, "deny")).ok);
    await runEnd(threadId, from);

    check("the sign-in never reaches the app or the model",
      !events.some((event) => JSON.stringify(event).includes(TOKEN)) && !requests.some((entry) => JSON.stringify(entry).includes(TOKEN)));

    send({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown");
    assert.equal(await exit, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
    output.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
  console.log(`\nimagesHost.smoke: ${passed} passed`);
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
