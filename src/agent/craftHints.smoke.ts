// Reminders of saved pictures, image generation and modules, given with the result that needs them.
import assert from "node:assert/strict";
import { emojiIcons } from "./craftHints.js";
import { ToolRunner } from "./toolRunner.js";
import type { AgentEventPayload } from "./agent.js";
import type { Tool, ToolExecutionContext, ToolResult } from "./types.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };

const shop = { parentPath: "StarterGui", tree: { class: "ScreenGui", name: "Shop", children: [
  { class: "TextLabel", name: "Coin", props: { Text: "🪙" } }, { class: "TextLabel", name: "Gem", props: { Text: "💎 Gems" } },
  { class: "TextLabel", name: "Title", props: { Text: "SHOP ™" } }] } };
check("emoji in UI text are found, once each, and ™ is not an icon", emojiIcons("create_ui_tree", shop).join(" ") === "🪙 💎");
check("an emoji set as a Text property is found", emojiIcons("set_property", { path: "StarterGui.Shop.Coin", property: "Text", value: "⭐" }).join() === "⭐");
check("emoji outside UI are not icons", emojiIcons("create_script", { parentPath: "ServerScriptService", source: "print('💎')" }).length === 0);

const PARAMS: Tool["parameters"] = ["parentPath", "tree", "path", "property", "value", "query", "source", "name", "className"].map((name) => ({ name, description: name, required: false, ...(name === "tree" ? { type: "object" as const } : {}) }));
const plain = (name: string, readOnly = false): Tool => ({ name, description: name, parameters: PARAMS, readOnly, execute: async () => ({ ok: true, display: `${name} done` }) });
const multi: Tool = { name: "multi", description: "multi", parameters: [{ name: "calls", description: "calls", required: true, type: "array" }], execute: async (params, context?: ToolExecutionContext) => {
  for (const call of params.calls as Array<{ name: string; params: Record<string, unknown> }>) await context!.executeTool!(call.name, call.params, `${call.name}-child`, 0, context!.signal);
  return { ok: true, display: "multi: 1 tool call(s) completed." };
} };
const runner = (names: string[]) => {
  const events: AgentEventPayload[] = [];
  const tools = [...names.map((name) => plain(name, name.startsWith("find_") || name.startsWith("search_"))), multi];
  const tool = new ToolRunner({ tools, sessionId: "s", readToolTimeoutMs: 5_000, emit: (event) => events.push(event), log: () => {} });
  tool.beginRun(undefined);
  let id = 0;
  const call = async (name: string, params: Record<string, unknown>): Promise<ToolResult> =>
    (await tool.execute({ id: `c${++id}`, type: "function", function: { name, arguments: JSON.stringify(params) } }, 1, id, "run", new AbortController().signal)).result;
  return { tool, call, events };
};
const display = (result: ToolResult) => result.ok ? result.display : result.error;

{
  const { call, events } = runner(["create_ui_tree", "find_saved_images", "generate_image", "upload_asset"]);
  const first = await call("create_ui_tree", shop);

  check("a glyph hint never directs a paid generation or upload", /emoji as icons \(🪙 💎\)/.test(display(first)) && /find_saved_images/.test(display(first)) && !/generate_image|upload_asset/.test(display(first)));
  const shown = events.find((event) => event.type === "tool_end") as { preview?: string } | undefined;
  check("the chat's row keeps the plain result", shown?.preview === "create_ui_tree done");
  check("once per run", !/Note from Wright/.test(display(await call("create_ui_tree", shop))));
}
{
  const { call } = runner(["create_ui_tree", "find_saved_images"]);
  const result = display(await call("create_ui_tree", shop));
  check("without generate_image it points at saved pictures only", /find_saved_images/.test(result) && !/generate_image/.test(result));
}
{
  const { call } = runner(["create_ui_tree", "find_saved_images", "generate_image"]);
  await call("find_saved_images", { query: "coin" });
  check("a run that already looked gets no hint", !/Note from Wright/.test(display(await call("create_ui_tree", shop))));
}
{
  const { call } = runner(["create_ui_tree"]);
  check("no image tools, no hint", !/Note from Wright/.test(display(await call("create_ui_tree", shop))));
}
{
  const { call } = runner(["create_ui_tree", "find_saved_images", "generate_image"]);
  const result = display(await call("multi", { calls: [{ name: "create_ui_tree", params: shop }] }));
  check("UI built inside multi gets the hint on the multi's own result", /emoji as icons/.test(result));
}
{
  const { call } = runner(["create_script", "write_script", "search_modules", "install_module"]);
  const saver = { parentPath: "ServerScriptService", name: "Data", className: "Script", source: "local store = game:GetService(\"DataStoreService\"):GetDataStore(\"Coins\")" };
  const result = display(await call("create_script", saver));
  check("a hand-written DataStore saver is pointed at search_modules", /search_modules "save player data"/.test(result) && /installed from GitHub before/.test(result));
  check("and only once", !/Note from Wright/.test(display(await call("create_script", saver))));
  const { call: after } = runner(["create_script", "search_modules", "install_module"]);
  await after("search_modules", { query: "save player data" });
  check("a run that searched modules first is not reminded", !/Note from Wright/.test(display(await after("create_script", saver))));
  const { call: profile } = runner(["create_script", "search_modules"]);
  check("code that already uses ProfileStore is not reminded", !/Note from Wright/.test(display(await profile("create_script", { ...saver, source: `${saver.source}\nlocal ProfileStore = require(x)` }))));
}

console.log(`craftHints.smoke: ${passed} passed`);
