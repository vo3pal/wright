import { createHash } from "node:crypto";
import { StudioBridge } from "./studioBridge.js";
import { MockStudio } from "./mockStudio.js";
import type { CommandResult, RevertRecord, RevertStatus } from "./protocol.js";
import { createRobloxTools } from "../tools/roblox/index.js";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../agent/types.js";
import type { CatalogModule } from "../tools/modules/catalog.js";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) { passed++; console.log(`  ok   - ${name}`); }
  else { failed++; console.log(`  FAIL - ${name}`); }
}
function dataOf(result: CommandResult): Record<string, unknown> { return (result.data ?? {}) as Record<string, unknown>; }
function revertsOf(result: CommandResult): any[] {
  const revert = dataOf(result).revert;
  return Array.isArray(revert) ? revert as any[] : [];
}
function rowsOf(result: CommandResult): Array<{ status: RevertStatus; path?: string; reason?: string }> {
  const rows = dataOf(result).rows;
  return Array.isArray(rows) ? rows as Array<{ status: RevertStatus; path?: string; reason?: string }> : [];
}
function statuses(result: CommandResult): string { return rowsOf(result).map((row) => row.status).join(","); }
function clone<T>(value: T): T { return JSON.parse(JSON.stringify(value)) as T; }
function toolData(result: ToolResult | string): Record<string, unknown> {
  return (!result || typeof result === "string" ? {} : (result.data ?? {}) as Record<string, unknown>);
}
function toolDisplay(result: ToolResult | string): string {
  if (typeof result === "string") return result;
  const text = result as { display?: unknown; error?: unknown };
  return String(text.display ?? text.error ?? "");
}

async function main(): Promise<void> {
  const bridge = new StudioBridge({ port: 3997, commandTimeoutMs: 5000 });
  await bridge.start();
  const mock = new MockStudio({ placeName: "RevertSmoke" });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(3000);
  const dispatch = async (command: string, params: Record<string, unknown>) => {
    const result = await bridge.dispatch(command, params);
    if (!result.success) throw new Error(`${command}: ${result.error}`);
    return result;
  };

  const created = await dispatch("create_instance", {
    className: "Part", parentPath: "Workspace", properties: { Name: "RewindPart", Anchored: true },
  });
  check("create_instance emits a create record", revertsOf(created)[0]?.kind === "create" && revertsOf(created)[0]?.count === 0);
  const firstSet = await dispatch("set_property", { path: "Workspace.RewindPart", property: "Anchored", value: false });
  const secondSet = await dispatch("set_property", { path: "Workspace.RewindPart", property: "Anchored", value: true });
  check("set_property emits before and after values", revertsOf(firstSet)[0]?.kind === "property"
    && revertsOf(firstSet)[0]!.before === true && revertsOf(firstSet)[0]!.after === false);
  const chainRecords = [revertsOf(firstSet)[0]!, revertsOf(secondSet)[0]!];
  const chain = await dispatch("revert_changes", { records: chainRecords, apply: false });
  check("a property chain resolves through the overlay", statuses(chain) === "ok,ok");
  const conflict = await bridge.dispatch("revert_changes", { records: chainRecords, apply: true, expected: ["done", "ok"] });
  check("an expected mismatch conflicts without applying", !conflict.success && conflict.code === "revert_conflict"
    && dataOf(conflict).unmodified === true && dataOf(conflict).applied === 0);
  const conflictProps = await dispatch("get_properties", { path: "Workspace.RewindPart" });
  check("the conflict really changes nothing", dataOf(conflictProps).Anchored === true);
  const appliedChain = await dispatch("revert_changes", { records: chainRecords, apply: true, expected: ["ok", "ok"] });
  const revertedProps = await dispatch("get_properties", { path: "Workspace.RewindPart" });
  check("applying a property chain returns to the first value", appliedChain.success && dataOf(appliedChain).applied === 2 && dataOf(revertedProps).Anchored === true);

  await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "MoveTarget" } });
  const moved = await dispatch("reparent_instance", { path: "Workspace.RewindPart", newParentPath: "Workspace.MoveTarget", newName: "MovedPart" });
  check("reparent emits a move record with both names", revertsOf(moved)[0]?.kind === "move"
    && revertsOf(moved)[0]!.fromName === "RewindPart" && revertsOf(moved)[0]!.toName === "MovedPart");
  const deleted = await dispatch("delete_instance", { path: "Workspace.MoveTarget.MovedPart" });
  check("delete emits its pre-removal path, parent and name", revertsOf(deleted)[0]?.kind === "delete"
    && revertsOf(deleted)[0]!.target.path === "Workspace.MoveTarget.MovedPart" && revertsOf(deleted)[0]!.name === "MovedPart");
  const moveDelete = await dispatch("revert_changes", { records: [revertsOf(moved)[0]!, revertsOf(deleted)[0]!], apply: false });
  check("move then delete chains through the overlay", statuses(moveDelete) === "ok,ok");
  const moveDeleteApplied = await dispatch("revert_changes", { records: [revertsOf(moved)[0]!, revertsOf(deleted)[0]!], apply: true });
  const restored = await bridge.dispatch("get_properties", { path: "Workspace.RewindPart" });
  check("applying delete then move restores the original path", moveDeleteApplied.success && restored.success);

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "ExternallyDeleted", Anchored: false } });
  const externalSet = await dispatch("set_property", { path: "Workspace.ExternallyDeleted", property: "Anchored", value: true });
  const externalInst = (mock as unknown as { resolvePath(path: string): { parent: unknown } }).resolvePath("Workspace.ExternallyDeleted");
  externalInst.parent = null;
  const externalCheck = await dispatch("revert_changes", { records: [revertsOf(externalSet)[0]!], apply: false });
  check("a token-resolved instance outside the place is gone", rowsOf(externalCheck)[0]?.status === "gone" && rowsOf(externalCheck)[0]?.reason === "It was deleted since");
  const serviceScript = await dispatch("create_script", { parentPath: "TextChatService", name: "ServiceScript", scriptType: "Script", source: "print('service')" });
  const serviceCheck = await dispatch("revert_changes", { records: [revertsOf(serviceScript)[0]!], apply: false });
  check("a creation under TextChatService is in the place", rowsOf(serviceCheck)[0]?.status === "ok");

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "OrphanedByProperty" } });
  const orphanSet = await dispatch("set_property", { path: "Workspace.OrphanedByProperty", property: "Parent" });
  check("set_property Parent=nil omits revert", !("revert" in dataOf(orphanSet)));

  const transformed = await dispatch("transform_instance", { path: "Workspace.RewindPart", position: [4, 5, 6] });
  check("transform emits twelve-component pivot values", revertsOf(transformed)[0]?.kind === "pivot"
    && revertsOf(transformed)[0]!.before.length === 12 && revertsOf(transformed)[0]!.after.length === 12);
  const pivotApplied = await dispatch("revert_changes", { records: [revertsOf(transformed)[0]!], apply: true });
  check("a pivot record applies", pivotApplied.success && rowsOf(pivotApplied)[0]?.status === "ok");

  await dispatch("create_instance", { className: "Model", parentPath: "Workspace", properties: { Name: "RewindModel" } });
  await dispatch("create_instance", { className: "Part", parentPath: "Workspace.RewindModel", properties: { Name: "Child" } });
  const childBefore = dataOf(await dispatch("get_properties", { path: "Workspace.RewindModel.Child" })).__transform as { position: number[] };
  const modelTransform = await dispatch("transform_instance", { path: "Workspace.RewindModel", position: [8, 5, 6] });
  await dispatch("revert_changes", { records: [revertsOf(modelTransform)[0]!], apply: true });
  const childAfter = dataOf(await dispatch("get_properties", { path: "Workspace.RewindModel.Child" })).__transform as { position: number[] };
  check("reverting a model pivot carries its descendants back", childBefore.position.every((n, index) => Math.abs(n - childAfter.position[index]!) < 1e-6));

  const scriptCreated = await dispatch("create_script", {
    parentPath: "ServerScriptService", name: "RewindScript", scriptType: "Script", source: "print('one')\n",
  });
  check("create_script emits only its create record", revertsOf(scriptCreated).length === 1 && revertsOf(scriptCreated)[0]?.kind === "create");
  const written = await dispatch("write_script", { path: "ServerScriptService.RewindScript", source: "print('two')\r\n" });
  const patched = await dispatch("patch_script", { path: "ServerScriptService.RewindScript", patches: [{ old: "two", new: "three" }] });
  check("script writes and patches emit source markers", revertsOf(written)[0]?.kind === "source" && revertsOf(patched)[0]?.kind === "source");
  const sourceCheck = await dispatch("revert_changes", { records: [revertsOf(written)[0]!], apply: false });
  check("a source marker in the tree is ok and carries its path", rowsOf(sourceCheck)[0]?.status === "ok" && rowsOf(sourceCheck)[0]?.path === "ServerScriptService.RewindScript");

  const guarded = clone(revertsOf(scriptCreated)[0]!) as Extract<RevertRecord, { kind: "create" }>;
  guarded.source = "print('three')\r\n\n\n";
  const guardCheck = await dispatch("revert_changes", { records: [guarded], apply: false });
  check("create source comparison normalises CRLF and trailing newlines", rowsOf(guardCheck)[0]?.status === "ok");
  guarded.source = "print('one')\n";
  const guardChanged = await dispatch("revert_changes", { records: [guarded], apply: false });
  check("edited created-script source is changed", rowsOf(guardChanged)[0]?.status === "changed" && rowsOf(guardChanged)[0]?.reason === "Its text was edited since");

  const scriptDelete = await dispatch("delete_instance", { path: "ServerScriptService.RewindScript" });
  const heldSource = await dispatch("revert_changes", { records: [revertsOf(scriptCreated)[0]!, revertsOf(written)[0]!, revertsOf(scriptDelete)[0]!], apply: false });
  check("a source marker under an undone creation is covered", rowsOf(heldSource)[1]?.status === "covered");
  check("the newer delete is covered by undoing the creation", rowsOf(heldSource)[2]?.status === "covered");

  const doomed = await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "Doomed" } });
  const doomedApply = await dispatch("revert_changes", { records: [revertsOf(doomed)[0]!], apply: true });
  const doomedRead = await bridge.dispatch("get_properties", { path: "Workspace.Doomed" });
  check("undoing a creation removes it from the tree", doomedApply.success && rowsOf(doomedApply)[0]?.status === "ok" && !doomedRead.success);

  const coveredCreate = await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "Covered" } });
  await dispatch("create_instance", { className: "Part", parentPath: "Workspace.Covered", properties: { Name: "Inside" } });
  const coveredProperty = await dispatch("set_property", { path: "Workspace.Covered.Inside", property: "Anchored", value: true });
  const coveredCreateRecord = clone(revertsOf(coveredCreate)[0]!) as Extract<RevertRecord, { kind: "create" }>;
  delete coveredCreateRecord.count;
  const covered = await dispatch("revert_changes", { records: [coveredCreateRecord, revertsOf(coveredProperty)[0]!], apply: false });
  check("work inside an undone creation is covered", statuses(covered) === "ok,covered");

  const extraCreate = await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "Extra" } });
  await dispatch("create_instance", { className: "Folder", parentPath: "Workspace.Extra", properties: { Name: "AddedLater" } });
  const extra = await dispatch("revert_changes", { records: [revertsOf(extraCreate)[0]!], apply: false });
  check("something extra inside a creation makes it changed", rowsOf(extra)[0]?.status === "changed" && rowsOf(extra)[0]?.reason === "Something else was added inside it");

  const rollbackFirst = clone(revertsOf(firstSet)[0]!);
  const rollbackSecond = clone(revertsOf(secondSet)[0]!);
  mock.failNextRevertApply(1);
  const failedApply = await bridge.dispatch("revert_changes", { records: [rollbackFirst, rollbackSecond], apply: true });
  const rollbackProps = await dispatch("get_properties", { path: "Workspace.RewindPart" });
  check("a midway apply failure rolls back", !failedApply.success && dataOf(failedApply).rolledBack === true && dataOf(failedApply).applied === 0);
  check("the roll-back restores the pre-apply value", dataOf(rollbackProps).Anchored === true);

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "BusyPart", Anchored: false } });
  const busySet = await dispatch("set_property", { path: "Workspace.BusyPart", property: "Anchored", value: true });
  mock.refuseNextRevertRecording();
  const busyApply = await bridge.dispatch("revert_changes", { records: [revertsOf(busySet)[0]!], apply: true });
  const busyProps = await dispatch("get_properties", { path: "Workspace.BusyPart" });
  check("a refused recording is busy and changes nothing", !busyApply.success && busyApply.code === "recording_busy" && dataOf(busyProps).Anchored === true);

  await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "ForgottenVictim" } });
  const forgottenDelete = await dispatch("delete_instance", { path: "Workspace.ForgottenVictim" });
  const forgottenPropertySet = await dispatch("set_property", { path: "Workspace.RewindPart", property: "Anchored", value: false });
  mock.forgetRevertTokens();
  const forgotten = await dispatch("revert_changes", { records: [revertsOf(forgottenDelete)[0]!, revertsOf(forgottenPropertySet)[0]!], apply: false });
  check("forgotten tokens make a held delete gone", rowsOf(forgotten)[0]?.status === "gone");
  check("a property record still resolves by path after a restart", rowsOf(forgotten)[1]?.status === "ok");

  const incompleteBatch = await dispatch("batch_ops", { ops: [
    { id: "a", tool: "create_instance", params: { className: "Part", parentPath: "Workspace", properties: { Name: "BatchOrphan" } } },
    { id: "b", tool: "set_property", after: "a", params: { path: "$a", property: "Parent" } },
  ] });
  check("a batch with an unrecorded change omits revert", !("revert" in dataOf(incompleteBatch)));

  const moduleSpec = { name: "ReplaceMe", className: "ModuleScript", source: "return {}", children: [] };
  await dispatch("install_module", { parentPath: "ReplicatedStorage", tree: moduleSpec, meta: { id: "replace-me", version: "1" } });
  const replacement = await dispatch("install_module", { parentPath: "ReplicatedStorage", onExisting: "replace", tree: { ...moduleSpec, source: "return 2" }, meta: { id: "replace-me", version: "2" } });
  check("a replaced module omits revert", !("revert" in dataOf(replacement)));
  const licensed = await dispatch("install_module", {
    parentPath: "ReplicatedStorage.ModuleDocs", createMissing: true,
    tree: { name: "LicensedModule", className: "ModuleScript", source: "return {}", children: [] },
    meta: { id: "licensed-module", version: "1" }, licence: { name: "LicensedModule licence", text: "MIT" },
  });
  const licensedPaths = revertsOf(licensed).map((record) => record.target?.path);
  check("install_module records parents, module and licence in order", licensedPaths.join("|") === "ReplicatedStorage.ModuleDocs|ReplicatedStorage.ModuleDocs.LicensedModule|ReplicatedStorage.ModuleDocs._Licenses");

  const heldStore = (mock as unknown as { revertHeld: Set<object>; revertHold(inst: object): void });
  const firstHeld = {};
  heldStore.revertHold(firstHeld);
  for (let index = 0; index < 200; index++) heldStore.revertHold({});
  check("the mock holding table evicts the oldest root at 200", heldStore.revertHeld.size === 200 && !heldStore.revertHeld.has(firstHeld));

  const moduleText = "return {}\n";
  const moduleHash = createHash("sha256").update(moduleText).digest("hex");
  const catalogEntry = {
    id: "rewindtest", name: "Rewind Test", instanceName: "RewindTest", author: "wright", repo: "wright/rewind-test",
    ref: "main", root: "src", realm: "shared", licence: "MIT", tags: ["test"], purpose: "Rewind smoke test module.",
    whenToUse: "Only in tests.", usage: "require(ReplicatedStorage.Packages.RewindTest)", docs: "https://example.test",
    commit: "0123456789abcdef", committedAt: null, version: "1.0.0",
    files: [{ path: "init.luau", sha256: moduleHash, bytes: Buffer.byteLength(moduleText) }], licenceFile: null,
  } as unknown as CatalogModule;
  const catalogDependency = { ...catalogEntry, id: "rewinddep", name: "Rewind Dependency", instanceName: "RewindDep" } as CatalogModule;
  catalogEntry.requires = ["rewinddep"];
  const fetcher = async () => new Response(moduleText, { status: 200, headers: { "content-length": String(Buffer.byteLength(moduleText)) } });
  const tools = createRobloxTools(bridge, undefined, { moduleCatalog: [catalogEntry, catalogDependency], fetchModules: fetcher });
  const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
  let toolOrdinal = 0;
  const runTool = async (name: string, params: ToolParams, expected: string[], count?: number) => {
    toolOrdinal += 1;
    const context: ToolExecutionContext = {
      signal: new AbortController().signal, sessionId: "revert-smoke", runId: "run", turn: 1,
      toolCallId: `${name}:${toolOrdinal}`, ordinal: toolOrdinal,
    };
    const result = await tool(name).execute(params, context);
    const data = toolData(result);
    const revert = Array.isArray(data.revert) ? data.revert as Array<{ kind?: string }> : [];
    const ok = !!result && typeof result !== "string" && result.ok
      && revert.length === (count ?? expected.length)
      && expected.every((kind, index) => revert[index]?.kind === kind)
      && !toolDisplay(result).includes('"revert"');
    check(`${name} passes its revert records through the tool layer`, ok);
    if (!ok) console.log(`    ${name}:`, result);
    return data;
  };

  await runTool("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "ToolRoot" } }, ["create"]);
  await runTool("create_instance", { className: "Part", parentPath: "Workspace.ToolRoot", properties: { Name: "ToolPart", Anchored: true } }, ["create"]);
  await runTool("set_property", { path: "Workspace.ToolRoot.ToolPart", property: "Anchored", value: false }, ["property"]);
  await runTool("reparent_instance", { path: "Workspace.ToolRoot.ToolPart", newParentPath: "Workspace" }, ["move"]);
  await runTool("transform_instance", { path: "Workspace.ToolPart", position: [1, 2, 3] }, ["pivot"]);
  await runTool("create_script", { parentPath: "ServerScriptService", name: "ToolScript", scriptType: "Script", source: "print('tool')\n" }, ["create"]);
  await runTool("write_script", { path: "ServerScriptService.ToolScript", source: "print('written')\n" }, ["source"]);
  await runTool("patch_script", { path: "ServerScriptService.ToolScript", patches: [{ old: "written", new: "patched" }] }, ["source"]);
  await runTool("delete_instance", { path: "Workspace.ToolPart" }, ["delete"]);
  await runTool("create_ui_tree", { parentPath: "StarterGui", tree: { class: "ScreenGui", name: "ToolGui", children: [{ class: "Frame", name: "Panel", props: { Size: [1, 0, 1, 0] } }] } }, ["create"]);
  await runTool("batch_ops", { ops: [
    { id: "root", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "ToolBatch" } } },
    { id: "child", tool: "create_instance", after: "root", params: { className: "Part", parentPath: "$root", properties: { Name: "ToolBatchPart" } } },
  ] }, ["create", "create"]);
  await runTool("insert_asset", { assetId: 44, parentPath: "Workspace" }, ["create"]);
  const installedModule = await runTool("install_module", { id: "rewindtest" }, ["create", "create", "create"]);
  const moduleReverts = installedModule.revert as Array<{ target?: { path?: string } }>;
  check("install_module aggregates dependency records before the module record", moduleReverts[1]?.target?.path?.endsWith(".RewindDep") === true && moduleReverts[2]?.target?.path?.endsWith(".RewindTest") === true);
  check("install_module records the created parent first", moduleReverts[0]?.target?.path === "ReplicatedStorage.Packages");

  mock.close();
  await bridge.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("revert smoke crashed:", error);
  process.exit(1);
});
