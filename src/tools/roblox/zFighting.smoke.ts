// Z-fighting check: the geometry on boxes taken from a real build (the
// "Create a detailed house" chat of 2026-11), path parsing, reading the
// snippet's answer, and the tool against a stand-in bridge. Nothing here needs Studio.
import { strict as assert } from "node:assert";
import type { StudioBridge } from "../../bridge/studioBridge.js";
import type { ToolResult } from "../../agent/types.js";
import {
  createZFightingTools, describeScan, findZFighting, parseInstancePath, readScan, zFightingNote, zFightingSnippet,
  type Box, type Vec, type ZFinding,
} from "./zFighting.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };
const near = (a: number, b: number, tolerance = 1e-6) => Math.abs(a - b) <= tolerance;
const nearVec = (a: Vec, b: Vec) => a.every((value, index) => near(value, b[index]!, 1e-6));

const IDENTITY: [Vec, Vec, Vec] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
/** An axis-aligned block from min and max corners, as the agent's own `box` helper writes them. */
function block(node: number, min: Vec, max: Vec, extra: Partial<Box> = {}): Box {
  return {
    node, inRoot: true, axes: IDENTITY,
    center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
    size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    colour: 0x936640 + node, material: 512,
    ...extra,
  };
}
const yaw = (degrees: number): [Vec, Vec, Vec] => {
  const r = degrees * Math.PI / 180;
  return [[Math.cos(r), 0, -Math.sin(r)], [0, 1, 0], [Math.sin(r), 0, Math.cos(r)]];
};
const pair = (findings: ZFinding[], a: number, b: number) => findings.find((finding) => finding.a === a && finding.b === b);

// ── The house's own mistakes ──
{
  // FloorLivingBay's top (y 2.0) lies inside FoundationCapMain, whose top is also 2.0.
  const cap = block(1, [-24.25, 1.75, -68.25], [24.25, 2.0, -31.75]);
  const floor = block(2, [-24, 1.5, -60], [8, 2.0, -32]);
  const found = findZFighting([cap, floor]);
  check("a floor flush with the cap it sits in is found, once", found.length === 1 && found[0]!.faces.length === 1);
  check("it is the top faces, over the floor's whole area", found[0]!.faces[0]!.normal[1] === 1 && near(found[0]!.faces[0]!.plane, 2) && near(found[0]!.area, 32 * 28));
  const fix = found[0]!.fix;
  check("the smaller face (the floor) moves up 0.02", !!fix && "to" in fix && fix.box === 1 && nearVec(fix.from, [-8, 1.75, -46]) && nearVec(fix.to, [-8, 1.77, -46]));

  // The two foundation caps have one thickness and overlap by 0.25 along z.
  const capBay = block(3, [-24.25, 1.75, -32], [-7.75, 2.0, -27.75]);
  const caps = findZFighting([cap, capBay]);
  const caught = pair(caps, 0, 1);
  check("two slabs of one thickness that overlap are found on top, bottom and the shared side", !!caught && caught.faces.length === 3 && near(caught.faces.find((face) => face.normal[1] === 1)!.area, 16.5 * 0.25));
  check("no move separates them, so the fix is to trim", !!caught?.fix && "trim" in caught.fix);

  // With the stone skirt under them, the caps' bottoms are hidden inside it.
  const skirt = block(4, [-24.15, 0, -68.15], [24.15, 1.75, -27.85]);
  const covered = pair(findZFighting([cap, capBay, skirt]), 0, 1)!;
  check("faces hidden inside a third part are not reported", covered.faces.every((face) => face.normal[1] !== -1));
}

// ── What is not z-fighting ──
{
  const tiles = [block(1, [0, 0, 0], [2, 1, 2]), block(2, [2, 0, 0], [4, 1, 2]), block(3, [0, 0, 2], [2, 1, 4])];
  check("tiles that only share edges are fine", findZFighting(tiles).length === 0);
  const walkway = block(1, [-4.5, 0, -16], [4.5, 0.26, -7.7]);
  check("a paver raised 0.05 is fine", findZFighting([walkway, block(2, [-4.2, 0.26, -15], [4.2, 0.31, -13.5])]).length === 0);
  check("a paver laid inside the walkway, 0.02 proud, is fine", findZFighting([walkway, block(2, [-4.2, 0.18, -15], [4.2, 0.28, -13.5])]).length === 0);
  check("a paver 0.005 proud is found: closer than 0.01 still flickers", findZFighting([walkway, block(2, [-4.2, 0.165, -15], [4.2, 0.265, -13.5])]).length === 1);
  check("float noise along a long shared edge is not an overlap", findZFighting([block(1, [0, 0, 0], [100, 1, 2]), block(2, [0, 0, 1.9999], [100, 1, 4])]).length === 0);
}

// ── Ground, outside parts and duplicates ──
{
  const a = block(1, [0, 0, 0], [4, 2, 4]);
  const b = block(2, [2, 0, 1], [6, 1, 3]);
  const open = findZFighting([a, b]);
  check("bottoms that overlap with nothing under them show from below", open.length === 1 && open[0]!.fromBelow);
  const baseplate = block(3, [-50, -1, -50], [50, 0, 50], { inRoot: false });
  check("on a baseplate they are hidden", findZFighting([a, b, baseplate]).length === 0);

  const floor = block(1, [-60, -0.5, -60], [60, 0, 60]);
  const flush = findZFighting([floor, baseplate]);
  check("a floor flush with the baseplate outside the path is found", flush.length === 1 && flush[0]!.faces[0]!.normal[1] === 1);
  const fix = flush[0]!.fix;
  check("only the part under the path moves, though it is the larger", !!fix && "to" in fix && fix.box === 0 && near(fix.to[1], -0.23));
  const outsiders = findZFighting([block(1, [0, 0, 0], [4, 1, 4], { inRoot: false }), block(2, [0, 0, 0], [4, 1, 2], { inRoot: false })]);
  check("two parts that are both outside the path are not reported", outsiders.length === 0);

  const twin = findZFighting([block(1, [0, 0, 0], [4, 1, 4]), block(2, [0, 0, 0], [4, 1, 4])]);
  check("the same box twice is a duplicate, with no move suggested", twin.length === 1 && twin[0]!.duplicate && !twin[0]!.fix);
}

// ── Rotated parts and ordering ──
{
  // A 4x4 slab and the same slab turned 45 degrees: their tops overlap in a regular octagon.
  const straight = block(1, [-2, 0, -2], [2, 1, 2]);
  const turned: Box = { ...straight, node: 2, axes: yaw(45) };
  const found = findZFighting([straight, turned]);
  const top = found[0]?.faces.find((face) => face.normal[1] > 0.99);
  check("a turned part's overlap is clipped exactly (an octagon)", !!top && near(top.area, 8 * 4 * Math.tan(Math.PI / 8), 1e-6));
  check("turned sides do not count as shared faces", found[0]!.faces.length === 2);

  const plain = block(1, [0, 0, 0], [10, 1, 10], { colour: 0xffffff, material: 256 });
  const sameLook = block(2, [0, 0.5, 0], [5, 1, 5], { colour: 0xffffff, material: 256 });
  const loud = block(3, [20, 0, 0], [30, 1, 10]);
  const loudDetail = block(4, [20, 0.5, 0], [22, 1, 2]);
  const ranked = findZFighting([plain, sameLook, loud, loudDetail]);
  check("pairs that look the same are listed after the ones that show, larger first otherwise", ranked.length === 2 && ranked[0]!.a === 2 && ranked[1]!.sameLook);
}

// ── Paths ──
{
  check("a dotted path is a service and children", JSON.stringify(parseInstancePath("Workspace.House.Floor")) === JSON.stringify({ root: "Workspace", segments: [["House", 1], ["Floor", 1]] }));
  check("an escaped dot stays in the name", parseInstancePath("Workspace.My\\.Part")?.segments[0]?.[0] === "My.Part");
  check("a canonical path keeps its ordinals", JSON.stringify(parseInstancePath("/Workspace/1:House/2:Paver%20Tile")?.segments) === JSON.stringify([["House", 1], ["Paver Tile", 2]]));
  check("nonsense is refused", parseInstancePath("") === null && parseInstancePath("/Workspace/House") === null && parseInstancePath("Workspace..Floor") === null);
  const snippet = zFightingSnippet({ root: "Workspace", segments: [["a]=]b", 1]] });
  check("the snippet embeds the path in a long string it cannot close early", /\[==\[\{"root":"Workspace","segments":\[\["a\]=\]b",1\]\]\}\]==\]/.test(snippet));
  check("the snippet reads only", !/\.Parent\s*=|:Destroy\(|Instance\.new|:Clone\(|\.(Position|CFrame|Size)\s*=/.test(snippet));
}

// ── Reading Studio's answer ──
const NODES: Array<[string, number, number, number]> = [["Workspace", 0, 1, 1], ["House", 1, 1, 1], ["Tile", 2, 1, 2], ["Tile", 2, 2, 2], ["Baseplate", 1, 1, 1]];
const row = (node: number, inside: boolean, box: Box) => [node, inside ? 1 : 0, box.colour ?? 0, box.material ?? 256, ...box.size, ...box.center, 1, 0, 0, 0, 1, 0, 0, 0, 1];
const ANSWER = JSON.stringify({
  root: 2, nodes: NODES, count: 2, nearby: 1, truncated: false,
  parts: [row(3, true, block(0, [0, 0, 0], [10, 1, 10])), row(4, true, block(0, [3, 0.5, 3], [7, 1, 7])), row(5, false, block(0, [-50, -1, -50], [50, 0, 50]))],
});
{
  const scan = readScan(ANSWER);
  assert.ok(typeof scan !== "string");
  check("paths are dotted when unique and canonical when a name repeats", scan.root === "Workspace.House" && scan.paths[2] === "/Workspace/1:House/1:Tile" && scan.paths[3] === "/Workspace/1:House/2:Tile" && scan.paths[4] === "Workspace.Baseplate");
  check("rows become boxes, inside and outside", scan.boxes.length === 3 && scan.boxes[0]!.inRoot && !scan.boxes[2]!.inRoot && nearVec(scan.boxes[1]!.center, [5, 0.75, 5]));
  check("a missing target and a garbled answer are told apart", readScan(JSON.stringify({ missing: true })) === "missing" && typeof readScan("ran 40 characters") === "string");
  const text = describeScan(scan, findZFighting(scan.boxes), 15);
  check("the report names both parts by path, the faces and the move", /\/Workspace\/1:House\/1:Tile and \/Workspace\/1:House\/2:Tile: top faces at y = 1 \(16 sq studs\)/.test(text) &&
    /Position \[5, 0\.75, 5\] -> \[5, 0\.77, 5\]/.test(text));
  check("a clean build says so", /^No z-fighting in 2 block parts under Workspace\.House, and 1 touching them from outside it\.$/.test(describeScan(scan, [], 15)));
}

// ── The tool and the screenshot note, against a stand-in bridge ──
await (async () => {
  const sent: Array<{ command: string; params: Record<string, unknown>; options: Record<string, unknown> }> = [];
  let reply: unknown = { success: true, data: { output: [], returned: [ANSWER] } };
  const bridge = { dispatch: async (command: string, params: Record<string, unknown>, options: Record<string, unknown> = {}) => { sent.push({ command, params, options }); return reply; } } as unknown as StudioBridge;
  const [tool] = createZFightingTools(bridge, () => null);
  const run = async (params: Record<string, unknown>) => await tool!.execute(params as never, { signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "t", ordinal: 0 }) as ToolResult;
  check("find_z_fighting is a read", tool!.name === "find_z_fighting" && tool!.risk === "read" && tool!.readOnly === true);
  const result = await run({ path: "Workspace.House" });
  check("it reports the pair with the move as data", result.ok && (result.data as { pairs: number; findings: Array<{ move?: string; to?: number[] }> }).pairs === 1 &&
    (result.data as { findings: Array<{ move?: string; to?: number[] }> }).findings[0]!.move === "/Workspace/1:House/2:Tile");
  check("it runs the fixed snippet with no operation id, so it never joins the run's undo step", sent[0]!.command === "run_luau" && sent[0]!.options.operationId === undefined && /Wright z-fighting check: reads only/.test(String(sent[0]!.params.code)));
  const blocked = await createZFightingTools(bridge, () => ({ ok: false, code: "playtest_running", error: "Stop the playtest first." }))[0]!.execute({}, undefined) as ToolResult;
  check("it waits for edit mode like the other edit-window tools", !blocked.ok && blocked.code === "playtest_running");
  reply = { success: true, data: { returned: [JSON.stringify({ missing: true })] } };
  const missing = await run({ path: "Workspace.Nope" });
  check("a path with nothing at it says so", !missing.ok && missing.code === "not_found" && /Nothing at Workspace\.Nope/.test(missing.error));
  check("a bad path never reaches Studio", !(await run({ path: "Workspace..x" })).ok && sent.length === 2);

  reply = { success: true, data: { returned: [ANSWER] } };
  const note = await zFightingNote(bridge, "Workspace.House");
  check("a framed screenshot gets the short report", /^\n\nZ-fighting in 2 block parts/.test(note) && /0\.77/.test(note));
  reply = { success: true, data: { output: ["ran 900 characters"], returned: [] } };
  check("an answer that is not the check's adds nothing", await zFightingNote(bridge, "Workspace.House") === "");
  reply = { success: false, error: "Could not begin an undo recording" };
  check("a failed check adds nothing to the screenshot", await zFightingNote(bridge, "Workspace.House") === "");
})();

console.log(`zFighting.smoke: ${passed} passed`);
