/** Several chats sharing one Studio: the edit lane, playtest ownership and overlap notices. */
import { randomUUID } from "node:crypto";
import { MockStudio } from "./mockStudio.js";
import { StudioBridge, StudioBridgeError, type StudioCommandEvent } from "./studioBridge.js";
import { EditLane, TouchLedger, overlapNote, ownerOf, touchesOf } from "./studioGate.js";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) {
    passed++;
    console.log(`  ok   - ${name}`);
  } else {
    failed++;
    console.log(`  FAIL - ${name}`);
  }
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function pure(): Promise<void> {
  // Operation ownership
  const session = randomUUID();
  const run = randomUUID();
  check("a tool operation names its run", ownerOf(`${session}:${run}:call_1`) === run);
  check("a phased tool operation names its run", ownerOf(`${session}:${run}:call_1:write`) === run);
  check("a UI operation has no run", ownerOf("ui:revert:" + randomUUID()) === null);
  check("a cleanup operation has no run", ownerOf(`${run}:cancel-stop-playtest`) === null);
  check("a missing operation has no run", ownerOf(undefined) === null);

  // The lane
  const lane = new EditLane();
  const order: string[] = [];
  let waitedOn: string | null = null;
  const releaseA = await lane.acquire("a");
  check("a free lane is taken at once", lane.heldBy === "a");
  const b = lane.acquire("b", undefined, (heldBy) => { waitedOn = heldBy; }).then((release) => { order.push("b"); return release; });
  const c = lane.acquire("c").then((release) => { order.push("c"); return release; });
  await sleep(5);
  check("a busy lane makes the next edit wait", order.length === 0 && lane.waiting === 2);
  check("a waiter learns who holds the lane", waitedOn === "a");
  releaseA();
  const releaseB = await b;
  check("waiters are served in arrival order", order.join() === "b" && lane.heldBy === "b");
  releaseA();
  check("releasing twice does not hand the lane on early", lane.heldBy === "b" && order.join() === "b");
  releaseB();
  (await c)();
  check("the lane is free once everyone is done", lane.heldBy === null && lane.waiting === 0);

  const releaseD = await lane.acquire("d");
  const abort = new AbortController();
  let cancelled = false;
  const e = lane.acquire("e", abort.signal).catch((error: Error) => { cancelled = error.name === "AbortError"; });
  const f = lane.acquire("f");
  abort.abort("stopped");
  await e;
  check("a cancelled waiter leaves the lane", cancelled && lane.waiting === 1);
  releaseD();
  (await f)();
  check("a cancelled waiter does not block the ones behind it", lane.heldBy === null);
  const already = new AbortController();
  already.abort();
  check("an already cancelled edit never takes the lane", await lane.acquire("g", already.signal).then(() => false, () => true));

  // What a command touched
  const paths = (touches: Array<{ path: string }>) => touches.map((touch) => touch.path).sort().join();
  check("an edit touches its path", paths(touchesOf("set_property", { path: "Workspace.Part", property: "Size" }, {})) === "Workspace.Part");
  check("a creation touches what it made, not its parent",
    paths(touchesOf("create_instance", { className: "Part", parentPath: "Workspace" }, { path: "Workspace.Part" })) === "Workspace.Part");
  check("a move does not count its destination as changed",
    paths(touchesOf("reparent_instance", { path: "Workspace.A", newParentPath: "ServerStorage" }, {})) === "Workspace.A");
  check("a delete is structural", touchesOf("delete_instance", { path: "Workspace.A" }, {})[0]?.structural === true);
  check("a property edit is not structural", touchesOf("set_property", { path: "Workspace.A" }, {})[0]?.structural === false);
  const batch = touchesOf("batch_ops", { ops: [
    { id: "1", tool: "set_property", params: { path: "Workspace.A", property: "Name" } },
    { id: "2", tool: "delete_instance", params: { path: "Workspace.B" } },
  ] }, { creations: [{ path: "Workspace.C", className: "Part" }] });
  check("a batch touches every path in it and what it created", paths(batch) === "Workspace.A,Workspace.B,Workspace.C");
  check("a batch with a delete is structural", batch.every((touch) => touch.structural));
  check("a snippet with no paths touches nothing known", touchesOf("run_luau", { code: "print(1)" }, { output: [] }).length === 0);

  // Overlap
  let clock = 0;
  const ledger = new TouchLedger(() => clock);
  ledger.begin("r1");
  ledger.begin("r2");
  check("a first change overlaps nothing", ledger.record("r1", [{ path: "Workspace.Door", structural: false }]).length === 0);
  check("a run does not overlap itself", ledger.record("r1", [{ path: "Workspace.Door", structural: false }]).length === 0);
  const same = ledger.record("r2", [{ path: "Workspace.Door", structural: false }]);
  check("two runs changing the same instance overlap", same.length === 1 && same[0]!.otherOwner === "r1");
  check("unrelated paths do not overlap", ledger.record("r2", [{ path: "Workspace.Window", structural: false }]).length === 0);
  check("a sibling with a longer name is not a child", ledger.record("r2", [{ path: "Workspace.DoorFrame", structural: true }]).length === 0);
  check("editing inside an instance another run only edited is not an overlap",
    ledger.record("r2", [{ path: "Workspace.Door.Handle", structural: false }]).length === 0);
  const around = ledger.record("r1", [{ path: "Workspace", structural: true }]);
  check("deleting or moving a container overlaps what another run changed inside it", around.length === 1 && around[0]!.otherOwner === "r2");
  const inside = ledger.record("r2", [{ path: "Workspace.New.Part", structural: false }]);
  check("editing inside a container another run moved overlaps", inside.length === 1 && inside[0]!.otherPath === "Workspace");
  check("the note names the path and asks for a re-read", /Workspace\.Door/.test(overlapNote(same)) && /Read the current state again/.test(overlapNote(same)));

  // Runs that never overlapped in time are not compared
  clock = 10;
  ledger.end("r1");
  ledger.end("r2");
  check("finished runs are forgotten when nothing overlaps them", ledger.size === 0);
  ledger.begin("early");
  ledger.record("early", [{ path: "Workspace.X", structural: false }]);
  clock = 20;
  ledger.end("early");
  clock = 30;
  ledger.begin("late");
  check("a run that started after another finished does not overlap it", ledger.record("late", [{ path: "Workspace.X", structural: false }]).length === 0);
  ledger.end("late");

  clock = 40;
  ledger.begin("long");
  ledger.begin("short");
  ledger.record("short", [{ path: "Workspace.Y", structural: false }]);
  clock = 50;
  ledger.end("short");
  check("a finished run is kept while a run that overlapped it is live", ledger.size === 2);
  check("a live run overlaps a run that finished during it", ledger.record("long", [{ path: "Workspace.Y", structural: false }]).length === 1);
  clock = 60;
  ledger.end("long");
  check("everything is forgotten once the overlapping run ends", ledger.size === 0);
}

async function wired(): Promise<void> {
  const events: StudioCommandEvent[] = [];
  const bridge = new StudioBridge({ port: 3997, commandTimeoutMs: 5000, playtestWaitMs: 500, onCommandEvent: (event) => events.push(event) });
  await bridge.start();
  const mock = new MockStudio({ placeName: "SharedPlace", commandDelayMs: 60 });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(3000);

  const session = randomUUID();
  const runA = randomUUID();
  const runB = randomUUID();
  let call = 0;
  const op = (run: string) => ({ operationId: `${session}:${run}:call_${(call += 1)}` });

  for (const name of ["One", "Two", "Three", "Shared"]) {
    await bridge.dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: name } });
  }

  // Edits from two runs never overlap in Studio; reads do not wait.
  events.length = 0;
  const started = Date.now();
  const edits = [
    bridge.dispatch("set_property", { path: "Workspace.One", property: "Anchored", value: true }, op(runA)),
    bridge.dispatch("set_property", { path: "Workspace.Two", property: "Anchored", value: true }, op(runB)),
    bridge.dispatch("set_property", { path: "Workspace.Three", property: "Anchored", value: true }, op(runA)),
  ];
  const read = bridge.dispatch("get_properties", { path: "Workspace.One" }, op(runB)).then((result) => ({ result, at: Date.now() - started }));
  const results = await Promise.all(edits);
  const editsTook = Date.now() - started;
  const readDone = await read;
  check("every queued edit succeeds", results.every((result) => result.success));
  check("a read succeeds while edits are queued", readDone.result.success);
  check("a read does not wait behind the edit lane", readDone.at < editsTook - 60);
  let open = 0;
  let overlapped = false;
  const sentOrder: string[] = [];
  for (const event of events) {
    if (event.type === "sent" && event.command === "set_property") {
      open += 1;
      if (open > 1) overlapped = true;
      sentOrder.push(ownerOf(event.operationId) ?? "");
    }
    if (event.type === "result" && event.command === "set_property") open -= 1;
  }
  check("only one edit is in Studio at a time", !overlapped && sentOrder.length === 3);
  check("edits reach Studio in the order they were asked", sentOrder.join() === [runA, runB, runA].join());
  check("short waits are not announced", !events.some((event) => event.type === "waiting_for_turn"));

  // A cancelled waiting edit never reaches Studio.
  events.length = 0;
  const holder = bridge.dispatch("set_property", { path: "Workspace.One", property: "Anchored", value: false }, op(runA));
  const abort = new AbortController();
  const waiting = bridge.dispatch("delete_instance", { path: "Workspace.Three" }, { ...op(runB), signal: abort.signal });
  abort.abort("stopped");
  const cancelled = await waiting.then(() => false, (error: Error) => error.name === "AbortError");
  await holder;
  check("stopping a run cancels its waiting edit", cancelled);
  check("the cancelled edit was never sent", !events.some((event) => event.type === "sent" && event.command === "delete_instance"));
  check("the lane still works after a cancelled wait",
    (await bridge.dispatch("set_property", { path: "Workspace.Three", property: "Anchored", value: false }, op(runB))).success);

  // Overlap notices
  events.length = 0;
  const first = { ...op(runA) };
  await bridge.dispatch("set_property", { path: "Workspace.Shared", property: "Transparency", value: 0.5 }, first);
  check("the first change to a place is not an overlap", !events.some((event) => event.type === "edit_overlap"));
  const second = { ...op(runB) };
  await bridge.dispatch("set_property", { path: "Workspace.Shared", property: "Transparency", value: 1 }, second);
  const overlap = events.find((event) => event.type === "edit_overlap");
  check("a second run changing the same instance is reported",
    overlap?.type === "edit_overlap" && overlap.paths.join() === "Workspace.Shared" && overlap.otherRuns.join() === runA);
  const prefix = second.operationId.split(":").slice(0, 3).join(":");
  check("the overlap is held for that tool call's result", bridge.takeOverlaps(prefix).length === 1);
  check("an overlap is handed over once", bridge.takeOverlaps(prefix).length === 0);
  check("the run that changed it first has nothing to add", bridge.takeOverlaps(first.operationId).length === 0);
  events.length = 0;
  await bridge.dispatch("set_property", { path: "Workspace.Shared", property: "Transparency", value: 0 }, { operationId: "ui:manual" });
  check("host and UI operations are not compared", !events.some((event) => event.type === "edit_overlap"));
  bridge.endRun(runA);
  bridge.endRun(runB);
  const runC = randomUUID();
  events.length = 0;
  await bridge.dispatch("set_property", { path: "Workspace.Shared", property: "Transparency", value: 0.2 }, op(runC));
  check("a later run is not compared with runs that already finished", !events.some((event) => event.type === "edit_overlap"));
  bridge.endRun(runC);

  // Playtests belong to the run that started them.
  events.length = 0;
  const playSession = randomUUID();
  const begun = await bridge.dispatch("start_playtest_session", { mode: "run", sessionId: playSession }, op(runA));
  check("a run can start a playtest", begun.success);
  const foreignStop = await bridge.dispatch("stop_playtest_session", { sessionId: playSession }, op(runB))
    .then(() => null, (error: unknown) => error);
  check("another run cannot stop it",
    foreignStop instanceof StudioBridgeError && foreignStop.code === "playtest_owned_elsewhere");
  const waitStarted = Date.now();
  const foreignEdit = await bridge.dispatch("set_property", { path: "Workspace.One", property: "Anchored", value: true }, op(runB))
    .then(() => null, (error: unknown) => error);
  const waited = Date.now() - waitStarted;
  check("another run's edit waits for the playtest, then is refused with the reason",
    foreignEdit instanceof StudioBridgeError && foreignEdit.code === "playtest_active" && waited >= 450 &&
      /another chat is running a playtest/.test(foreignEdit.message) && /do not stop it/.test(foreignEdit.message));
  const announced = events.find((event) => event.type === "waiting_for_turn");
  check("the wait is announced with whose playtest it is",
    announced?.type === "waiting_for_turn" && announced.reason === "playtest" && announced.heldByRun === runA);
  const ownEdit = await bridge.dispatch("set_property", { path: "Workspace.One", property: "Anchored", value: true }, op(runA))
    .then(() => null, (error: unknown) => error);
  check("the run that owns the playtest is told at once to stop it first",
    ownEdit instanceof StudioBridgeError && ownEdit.code === "playtest_active" && /stop_playtest/.test(ownEdit.message));
  check("reads still work during a playtest", (await bridge.dispatch("get_properties", { path: "Workspace.One" }, op(runB))).success);

  // An edit that is waiting goes through as soon as the owner stops the playtest.
  const patient = bridge.dispatch("set_property", { path: "Workspace.Two", property: "Anchored", value: false }, op(runB));
  await sleep(120);
  const ended = await bridge.dispatch("stop_playtest_session", { sessionId: playSession }, op(runA));
  check("the run that started the playtest can stop it", ended.success);
  const resumed = await patient.then((result) => result.success, () => false);
  check("a waiting edit goes through once the playtest ends", resumed);

  // A run that ended (the user pressed Stop) leaves its playtest open; the next run may stop it.
  const leftOpen = randomUUID();
  check("a run starts another playtest", (await bridge.dispatch("start_playtest_session", { mode: "run", sessionId: leftOpen }, op(runA))).success);
  bridge.endRun(runA);
  const next = await bridge.dispatch("stop_playtest_session", { sessionId: leftOpen }, op(runB)).then((result) => result.success, () => false);
  check("once the run that started it has ended, a later run can stop it", next);

  mock.close();
  await bridge.close();
}

async function main(): Promise<void> {
  await pure();
  await wired();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("smoke test crashed:", error);
  process.exit(1);
});
