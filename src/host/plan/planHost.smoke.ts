/** The game plan over real sidecar IPC, with a scripted fake provider and MockStudio. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ChangeSet } from "@codemirror/state";
import { parseHostCommand, type HostEvent, type MessageAttachment, type PlanIndex, type PlanNoteState } from "../protocol.js";
import type { Message } from "../../agent/types.js";

interface Reply { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
type Ack = Extract<HostEvent, { type: "ack" }>;
type AgentFrame = Extract<HostEvent, { type: "agent" }>;
type PlanFrame = Extract<HostEvent, { type: "plan" }>;

const PLACE = "place:1001";
/** MockStudio's place belongs to universe 2001, so that is the game the plan is kept for. */
const KEY = "uni:2001";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");

async function main(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  /** Main model requests, in order, and what each is answered with (default: a short final answer). */
  const requests: Array<{ messages: Message[]; tools: Array<{ function: { name: string; description: string } }> }> = [];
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
      const parsed = JSON.parse(body) as { messages: Array<{ role: string; content: unknown }>; tools?: Array<{ function: { name: string } }> };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      const end = (finish: string) => { chunk({}, finish); response.end("data: [DONE]\n\n"); };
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
  const dataDir = mkdtempSync(join(tmpdir(), "wright-plan-host-"));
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
    return waitFor<Ack>((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)} ${String(body.action ?? "")} ${String(body.op ?? "")}`.trimEnd());
  }
  /** One action on the plan of MockStudio's place. */
  const plan = (action: string, body: Record<string, unknown> = {}) => command({ type: "plan", projectId: PLACE, action, ...body });
  const planEvents = (from: number): PlanFrame[] => events.slice(from).filter((event): event is PlanFrame => event.type === "plan" && event.key === KEY);
  const noteFile = (name: string) => {
    const [folder] = readdirSync(join(dataDir, "plans")).filter((entry) => !entry.startsWith("."));
    return join(dataDir, "plans", folder!, `${name}.md`);
  };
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
  const sentTo = (request: { messages: Message[] } | undefined, role: string) => (request?.messages ?? []).filter((message) => message.role === role).map((message) => String(message.content));
  try {
    send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "test-model" }, apiKey: "fake-test-key" });
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");

    // ── notes ──
    const empty = await plan("open");
    assert(empty.ok);
    assert.deepEqual(empty.data, { key: KEY, notes: [], sources: [], claims: [], ticks: [] });
    assert.equal(existsSync(join(dataDir, "plans")), false, "Looking at an empty plan writes nothing.");
    assert(!(await command({ type: "plan", projectId: "place:9999", action: "open" })).ok, "A plan is asked for by a place Wright knows.");
    const project = () => [...events].reverse().find((event): event is Extract<HostEvent, { type: "project" }> => event.type === "project" && event.project.id === PLACE)?.project;
    assert.equal(project()?.kept, true, "A published place is kept from the start.");

    let from = events.length;
    const created = await plan("note_op", { op: "create", note: "Overview", text: "# Stormbound\n\n- [ ] Shop\n" });
    assert(created.ok, created.error);
    assert.deepEqual(created.data, { path: "Overview" });
    const index = planEvents(from).at(-1)?.index as PlanIndex;
    assert.deepEqual(index.notes.map((note) => [note.path, note.total, note.pinned]), [["Overview", 1, true]]);
    assert.equal(project()?.kept, true, "Writing in a plan keeps its place kept.");
    assert(!(await plan("note_op", { op: "create", note: "../outside" })).ok);
    assert(!(await plan("note_op", { op: "create", note: "overview" })).ok);
    console.log("  ok - a plan starts empty, its first note is pinned, and its published place stays kept");

    // ── two windows on one note ──
    const opened = await plan("note", { note: "Overview" });
    assert(opened.ok);
    const state = opened.data as { state: PlanNoteState };
    const { epoch, text } = state.state;
    assert.deepEqual([state.state.path, state.state.version, text], ["Overview", 0, "# Stormbound\n\n- [ ] Shop\n"]);
    from = events.length;
    const typed = [{ clientID: "window-a", changes: ChangeSet.of({ from: text.length, insert: "- [ ] Storms\n" }, text.length).toJSON() }];
    const pushed = await plan("push", { note: "Overview", epoch, version: 0, updates: typed });
    assert(pushed.ok, pushed.error);
    assert.deepEqual(pushed.data, { version: 1 });
    const heard = await waitFor<PlanFrame>((event) => event.type === "plan" && !!event.note, "the other windows hear the change", from);
    assert.deepEqual([heard.note?.path, heard.note?.version, heard.note?.updates[0]?.clientID], ["Overview", 1, "window-a"]);
    const behind = await plan("push", { note: "Overview", epoch, version: 0, updates: typed });
    assert(!behind.ok && behind.error === "stale", "A window that has not seen the latest change pulls before it writes.");
    const pulled = await plan("pull", { note: "Overview", epoch, version: 0 });
    assert(pulled.ok && (pulled.data as { data: { updates: unknown[]; version: number } }).data.updates.length === 1);
    assert.equal((await plan("push", { note: "Overview", epoch: "stale-epoch", version: 1, updates: [] })).error, "reset");
    assert(!(await plan("push", { note: "Overview", epoch, version: 1, updates: [{ clientID: "x", changes: [99, [0, "no"]] }] })).ok, "A change made for another text is refused.");
    await waitFor((event) => event.type === "plan" && event.index?.notes[0]?.total === 2, "the index follows the checklist", from);
    assert.equal(readFileSync(noteFile("Overview"), "utf8"), "# Stormbound\n\n- [ ] Shop\n- [ ] Storms\n");
    console.log("  ok - a window's typing is checked, saved to the note's file and sent to every window");

    // ── names, history, pictures, sources ──
    assert((await plan("note_op", { op: "create", note: "Core loop", text: "See [[Overview]].\n" })).ok);
    from = events.length;
    const renamed = await plan("note_op", { op: "rename", note: "Overview", to: "Home" });
    assert(renamed.ok, renamed.error);
    assert.deepEqual(planEvents(from).find((event) => event.renamed)?.renamed, { from: "Overview", to: "Home" });
    const linked = await plan("note", { note: "Core loop" });
    assert.equal((linked.data as { state: PlanNoteState }).state.text, "See [[Home]].\n", "Links follow a renamed note.");
    const versions = await plan("history", { note: "Home" });
    const entries = (versions.data as { entries: Array<{ id: string; by: string }> }).entries;
    assert.deepEqual(entries.map((entry) => entry.by), ["user"]);
    const earlier = await plan("history", { note: "Home", entry: entries[0]!.id });
    assert.equal((earlier.data as { text: string }).text, "# Stormbound\n\n- [ ] Shop\n");
    assert((await plan("restore", { note: "Home", entry: entries[0]!.id })).ok);
    assert.equal(((await plan("note", { note: "Home" })).data as { state: PlanNoteState }).state.text, "# Stormbound\n\n- [ ] Shop\n");
    assert(!(await plan("history", { note: "Home", entry: "../../x" })).ok);

    const staged = await command({ type: "stage_attachment", name: "mockup.png", mediaType: "image/png", data: PNG, width: 4, height: 4 });
    assert(staged.ok, staged.error);
    const claimed = await plan("asset_claim", { attachment: staged.data as MessageAttachment });
    assert(claimed.ok, claimed.error);
    const assetPath = (claimed.data as { path: string }).path;
    assert.match(assetPath, /^assets\/[a-f0-9]{24}\.png$/);
    assert.equal(((await plan("asset", { path: assetPath })).data as { data: string }).data, PNG);
    assert(!(await plan("asset", { path: "assets/../.wright/vault.json" })).ok);
    assert(!(await plan("asset_claim", { attachment: staged.data as MessageAttachment })).ok, "A picture is moved into the plan once.");

    const reference = await command({ type: "stage_attachment", name: "prices.txt", mediaType: "text/plain", data: "Sword 100\nShield 150\n" });
    from = events.length;
    const sourced = await plan("source_op", { op: "add", source: { kind: "text", title: "Price list", note: "use these", attachment: reference.data } });
    assert(sourced.ok, sourced.error);
    const sourceId = (sourced.data as { source: { id: string } }).source.id;
    assert((await plan("source_op", { op: "add", source: { kind: "link", title: "DevForum thread", url: "https://devforum.roblox.com/t/1" } })).ok);
    assert(!(await plan("source_op", { op: "add", source: { kind: "link", title: "Bad", url: "file:///etc/passwd" } })).ok);
    assert.equal(((await plan("asset", { source: sourceId })).data as { text: string }).text, "Sword 100\nShield 150\n");
    assert((await plan("source_op", { op: "update", sourceId, enabled: false })).ok);
    const sources = (planEvents(from).at(-1)?.index as PlanIndex).sources;
    assert.deepEqual(sources.map((source) => [source.kind, source.title, source.enabled]), [["text", "Price list", false], ["link", "DevForum thread", true]]);
    console.log("  ok - notes are renamed and restored, and pictures and sources are moved into the plan");

    // ── documents and other places ──
    const imported = await plan("import", { title: "spec.md", text: "# Spec\n\nIntro.\n\n## Vision\n\nSurvive.\n\n## Art\n\nBright.\n", split: true });
    assert(imported.ok, imported.error);
    assert.deepEqual(imported.data, { notes: ["Spec", "Vision", "Art"] });
    assert((await plan("note_op", { op: "delete", note: "Art" })).ok);
    assert(!(await plan("note", { note: "Art" })).ok);
    assert(!(await plan("adopt", { from: "place:9999" })).ok);
    const adopted = await plan("adopt", { from: PLACE });
    assert(!adopted.ok && /same plan/.test(adopted.error ?? ""));
    const revealed = await plan("reveal");
    assert(revealed.ok && existsSync((revealed.data as { dir: string }).dir), "Under MOCK_STUDIO the folder is made and named, and no file manager opens.");
    console.log("  ok - a document becomes notes, and a plan is only copied from another place's");

    // ── Wright in the loop ──
    const made = await command({ type: "new_thread", projectId: PLACE });
    const threadId = (made.data as { thread: { id: string } }).thread.id;
    const homeText = async () => ((await plan("note", { note: "Home" })).data as { state: PlanNoteState }).state.text;
    replies.push({ calls: [{ name: "read_plan", args: {} }, { name: "update_plan", args: { note: "Home", edits: [{ op: "tick", item: "shop", state: "doing" }] } }] }, { text: "Started." });
    from = events.length;
    const firstRequest = requests.length;
    const noteRef = { kind: "plan", id: "plan:Core loop", projectId: PLACE, name: "Core loop", path: "Core loop", parentPath: "Plan", start: 0, end: 10 };
    for (const stale of [{ path: "Art" }, { projectId: "place:9999" }]) {
      const rejected = await command({ type: "run", threadId, text: "@Core loop", references: [{ ...noteRef, ...stale }] });
      assert(!rejected.ok, "A removed note or one from another place cannot silently point elsewhere.");
    }
    const instances = await command({ type: "get_studio_references", projectId: PLACE, query: "Workspace" });
    const workspace = (instances.data as { items: Array<{ name: string }> }).items.find((item) => item.name === "Workspace");
    assert(workspace);
    await say(threadId, "@Core loop @Workspace Start the shop.", { references: [noteRef, { ...workspace, start: 11, end: 21 }] });
    const given = sentTo(requests[firstRequest], "user").find((text) => text.includes("GAME PLAN"));
    assert(given && given.includes('<plan_note name="Home">') && given.includes("- [ ] Shop") && given.includes("Core loop"), "Every run is given the plan: its notes, and the pinned one in full.");
    assert(given.includes('"DevForum thread"') && !given.includes("Price list"), "Only the sources the user left switched on are named.");
    assert(given.includes('<plan_note name="Core loop">') && given.includes("See [[Home]]"), "A mentioned note is read fresh even outside Plan mode.");
    const prompt = sentTo(requests[firstRequest], "user").find((text) => text.includes("<studio_references>"));
    assert(prompt && prompt.includes('"status":"resolved"') && prompt.includes('"note":"Core loop"'));
    assert(!prompt.split("</studio_references>")[0]!.split("<studio_references>")[1]!.includes("Core loop"));
    const results = sentTo(requests[firstRequest + 1], "tool");
    assert(results.some((text) => text.includes("- Home (pinned, 0/1 done)") && text.includes("DevForum thread") && !text.includes("Price list")), results.join("\n"));
    assert(!requests[firstRequest]?.tools.some((tool) => tool.function.name === "plan_step"));
    assert(results.some((text) => text.includes('Started "Shop"')), results.join("\n"));
    const started = planEvents(from).find((event) => event.note?.edit);
    assert.deepEqual([started?.note?.edit?.summary, started?.note?.edit?.threadId, started?.note?.updates[0]?.clientID.startsWith("wright:")], ['Started "Shop"', threadId, true]);
    assert(planEvents(from).some((event) => event.index?.claims.some((claim) => claim.note === "Home" && claim.item === "shop" && claim.threadId === threadId)));
    await waitFor((event) => event.type === "plan" && event.note?.updates[0]?.clientID === "release", "an item the run did not finish is put back", from);
    assert.equal(await homeText(), "# Stormbound\n\n- [ ] Shop\n");
    console.log("  ok - a run is given the plan, its edit reaches every window, and an item it leaves unfinished is freed");

    replies.push({ calls: [{ name: "update_plan", args: { note: "home", edits: [{ op: "tick", item: "Shop", result: "Opened it in a playtest" }, { op: "append", text: "- [ ] Storms", heading: "Stormbound" }] } }] }, { text: "Done." });
    from = events.length;
    const secondRequest = requests.length;
    await say(threadId, "Finish it.");
    assert.equal(sentTo(requests[secondRequest], "user").filter((text) => text.includes("GAME PLAN")).length, 1, "The plan is given afresh each run and never kept in the chat's history.");
    assert.equal(await homeText(), "# Stormbound\n\n- [x] Shop\n- [ ] Storms\n");
    const ticks = planEvents(from).flatMap((event) => event.index?.ticks ?? []);
    assert(ticks.some((tick) => tick.note === "Home" && tick.item === "shop" && tick.verified && tick.result === "Opened it in a playtest"));

    // One call a turn: after a refused call the agent holds back the rest of that turn's calls.
    replies.push(
      { calls: [{ name: "update_plan", args: { note: "Home", edits: [{ op: "write", text: "Replaced." }] } }] },
      { calls: [{ name: "update_plan", args: { note: "Home", edits: [{ op: "tick", item: "Storms" }, { op: "replace", find: "not in the note", with: "x" }] } }] },
      { calls: [{ name: "read_plan", args: { source: sourceId } }] },
      { calls: [{ name: "update_plan", args: { note: "Systems/Economy", edits: [{ op: "write", text: "# Economy\n\nCoins only." }] } }] },
      { calls: [{ name: "read_plan", args: { note: "economy", heading: "Economy" } }] },
      { text: "Done." },
    );
    await say(threadId, "Tidy the plan.");
    const answers = sentTo(requests.at(-1), "tool");
    assert(answers.some((text) => /write is only for a new or empty note/.test(text)), "What the user wrote is not overwritten.");
    assert(answers.some((text) => /edits\[1\]: That text is not in the note/.test(text)));
    assert(answers.some((text) => /switched the source "Price list" off/.test(text)), "A source the user switched off is not read.");
    assert(answers.some((text) => text.includes('Created the note "Systems/Economy"')));
    assert(answers.some((text) => text.includes('Note "Systems/Economy"') && text.includes("Coins only.")), "A note is found by its name alone.");
    assert.equal(await homeText(), "# Stormbound\n\n- [x] Shop\n- [ ] Storms\n", "When one edit of a call does not fit, none of them is made.");
    console.log("  ok - ticks are recorded with how they were checked, and a refused edit changes nothing");

    // ── pictures, and saying the plan is ready ──
    mkdirSync(join(dataDir, "uploads"), { recursive: true });
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)]);
    writeFileSync(join(dataDir, "uploads", "shop-mockup.png"), png);
    writeFileSync(join(dataDir, "uploads", "notes.txt"), "not a picture");
    replies.push(
      { calls: [{ name: "update_plan", args: { note: "Home", edits: [{ op: "image", file: "../fixture.env", alt: "Escape" }] } }] },
      { calls: [{ name: "update_plan", args: { note: "Home", edits: [{ op: "image", file: "notes.txt", alt: "Text" }] } }] },
      { calls: [{ name: "update_plan", args: { note: "Home", edits: [{ op: "image", file: "shop-mockup.png", alt: "Shop [mockup]", heading: "Stormbound" }] } }] },
      { calls: [{ name: "finish_plan", args: { summary: "A survival game on one island. The shop is built; storms come next." } }] },
      { text: "Ready." },
    );
    from = events.length;
    const revision = requests.length;
    await say(threadId, "Add the mockup to the plan.", { access: "plan" });
    const request = requests[revision]!;
    assert.match(sentTo(request, "user").join("\n"), /PLAN MODE:[\s\S]*revision.*finish_plan in the same turn.*first turn/,
      "Plan mode offers implementation as soon as a plan or revision is ready.");
    assert.match(sentTo(request, "system").join("\n"), /finish_plan.*do not ask for confirmation first/);
    assert.match(request.tools.find((tool) => tool.function.name === "finish_plan")!.function.description, /without asking for confirmation first/);
    const pictureAnswers = sentTo(requests.at(-1), "tool");
    assert(pictureAnswers.some((text) => /bare name of a picture/.test(text)), "A path out of the uploads folder is refused.");
    assert(pictureAnswers.some((text) => /not a PNG, JPEG or WebP picture/.test(text)));
    const withPicture = await homeText();
    const placed = /^# Stormbound\n\n- \[x\] Shop\n- \[ \] Storms\n\n!\[Shop mockup\]\((assets\/[a-f0-9]{24}\.png)\)\n$/.exec(withPicture);
    assert(placed, withPicture);
    assert.equal(((await plan("asset", { path: placed[1] })).data as { data: string }).data, png.toString("base64"), "The picture is in the plan.");
    assert(existsSync(join(dataDir, "uploads", "shop-mockup.png")), "It is copied: the uploads folder keeps its own.");
    assert(pictureAnswers.some((text) => /Yes, implement the plan/.test(text) && /1 of 2 items still to build/.test(text)), pictureAnswers.join("\n"));
    const finished = events.slice(from).flatMap((event) => event.type === "agent" && event.event.type === "tool_end" && event.event.name === "finish_plan" ? [event.event.result] : [])[0];
    const card = finished?.ok ? finished.data as { summary: string; total: number; done: number; notes: Array<{ path: string; total: number; done: number }> } : undefined;
    assert.deepEqual([card?.summary, card?.total, card?.done], ["A survival game on one island. The shop is built; storms come next.", 2, 1]);
    assert(card?.notes.some((note) => note.path === "Home" && note.total === 2 && note.done === 1), "The card is given each note's progress.");
    console.log("  ok - Wright puts a saved picture into a note, and the finished plan is handed to the user to build");

    const screenshot = await command({ type: "stage_attachment", name: "coins.png", mediaType: "image/png", data: PNG, width: 4, height: 4 });
    const mediaId = (screenshot.data as MessageAttachment).id;
    const imageAction = { op: "copy_chat", threadId, mediaId, note: "Only the outline" };
    assert(!(await plan("source_op", imageAction)).ok, "Staged files are not sent attachments.");
    replies.push({ text: "What would you borrow?" });
    await say(threadId, "Here is the coin", { access: "plan", attachments: [screenshot.data] });
    assert(!requests.at(-1)?.tools.some((tool) => tool.function.name === "plan_step"), "Plan uses normal chat replies.");
    const other = ((await command({ type: "new_thread", projectId: PLACE })).data as { thread: { id: string } }).thread.id;
    assert(!(await plan("source_op", { ...imageAction, threadId: other })).ok);
    const copied = await plan("source_op", imageAction);
    assert(copied.ok, copied.error);
    const copiedId = (copied.data as { source: { id: string } }).source.id;
    const ref = `source:${copiedId}`;
    assert.equal(parseHostCommand(JSON.stringify({ id: "old", type: "run", threadId, access: "plan", mode: "queue", planAfter: "old", text: "Continue" })), null);
    replies.push({ calls: [{ name: "read_plan", args: { source: copiedId } }] }, { text: "Outlines only." });
    await say(threadId, `Use ${ref} for the shop icons.`, { access: "plan" });
    assert(sentTo(requests.at(-1), "tool").some((text) => text.includes("Only the outline") && text.includes("cannot view images")));
    assert((await plan("note_op", { op: "create", note: "Style/Icons", text: `![outline](${ref})\n\nSee [[Home]]` })).ok);
    const later = requests.length;
    replies.push({ calls: [{ name: "read_plan", args: { note: "Style/Icons", images: true } }] }, { text: "I can use the caption." });
    await say(other, "Read the icon style.");
    assert(sentTo(requests[later], "user").some((text) => text.includes("Only the outline") && !text.includes(PNG)));
    assert(sentTo(requests.at(-1), "tool").some((text) => text.includes("![outline]") && text.includes("cannot view images")));
    assert.equal(parseHostCommand(JSON.stringify({ type: "plan", id: "snapshot", projectId: PLACE, action: "export", dir: "custom" })), null);
    const exported = await plan("export");
    assert(exported.ok, exported.error);
    const { dir, pictures } = exported.data as { dir: string; pictures: number };
    assert.equal(pictures, 2);
    assert.match(readFileSync(join(dir, "Style", "Icons.md"), "utf8"), /!\[outline\]\(\.\.\/assets\/[a-f0-9]+\.png\)\n\nSee \[\[Home\]\]/);
    assert(!existsSync(join(dir, ".wright")) && !existsSync(join(dir, "sources")));
    assert((await plan("source_op", { op: "remove", sourceId: copiedId })).ok);
    assert(((await command({ type: "get_media", threadId, mediaId })).data as { data: string }).data === PNG, "The chat still owns its picture.");
    console.log("  ok - conversational planning, explicit sharing, isolated copies and cross-chat reads");

    const deep = requests.length;
    const folder = "Systems/Storms/Lightning/Warning";
    const warning = `${folder}/Phone cues`;
    replies.push(
      { calls: [{ name: "update_plan", args: { note: warning, edits: [{ op: "write", text: "See [[Home]]. Keep the cue visible when muted." }] } }] },
      { calls: [{ name: "read_plan", args: { folder } }, { name: "read_plan", args: { note: warning, links: true } }] },
      { text: "Should it also flash when off camera?" },
    );
    await say(other, "Lightning warnings", { command: "plan-deep", access: "auto" });
    const instructions = sentTo(requests[deep], "user").join("\n");
    assert(instructions.includes("PLAN MODE:") && instructions.includes("Lightning warnings") && !instructions.includes("plan_step"));
    assert(!requests[deep]!.tools.some((tool) => ["write_script", "create_instance", "plan_step"].includes(tool.function.name)));
    const deepResults = sentTo(requests.at(-1), "tool");
    assert(deepResults.some((text) => text.includes("Folder") && text.includes(warning)));
    assert(deepResults.some((text) => text.includes("Links to: Home")));
    assert((await plan("note_op", { op: "move_folder", note: folder, to: "Systems/Storms/Feedback" })).ok);
    assert((await plan("note", { note: "Systems/Storms/Feedback/Phone cues" })).ok);
    console.log("  ok - a deep design pass forces Plan access, follows a branch and supports moving it");

    assert.equal(parseHostCommand(JSON.stringify({ type: "plan", id: "bad-clear", projectId: PLACE, action: "clear", extra: true })), null);
    assert.notEqual(parseHostCommand(JSON.stringify({ type: "plan", id: "ok-clear", projectId: PLACE, action: "clear" })), null);
    from = events.length;
    const cleared = await plan("clear");
    assert(cleared.ok, cleared.error);
    const clearedData = cleared.data as { notes: number; sources: number };
    assert(clearedData.notes >= 2 && clearedData.sources >= 2);
    const clearedEvents = planEvents(from);
    assert(clearedEvents.some((event) => event.removed === "Home"));
    assert.deepEqual(clearedEvents.at(-1)?.index, { key: KEY, notes: [], sources: [], claims: [], ticks: [] });
    assert(!(await plan("note", { note: "Home" })).ok);
    assert((await plan("note_op", { op: "create", note: "Home", text: "" })).ok);
    const reopened = await plan("note", { note: "Home" });
    assert(reopened.ok);
    const reopenedState = (reopened.data as { state: PlanNoteState }).state;
    const rewritten = [{ clientID: "window-a", changes: ChangeSet.of({ from: 0, insert: withPicture }, 0).toJSON() }];
    assert((await plan("push", { note: "Home", epoch: reopenedState.epoch, version: 0, updates: rewritten })).ok);
    console.log("  ok - clearing a plan removes every note and source and lets the user start again");

    send({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown");
    assert.equal(await exit, 0);
    assert.equal(readFileSync(noteFile("Home"), "utf8"), withPicture, "Closing Wright writes what was not saved yet.");
    console.log("\nThe game plan over the host protocol passed.");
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
