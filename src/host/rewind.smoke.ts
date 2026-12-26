import { createHash } from "node:crypto";
import { StudioBridge } from "../bridge/studioBridge.js";
import { MockStudio } from "../bridge/mockStudio.js";
import { createRobloxTools } from "../tools/roblox/index.js";
import type { ToolExecutionContext, ToolParams, ToolResult } from "../agent/types.js";
import type { PersistedThreadEvent, RewindPreview } from "./protocol.js";
import { applyStudio, buildPreview, collectChanges, runsInScope, type RewindPlan, type RewindStudio } from "./rewind.js";
import type { CatalogModule } from "../tools/modules/catalog.js";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean): void {
  if (cond) { passed++; console.log(`  ok   - ${name}`); }
  else { failed++; console.log(`  FAIL - ${name}`); }
}
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const toolData = (result: ToolResult | string): Record<string, unknown> =>
  (!result || typeof result === "string" ? {} : (result.data ?? {}) as Record<string, unknown>);

async function main(): Promise<void> {
  const bridge = new StudioBridge({ port: 3998, commandTimeoutMs: 5000 });
  await bridge.start();
  const mock = new MockStudio({ placeName: "HostRewindSmoke" });
  await mock.connect(bridge.url);
  await bridge.waitForPlugin(3000);
  const mockInternals = mock as unknown as {
    resolvePath(path: string): { properties: Record<string, unknown>; source?: string; parent: unknown } | null;
  };
  const dispatch = async (command: string, params: Record<string, unknown>) => {
    const result = await bridge.dispatch(command, params);
    if (!result.success) throw new Error(`${command}: ${result.error}`);
    return result;
  };
  const sourceOf = async (path: string): Promise<string> => {
    const result = await dispatch("read_script", { path });
    return String((result.data as { source?: unknown } | undefined)?.source ?? "");
  };
  const propertyOf = async (path: string, property: string): Promise<unknown> =>
    ((await dispatch("get_properties", { path })).data as Record<string, unknown>)[property];

  const moduleText = "return {}\n";
  const moduleHash = createHash("sha256").update(moduleText).digest("hex");
  const catalogEntry = {
    id: "rewindhosttest", name: "Rewind Host Test", instanceName: "RewindHostTest", author: "wright", repo: "wright/rewind-host-test",
    ref: "main", root: "src", realm: "shared", licence: "MIT", tags: ["test"], purpose: "Rewind host smoke test module.",
    whenToUse: "Only in tests.", usage: "require(ReplicatedStorage.Packages.RewindHostTest)", docs: "https://example.test",
    commit: "0123456789abcdef", committedAt: null, version: "1.0.0",
    files: [{ path: "init.luau", sha256: moduleHash, bytes: Buffer.byteLength(moduleText) }], licenceFile: null,
  } as unknown as CatalogModule;
  const fetcher = async () => new Response(moduleText, { status: 200, headers: { "content-length": String(Buffer.byteLength(moduleText)) } });
  const tools = createRobloxTools(bridge, undefined, { moduleCatalog: [catalogEntry], fetchModules: fetcher });
  const tool = (name: string) => tools.find((candidate) => candidate.name === name)!;
  let ordinal = 0;
  let sequence = 0;

  async function executeTool(name: string, params: ToolParams, runId: string): Promise<ToolResult> {
    ordinal += 1;
    const context: ToolExecutionContext = {
      signal: new AbortController().signal,
      sessionId: "rewind-host-smoke",
      runId,
      turn: 1,
      toolCallId: `${runId}:${ordinal}`,
      ordinal,
    };
    const result = await tool(name).execute(params, context);
    if (typeof result === "string") return { ok: true, display: result };
    return result;
  }

  function appendToolEvent(events: PersistedThreadEvent[], runId: string, name: string, params: ToolParams, result: ToolResult, stripRevert = false): void {
    const copy = clone(result) as ToolResult & { data?: Record<string, unknown> };
    if (stripRevert && copy.data && typeof copy.data === "object") delete copy.data.revert;
    sequence += 1;
    events.push({
      kind: "agent",
      event: {
        type: "tool_end",
        turn: 1,
        toolCallId: `${runId}:event:${sequence}`,
        ordinal: sequence,
        name,
        params: params as Record<string, unknown>,
        ok: copy.ok,
        durationMs: 1,
        preview: "",
        result: copy,
        sessionId: "rewind-host-smoke",
        runId,
        sequence,
        timestamp: Date.now(),
      },
    });
  }

  function newRun(runId: string): PersistedThreadEvent[] {
    return [{ kind: "user", text: `run ${runId}`, timestamp: Date.now(), runId }];
  }

  async function addTool(events: PersistedThreadEvent[], runId: string, name: string, params: ToolParams, stripRevert = false): Promise<ToolResult> {
    if (name === "write_script") await executeTool("read_script", { path: String(params.path) }, runId);
    const result = await executeTool(name, params, runId);
    appendToolEvent(events, runId, name, params, result, stripRevert);
    return result;
  }

  async function previewFor(events: PersistedThreadEvent[], runId: string, scope: "turn" | "onward" = "turn", studio: RewindStudio | null = bridge, studioState: "ready" | "closed" | "playtest" | "busy" = "ready"):
    Promise<{ preview: RewindPreview; plan: RewindPlan }> {
    const ids = runsInScope(events, runId, scope);
    if (!ids) throw new Error("test run id missing");
    return buildPreview({
      threadId: "thread",
      runId,
      scope,
      runIds: ids,
      changes: collectChanges(events, new Set(ids)),
      studio,
      studioState,
      ...(studioState === "ready" ? {} : { studioNote: "Studio unavailable." }),
    });
  }

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "BasePart", Anchored: true, Transparency: 0 } });
  await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "MoveHome" } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "ExistingScript", scriptType: "Script", source: "print('original')\n" });
  const mixed = newRun("run-mixed");
  await addTool(mixed, "run-mixed", "create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "NewPart", Anchored: true } });
  await addTool(mixed, "run-mixed", "set_property", { path: "Workspace.BasePart", property: "Transparency", value: 0.5 });
  await addTool(mixed, "run-mixed", "set_property", { path: "Workspace.BasePart", property: "Transparency", value: 0.8 });
  await addTool(mixed, "run-mixed", "reparent_instance", { path: "Workspace.BasePart", newParentPath: "Workspace.MoveHome", newName: "MovedBase" });
  await addTool(mixed, "run-mixed", "delete_instance", { path: "Workspace.MoveHome.MovedBase" });
  await addTool(mixed, "run-mixed", "create_script", { parentPath: "ServerScriptService", name: "CreatedScript", scriptType: "Script", source: "print('created one')\n" });
  await addTool(mixed, "run-mixed", "write_script", { path: "ServerScriptService.CreatedScript", source: "print('created two')\n" });
  await addTool(mixed, "run-mixed", "write_script", { path: "ServerScriptService.ExistingScript", source: "print('edit one')\n" });
  await addTool(mixed, "run-mixed", "write_script", { path: "ServerScriptService.ExistingScript", source: "print('edit two')\n" });
  const firstPreview = await previewFor(mixed, "run-mixed");
  check("mixed changes all preview as undo", firstPreview.preview.items.length >= 6 && firstPreview.preview.items.every((item) => item.state === "undo"));
  const firstApply = await applyStudio(firstPreview.plan, bridge);
  check("mixed rewind applies", firstApply.ok);
  check("created instances are gone after apply", !(await bridge.dispatch("get_properties", { path: "Workspace.NewPart" })).success
    && !(await bridge.dispatch("get_properties", { path: "ServerScriptService.CreatedScript" })).success);
  check("moved and deleted part is back at its start", (await bridge.dispatch("get_properties", { path: "Workspace.BasePart" })).success
    && (await propertyOf("Workspace.BasePart", "Transparency")) === 0);
  check("the existing script is back at its first text", (await sourceOf("ServerScriptService.ExistingScript")) === "print('original')\n");
  const secondPreview = await previewFor(mixed, "run-mixed");
  check("a second mixed preview is all done", secondPreview.preview.items.length > 0 && secondPreview.preview.items.every((item) => item.state === "done"));
  if (!secondPreview.preview.items.every((item) => item.state === "done")) console.log("second items", JSON.stringify(secondPreview.preview.items, null, 2));

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "ConflictPart", Transparency: 0 } });
  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "ConflictOther", Transparency: 0 } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "ConflictScript", scriptType: "Script", source: "print('conflict start')\n" });
  const conflictRun = newRun("run-conflict");
  await addTool(conflictRun, "run-conflict", "set_property", { path: "Workspace.ConflictPart", property: "Transparency", value: 0.5 });
  await addTool(conflictRun, "run-conflict", "set_property", { path: "Workspace.ConflictOther", property: "Transparency", value: 0.5 });
  await addTool(conflictRun, "run-conflict", "write_script", { path: "ServerScriptService.ConflictScript", source: "print('conflict wright')\n" });
  mockInternals.resolvePath("Workspace.ConflictPart")!.properties.Transparency = 0.8;
  mockInternals.resolvePath("ServerScriptService.ConflictScript")!.source = "print('conflict user')\n";
  const conflictPreview = await previewFor(conflictRun, "run-conflict");
  const conflictPartItem = conflictPreview.preview.items.find((item) => item.path === "Workspace.ConflictPart");
  const conflictScriptItem = conflictPreview.preview.items.find((item) => item.path === "ServerScriptService.ConflictScript");
  check("direct property and script edits preview as changed", conflictPartItem?.state === "changed" && conflictPartItem.reason === "Transparency was changed since"
    && conflictScriptItem?.state === "changed" && conflictScriptItem.reason === "Its text was edited since");
  if (conflictPartItem?.state !== "changed" || conflictScriptItem?.state !== "changed") console.log("conflict items", JSON.stringify(conflictPreview.preview.items, null, 2), "plan", JSON.stringify({records: conflictPreview.plan.records, expected: conflictPreview.plan.expected, writes: conflictPreview.plan.scriptWrites}, null, 2));
  const conflictApply = await applyStudio(conflictPreview.plan, bridge);
  check("a conflicted rewind still applies", conflictApply.ok);
  check("changed items are left alone while the rest rewinds", (await propertyOf("Workspace.ConflictPart", "Transparency")) === 0.8
    && (await propertyOf("Workspace.ConflictOther", "Transparency")) === 0
    && (await sourceOf("ServerScriptService.ConflictScript")) === "print('conflict user')\n");

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "StalePart", Transparency: 0 } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "StaleScript", scriptType: "Script", source: "print('stale start')\n" });
  const staleRun = newRun("run-stale");
  await addTool(staleRun, "run-stale", "set_property", { path: "Workspace.StalePart", property: "Transparency", value: 0.5 });
  await addTool(staleRun, "run-stale", "write_script", { path: "ServerScriptService.StaleScript", source: "print('stale wright')\n" });
  const stalePreview = await previewFor(staleRun, "run-stale");
  mockInternals.resolvePath("Workspace.StalePart")!.properties.Transparency = 0.8;
  const staleApply = await applyStudio(stalePreview.plan, bridge);
  check("a stale plan is refused", !staleApply.ok);
  check("a refused stale plan leaves script and instance as they were", (await propertyOf("Workspace.StalePart", "Transparency")) === 0.8
    && (await sourceOf("ServerScriptService.StaleScript")) === "print('stale wright')\n");

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "FailPartA", Transparency: 0 } });
  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "FailPartB", Transparency: 0 } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "FailScript", scriptType: "Script", source: "print('fail start')\n" });
  const failRun = newRun("run-fail");
  await addTool(failRun, "run-fail", "set_property", { path: "Workspace.FailPartA", property: "Transparency", value: 0.5 });
  await addTool(failRun, "run-fail", "set_property", { path: "Workspace.FailPartB", property: "Transparency", value: 0.5 });
  await addTool(failRun, "run-fail", "write_script", { path: "ServerScriptService.FailScript", source: "print('fail wright')\n" });
  const failPreview = await previewFor(failRun, "run-fail");
  mock.failNextRevertApply(1);
  const failedApply = await applyStudio(failPreview.plan, bridge);
  check("an instance-step failure is reported", !failedApply.ok);
  check("an instance-step failure restores script texts", (await sourceOf("ServerScriptService.FailScript")) === "print('fail wright')\n"
    && (await propertyOf("Workspace.FailPartA", "Transparency")) === 0.5 && (await propertyOf("Workspace.FailPartB", "Transparency")) === 0.5);
  const failRetry = await previewFor(failRun, "run-fail");
  const failRetryApply = await applyStudio(failRetry.plan, bridge);
  check("a later rewind after an instance failure completes", failRetryApply.ok
    && (await sourceOf("ServerScriptService.FailScript")) === "print('fail start')\n"
    && (await propertyOf("Workspace.FailPartA", "Transparency")) === 0 && (await propertyOf("Workspace.FailPartB", "Transparency")) === 0);

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "BusyPart", Transparency: 0 } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "BusyScript", scriptType: "Script", source: "print('busy start')\n" });
  const busyRun = newRun("run-busy");
  await addTool(busyRun, "run-busy", "set_property", { path: "Workspace.BusyPart", property: "Transparency", value: 0.5 });
  await addTool(busyRun, "run-busy", "write_script", { path: "ServerScriptService.BusyScript", source: "print('busy wright')\n" });
  const busyPreview = await previewFor(busyRun, "run-busy");
  mock.refuseNextRevertRecording();
  const busyApply = await applyStudio(busyPreview.plan, bridge);
  check("a refused recording reports the busy message", !busyApply.ok && !busyApply.ok && busyApply.error === "Studio is busy with another change (its Assistant may be working). Try again in a moment.");
  check("a refused recording restores script texts", (await sourceOf("ServerScriptService.BusyScript")) === "print('busy wright')\n"
    && (await propertyOf("Workspace.BusyPart", "Transparency")) === 0.5);

  await dispatch("create_instance", { className: "Folder", parentPath: "Workspace", properties: { Name: "HeldFolder" } });
  await dispatch("create_script", { parentPath: "Workspace.HeldFolder", name: "HeldScript", scriptType: "Script", source: "print('held start')\n" });
  const heldRun = newRun("run-held");
  await addTool(heldRun, "run-held", "write_script", { path: "Workspace.HeldFolder.HeldScript", source: "print('held wright')\n" });
  await addTool(heldRun, "run-held", "delete_instance", { path: "Workspace.HeldFolder" });
  const heldPreview = await previewFor(heldRun, "run-held");
  check("a script held inside a deleted parent previews as undo", heldPreview.preview.items.some((item) => item.action === "edited" && item.state === "undo" && item.path === "Workspace.HeldFolder.HeldScript"));
  if (!heldPreview.preview.items.some((item) => item.action === "edited" && item.state === "undo")) console.log("held items", JSON.stringify(heldPreview.preview.items, null, 2), "plan", JSON.stringify({records: heldPreview.plan.records, expected: heldPreview.plan.expected, held: heldPreview.plan.heldScripts}, null, 2));
  const heldApply = await applyStudio(heldPreview.plan, bridge);
  check("a held script is restored with its first text", heldApply.ok
    && (await sourceOf("Workspace.HeldFolder.HeldScript")) === "print('held start')\n");

  await dispatch("create_script", { parentPath: "ServerScriptService", name: "CardScript", scriptType: "Script", source: "print('card start')\n" });
  const cardRun = newRun("run-card");
  await addTool(cardRun, "run-card", "write_script", { path: "ServerScriptService.CardScript", source: "print('card one')\n" });
  await addTool(cardRun, "run-card", "write_script", { path: "ServerScriptService.CardScript", source: "print('card two')\n" });
  mockInternals.resolvePath("ServerScriptService.CardScript")!.source = "print('card one')\n";
  const cardPreview = await previewFor(cardRun, "run-card");
  const cardItem = cardPreview.preview.items.find((item) => item.path === "ServerScriptService.CardScript");
  check("a script at the first edit's text is still undo", cardItem?.state === "undo");
  if (cardItem?.state !== "undo") console.log("card items", JSON.stringify(cardPreview.preview.items, null, 2), "plan", JSON.stringify({records: cardPreview.plan.records, expected: cardPreview.plan.expected, writes: cardPreview.plan.scriptWrites}, null, 2));
  const cardApply = await applyStudio(cardPreview.plan, bridge);
  check("a per-card-reverted script ends at its original text", cardApply.ok && (await sourceOf("ServerScriptService.CardScript")) === "print('card start')\n");

  const luauRun = newRun("run-luau");
  await addTool(luauRun, "run-luau", "run_luau", { code: "return 1", target: "edit" });
  await addTool(luauRun, "run-luau", "run_luau", { code: "return 2", target: "edit" });
  appendToolEvent(luauRun, "run-luau", "create_instance", { className: "Part", parentPath: "Workspace" }, {
    ok: false,
    error: "Studio stopped answering",
    indeterminate: true,
  });
  const luauPreview = await previewFor(luauRun, "run-luau");
  const luauItem = luauPreview.preview.items.find((item) => item.detail === "run_luau");
  const indeterminateItem = luauPreview.preview.items.find((item) => item.detail === "create_instance");
  check("edit-target run_luau is unsupported other with a count", luauItem?.state === "unsupported" && luauItem.action === "other" && luauItem.count === 2
    && luauItem.reason === "Wright has no record of what this changed");
  check("an indeterminate failure is its own unsupported item", indeterminateItem?.state === "unsupported" && indeterminateItem.count === undefined
    && indeterminateItem.reason === "It may not have finished, so Wright cannot tell what it changed");

  await dispatch("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "LegacyPart", Transparency: 0 } });
  await dispatch("create_script", { parentPath: "ServerScriptService", name: "LegacyExisting", scriptType: "Script", source: "print('legacy start')\n" });
  const legacyRun = newRun("run-legacy");
  await addTool(legacyRun, "run-legacy", "write_script", { path: "ServerScriptService.LegacyExisting", source: "print('legacy edit')\n" }, true);
  await addTool(legacyRun, "run-legacy", "create_script", { parentPath: "ServerScriptService", name: "LegacyCreated", scriptType: "Script", source: "print('legacy created')\n" }, true);
  await addTool(legacyRun, "run-legacy", "create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "LegacyCreatedPart" } }, true);
  await addTool(legacyRun, "run-legacy", "set_property", { path: "Workspace.LegacyPart", property: "Transparency", value: 0.5 }, true);
  const legacyPreview = await previewFor(legacyRun, "run-legacy");
  const legacyScript = legacyPreview.preview.items.find((item) => item.path === "ServerScriptService.LegacyExisting");
  const legacyCreatedScript = legacyPreview.preview.items.find((item) => item.path === "ServerScriptService.LegacyCreated");
  const legacyCreatedPart = legacyPreview.preview.items.find((item) => item.path === "Workspace.LegacyCreatedPart");
  const legacyProperty = legacyPreview.preview.items.find((item) => item.detail === "set_property");
  check("legacy script and creation changes remain undoable", legacyScript?.state === "undo" && legacyCreatedScript?.state === "undo" && legacyCreatedPart?.state === "undo");
  if (legacyScript?.state !== "undo" || legacyCreatedScript?.state !== "undo" || legacyCreatedPart?.state !== "undo") console.log("legacy items", JSON.stringify(legacyPreview.preview.items, null, 2), "plan", JSON.stringify({records: legacyPreview.plan.records, expected: legacyPreview.plan.expected, writes: legacyPreview.plan.scriptWrites}, null, 2));
  check("a legacy property change is unsupported", legacyProperty?.state === "unsupported" && legacyProperty.action === "other");

  const noStudioRun = newRun("run-no-studio");
  await addTool(noStudioRun, "run-no-studio", "set_property", { path: "Workspace.LegacyPart", property: "Transparency", value: 0.7 });
  appendToolEvent(noStudioRun, "run-no-studio", "create_instance", { className: "Part" }, { ok: false, error: "lost", indeterminate: true });
  const throwingStudio: RewindStudio = { dispatch: async () => { throw new Error("dispatch happened"); } };
  const noStudioPreview = await previewFor(noStudioRun, "run-no-studio", "turn", throwingStudio, "closed");
  check("studio null leaves supported changes unknown and unsupported unchanged", noStudioPreview.preview.items.some((item) => item.state === "unknown" && item.reason === "Not checked")
    && noStudioPreview.preview.items.some((item) => item.state === "unsupported"));

  const operationRun = "run-operation-metadata";
  const operationCheck = async (name: string, params: ToolParams): Promise<void> => {
    const result = await executeTool(name, params, operationRun);
    const undo = result.ok && result.operation?.undo;
    check(`${name} reports committed undo metadata`, result.ok && !!undo && typeof undo === "object" && (undo as { outcome?: unknown }).outcome === "committed");
    if (!result.ok || !undo) console.log(`${name} operation result`, JSON.stringify(result));
  };
  await operationCheck("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "OperationPart", Anchored: true, Transparency: 0 } });
  await operationCheck("set_property", { path: "Workspace.OperationPart", property: "Transparency", value: 0.5 });
  await operationCheck("reparent_instance", { path: "Workspace.OperationPart", newParentPath: "Workspace.MoveHome", newName: "OperationMoved" });
  await operationCheck("transform_instance", { path: "Workspace.MoveHome.OperationMoved", position: [2, 3, 4] });
  await operationCheck("create_script", { parentPath: "ServerScriptService", name: "OperationScript", scriptType: "Script", source: "print('operation')\n" });
  await operationCheck("write_script", { path: "ServerScriptService.OperationScript", source: "print('operation write')\n" });
  await operationCheck("patch_script", { path: "ServerScriptService.OperationScript", patches: [{ old: "write", new: "patched" }] });
  await operationCheck("create_ui_tree", { parentPath: "StarterGui", tree: { class: "ScreenGui", name: "OperationGui", children: [] } });
  await operationCheck("batch_ops", { ops: [{ id: "part", tool: "create_instance", params: { className: "Part", parentPath: "Workspace", properties: { Name: "OperationBatchPart" } } }] });
  await operationCheck("insert_asset", { assetId: 44, parentPath: "Workspace" });
  await operationCheck("install_module", { id: "rewindhosttest" });
  await operationCheck("run_luau", { code: "return 1", target: "edit" });
  await operationCheck("delete_instance", { path: "Workspace.MoveHome.OperationMoved" });

  mock.close();
  await bridge.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("rewind smoke crashed:", error);
  process.exit(1);
});
