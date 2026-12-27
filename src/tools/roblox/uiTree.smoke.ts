import { strict as assert } from "node:assert";
import type { StudioBridge } from "../../bridge/studioBridge.js";
import type { ToolParams, ToolResult } from "../../agent/types.js";
import { createBulkTools } from "./bulk-tools.js";
import { createWriteTools } from "./write-tools.js";

const calls: Array<{ command: string; params: Record<string, unknown> }> = [];
const bridge = {
  dispatch: async (command: string, params: Record<string, unknown>) => {
    calls.push({ command, params });
    return { success: true, data: { path: "StarterGui.Hud", instanceCount: 2 } };
  },
} as unknown as StudioBridge;
const tools = createBulkTools(bridge, undefined, () => null);
const create = tools.find((tool) => tool.name === "create_ui_tree")!;
const malformed = { tree: { class: "ScreenGui", children: [[{ class: "Frame", name: "Panel" }]] } };
assert.match(create.validate!(malformed) ?? "", /children\[0\].*node object with class and name/);
assert.equal(calls.length, 0);

const good = { tree: {
  class: "ScreenGui", name: "Hud",
  children: [{ class: "Frame", name: "Panel", props: { Size: { item: ["1", "0", "1", "0"] } } }],
} };
assert.equal(create.validate!(good), null);
await create.execute(good);
assert.equal(calls.length, 1);
const tree = calls[0]!.params.tree as { children: Array<{ name: string; props: Record<string, unknown> }> };
assert.equal(tree.children[0]!.name, "Panel");
assert.deepEqual(tree.children[0]!.props.Size, [1, 0, 1, 0]);
const orange = {__type: "Color3", r: 1, g: 128/255, b: 0};
const strokeTree = {tree: JSON.stringify({class: "ScreenGui", children: {Panel: {class: "Frame", children: {Outline: {class: "UIStroke", props: {Color3: "#FF8000"}}}}}})};
assert.equal(create.validate!(strokeTree), null);
await create.execute(strokeTree);
const normalizedTree = calls.at(-1)!.params.tree as any;
assert.deepEqual(normalizedTree.children[0].children[0].props.Color, orange);
assert.equal(normalizedTree.children[0].children[0].props.Color3, undefined);

for (const props of [{Color3: "#FF8000"}, {Color3: "#000000", Color: "#FFFFFF"}] as Array<Record<string, string>>) {
  const className = "Color" in props ? "UIStroke" : "TextLabel";
  const invalid: ToolParams = {tree: {class: "ScreenGui", children: {Panel: {class: "Frame", children: {Broken: {class: className, props}}}}}};
  assert.match(create.validate!(invalid) ?? "", /tree.children\[Panel\].children\[Broken\].props/);
  const before: number = calls.length;
  assert.equal((await create.execute(invalid) as ToolResult).ok, false);
  assert.equal(calls.length, before, "invalid descendant must not cross the bridge");
}
const batch = tools.find(tool => tool.name === "batch_ops")!;
await batch.execute({ops: [
  {id: "stroke", tool: "create_instance", params: {className: "UIStroke", parentPath: "StarterGui.Hud.Panel", properties: {Color3: "#FF8000"}}},
]});
const ops = calls.at(-1)!.params.ops as any[];
assert.deepEqual(ops[0].params.properties, {Color: orange});
assert.match(batch.validate!({ops: [{id: "retired", tool: "execute_dop", params: {plan: {nodes: []}}}]}) ?? "", /supported mutation tool/);
assert.equal(tools.some(tool => tool.name === "execute_dop" || tool.name === "plan_dop"), false);

const instance = createWriteTools(bridge, undefined, () => null, async () => ({display: "", issues: []})).find(tool => tool.name === "create_instance")!;
await instance.execute({className: "UIStroke", parentPath: "StarterGui.Hud.Panel", properties: {Color3: "#FF8000"}});
assert.deepEqual(calls.at(-1)!.params.properties, {Color: orange});
const beforeInvalidInstance = calls.length;
assert.equal((await instance.execute({className: "TextLabel", parentPath: "StarterGui", properties: {Color3: "#FF8000"}}) as ToolResult).ok, false);
assert.equal(calls.length, beforeInvalidInstance);
console.log("UI tree, instance and batch color preflight passed");
