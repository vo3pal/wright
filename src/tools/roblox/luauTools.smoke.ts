// Project map, run_luau, insert_asset, get_selection and host-side
// luau-lsp analysis, against MockStudio over a real bridge.
import { strict as assert } from "node:assert";
import type { ToolParams } from "../../agent/types.js";
import { MockStudio } from "../../bridge/mockStudio.js";
import { StudioBridge } from "../../bridge/studioBridge.js";
import { buildProjectMap } from "../../host/projectMap.js";
import { parseHostCommand } from "../../host/protocol.js";
import { createRobloxTools } from "./index.js";
import { findUnyieldedTerrainLoop } from "./luau-tools.js";
import { checkLuau, findLuauLsp, parseAnalyzeOutput } from "./luauCheck.js";

const bridge = new StudioBridge({ port: 4030, commandTimeoutMs: 5_000 });
await bridge.start();
const mock = new MockStudio();
await mock.connect(bridge.url);
await bridge.waitForPlugin(2_000);
const tools = new Map(createRobloxTools(bridge).map((tool) => [tool.name, tool]));
const run = async (name: string, params: ToolParams) => {
  const result = await tools.get(name)!.execute(params);
  return typeof result === "string" ? { ok: true, display: result } as const : result;
};

// Project map
await bridge.dispatch("create_script", { parentPath: "ServerScriptService", name: "Main", scriptType: "Script", source: "print(1)\nprint(2)" });
const map = await bridge.dispatch("get_project_map", { maxScripts: 50 });
const text = buildProjectMap(map.data as Parameters<typeof buildProjectMap>[0]);
assert.match(text, /STUDIO MAP/);
assert.match(text, /ServerScriptService\S* \(Script, 2 lines\)|Main \(Script, 2 lines\)/);
const huge = buildProjectMap({ scripts: Array.from({ length: 2_000 }, (_, i) => ({ path: `ServerScriptService.Module${i}`, class: "ModuleScript", lines: 10 })), scriptCount: 2_000 });
assert.ok(huge.length <= 10_200, "project map stays within its budget");
assert.match(huge, /more; use list_scripts/);

// Selection, assets, run_luau
await bridge.dispatch("select_instance", { path: "ServerScriptService.Main" });
const selection = await run("get_selection", {});
assert.ok(selection.ok && /Main \(Script\)/.test(selection.display));
const asset = await run("insert_asset", { assetId: 12345 });
assert.ok(asset.ok && /Asset12345/.test(asset.display));
assert.ok(asset.ok && asset.display.includes("SAFETY CHECK: 1 of the removed scripts") && asset.display.includes("Loader (Script): loads another asset's code by id"),
  "a risky script that was stripped is still reported");
const cleanAsset = await run("insert_asset", { assetId: 12346 });
assert.ok(cleanAsset.ok && !cleanAsset.display.includes("SAFETY CHECK"), "an asset with nothing risky carries no warning");
const keptAsset = await run("insert_asset", { assetId: 12347, keepScripts: true });
assert.ok(keptAsset.ok && keptAsset.display.includes("SAFETY CHECK: 1 of the kept scripts does") && keptAsset.display.includes("read each of them with read_script"),
  "a risky script that was kept tells the model to read it before a playtest");
const ran = await run("run_luau", { code: "return 1", label: "Probe" });
assert.ok(ran.ok && /Ran Probe/.test(ran.display));
const failed = await run("run_luau", { code: 'error("boom")' });
assert.ok(!failed.ok && /boom/.test(failed.error));

// Un-yielded terrain voxel loops are rejected before they can freeze Studio.
assert.ok(findUnyieldedTerrainLoop("for i = 1, 25 do workspace.Terrain:WriteVoxels(r, 4, m, o) end"), "unyielded WriteVoxels loop is caught");
assert.ok(findUnyieldedTerrainLoop("for i = 1, 25 do workspace.Terrain:FillBlock(cf, sz, mat) -- task.wait()\nend"), "commented task.wait does not satisfy yield check");
assert.equal(findUnyieldedTerrainLoop("for i = 1, 25 do workspace.Terrain:WriteVoxels(r, 4, m, o); task.wait() end"), null, "yielding WriteVoxels loop is allowed");
assert.equal(findUnyieldedTerrainLoop("workspace.Terrain:FillBlock(CFrame.new(), Vector3.new(64, 4, 64), Enum.Material.Grass)"), null, "single Terrain fill outside a loop is allowed");
assert.equal(findUnyieldedTerrainLoop('for i = 1, 5 do print("Terrain:WriteVoxels()") end'), null, "string literals do not trigger false positives");
const blockedTerrain = await run("run_luau", { code: "for cx = 0, 4 do workspace.Terrain:WriteVoxels(r, 4, m, o) end" });
assert.ok(!blockedTerrain.ok && blockedTerrain.code === "unyielded_terrain_loop" && /task\.wait/.test(blockedTerrain.error),
  "run_luau rejects un-yielded edit-mode terrain loops before dispatching to Studio");

// luau-lsp output parsing, and a real run when it is installed here.
assert.deepEqual(parseAnalyzeOutput("x.luau(3,5): SyntaxError: Expected 'end'\nx.luau(1,1): UnknownGlobal: Unknown global 'game'"),
  [{ kind: "syntax", line: 3, message: "Expected 'end'" }]);
if (findLuauLsp()) {
  const issues = await checkLuau("local function f()\n  return 1\n");
  assert.ok(issues.some((issue) => issue.kind === "syntax"), "luau-lsp finds a missing end");
  const clean = await checkLuau("local Players = game:GetService(\"Players\")\nprint(Players)\n");
  assert.equal(clean.filter((issue) => issue.kind === "syntax").length, 0);
  const broken = await run("run_luau", { code: "for i = 1, 10 do print(i)" });
  assert.ok(!broken.ok && /syntax errors; nothing ran/.test(broken.error), "syntax errors are caught before Studio");
}

// Host commands for the UI
assert.equal(parseHostCommand(JSON.stringify({ id: "1", type: "resync_studio" }))?.type, "resync_studio");
assert.equal(parseHostCommand(JSON.stringify({ id: "2", type: "get_diagnostics" }))?.type, "get_diagnostics");
assert.equal(parseHostCommand(JSON.stringify({ id: "3", type: "set_project_rules", rules: "Use camelCase." }))?.type, "set_project_rules");
assert.equal(parseHostCommand(JSON.stringify({ id: "4", type: "set_project_rules", rules: 5 })), null);

const resynced = await bridge.resync();
assert.equal(resynced.mode, "edit");

mock.close();
await bridge.close();
console.log(`Studio map, run_luau, insert_asset, get_selection${findLuauLsp() ? ", luau-lsp analysis" : ""} and host commands passed.`);
process.exit(0);
