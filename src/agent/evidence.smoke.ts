// The evidence ledger, the finish gate in Wright's own loop, and the run report.
import assert from "node:assert/strict";
import { Agent, type AgentEvent } from "./agent.js";
import { EvidenceLedger, verificationReminder, workKinds, type WorkKind } from "./evidence.js";
import type { Message, Tool, ToolResult } from "./types.js";
import type { ProviderAdapter, ProviderStreamEvent } from "../providers/index.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };
const ok = (data: Record<string, unknown> = {}): ToolResult => ({ ok: true, display: "done", data });
const fail = (error: string): ToolResult => ({ ok: false, error });

// ── What counts as which kind of work ──
check("script tools are script work", workKinds("patch_script", { path: "ServerScriptService.Main" }).join() === "scripts");
check("a script created as an instance is script work", workKinds("create_instance", { className: "LocalScript", parentPath: "StarterPlayer" }).join() === "scripts");
check("a UI tree is UI work", workKinds("create_ui_tree", {}).join() === "ui");
check("a frame is UI work wherever it goes", workKinds("create_instance", { className: "Frame", parentPath: "Workspace.Board.SurfaceGui" }).join() === "ui");
check("a property under StarterGui is UI work", workKinds("set_property", { path: "StarterGui.Shop.Panel", property: "Size" }).join() === "ui");
check("a part is building", workKinds("create_instance", { className: "Part", parentPath: "Workspace" }).join() === "build");
check("an inserted asset is building", workKinds("insert_asset", { assetId: 1 }).join() === "build");
check("a generated mesh is building; a material or an animation changes nothing a screenshot could show", workKinds("generate_mesh", { prompt: "a chest" }).join() === "build" && workKinds("generate_material", {}).length === 0 && workKinds("generate_animation", {}).length === 0);
check("reads are not work", workKinds("get_tree", {}).length === 0 && workKinds("screenshot", {}).length === 0);
check("a batch that writes Source is also script work", workKinds("batch_ops", { ops: [{ op: "set", path: "ServerScriptService.A", property: "Source" }] }).includes("scripts"));

// ── Verdicts ──
{
  const ledger = new EvidenceLedger();
  ledger.record("get_tree", {}, ok());
  check("a run that only read has nothing to report", ledger.report() === null);

  ledger.record("write_script", { path: "ServerScriptService.Main" }, ok());
  let report = ledger.report()!;
  check("a script change with nothing run after it is unchecked", report.verdict === "not_verified" && report.kinds[0]!.status === "unchecked" && report.kinds[0]!.kind === "scripts");
  ledger.record("scan_scripts", {}, ok());
  check("a static scan does not prove a script", ledger.report()!.kinds[0]!.status === "unchecked");

  ledger.record("start_playtest", {}, ok());
  ledger.record("get_playtest_output", {}, ok({ logs: [{ messageType: "MessageError", message: "attempt to index nil with 'Speed'" }], errors: [{ message: "attempt to index nil with 'Speed'" }] }));
  report = ledger.report()!;
  check("a playtest with errors after the change fails the scripts", report.verdict === "failed" && report.kinds[0]!.status === "failed" && report.kinds[0]!.reason.includes("index nil"));

  ledger.record("stop_playtest", {}, ok({ errorCount: 0 }));
  report = ledger.report()!;
  check("a clean playtest after the change proves the scripts", report.verdict === "verified" && report.kinds[0]!.status === "proven");

  ledger.record("patch_script", { path: "ServerScriptService.Main" }, ok());
  check("a later change needs its own check", ledger.report()!.kinds[0]!.status === "unchecked");
  ledger.record("run_luau", { target: "server", code: "return 1" }, ok());
  check("running code on the playtest server proves the scripts", ledger.report()!.kinds[0]!.status === "proven");
  ledger.record("run_luau", { code: "return 1" }, ok());
  check("an edit-mode snippet is neither work nor proof", ledger.report()!.kinds[0]!.status === "proven");
}
{
  const ledger = new EvidenceLedger();
  ledger.record("create_ui_tree", { tree: {} }, ok());
  ledger.record("create_instance", { className: "Part", parentPath: "Workspace" }, ok());
  let report = ledger.report()!;
  check("UI and building are judged separately", report.kinds.map((kind) => kind.kind).join() === "ui,build" && report.kinds.every((kind) => kind.status === "unchecked"));
  ledger.record("screenshot", {}, ok({ mode: "edit" }), "shot-1");
  report = ledger.report()!;
  check("one screenshot after both proves both", report.verdict === "verified" && report.screenshotToolCallId === "shot-1");
  ledger.record("set_property", { path: "StarterGui.Shop.Title", property: "Text", value: "Shop" }, ok());
  ledger.record("ui_click", { text: "Buy" }, ok());
  report = ledger.report()!;
  check("clicking the UI in a playtest proves a UI change", report.kinds.find((kind) => kind.kind === "ui")!.status === "proven" && report.screenshotToolCallId === undefined);
}
{
  const ledger = new EvidenceLedger();
  ledger.record("write_script", { path: "ServerScriptService.Main" }, ok());
  ledger.record("write_script", { path: "ServerScriptService.Other" }, fail("Instance not found"));
  check("a failed change is not work", ledger.report()!.kinds[0]!.changes === 1);
  ledger.record("start_playtest", {}, fail("Studio is not connected."));
  const report = ledger.report()!;
  check("a playtest that cannot start marks the scripts blocked, with the reason", report.kinds[0]!.blocked === "Studio is not connected." && report.kinds[0]!.reason.includes("could not be started"));
  check("a blocked check is not asked for", verificationReminder(report, new Set()) === null);
  ledger.record("start_playtest", {}, { ok: false, code: "permission_denied", error: "denied" });
  check("a denied playtest is the user's choice, not a blocked check", ledger.report()!.kinds[0]!.blocked === "Studio is not connected.");
}
{
  const ledger = new EvidenceLedger();
  ledger.record("create_script", { name: "Main" }, ok());
  ledger.record("create_instance", { className: "Part", parentPath: "Workspace" }, ok());
  const reminder = verificationReminder(ledger.report(), new Set())!;
  check("the reminder names every unproven kind and how to check it", reminder.kinds.join() === "scripts,build" && reminder.text.includes("start_playtest") && reminder.text.includes("screenshot"));
  check("a kind already asked about is not asked again", verificationReminder(ledger.report(), new Set<WorkKind>(["scripts", "build"])) === null);
  ledger.reset();
  check("reset forgets the run", ledger.report() === null);
}

// ── The finish gate in a real loop ──
type Turn = ProviderStreamEvent[];
const say = (text: string): Turn => [{ type: "text_delta", text }, { type: "finish", reason: "stop" }];
const callTool = (id: string, name: string, args: Record<string, unknown>): Turn => [
  { type: "tool_call_delta", index: 0, id, name, arguments: JSON.stringify(args) }, { type: "finish", reason: "tool_calls" }];
function scripted(turns: Turn[], requests: Message[][]): ProviderAdapter {
  return {
    id: "openrouter", displayName: "Fake", listModels: async () => [],
    stream: async function* (request) {
      requests.push(structuredClone(request.messages) as Message[]);
      const next = turns.shift();
      if (!next) throw new Error("No fake turn left.");
      yield* next;
    },
  };
}
const tool = (name: string, result: (params: Record<string, unknown>) => ToolResult, readOnly = false): Tool =>
  ({ name, description: name, readOnly, risk: readOnly ? "read" : "edit", execute: async (params) => result(params),
    parameters: [{ name: "path", type: "string", required: false, description: "path" }, { name: "source", type: "string", required: false, description: "source" }] }) as Tool;
const tools = [
  tool("write_script", () => ok()),
  tool("start_playtest", () => ok()),
  tool("stop_playtest", () => ok({ errorCount: 0 })),
  tool("screenshot", () => ok({ mode: "edit" }), true),
];
async function runWith(turns: Turn[], options: Parameters<Agent["run"]>[1] = {}) {
  const events: AgentEvent[] = [];
  const requests: Message[][] = [];
  const agent = new Agent({ adapter: scripted(turns, requests), model: "fake", tools, verbose: false, onEvent: (event) => events.push(event) });
  const result = await agent.run("Make the door open", { accessMode: "auto", ...options });
  return { result, events, requests, left: turns.length };
}
const report = (events: AgentEvent[]) => events.find((event) => event.type === "run_report");

{
  const { result, events, requests } = await runWith([
    callTool("w1", "write_script", { path: "ServerScriptService.Door", source: "print(1)" }),
    say("Done."),
    callTool("p1", "start_playtest", {}), callTool("p2", "stop_playtest", {}),
    say("Done, and the playtest was clean."),
  ]);
  const reminder = requests[2]!.at(-1)!;
  check("an unproven finish is sent back once, at the end of the conversation", reminder.role === "user" && String(reminder.content).includes("Nothing ran the scripts"));
  check("the reminder only appends: the earlier messages are unchanged", JSON.stringify(requests[2]!.slice(0, requests[1]!.length)) === JSON.stringify(requests[1]));
  const sent = report(events);
  check("after the check the run finishes verified", result.completed && result.finalText.includes("clean") && sent?.type === "run_report" && sent.report.verdict === "verified");
  check("the report comes before the final answer", events.findIndex((event) => event.type === "run_report") < events.findIndex((event) => event.type === "final"));
}
{
  const { result, events, left } = await runWith([
    callTool("w1", "write_script", { path: "ServerScriptService.Door", source: "print(1)" }),
    say("Done."),
    say("I could not test it because the door needs a second player."),
  ]);
  const sent = report(events);
  check("a model that still declines is accepted after one reminder", result.completed && left === 0 && result.finalText.includes("second player"));
  check("and the run is reported as not verified", sent?.type === "run_report" && sent.report.verdict === "not_verified");
}
for (const [label, options] of [["Suggest", { verification: "suggest" as const }], ["Ask first", { accessMode: "ask_first" as const, requestApproval: async () => "approve" as const }]] as const) {
  const { result, events, left } = await runWith([
    callTool("w1", "write_script", { path: "ServerScriptService.Door", source: "print(1)" }),
    say("Done."),
  ], options);
  const sent = report(events);
  check(`${label} finishes without a reminder but still reports`, result.completed && left === 0 && sent?.type === "run_report" && sent.report.verdict === "not_verified");
}
{
  const { events } = await runWith([callTool("w1", "write_script", { path: "ServerScriptService.S", source: "x" }), say("Done.")], { verification: "off" });
  check("Off sends no report", !report(events));
  const { events: ungated, left } = await runWith([callTool("w1", "write_script", { path: "ServerScriptService.S", source: "x" }), say("Done.")], { accessMode: undefined });
  check("without an access mode nothing is gated or reported, as for approvals", left === 0 && !report(ungated));
}
{
  const { events, left } = await runWith([callTool("s1", "screenshot", {}), say("It looks like a baseplate.")]);
  check("a run that changed nothing is not gated and has no report", left === 0 && !report(events));
}

console.log(`evidence.smoke: ${passed} passed`);
