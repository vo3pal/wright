import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { studioPathName } from "./toolErrorPresentation";
import { ToolErrorNotice } from "../components/ToolErrorNotice";
import { MultiGroup } from "../cards/MultiGroup";
import { ChangeCardView } from "../cards/ChangeCard";
import { InspectGroup } from "../cards/InspectGroup";
import { PlaytestCardView } from "../cards/PlaytestCard";
import type { ChangeCard, PlaytestCard } from "@/state/turnReducer";
import type { ToolCallState, Turn } from "@/state/turnReducer";
import { generatorSetupProblem, showsGeneratorSetupNotice } from "./generatorSetup";
import { GeneratorSetupNotice } from "../cards/GeneratorSetupNotice";

const stopped: PlaytestCard = {
  activityId: "test", toolCallId: "start", mode: "play", status: "stopped", captureStatus: "quiet",
  logs: [], errorCount: 0, warningCount: 0, polls: 0, truncated: false,
};
assert.match(renderToStaticMarkup(<PlaytestCardView card={stopped} />), /Playtest, Passed/);
for (const stopOrigin of ["external", "user"] as const) {
  assert.match(renderToStaticMarkup(<PlaytestCardView card={{ ...stopped, stopOrigin }} />), /Playtest, Stopped/);
}
assert.match(renderToStaticMarkup(<PlaytestCardView card={{ ...stopped, truncated: true }} />), /Playtest, Stopped/);

const raw = "Instance not found: /Workspace/2:MultiTest\nOperation ID: run:call\nCommand ID: command-id\nUndo: single/cancelled\n1 call(s) completed; earlier changes remain applied.\nPartial results: {\"calls\":[{}]}";
assert.equal(studioPathName("/Workspace/2:A%2FB%2E%25"), "A/B.%");
const notice = renderToStaticMarkup(<ToolErrorNotice error={raw} />);
assert.ok(!notice.includes("Couldn&#x27;t find"), "no extra couldn't-find heading");
assert.ok(notice.includes("Command ID: command-id"), "diagnostic IDs remain available on demand");
assert.ok(!notice.includes("<pre") && !notice.includes("<summary"), "the tool's own disclosure holds plain diagnostic text");
assert.ok(!notice.includes("text-fail"), "a short failure notice does not become a red block");

const parent: ToolCallState = {
  activityId: "group", attemptId: "attempt", ordinal: 1, toolCallId: "group", queueId: "queue",
  name: "multi", category: "multi", status: "failed", phase: "failed", params: {label: "Build platforms"},
  folded: false, result: {ok: false, error: raw, data: {failureSummary: raw}},
};
const completed: ToolCallState = {...parent, activityId: "folder", toolCallId: "folder", parentToolCallId: "group", category: "change", name: "create_instance", phase: "succeeded", status: "done", params: {className: "Folder", properties: {Name: "Platforms"}}, result: {ok: true, display: "Created"}};
const failed: ToolCallState = {...completed, activityId: "part", toolCallId: "part", status: "failed", phase: "failed", params: {className: "Part", properties: {Name: "Platform2"}}, result: {ok: false, error: raw}};
const group = renderToStaticMarkup(<MultiGroup call={parent} children={[completed, failed]} referenceClasses={new Map()} renderDetails={() => <div>Detailed change card</div>} />);
assert.ok(!group.includes("action completed"), "the header count does not need a second status sentence");
assert.ok(!group.includes("Stopped"), "no extra stop badge");
assert.ok(group.includes('aria-expanded="false"'), "failed groups do not expand automatically");
assert.ok(!group.includes("Detailed change card"), "failed child cards do not spill into the transcript");
assert.ok(!group.includes("Command ID") && !group.includes("Couldn&#x27;t find"), "collapsed group contains no separate error row or diagnostics");
assert.ok(group.includes('text-fail">Build platforms'), "only the failed group title turns red");
// Running groups stay open; exercise child headings without a browser runtime.
const expanded = renderToStaticMarkup(<MultiGroup call={{...parent, phase: "running"}} children={[completed, failed]} referenceClasses={new Map()} renderDetails={() => <div>Detailed change card</div>} />);
assert.match(expanded, /text-fail[^>]*>Couldn&#x27;t create Platform2/u);
assert.ok(!/text-fail[^>]*>Created/u.test(expanded), "successful child rows keep normal text color");
assert.ok(!expanded.includes("Command ID"), "child diagnostics stay behind their own disclosure");
const reusedGroup = renderToStaticMarkup(<MultiGroup call={{...parent, phase: "running"}} children={[{...completed, result: {ok: true, display: "Skipped existing", data: {skipped: true}}}]} referenceClasses={new Map()} renderDetails={() => null} />);
assert.ok(reusedGroup.includes("Reused") && !reusedGroup.includes("Created"), "reused instances are not described as newly created");
const holdOpen = renderToStaticMarkup(<MultiGroup call={{...parent, status: "done", phase: "succeeded"}} children={[completed]} referenceClasses={new Map()} renderDetails={() => null} autoOpen />);
assert.ok(holdOpen.includes('aria-expanded="true"') && holdOpen.includes("Created"), "finished multi stays open until its transcript boundary changes");
const firstBatch = {...parent, activityId: "old", toolCallId: "old", phase: "succeeded" as const, status: "done" as const, params: {label: "First batch"}};
const nextBatch = {...firstBatch, activityId: "next", toolCallId: "next", phase: "queued" as const, status: "ready" as const, params: {label: "Next batch"}};
function groupedBatches(next: ToolCallState) {
  return renderToStaticMarkup(<InspectGroup items={[{id: "old", kind: "tool", toolCallId: "old"}, {id: "thought", kind: "reasoning", attemptId: "attempt", text: "Next step", streaming: true, startedAt: 1, effort: "medium"}, {id: "next", kind: "tool", toolCallId: "next"}]} calls={[firstBatch, next]} detailCalls={[]} referenceClasses={new Map()} autoOpen renderReasoning={() => <span>Thought for 1s</span>} renderTool={(call, autoOpen) => <MultiGroup call={call} autoOpen={autoOpen} children={[{...completed, params: {properties: {Name: call.toolCallId === "old" ? "OldFolder" : "NextFolder"}}}]} referenceClasses={new Map()} renderDetails={() => null} />} />);
}
const waitingBatch = groupedBatches(nextBatch);
assert.ok(waitingBatch.includes("OldFolder") && !waitingBatch.includes("NextFolder"), "a merely queued next tool does not immediately hide the completed results");
assert.ok(waitingBatch.includes("Thought for 1s"), "thinking stays within the same disclosure");
const startedBatch = groupedBatches({...nextBatch, status: "running", phase: "running"});
assert.ok(startedBatch.includes("NextFolder") && !startedBatch.includes("OldFolder"), "starting the next tool folds the previous batch");
const failedDelete: ChangeCard = {
  key: "delete", activityId: "delete", artifactId: "/Workspace/2:MultiTest", path: "/Workspace/2:MultiTest",
  className: "Folder", isScript: false, isNew: false, skipped: false, deleted: false, status: "failed",
  properties: [], attributes: [], patches: [], patchNotes: [], warnings: [], toolCallIds: ["delete"],
  error: raw, indeterminate: false, contentMode: "confirmed-diff",
};
const card = renderToStaticMarkup(<ChangeCardView card={failedDelete} />);
assert.ok(card.includes('chat-artifact is-failed'));
assert.match(card, />MultiTest<\/button>/u);
assert.ok(!card.includes("line-through"), "a failed deletion is not shown as a deleted object");

// A generator that could not reach Studio says so in the open, once, with a way to Settings.
const meshOff: ToolCallState = {...parent, activityId: "mesh", toolCallId: "mesh", ordinal: 3, name: "generate_mesh", category: "inspect", params: {},
  result: {ok: false, code: "studio_mcp_off", error: "Studio's MCP server sees no open Studio, so nothing was generated. In Studio, open Assistant… Tell the user; do not retry until they have."}};
const off = generatorSetupProblem(meshOff)!;
assert.equal(off.title, "Studio's MCP server is not connected");
assert.ok(off.detail.includes("Manage MCP Servers") && !off.detail.includes("Tell the user"), "the notice gives the clicks, not the note written for the model");
const otherPlace = generatorSetupProblem({...meshOff, result: {ok: false, code: "studio_mcp_other_place", error: "Studio's MCP server can reach Obby (9000), but not \"Baseplate.rbxl\", the place Wright is working in. In Studio, open Assistant…"}})!;
assert.equal(otherPlace.detail, "Nothing was generated. Studio's MCP server can reach Obby (9000), but not \"Baseplate.rbxl\", the place Wright is working in.");
assert.equal(generatorSetupProblem({...meshOff, result: {ok: false, code: "studio_generation", error: "Roblox did not make the mesh: moderation."}}), null, "Roblox refusing a prompt is not a connection problem");
assert.equal(generatorSetupProblem({...meshOff, result: {ok: true, display: "Generated a mesh."}}), null);
assert.equal(generatorSetupProblem({...meshOff, name: "upload_asset"}), null, "only the generators carry the notice");
const offNotice = renderToStaticMarkup(<GeneratorSetupNotice call={meshOff} />);
assert.ok(offNotice.includes('role="alert"') && offNotice.includes("is not connected") && offNotice.includes("Check in Settings"));
assert.equal(renderToStaticMarkup(<GeneratorSetupNotice call={{...meshOff, result: {ok: true, display: "Generated a mesh."}}} />), "");
const retried = {...meshOff, activityId: "mesh-2", toolCallId: "mesh-2", ordinal: 5};
const noticeTurn = {toolCalls: {mesh: meshOff, "mesh-2": retried}} as unknown as Turn;
assert.ok(!showsGeneratorSetupNotice(noticeTurn, meshOff) && showsGeneratorSetupNotice(noticeTurn, retried), "a turn that failed this way twice shows one notice, under the newest call");
console.log("Quiet errors: matching typography, red failure headings, canonical names, collapsed diagnostics and no repeated error row passed.");
