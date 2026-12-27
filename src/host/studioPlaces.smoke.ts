/**
 * Chats and Studio places over real sidecar IPC: a local fake provider and
 * MockStudio windows the test owns, one connected at a time. A place whose
 * PlaceId arrived late (or whose plugin still says unpublished) is filed as
 * its published game and kept, a playtest never renames it, a second window
 * stands by until the first closes, and a chat can be moved to another place.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { HostEvent } from "./protocol.js";
import type { Message } from "../agent/types.js";
import { MockStudio } from "../bridge/mockStudio.js";

const text = (message: Message | undefined) => typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  // The fake model: "make <Name>" creates a Folder of that name in Workspace, then says it is done.
  // "HOLD" keeps streaming until the run is stopped. "PAIR" first calls wait for each other.
  const requests: Array<{ messages: Message[] }> = [];
  const paired: Array<() => void> = [];
  const send = (response: ServerResponse, chunk: unknown) => response.write(`data: ${JSON.stringify(chunk)}\n\n`);
  const server = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "model-one", name: "model-one",
        architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] }] }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { tools?: unknown[]; messages: Message[] };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      response.flushHeaders();
      if (!parsed.tools?.length) return; // Title requests stay open and unanswered.
      requests.push(parsed);
      const lastUser = parsed.messages.map((message, index) => ({ message, index })).filter(({ message }) => message.role === "user" && !message.internalContext).at(-1);
      const asked = text(lastUser?.message);
      const answered = parsed.messages.slice((lastUser?.index ?? 0) + 1).some((message) => message.role === "tool");
      if (asked.includes("HOLD")) {
        send(response, { choices: [{ delta: { content: "Working" }, finish_reason: null }] });
        return;
      }
      if (answered) {
        send(response, { choices: [{ delta: { content: "Done." }, finish_reason: null }] });
        send(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        response.end("data: [DONE]\n\n");
        return;
      }
      const name = /make (\w+)/.exec(asked)?.[1] ?? "Thing";
      const call = () => {
        send(response, { choices: [{ delta: { tool_calls: [{ index: 0, id: `call-${name}`, type: "function", function: { name: "create_instance",
          arguments: JSON.stringify({ className: "Folder", parentPath: "Workspace", properties: { Name: name } }) } }] }, finish_reason: null }] });
        send(response, { choices: [{ delta: {}, finish_reason: "tool_calls" }] });
        response.end("data: [DONE]\n\n");
      };
      if (!asked.includes("PAIR")) return call();
      paired.push(call);
      if (paired.length === 2) for (const release of paired.splice(0)) release();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-places-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_MOCK_ATTACH: "0", WRIGHT_REQUIRE_PAIRING: "false",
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
  const write = (command: Record<string, unknown>) => child.stdin.write(JSON.stringify(command) + "\n");
  function waitFor(predicate: (event: HostEvent) => boolean, label: string, from = 0, timeoutMs = 10_000): Promise<HostEvent> {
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
    write({ id, ...body });
    const event = await waitFor((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)}`);
    assert(event.type === "ack");
    return event;
  }
  async function newThread(projectId: string): Promise<string> {
    const made = await command({ type: "new_thread", projectId });
    assert(made.ok, made.error);
    return (made.data as { thread: { id: string } }).thread.id;
  }
  const open = (projectKey: string) => (event: HostEvent) =>
    event.type === "connection" && event.connection.status === "connected" && event.connection.info?.projectKey === projectKey;
  const closed = (event: HostEvent) => event.type === "connection" && event.connection.status === "disconnected";
  const runEnd = (threadId: string, from: number) => waitFor((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", `run end in ${threadId}`, from);
  const lastThread = (threadId: string) => [...events].reverse().find((event): event is Extract<HostEvent, { type: "thread" }> => event.type === "thread" && event.thread.id === threadId)?.thread;
  async function bootstrap() {
    const from = events.length;
    await command({ type: "get_bootstrap" });
    const event = await waitFor((candidate) => candidate.type === "bootstrap", "bootstrap", from);
    assert(event.type === "bootstrap");
    return event.state;
  }
  const url = `ws://127.0.0.1:${bridgePort}/ws`;
  const mocks: MockStudio[] = [];
  const studio = (options: ConstructorParameters<typeof MockStudio>[0]) => {
    const mock = new MockStudio({ pluginVersion: "1.0.0", ...options });
    mocks.push(mock);
    return mock;
  };

  try {
    child.stdin.write(JSON.stringify({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "model-one" }, apiKey: "fake-test-key" }) + "\n");
    await waitFor((event) => event.type === "models", "catalog");

    // ── Studio filled in PlaceId late: the plugin first said unpublished, then rebinds as the published game.
    const local = studio({ placeName: "Place1", projectId: "unpublished:abc", projectIdentitySource: "place_attribute", placeId: 0, universeId: 0 });
    await local.connect(url);
    await waitFor(open("unpublished:abc"), "the place connects as unpublished");
    const scratch = await newThread("unpublished:abc");
    assert(lastThread(scratch)?.expiresAt !== undefined, "a chat in an unpublished place is temporary");
    local.close();
    await waitFor(closed, "the place to close");
    let mark = events.length;
    assert((await command({ type: "run", threadId: scratch, text: "make Published", access: "full_auto" })).ok);
    await waitFor((event) => event.type === "queue" && event.entries.some((entry) => entry.threadId === scratch && entry.status === "waiting_for_project"), "the message to wait for its place", mark);
    mark = events.length;
    await local.rebind({ placeId: 4242, universeId: 5252, projectId: "place:4242", projectIdentitySource: "place", formerProjectId: "unpublished:abc", placeName: "Lobby" });
    const moved = await waitFor((event) => event.type === "thread" && event.thread.id === scratch && event.thread.projectId === "place:4242", "the chat to follow its place", mark);
    assert(moved.type === "thread" && !moved.thread.placeMoved, "a published place needs no note to the model");
    const note = await waitFor((event) => event.type === "place_note" && event.threadId === scratch, "a place note in the chat", mark);
    assert(note.type === "place_note" && note.change.reason === "published" && note.change.from === "unpublished:abc" && note.change.to === "place:4242");
    await waitFor((event) => event.type === "project_removed" && event.projectId === "unpublished:abc", "the unpublished place to be forgotten", mark);
    const removedAt = events.findIndex((event, index) => index >= mark && event.type === "project_removed");
    const movedAt = events.findIndex((event, index) => index >= mark && event.type === "thread" && event.thread.id === scratch);
    assert(movedAt < removedAt, "the chat moves before its old place is removed, so the app keeps it");
    await runEnd(scratch, mark);
    assert(local.findByPath("Workspace.Published"), "the queued message ran in the published place");
    mark = events.length;
    assert((await command({ type: "replay_thread", threadId: scratch })).ok);
    const replay = await waitFor((event) => event.type === "replay" && event.threadId === scratch, "replay", mark);
    assert(replay.type === "replay" && replay.events.some((record) => record.kind === "place" && record.reason === "published"), "the place note is saved with the chat");
    let state = await bootstrap();
    assert(!state.projects.some((project) => project.id === "unpublished:abc") && state.threads.find((thread) => thread.id === scratch)?.projectId === "place:4242");
    const lobby = state.projects.find((project) => project.id === "place:4242");
    assert(lobby?.kept === true && lobby.placeName === "Lobby" && lobby.universeId === 5252, "a published place is kept, with its name and universe");
    assert(state.threads.find((thread) => thread.id === scratch)?.expiresAt === undefined, "its chats stop expiring");
    assert(state.connection.status === "connected" && state.connection.info?.projectKey === "place:4242", "bootstrap names the open place");
    const fresh = await newThread("place:4242");
    assert(lastThread(fresh)?.expiresAt === undefined, "a new chat in a published place is never temporary");
    console.log("  ok - a place whose PlaceId came late is filed as its published game, is kept, and its waiting message runs there");

    // ── A playtest's DataModels are named "Game": they never rename the place.
    mark = events.length;
    const running = studio({ placeName: "Game", projectId: "place:4242", placeId: 4242, universeId: 5252, studioMode: "run" });
    await running.connect(url);
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected" && event.connection.info?.mode === "run", "the playtest takes the connection", mark);
    state = await bootstrap();
    assert.equal(state.projects.find((project) => project.id === "place:4242")?.placeName, "Lobby", "the playtest's name does not replace the place's");
    running.close();
    local.close();
    await waitFor(closed, "the playtest to end", mark);
    console.log("  ok - a playtest's \"Game\" never renames the place");

    // ── An older plugin still says unpublished for a published place: its chats are filed under the PlaceId.
    const stale = studio({ placeName: "Arena", projectId: "unpublished:stale", projectIdentitySource: "place_attribute", placeId: 0, universeId: 0 });
    await stale.connect(url);
    await waitFor(open("unpublished:stale"), "the stale place connects");
    const staleChat = await newThread("unpublished:stale");
    stale.close();
    await waitFor(closed, "the stale place to close");
    mark = events.length;
    const reopened = studio({ placeName: "Arena", projectId: "unpublished:stale", projectIdentitySource: "place_attribute", placeId: 6000, universeId: 6001 });
    await reopened.connect(url);
    await waitFor(open("place:6000"), "the same place, now reading a PlaceId", mark);
    await waitFor((event) => event.type === "thread" && event.thread.id === staleChat && event.thread.projectId === "place:6000", "its chat to be filed under the PlaceId", mark);
    await waitFor((event) => event.type === "project_removed" && event.projectId === "unpublished:stale", "the stale identity to be forgotten", mark);
    console.log("  ok - a published place is filed by its PlaceId even when the plugin calls it unpublished");

    // ── One window at a time: a second place stands by (surfaced honestly via otherStudioWaiting),
    // and takes over once the first closes with nothing running.
    mark = events.length;
    const second = studio({ placeName: "Place4", resolvedPlaceName: "Tycoon", placeId: 22, universeId: 222, placeVersion: 5, creatorId: 99 });
    await second.connect(url);
    await waitFor(
      (event) => event.type === "connection" && event.connection.status === "connected"
        && event.connection.info?.projectKey === "place:6000"
        && event.connection.info?.otherStudioWaiting?.placeId === 22,
      "the first window stays connected while surfacing the waiting second window",
      mark,
    );
    assert(!events.slice(mark).some(open("place:22")), "the second window stands by while the first is connected");
    assert([...events].reverse().find((event) => event.type === "connection")?.type === "connection"
      && (([...events].reverse().find((event) => event.type === "connection") as Extract<HostEvent, { type: "connection" }>).connection.info?.projectKey === "place:6000"),
      "the app keeps showing the first window");
    reopened.bye("unloading");
    await waitFor(closed, "the first window to close immediately on bye", mark);
    await second.connect(url);
    await waitFor(open("place:22"), "the second window to take over", mark);
    const tycoonState = await bootstrap();
    assert.equal(tycoonState.projects.find((p) => p.id === "place:22")?.placeName, "Tycoon", "resolvedPlaceName overrides Studio Place4 counter");
    assert.equal(tycoonState.projects.find((p) => p.id === "place:22")?.experienceName, "Tycoon", "resolvedPlaceName populates experienceName immediately");
    console.log("  ok - single-Studio standby surfaces waiting window, bye frees immediately, and resolvedPlaceName beats Place4");

    // ── Two-phase Publish to Roblox: in-place `place_update` (Phase 1 auto-name) -> `bye` + new DataModel reload (Phase 2 real name).
    mark = events.length;
    second.bye("unloading");
    await waitFor(closed, "second window closes before publish test", mark);
    const freshUnpub = studio({ placeName: "Place2", projectId: "unpublished:pub2phase", projectIdentitySource: "place_attribute", placeId: 0, universeId: 0 });
    await freshUnpub.connect(url);
    await waitFor(open("unpublished:pub2phase"), "unpublished place connects", mark);
    const pubChat = await newThread("unpublished:pub2phase");
    mark = events.length;
    // Phase 1: Studio assigns PlaceId & GameId in-place with placeVersion=0 and temporary auto-name.
    await freshUnpub.publish(99100, 99200, url, { placeName: "Place2", resolvedPlaceName: "tester's Place: 12252026_1", placeVersion: 0, creatorId: 0 });
    await waitFor((event) => event.type === "thread" && event.thread.id === pubChat && event.thread.projectId === "place:99100", "chat adopted in-place via place_update", mark);
    await waitFor((event) => event.type === "project_removed" && event.projectId === "unpublished:pub2phase", "old unpublished project removed after adoption", mark);
    // Phase 2: Studio closes old DataModel and opens a brand-new DataModel with placeVersion=3, Place3, and real name (and no WrightProjectId attribute).
    freshUnpub.bye("unloading");
    await waitFor(closed, "Phase 1 DataModel unloads", mark);
    const reloaded = studio({ placeName: "Place3", resolvedPlaceName: "Wright Publish Test", placeId: 99100, universeId: 99200, placeVersion: 3, creatorId: 555 });
    await reloaded.connect(url);
    await waitFor(
      (event) => event.type === "project" && event.project.id === "place:99100" && event.project.experienceName === "Wright Publish Test",
      "Phase 2 real name replaces Phase 1 temporary auto-name",
      mark,
    );
    const afterPub = await bootstrap();
    const pubProj = afterPub.projects.find((p) => p.id === "place:99100");
    assert.equal(pubProj?.placeName, "Wright Publish Test", "Place3 never replaces resolved name");
    assert.equal(pubProj?.experienceName, "Wright Publish Test", "Phase 2 real name beats Phase 1 temporary name");
    assert.equal(afterPub.threads.find((t) => t.id === pubChat)?.projectId, "place:99100", "chat stayed on the published place through Phase 2 reload");
    reloaded.bye("unloading");
    await waitFor(closed, "reloaded place closes before move_thread test", mark);
    await second.connect(url);
    await waitFor(open("place:22"), "second reconnects for move_thread test", mark);
    console.log("  ok - two-phase Publish to Roblox adopts in-place and upgrades from temporary name to real name on reload");

    // ── Moving a chat: refused while it runs; when idle its waiting message goes with it.
    const held = await newThread("place:22");
    mark = events.length;
    assert((await command({ type: "run", threadId: held, text: "HOLD", access: "full_auto" })).ok);
    await waitFor((event) => event.type === "agent" && event.threadId === held && event.event.type === "assistant_delta", "the held run streams", mark);
    const refused = await command({ type: "move_thread", threadId: held, projectId: "place:4242" });
    assert(!refused.ok && /finish|stop/.test(refused.error ?? ""), "a running chat is not moved");
    assert((await command({ type: "stop", threadId: held })).ok);
    await runEnd(held, mark);

    const elsewhere = await newThread("place:4242");
    mark = events.length;
    assert((await command({ type: "run", threadId: elsewhere, text: "make Moved", access: "full_auto" })).ok);
    await waitFor((event) => event.type === "queue" && event.entries.some((entry) => entry.threadId === elsewhere && entry.status === "waiting_for_project"), "a message waiting for a place that is not open", mark);
    assert(!(await command({ type: "move_thread", threadId: elsewhere, projectId: "place:nowhere" })).ok, "an unknown place is refused");
    const before = requests.length;
    mark = events.length;
    const move = await command({ type: "move_thread", threadId: elsewhere, projectId: "place:22" });
    assert(move.ok, move.error);
    const movedNote = await waitFor((event) => event.type === "place_note" && event.threadId === elsewhere, "the move note", mark);
    assert(movedNote.type === "place_note" && movedNote.change.reason === "moved" && movedNote.change.to === "place:22");
    await runEnd(elsewhere, mark);
    assert(second.findByPath("Workspace.Moved"), "the waiting message went with the chat and ran in its new place");
    const told = requests.slice(before).some((request) => request.messages.some((message) => message.role === "user" && text(message).includes("This chat was moved from the Studio place")));
    assert(told, "the first run after the move is told about it");
    assert(lastThread(elsewhere)?.placeMoved === undefined, "the note is given once");
    console.log("  ok - a chat moves to another place with its waiting message, and is refused while running");

    write({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown ack");
    assert.equal(await exit, 0);
  } finally {
    for (const mock of mocks) mock.close();
    if (child.exitCode === null) child.kill();
    await exit;
    output.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

void main().then(() => console.log("\nStudio places over the host protocol passed."), (error) => { console.error(error); process.exitCode = 1; });
