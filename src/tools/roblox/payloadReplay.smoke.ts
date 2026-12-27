// Replays the real create_ui_tree, batch_ops and set_property payloads that
// failed in saved chats (exported with `npm run stats -- --failures <tool>`).
// Every unambiguous shape must now be accepted and normalized into values the
// plugin can assign; the few genuinely ambiguous ones must still be rejected
// before anything reaches Studio.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioBridge } from "../../bridge/studioBridge.js";
import type { ToolParams } from "../../agent/types.js";
import { createBulkTools } from "./bulk-tools.js";
import { createWriteTools } from "./write-tools.js";
import { normalizePropertyValue } from "./propertyValues.js";

interface Fixture { tool: string; error: string; params: Record<string, unknown> }
const fixtures = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "failing-payloads.json"), "utf8")) as Fixture[];

const sent: Array<{ command: string; params: Record<string, unknown> }> = [];
const bridge = {
  dispatch: async (command: string, params: Record<string, unknown>) => {
    sent.push({ command, params });
    return { success: true, data: { path: "StarterGui.Fixture", instanceCount: 1, display: "ok" } };
  },
} as unknown as StudioBridge;
const bulk = createBulkTools(bridge, undefined, () => null);
const write = createWriteTools(bridge, undefined, () => null, async () => ({ display: "", issues: [] }));
const tools = new Map([...bulk, ...write].map((tool) => [tool.name, tool]));

/** No {"item": ...} wrapper or numeric string may reach the plugin for a value. */
function assertPluginReady(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertPluginReady(entry, `${path}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  const object = value as Record<string, unknown>;
  assert.ok(!(Object.keys(object).length === 1 && "item" in object), `${path} still has an item wrapper`);
  for (const [key, entry] of Object.entries(object)) {
    if (["Size", "Position", "AnchorPoint", "CanvasSize"].includes(key) && Array.isArray(entry)) {
      assert.ok(entry.every((part) => typeof part === "number"), `${path}.${key} is not numeric: ${JSON.stringify(entry)}`);
    }
    assertPluginReady(entry, `${path}.${key}`);
  }
}

// Shapes with more than one reading. These must stay rejected, with a message.
const AMBIGUOUS = [
  /tree\.children\.children must be/, // props, children and Size flattened into one object
  /tree\.children\.Position must be/,
  /"tree" must be an object/,          // tree: null
  /ops\[9\]\.tool must be a supported/, // retired execute_dop inside a batch
  /Tree node must be a table/,          // a child sent as truncated, invalid JSON text
  /needs a name or props\.Name/,        // children wrapped in classless arrays, class given as a list
  /tree\.class must be a non-empty/,    // nodes with no class at any level, props flattened into the root
  /ops\[35\]\.params\.properties: Size/, // Size given as the single string "32"
  /must have a non-empty .id./,         // property values spilled out of their op into the ops array
];

let accepted = 0;
let rejected = 0;
for (const fixture of fixtures) {
  const tool = tools.get(fixture.tool)!;
  // A batch whose array holds bare values (an op's properties spilled out of it) has no single reading.
  const spilled = fixture.tool === "batch_ops" && Array.isArray(fixture.params.ops) &&
    (fixture.params.ops as unknown[]).some((op) => !op || typeof op !== "object" || !("params" in (op as object)));
  const ambiguous = spilled || AMBIGUOUS.some((pattern) => pattern.test(fixture.error));
  const verdict = tool.validate ? tool.validate(fixture.params as ToolParams) : null;
  if (ambiguous) {
    rejected++;
    continue;
  }
  assert.equal(verdict, null, `${fixture.tool} should accept the payload that failed with: ${fixture.error}\n→ ${verdict}`);
  const before = sent.length;
  const result = await tool.execute(fixture.params as ToolParams);
  assert.ok(typeof result === "string" || result.ok, `${fixture.tool} execute failed: ${JSON.stringify(result)}`);
  assert.ok(sent.length > before, `${fixture.tool} did not reach the bridge`);
  for (const call of sent.slice(before)) assertPluginReady(call.params, fixture.tool);
  if (fixture.tool === "batch_ops") {
    const ops = sent.at(-1)!.params.ops as Array<{ id: unknown }>;
    assert.ok(ops.every((op) => typeof op.id === "string" && op.id.length > 0), "batch op ids are strings");
  }
  accepted++;
}
assert.ok(accepted >= 22, `expected at least 22 replayed payloads to be accepted, got ${accepted}`);

// Specific shapes, so a regression names the exact form.
assert.deepEqual(normalizePropertyValue("Size", { item: { item: { item: ["1", "0", "1", "0"] } } }).value, [1, 0, 1, 0]);
assert.deepEqual(normalizePropertyValue("Size", { x: 30, y: 1, z: 26 }).value, [30, 1, 26]);
assert.deepEqual(normalizePropertyValue("Color", { item: ["20", "35", "58"] }).value, [20, 35, 58]);
assert.deepEqual(normalizePropertyValue("Color", { __type: "Color3", r: "0", g: "65", b: "195" }).value,
  { __type: "Color3", r: 0, g: 65 / 255, b: 195 / 255 });
const create = tools.get("create_ui_tree")!;
const wrapped = { parentPath: "StarterGui", tree: { SprintHUD: { class: "ScreenGui", children: { Bar: { class: "Frame" } } } } };
assert.equal(create.validate!(wrapped), null);
await create.execute(wrapped);
const unwrapped = sent.at(-1)!.params.tree as { name: string; children: Array<{ name: string }> };
assert.equal(unwrapped.name, "SprintHUD");
assert.equal(unwrapped.children[0]!.name, "Bar");
const unnamed = { tree: { class: "ScreenGui", children: [{ class: "Frame" }, { class: "Frame" }] } };
assert.equal(create.validate!(unnamed), null);
await create.execute(unnamed);
assert.deepEqual((sent.at(-1)!.params.tree as { children: Array<{ name: string }> }).children.map((child) => child.name), ["Frame1", "Frame2"]);
const classless = { parentPath: "StarterGui.Hud", tree: { children: { Popup: { class: "Frame" }, Count: { class: "TextLabel" } } } };
assert.equal(create.validate!(classless), null);
await create.execute(classless);
assert.equal(sent.at(-1)!.command, "batch_ops");
assert.equal((sent.at(-1)!.params.ops as unknown[]).length, 2);
const batch = tools.get("batch_ops")!;
assert.equal(batch.validate!({ ops: [{ tool: "create_instance", params: { className: "Folder", parentPath: "Workspace" } }] }), null);
assert.equal(batch.validate!({ ops: [{ id: 1, params: { path: "Workspace.Part", property: "Anchored", value: true } }] }), null);

console.log(`Payload replay: ${accepted} real failing payloads now accepted, ${rejected} ambiguous ones still rejected.`);
