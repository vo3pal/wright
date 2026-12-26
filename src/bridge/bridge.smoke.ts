import { StudioBridge } from "./studioBridge.js";
import { MockStudio } from "./mockStudio.js";
import type { CommandResult } from "./protocol.js";
import type { ToolParams } from "../agent/types.js";
import { createRobloxTools } from "../tools/roblox/index.js";
import { createWriteTools } from "../tools/roblox/write-tools.js";

/**
 * End-to-end bridge test WITHOUT the LLM or Studio. Boots a StudioBridge,
 * connects the MockStudio client, and exercises every command over the real
 * WebSocket wire, asserting the structured results.
 */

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

function dataObj(r: CommandResult): Record<string, unknown> {
  return (r.data ?? {}) as Record<string, unknown>;
}

async function main(): Promise<void> {
  const bridge = new StudioBridge({ port: 3999, commandTimeoutMs: 5000 });
  await bridge.start();

  const mock = new MockStudio({ placeName: "SmokePlace" });
  await mock.connect(bridge.url);
  const hello = await bridge.waitForPlugin(3000);
  check("plugin connects and sends hello", hello.placeName === "SmokePlace");
  check("bridge reports connected", bridge.connected);

  // create_instance under Workspace
  const created = await bridge.dispatch("create_instance", {
    className: "Part",
    parentPath: "Workspace",
    properties: { Name: "Platform", Anchored: true },
  });
  check("create_instance succeeds", created.success);
  check(
    "create_instance returns full path",
    dataObj(created).path === "Workspace.Platform",
  );

  // set_property
  const setProp = await bridge.dispatch("set_property", {
    path: "Workspace.Platform",
    property: "Anchored",
    value: false,
  });
  check("set_property succeeds", setProp.success);

  const props = await bridge.dispatch("get_properties", {
    path: "Workspace.Platform",
  });
  check("get_properties reflects set value", dataObj(props).Anchored === false);

  // Facing is reported in world space; local offsets follow the pivot axes.
  const rotated = await bridge.dispatch("transform_instance", {
    path: "Workspace.Platform", position: [10, 5, 6], rotation: [0, 90, 0],
  });
  const facing = (dataObj(rotated).transform ?? {}) as {forward?: number[]};
  check("transform_instance yaw 90 faces world -X", rotated.success && Math.abs((facing.forward?.[0] ?? 0) + 1) < 1e-6);
  await bridge.dispatch("transform_instance", {path: "Workspace.Platform", position: [0, 0, -2], space: "local"});
  const scopedProps = await bridge.dispatch("get_properties", {path: "Workspace.Platform", properties: ["__transform"]});
  const scopedTransform = dataObj(scopedProps).__transform as {position?: number[]};
  check("local forward translation follows rotated facing", Math.abs((scopedTransform.position?.[0] ?? 0) - 8) < 1e-6);
  check("scoped property reads omit unrequested values", Object.keys(dataObj(scopedProps)).join(",") === "__transform");
  const vertical = await bridge.dispatch("transform_instance", {path: "Workspace.Platform", lookAt: [8, 20, 6]});
  const verticalFacing = (dataObj(vertical).transform ?? {}) as {forward?: number[]};
  check("lookAt handles a vertical target", vertical.success && Math.abs((verticalFacing.forward?.[1] ?? 0) - 1) < 1e-6);
  const invalidLookAt = await bridge.dispatch("transform_instance", {path: "Workspace.Platform", lookAt: [8, 5, 6]});
  check("lookAt rejects a target at the pivot", !invalidLookAt.success);
  const transformTool = createRobloxTools(bridge).find((tool) => tool.name === "transform_instance")!;
  check("transform tool rejects conflicting orientation inputs", !!transformTool.validate?.({path: "Workspace.Platform", rotation: [0, 0, 0], lookAt: [0, 0, -1]}));
  await bridge.dispatch("create_instance", {className: "Model", parentPath: "Workspace", properties: {Name: "Assembly"}});
  await bridge.dispatch("create_instance", {className: "Part", parentPath: "Workspace.Assembly", properties: {Name: "Child", CFrame: {position: [0, 0, -2], rotation: [0, 0, 0]}}});
  const modelMove = await bridge.dispatch("transform_instance", {path: "Workspace.Assembly", position: [20, 0, 0], rotation: [0, 90, 0]});
  const childProps = await bridge.dispatch("get_properties", {path: "Workspace.Assembly.Child", properties: ["__transform"]});
  const childTransform = dataObj(childProps).__transform as {position?: number[]};
  check("model pivot moves descendants with their relative geometry", modelMove.success && Math.abs((childTransform.position?.[0] ?? 0) - 18) < 1e-6);

  // create_script + read_script round-trip with exact whitespace
  const src = "local x = 1\n  print(x)\n";
  const createdScript = await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "Main",
    scriptType: "Script",
    source: src,
  });
  check("create_script succeeds", createdScript.success);
  check(
    "create_script path correct",
    dataObj(createdScript).path === "ServerScriptService.Main",
  );

  const read = await bridge.dispatch("read_script", {
    path: "ServerScriptService.Main",
  });
  check("read_script returns exact source", dataObj(read).source === src);
  const scriptProps = await bridge.dispatch("get_properties", {path: "ServerScriptService.Main"});
  check("script snapshots exclude Source by default", !("Source" in dataObj(scriptProps)));
  const explicitSource = await bridge.dispatch("get_properties", {path: "ServerScriptService.Main", properties: ["Source"], includeSource: true});
  check("explicit Source reads preserve exact text", dataObj(explicitSource).Source === src);

  // patch_script
  const patched = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.Main",
    patches: [{ old: "local x = 1", new: "local x = 42" }],
  });
  check("patch_script succeeds", patched.success);
  const read2 = await bridge.dispatch("read_script", {
    path: "ServerScriptService.Main",
  });
  check(
    "patch_script applied",
    String(dataObj(read2).source).includes("local x = 42"),
  );

  // patch_script failure when target missing
  const badPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.Main",
    patches: [{ old: "does-not-exist", new: "y" }],
  });
  check("patch_script reports missing target", !badPatch.success);

  // grep across all scripts (Main currently contains "local x = 42\n  print(x)\n")
  const grepped = await bridge.dispatch("grep", { query: "print" });
  const grepData = dataObj(grepped) as {
    matches?: Array<{ path: string; line: number; text: string }>;
  };
  check("grep succeeds", grepped.success);
  check(
    "grep finds the print line with correct path + line",
    Array.isArray(grepData.matches) &&
      grepData.matches.some(
        (m) => m.path === "ServerScriptService.Main" && m.line === 2,
      ),
  );

  // grep is case-insensitive by default
  const grepCase = await bridge.dispatch("grep", { query: "PRINT" });
  check(
    "grep is case-insensitive by default",
    Array.isArray((dataObj(grepCase) as { matches?: unknown[] }).matches) &&
      ((dataObj(grepCase) as { matches: unknown[] }).matches.length ?? 0) >= 1,
  );

  // grep scoped to a subtree + a no-match query
  const grepScoped = await bridge.dispatch("grep", {
    query: "print",
    path: "ReplicatedStorage",
  });
  check(
    "grep scoped to empty subtree returns no matches",
    (dataObj(grepScoped) as { matches: unknown[] }).matches.length === 0,
  );
  const grepNone = await bridge.dispatch("grep", { query: "zzz-no-such-text" });
  check(
    "grep returns no matches for absent text",
    (dataObj(grepNone) as { matches: unknown[] }).matches.length === 0,
  );
  const grepMissingQuery = await bridge.dispatch("grep", {});
  check("grep without query errors", !grepMissingQuery.success);

  // write_script full replace
  const rewritten = await bridge.dispatch("write_script", {
    path: "ServerScriptService.Main",
    source: "print('done')\n",
  });
  check("write_script succeeds", rewritten.success);

  // get_tree
  const tree = await bridge.dispatch("get_tree", { path: "Workspace", depth: 2 });
  const treeData = dataObj(tree) as { children?: unknown[] };
  check(
    "get_tree includes created child",
    Array.isArray(treeData.children) && treeData.children.length >= 1,
  );

  // get_children
  const children = await bridge.dispatch("get_children", { path: "Workspace" });
  check(
    "get_children lists Platform",
    Array.isArray(children.data) &&
      (children.data as Array<{ name: string }>).some(
        (c) => c.name === "Platform",
      ),
  );

  // delete_instance
  const deleted = await bridge.dispatch("delete_instance", {
    path: "Workspace.Platform",
  });
  check("delete_instance succeeds", deleted.success);
  const afterDelete = await bridge.dispatch("get_children", {
    path: "Workspace",
  });
  check(
    "instance removed after delete",
    Array.isArray(afterDelete.data) &&
      !(afterDelete.data as Array<{ name: string }>).some(
        (c) => c.name === "Platform",
      ),
  );

  // unknown command + missing path errors
  const unknown = await bridge.dispatch("frobnicate", {});
  check("unknown command returns error", !unknown.success);
  const missing = await bridge.dispatch("get_properties", { path: "Nope.Missing" });
  check("missing instance returns error", !missing.success);

  // ── Contextual Shorthands ──────────────────────────────────────────────────
  const shorthandFrame = await bridge.dispatch("create_instance", {
    className: "ScrollingFrame",
    parentPath: "StarterGui",
    properties: {
      Name: "ShorthandFrame",
      CanvasSize: [0, 500],
      AnchorPoint: [0.5, 0.5],
    },
  });
  check("create_instance with contextual shorthands succeeds", shorthandFrame.success);

  const shorthandProps = await bridge.dispatch("get_properties", {
    path: "StarterGui.ShorthandFrame",
  });
  const spData = dataObj(shorthandProps);
  check(
    "CanvasSize resolved to UDim2",
    spData.CanvasSize !== undefined &&
      typeof spData.CanvasSize === "object" &&
      (spData.CanvasSize as any).ys === 0 &&
      (spData.CanvasSize as any).yo === 500
  );
  check(
    "AnchorPoint resolved to Vector2",
    spData.AnchorPoint !== undefined &&
      typeof spData.AnchorPoint === "object" &&
      (spData.AnchorPoint as any).x === 0.5 &&
      (spData.AnchorPoint as any).y === 0.5
  );

  // ── patch_script edge cases ────────────────────────────────────────────────

  // tab character in old/new (the literal-tab-in-JSON bug from real agent logs)
  const tabSrc = "local x = 1\n\treturn x\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "TabTest",
    scriptType: "Script",
    source: tabSrc,
  });
  const tabPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.TabTest",
    patches: [{ old: "\treturn x", new: "\treturn 42" }],
  });
  check("patch_script handles tab in old/new", tabPatch.success);
  const tabRead = await bridge.dispatch("read_script", { path: "ServerScriptService.TabTest" });
  check("patch_script tab patch applied correctly",
    String(dataObj(tabRead).source).includes("\treturn 42"));
  const staleWrite = await bridge.dispatch("write_script", {
    path: "ServerScriptService.TabTest", expectedSource: "outdated source", source: "return 0",
  });
  const afterStaleWrite = await bridge.dispatch("read_script", { path: "ServerScriptService.TabTest" });
  check("compare-and-swap write rejects a changed script",
    !staleWrite.success && dataObj(afterStaleWrite).source === dataObj(tabRead).source);

  // newline preserved across a multi-line old string
  const nlSrc = "local a = 1\nlocal b = 2\nreturn a + b\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "NlTest",
    scriptType: "Script",
    source: nlSrc,
  });
  const nlPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.NlTest",
    patches: [{ old: "local a = 1\nlocal b = 2", new: "local a = 10\nlocal b = 20" }],
  });
  check("patch_script handles multi-line old string", nlPatch.success);
  const nlRead = await bridge.dispatch("read_script", { path: "ServerScriptService.NlTest" });
  check("patch_script multi-line patch applied correctly",
    String(dataObj(nlRead).source).startsWith("local a = 10\nlocal b = 20"));
  const loosePatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.NlTest",
    patches: [{ old: "local a = 10  \nlocal b = 20", new: "return 0" }],
  });
  const afterLoosePatch = await bridge.dispatch("read_script", { path: "ServerScriptService.NlTest" });
  check("patch_script rejects a whitespace-only approximate match",
    !loosePatch.success && dataObj(afterLoosePatch).source === dataObj(nlRead).source);

  // An exact patch must identify one unambiguous location.
  const dupSrc = "x = 1\nx = 1\nx = 1\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "DupTest",
    scriptType: "Script",
    source: dupSrc,
  });
  const ambiguousPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.DupTest",
    patches: [{ old: "x = 1", new: "x = 9" }],
  });
  const dupRead = await bridge.dispatch("read_script", { path: "ServerScriptService.DupTest" });
  check("patch_script rejects ambiguous text without changing source",
    !ambiguousPatch.success && dataObj(dupRead).source === dupSrc);

  // empty patches array is a no-op success
  const emptyPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.NlTest",
    patches: [],
  });
  check("patch_script with empty patches array succeeds", emptyPatch.success);

  // patch fails when old not found, source unchanged
  const beforeFail = dataObj(
    await bridge.dispatch("read_script", { path: "ServerScriptService.NlTest" })
  ).source;
  const failPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.NlTest",
    patches: [{ old: "DOES_NOT_EXIST", new: "y" }],
  });
  check("patch_script not-found returns error", !failPatch.success);
  const afterFail = dataObj(
    await bridge.dispatch("read_script", { path: "ServerScriptService.NlTest" })
  ).source;
  check("patch_script not-found leaves source unchanged", beforeFail === afterFail);

  // atomic rollback: first pair valid, second pair invalid — source must be unchanged
  const atomicSrc = "AAA\nBBB\nCCC\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "AtomicTest",
    scriptType: "Script",
    source: atomicSrc,
  });
  const atomicFail = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.AtomicTest",
    patches: [
      { old: "AAA", new: "aaa" },
      { old: "MISSING", new: "xxx" },
    ],
  });
  check("patch_script atomic: fails when second pair missing", !atomicFail.success);
  const atomicRead = await bridge.dispatch("read_script", { path: "ServerScriptService.AtomicTest" });
  check("patch_script atomic: first pair NOT applied when second fails",
    dataObj(atomicRead).source === atomicSrc);

  // unicode in source round-trips correctly
  const uniSrc = "local msg = \"héllo wörld\"\nprint(msg)\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "UniTest",
    scriptType: "Script",
    source: uniSrc,
  });
  const uniPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.UniTest",
    patches: [{ old: "héllo wörld", new: "goodbye" }],
  });
  check("patch_script handles unicode characters", uniPatch.success);

  // ── read_script range edge cases ──────────────────────────────────────────

  const rangeSrc = "line1\nline2\nline3\nline4\nline5\n";
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService",
    name: "RangeTest",
    scriptType: "Script",
    source: rangeSrc,
  });

  // read exact middle range
  const rangeRead = await bridge.dispatch("read_script", { path: "ServerScriptService.RangeTest" });
  const fullSource = String(dataObj(rangeRead).source);
  // slice is done TS-side so we test formatScriptSource indirectly via the tool execute
  const lines = fullSource.split("\n");
  check("read_script source has correct line count", lines.length >= 5);
  check("read_script line 2 content correct", lines[1] === "line2");
  check("read_script line 5 content correct", lines[4] === "line5");

  // ── grep edge cases ────────────────────────────────────────────────────────

  // caseSensitive=true: uppercase query must NOT match lowercase text
  const csScript = await bridge.dispatch("create_script", {
    parentPath: "ReplicatedStorage",
    name: "CaseSensTest",
    scriptType: "ModuleScript",
    source: "local lower = true\n",
  });
  check("create cs test script", csScript.success);

  const grepCsHit = await bridge.dispatch("grep", { query: "lower", caseSensitive: true });
  const grepCsMiss = await bridge.dispatch("grep", { query: "LOWER", caseSensitive: true });
  check("grep caseSensitive=true hits exact case",
    ((dataObj(grepCsHit) as { matches: unknown[] }).matches.length ?? 0) >= 1);
  check("grep caseSensitive=true misses wrong case",
    (dataObj(grepCsMiss) as { matches: unknown[] }).matches.length === 0);

  // grep query with regex special chars treated as plain text
  const regexScript = await bridge.dispatch("create_script", {
    parentPath: "ReplicatedStorage",
    name: "RegexTest",
    scriptType: "ModuleScript",
    source: "local t = {1, 2, 3}\nprint(t[1])\n",
  });
  check("create regex test script", regexScript.success);
  const grepRegex = await bridge.dispatch("grep", { query: "t[1]" });
  check("grep treats query as plain text (not regex)",
    ((dataObj(grepRegex) as { matches: unknown[] }).matches ?? []).length >= 1);

  // grep on a script with empty source
  await bridge.dispatch("create_script", {
    parentPath: "ReplicatedStorage",
    name: "EmptyScript",
    scriptType: "ModuleScript",
    source: "",
  });
  const grepEmpty = await bridge.dispatch("grep", { query: "anything", path: "ReplicatedStorage.EmptyScript" });
  check("grep on empty-source script returns no matches",
    (dataObj(grepEmpty) as { matches: unknown[] }).matches.length === 0);

  // ── New Playtest Guard & Auto-diagnostics Tests ──────────────────────────────
  const tools = createRobloxTools(bridge);
  const writeTool = tools.find((t) => t.name === "write_script");
  const readTool = tools.find((t) => t.name === "read_script");
  const createInstanceTool = tools.find((t) => t.name === "create_instance");
  const setPropertyTool = tools.find((t) => t.name === "set_property");
  const uiTreeTool = tools.find((t) => t.name === "create_ui_tree");
  const batchTool = tools.find((t) => t.name === "batch_ops");
  const multiTool = tools.find((t) => t.name === "multi");
  // Exercise the model-facing tools over the real JSON/WebSocket transport.
  // Section spacing, CRLF, tabs, comments, and multiline callbacks must survive
  // both whole-source writes and exact patches without being condensed.
  const readableSource = [
    'local Players = game:GetService("Players")',
    "",
    "local config = {",
    "\tDebug = true,",
    "\tMaxRetries = 4,",
    "}",
    "",
    "-- Connect after configuration is ready.",
    "Players.PlayerAdded:Connect(function(player)",
    "\tif config.Debug then",
    "\t\tprint(player.Name)",
    "\tend",
    "end)",
    "",
  ].join("\r\n");
  const readableCreate = await tools.find((tool) => tool.name === "create_script")?.execute({
    parentPath: "ServerScriptService", name: "Readable", scriptType: "Script", source: readableSource,
  });
  const readableRead = await bridge.dispatch("read_script", { path: "ServerScriptService.Readable" });
  check("create_script tool preserves blank lines, CRLF, tabs and multiline callbacks exactly",
    typeof readableCreate === "object" && readableCreate?.ok === true && dataObj(readableRead).source === readableSource);
  const oldBody = "\t\tprint(player.Name)";
  const newBody = '\t\tlocal name = player.Name\r\n\r\n\t\tprint("Joined:", name)';
  const readablePatch = await tools.find((tool) => tool.name === "patch_script")?.execute({
    path: "ServerScriptService.Readable", patches: [{ old: oldBody, new: newBody }],
  });
  const expectedReadable = readableSource.replace(oldBody, newBody);
  const readableAfterPatch = await bridge.dispatch("read_script", { path: "ServerScriptService.Readable" });
  check("patch_script tool preserves replacement formatting and all untouched whitespace exactly",
    typeof readablePatch === "object" && readablePatch?.ok === true && dataObj(readableAfterPatch).source === expectedReadable);
  const readableWrite = await writeTool?.execute({
    path: "ServerScriptService.Readable", source: expectedReadable + "\r\n-- Ready.\r\n",
    expectedRevision: String(dataObj(readableAfterPatch).sourceRevision),
  });
  const readableAfterWrite = await bridge.dispatch("read_script", { path: "ServerScriptService.Readable" });
  check("write_script tool preserves full readable source exactly",
    typeof readableWrite === "object" && readableWrite?.ok === true && dataObj(readableAfterWrite).source === expectedReadable + "\r\n-- Ready.\r\n");
  const longSource = Array.from({ length: 700 }, (_, index) => `-- line ${index + 1}`).join("\n");
  await bridge.dispatch("create_script", {
    parentPath: "ServerScriptService", name: "LongRead", scriptType: "Script", source: longSource,
  });
  const readContext = {
    signal: new AbortController().signal, sessionId: "smoke", runId: "long-read",
    turn: 1, toolCallId: "read-311", ordinal: 1,
  };
  const longRead = await readTool?.execute({
    path: "ServerScriptService.LongRead", startLine: 1, endLine: 311,
  }, readContext) as { ok: boolean; display?: string; data?: { source?: string } } | undefined;
  check("read_script transparently assembles a 311-line request",
    longRead?.ok === true && longRead.data?.source?.split("\n").length === 311 &&
    longRead.data.source.endsWith("-- line 311"));
  const clippedRead = await readTool?.execute({
    path: "ServerScriptService.LongRead", startLine: 1, endLine: 900,
  }, { ...readContext, toolCallId: "read-900" }) as { ok: boolean; display?: string; data?: { source?: string } } | undefined;
  check("read_script clearly marks a bounded long request",
    clippedRead?.ok === true && clippedRead.data?.source?.split("\n").length === 600 &&
    clippedRead.display?.includes("continue at line 601") === true);
  check("generic property tool refuses script Source",
    setPropertyTool?.validate?.({ path: "ReplicatedStorage.SoundBank", property: "Source", value: "return {}" })
      ?.includes("cannot edit Source") === true);
  check("generic creation tool refuses script Source",
    createInstanceTool?.validate?.({ className: "ModuleScript", parentPath: "ReplicatedStorage", properties: { Source: "return {}" } })
      ?.includes("properties.Source") === true);

  // ── Held rewrites: a rewrite of unread lines is kept, never thrown away ──
  {
    type Result = { ok: boolean; code?: string; error?: string; display?: string };
    const createTool = tools.find((tool) => tool.name === "create_script")!;
    const write = writeTool!;
    const read = readTool!;
    const context = (runId: string, toolCallId: string) => ({ signal: new AbortController().signal, sessionId: "smoke", runId, turn: 1, toolCallId, ordinal: 1 });
    const sourceOf = async (path: string) => String(dataObj(await bridge.dispatch("read_script", { path })).source);
    const path = "ServerScriptService.HeldRewrite";
    const original = Array.from({ length: 40 }, (_, index) => `local v${index + 1} = ${index + 1}`).join("\n") + "\n";
    await createTool.execute({ parentPath: "ServerScriptService", name: "HeldRewrite", scriptType: "Script", source: original }, context("own-run", "create"));
    const ownRewrite = original.replace("local v5 = 5\n", "local v5 = 50\n");
    const own = await write.execute({ path, source: ownRewrite }, context("own-run", "write")) as Result;
    check("a script the run created counts as read for its rewrite", own.ok && await sourceOf(path) === ownRewrite);

    const rewrite = ownRewrite.replace("local v30 = 30\n", "local v30 = 300\n");
    const held = await write.execute({ path, source: rewrite }, context("held-run", "w1")) as Result;
    check("in a later run, a rewrite of unread lines is held and shows them, and nothing is saved",
      !held.ok && held.code === "rewrite_held" && held.error!.startsWith("Held, not saved yet") &&
      held.error!.includes("\n30: local v30 = 30") && !held.error!.includes("\n31: ") && await sourceOf(path) === ownRewrite);
    check("write_script takes exactly one of source and useHeldSource",
      write.validate?.({ path }) != null && write.validate?.({ path, source: "x", useHeldSource: true }) != null &&
      write.validate?.({ path, useHeldSource: true }) === null && write.validate?.({ path, source: "" }) === null);
    const saved = await write.execute({ path, useHeldSource: true }, context("held-run", "w2")) as Result;
    check("useHeldSource saves the held rewrite without the source being sent again", saved.ok && await sourceOf(path) === rewrite);
    const nothing = await write.execute({ path, useHeldSource: true }, context("held-run", "w3")) as Result;
    check("a saved rewrite is no longer held", !nothing.ok && nothing.code === "no_held_source");

    await read.execute({ path, startLine: 1, endLine: 10 }, context("partial-run", "r1"));
    const partial = rewrite.replace("local v5 = 50\n", "local v5 = 5\n").replace("local v20 = 20\n", "local v20 = 200\n");
    const partialHeld = await write.execute({ path, source: partial }, context("partial-run", "w1")) as Result;
    check("after a partial read, only the unread changed lines are shown",
      partialHeld.code === "rewrite_held" && partialHeld.error!.includes("\n20: local v20 = 20") && !partialHeld.error!.includes("\n5: "));
    const resent = await write.execute({ path, source: partial }, context("partial-run", "w2")) as Result;
    check("sending the same source again after a hold also saves it", resent.ok && await sourceOf(path) === partial);

    const later = partial.replace("local v12 = 12\n", "local v12 = 120\n");
    await write.execute({ path, source: later }, context("stale-run", "w1"));
    const external = partial.replace("local v1 = 1\n", "local v1 = 1 -- edited in Studio\n");
    await bridge.dispatch("write_script", { path, source: external });
    const stale = await write.execute({ path, useHeldSource: true }, context("stale-run", "w2")) as Result;
    check("a script edited after the hold is not overwritten: it is held again with its current lines",
      stale.code === "rewrite_held" && stale.error!.includes("changed in Studio") && stale.error!.includes("-- edited in Studio") && await sourceOf(path) === external);

    const largePath = "ServerScriptService.HeldLarge";
    const large = Array.from({ length: 400 }, (_, index) => `local value${String(index + 1).padStart(3, "0")} = "${"x".repeat(24)}"`).join("\n") + "\n";
    await bridge.dispatch("create_script", { parentPath: "ServerScriptService", name: "HeldLarge", scriptType: "Script", source: large });
    const largeRewrite = large.replaceAll('"x', '"y');
    const first = await write.execute({ path: largePath, source: largeRewrite }, context("large-run", "w0")) as Result;
    check("a long held list is shown in part, names the rest, and fits one result",
      first.code === "rewrite_held" && first.error!.includes("are not shown here") && first.error!.length < 8_000);
    let attempts = 0;
    let confirm = first;
    while (!confirm.ok && confirm.code === "rewrite_held" && attempts < 6) {
      attempts++;
      confirm = await write.execute({ path: largePath, useHeldSource: true }, context("large-run", `w${attempts}`)) as Result;
    }
    check("confirming again pages through the rest and then saves", confirm.ok && attempts <= 4 && await sourceOf(largePath) === largeRewrite);

    const legacy = await write.execute({ path, source: "print(1)" }) as Result;
    check("without a tool context, an unread rewrite is still refused", !legacy.ok && legacy.code === "unread_script");
  }

  check("initial studioMode is edit", bridge.studioMode === "edit");
  mock.changeModeWithoutReconnect("run");
  const transitionRead = await bridge.dispatch("get_children", { path: "StarterGui" });
  const transitionMutation = await bridge.dispatch("create_instance", {
    className: "Folder", parentPath: "Workspace", properties: { Name: "MustNotAppear" },
  });
  const transitionMode = await bridge.dispatch("get_studio_mode");
  check("read-only inspection survives a Studio mode transition", transitionRead.success);
  check("mutation remains blocked across a Studio mode transition", !transitionMutation.success);
  check("mode inspection resynchronizes the host", transitionMode.success && bridge.studioMode === "run");
  mock.changeModeWithoutReconnect("edit");
  const editModeAgain = await bridge.dispatch("get_studio_mode");
  check("mode inspection returns to edit without reconnect", editModeAgain.success && bridge.studioMode === "edit");

  // Dispatch playtest start and verify mode updates
  const playtestStart = await bridge.dispatch("start_playtest_session", { mode: "run" });
  check("start playtest succeeds", playtestStart.success);
  check("studioMode updates to run", bridge.studioMode === "run");

  // Attempt write_script tool during playtest -> should fail via guard
  if (writeTool) {
    const playtestErrResult = (await writeTool.execute({
      path: "ServerScriptService.Main",
      source: "print('should fail')",
    })) as { ok: boolean; error?: string; display?: string; code?: string; data?: { mode?: string; targetVerified?: boolean } };
    check("mutations are blocked during playtest", !playtestErrResult.ok);
    check(
      "mutations name the running playtest and how to stop it",
      playtestErrResult.code === "playtest_active" &&
      playtestErrResult.data?.mode !== "edit" &&
      String(playtestErrResult.error).includes("stop_playtest"),
    );
  }

  // Stop playtest session and verify mode updates back to edit
  const playtestStop = await bridge.dispatch("stop_playtest_session", {});
  check("stop playtest succeeds", playtestStop.success);
  check("studioMode resets to edit", bridge.studioMode === "edit");

  // Successful write_script tool during edit -> should append diagnostics!
  if (writeTool) {
    const observed = await bridge.dispatch("read_script", {path: "ServerScriptService.Main"});
    const successResult = (await writeTool.execute({
      path: "ServerScriptService.Main",
      source: "print('hello diagnostics')",
      expectedRevision: String(dataObj(observed).sourceRevision),
    })) as { ok: boolean; error?: string; display?: string };
    check("mutation succeeds during edit mode", successResult.ok);
    check(
      "successful write_script automatically appends diagnostics report",
      String(successResult.display).includes("Automatic Diagnostics"),
    );
  }

  // A stale script path must fail on the read preflight. The model receives a
  // verified candidate rather than sending a doomed write to Studio.
  await bridge.dispatch("create_script", {
    parentPath: "ReplicatedStorage", name: "SoundBank", scriptType: "ModuleScript",
    source: "return {}",
  });
  if (writeTool) {
    const staleResult = await writeTool.execute({
      path: "ReplicatedStorage.Shared.SoundBank", source: "return { changed = true }",
    }) as { ok: boolean; code?: string; error?: string };
    const sourceCheck = await bridge.dispatch("read_script", { path: "ReplicatedStorage.SoundBank" });
    check("stale script path blocks the mutation and suggests a verified candidate",
      !staleResult.ok && staleResult.code === "script_target_unverified" &&
      String(staleResult.error).includes("edit was not sent") &&
      String(staleResult.error).includes("ReplicatedStorage.SoundBank") &&
      (sourceCheck.data as { source?: string } | undefined)?.source === "return {}");
  }
  let readbacks = 0;
  const mismatchedBridge = {
    dispatch: async (command: string) => ({
      success: true,
      commandId: `fake-${command}`,
      operationId: `fake-${command}`,
      data: command === "read_script"
        ? { source: readbacks++ === 0 ? "old source" : "different source", sourceRevision: "observed-revision" }
        : { path: "ReplicatedStorage.SoundBank" },
    }),
  } as unknown as StudioBridge;
  const verifiedWrite = createWriteTools(mismatchedBridge, undefined, () => null,
    async () => ({ display: "", issues: [] })).find((tool) => tool.name === "write_script");
  const unconfirmed = (await verifiedWrite?.execute({ path: "ReplicatedStorage.SoundBank", source: "new source", expectedRevision: "observed-revision" })) as { ok: boolean; indeterminate?: boolean; code?: string } | undefined;
  // The write happened; a differing readback is a warning, not an unknown outcome.
  check("script write reports a differing Studio readback as a warning",
    unconfirmed?.ok === true && unconfirmed.indeterminate !== true &&
    /differs from what was sent/.test((unconfirmed as { display?: string }).display ?? ""));
  let patchSent = false;
  const patchPreflightBridge = {
    dispatch: async (command: string) => {
      if (command === "patch_script") patchSent = true;
      return { success: true, data: { source: "local score = 10\nreturn score" } };
    },
  } as unknown as StudioBridge;
  const patchPreflightTool = createWriteTools(patchPreflightBridge, undefined, () => null,
    async () => ({ display: "", issues: [] })).find((tool) => tool.name === "patch_script");
  const stalePatch = await patchPreflightTool?.execute({
    path: "ServerScriptService.Score", old: "local score = 9", new: "local score = 11",
  }) as { ok: boolean; code?: string; error?: string } | undefined;
  check("stale patch text is rejected before Studio mutation",
    stalePatch?.ok === false && stalePatch.code === "patch_text_mismatch" &&
    stalePatch.error?.includes("No edit was sent") === true && !patchSent);

  const baselineBefore = dataObj(await bridge.dispatch("read_script", { path: "ServerScriptService.TabTest" })).source;
  const racedPatch = await bridge.dispatch("patch_script", {
    path: "ServerScriptService.TabTest", expectedSource: "stale baseline",
    patches: [{ old: "x", new: "y" }],
  });
  const baselineAfter = dataObj(await bridge.dispatch("read_script", { path: "ServerScriptService.TabTest" })).source;
  check("patch_script rejects a changed baseline without modifying source",
    !racedPatch.success && baselineBefore === baselineAfter);

  // ── Bulk operations smoke tests ───────────────────────────────────────────
  // create_ui_tree
  const uiTreeResult = await bridge.dispatch("create_ui_tree", {
    parentPath: "StarterGui",
    tree: {
      class: "ScreenGui",
      props: { Name: "MockInventory", ResetOnSpawn: false },
      children: {
        Frame: {
          class: "Frame",
          props: { Size: [1, 0, 1, 0] }
        }
      }
    }
  });
  check("create_ui_tree succeeds", uiTreeResult.success);
  check("create_ui_tree returns correct path", dataObj(uiTreeResult).path === "StarterGui.MockInventory");
  check("create_ui_tree has correct instance count", dataObj(uiTreeResult).instanceCount === 2);

  // Models sometimes emit the Roblox-standard className/properties spelling;
  // the plugin accepts it as an equivalent UI-tree node shape.
  const uiAliasResult = await bridge.dispatch("create_ui_tree", {
    parentPath: "StarterGui",
    tree: {
      className: "ScreenGui",
      properties: { Name: "AliasInventory" },
      children: [{ name: "Panel", className: "Frame", properties: { Size: [1, 0, 1, 0] } }],
    },
  });
  check("create_ui_tree accepts className/properties aliases", uiAliasResult.success && dataObj(uiAliasResult).instanceCount === 2);

  // Exact production failure: a nested UIStroke receives props.Color3. Both
  // direct bridge callers and model tools must report canonical Color writes.
  const colorTree = await bridge.dispatch("create_ui_tree", {tree: {
    class: "ScreenGui", name: "ColorTree", children: {Panel: {class: "Frame", children: {Outline: {class: "UIStroke", props: {Color3: "#FF8000"}}}}},
  }});
  check("UIStroke Color3 alias succeeds over the wire", colorTree.success);
  const colorSet = await bridge.dispatch("set_property", {path: "StarterGui.ColorTree.Panel.Outline", property: "Color3", value: {rgb: [0, 255, 0]}});
  check("alias mutation verifies canonical Color", colorSet.success && dataObj(colorSet).property === "Color" &&
    JSON.stringify(dataObj(colorSet).after) === JSON.stringify({Color: {__type: "Color3", r: 0, g: 1, b: 0}}));
  const decal = await bridge.dispatch("create_instance", {className: "Decal", parentPath: "Workspace", properties: {Name: "Tint", Color3: "#FF8000"}});
  check("genuine Decal.Color3 remains valid", decal.success &&
    (dataObj(decal).after as {properties?: {Color3?: unknown}})?.properties?.Color3 != null);
  const badColorTree = await bridge.dispatch("create_ui_tree", {tree: {class: "ScreenGui", name: "BadColorTree", children: {Panel: {class: "Frame", children: {Label: {class: "TextLabel", props: {Color3: "#FF8000"}}}}}}});
  check("ambiguous GUI color fails with usable choices", !badColorTree.success && /TextColor3.*BackgroundColor3/.test(badColorTree.error ?? ""));
  const afterBadColorTree = await bridge.dispatch("get_children", {path: "StarterGui"});
  check("color preflight leaves no partial root", !(afterBadColorTree.data as Array<{name: string}>).some(child => child.name === "BadColorTree"));

  // The agent-side validator must reject a malformed descendant before the
  // bridge mutates Studio. This is the failure mode that used to show a
  // partially-created root followed by "Tree node must be a table".
  if (uiTreeTool) {
    const schema = uiTreeTool.parameters.find((parameter) => parameter.name === "tree")?.schema;
    const childrenSchema = (schema?.properties as { children?: { type?: string; items?: { required?: string[] } } } | undefined)?.children;
    check("UI tree provider schema specifies named classed child nodes",
      childrenSchema?.type === "array" && childrenSchema.items?.required?.includes("class") === true &&
      childrenSchema.items?.required?.includes("name") === true);
    check("UI tree preflight rejects a child without a class",
      uiTreeTool.validate?.({ tree: { class: "ScreenGui", children: [{ name: "Broken" }] } })
        ?.includes("tree.children[Broken].class") === true);
    check("UI tree preflight rejects invalid children and allows duplicate names",
      uiTreeTool.validate?.({ tree: { class: "ScreenGui", children: ["bad"] } })
        ?.includes("must be a UI node object") === true &&
      uiTreeTool.validate?.({ tree: { class: "ScreenGui", children: [
        { name: "Same", class: "Frame" }, { name: "Same", class: "Frame" },
      ] } }) === null);
    const malformedTree = await uiTreeTool.execute({
      parentPath: "StarterGui",
      tree: {
        class: "ScreenGui",
        props: { Name: "RejectedTree" },
        children: { BrokenChild: "not a node" },
      },
    }) as { ok: boolean; error?: string; code?: string };
    const starterGuiChildren = await bridge.dispatch("get_children", { path: "StarterGui" });
    const childNames = ((starterGuiChildren.data ?? []) as Array<{ name?: unknown }>)
      .map((child) => String(child.name));
    check(
      "create_ui_tree reports a precise malformed-descendant error before dispatch",
      !malformedTree.ok && malformedTree.code === "invalid_ui_tree" && String(malformedTree.error).includes("tree.children[BrokenChild]"),
    );
    check("malformed create_ui_tree leaves no partial root in Studio", !childNames.includes("RejectedTree"));
  }

  // batch_ops
  check("batch preflight rejects a missing class before Studio mutation",
    batchTool?.validate?.({ ops: [{ id: "1", tool: "create_instance", params: { parentPath: "StarterGui" } }] })
      ?.includes("ops[0].params.className") === true);
  check("batch preflight routes script edits to verified individual tools",
    batchTool?.validate?.({ ops: [{ id: "1", tool: "write_script", params: { path: "ReplicatedStorage.SoundBank", source: "return {}" } }] })
      ?.includes("individual script tool") === true);
  check("batch preflight blocks generic script Source writes",
    batchTool?.validate?.({ ops: [{ id: "1", tool: "set_property", params: { path: "ReplicatedStorage.SoundBank", property: "Source", value: "return {}" } }] })
      ?.includes("cannot be Source") === true);
  check("multi replaces published DOP tools", !!multiTool && !tools.some((tool) => ["execute_dop", "plan_dop"].includes(tool.name)));
  const batchResult = await bridge.dispatch("batch_ops", {
    ops: [
      { id: "1", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "NPCDir" } } },
      { id: "2", tool: "create_instance", params: { className: "Part", parentPath: "$1", properties: { Name: "GuardPart" } }, after: "1" }
    ]
  });
  check("batch_ops succeeds", batchResult.success);
  check("batch_ops has correct successCount", (batchResult.data as any).successCount === 2);

  const multiResult = await multiTool!.execute({
    label: "Create folder structure",
    code: 'const folder = await tools.create_instance({className: "Folder", parentPath: "ServerScriptService", properties: {Name: "SystemsFolder"}});\nawait tools.create_script({parentPath: folder.data.path, name: "SystemScript", scriptType: "Script", source: "print(1)"});\nreturn folder.data.path;',
  });
  check("multi creates dependent instances through real tools", typeof multiResult === "object" && multiResult.ok);
  const multiTree = await bridge.dispatch("get_children", {path: "ServerScriptService.SystemsFolder"});
  check("multi resolves its returned parent path", multiTree.success && JSON.stringify(multiTree.data).includes("SystemScript"));

  // ── New behavior smoke tests ──────────────────────────────────────────────

  // batch_ops: topo-sort by 'after' — op 2 declared before op 1 but after:1
  const batchTopoResult = await bridge.dispatch("batch_ops", {
    ops: [
      { id: "b2", tool: "create_instance", params: { className: "Part", parentPath: "$b1", properties: { Name: "TopoChild" } }, after: "b1" },
      { id: "b1", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "TopoFolder" } } },
    ]
  });
  check("batch_ops topo-sort: reversed declaration succeeds", batchTopoResult.success);
  check("batch_ops topo-sort: child placed under folder",
    (batchTopoResult.data as any).successCount === 2);

  // batch_ops: $id.SubChild ref concatenation
  const batchRefResult = await bridge.dispatch("batch_ops", {
    ops: [
      { id: "r1", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "RefParent" } } },
      { id: "r2", tool: "create_script", params: { parentPath: "$r1", name: "RefScript", scriptType: "Script", source: "" }, after: "r1" },
    ]
  });
  check("batch_ops $ref resolves to path", batchRefResult.success);

  // batch_ops: failure path returns success:false with summary as error
  const batchFailResult = await bridge.dispatch("batch_ops", {
    ops: [
      { id: "f1", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "FailFolder" } } },
      { id: "f2", tool: "create_instance", params: { className: "Part", parentPath: "Workspace.DoesNotExistAtAll", properties: { Name: "FailPart" } }, after: "f1" },
    ]
  });
  check("batch_ops failure returns success:false", !batchFailResult.success);
  check("batch_ops failure error contains summary",
    typeof batchFailResult.error === "string" && batchFailResult.error.includes("halted at"));

  // batch_ops: circular dependency returns error
  const batchCircResult = await bridge.dispatch("batch_ops", {
    ops: [
      { id: "c1", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace" }, after: "c2" },
      { id: "c2", tool: "create_instance", params: { className: "Folder", parentPath: "Workspace" }, after: "c1" },
    ]
  });
  check("batch_ops circular dependency returns error", !batchCircResult.success);

  const retiredDop = await bridge.dispatch("execute_dop", {plan: {nodes: []}});
  check("retired DOP command is rejected", !retiredDop.success);

  // Simulate play DataModel teardown: plugin disconnects while stop is in-flight.
  // We use start_playtest_session to enter run mode, then close the socket before
  // stop_playtest_session can respond (mimics the real Studio DataModel teardown).
  {
    const startResult2 = await bridge.dispatch("start_playtest_session", { mode: "run" });
    check("start playtest for explicit-stop test", startResult2.success);
    check("studioMode is run before explicit stop", bridge.studioMode === "run");

    // Dispatch stop — close the mock before it can reply
    const stopPromise = bridge.dispatch("stop_playtest_session", {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    mock.close(); // simulates DataModel teardown mid-command

    const stopResult = await stopPromise;
    check("stop_playtest_session returns an explicit result", stopResult.success);
    check("studioMode resets only after explicit inactive result", bridge.studioMode === "edit");
  }

  // mock was closed in the teardown test above — bridge should already be disconnected
  await new Promise((resolve) => setTimeout(resolve, 50));
  check("bridge connected is false after mock close", !bridge.connected);
  check("disconnect does not pretend Studio is editable", bridge.studioMode === "disconnected");

  // Dispatch a command which should queue up
  const queuePromise = bridge.dispatch("get_studio_mode", {});

  // Wait a small moment, then reconnect mock studio
  await new Promise((resolve) => setTimeout(resolve, 200));
  const newMock = new MockStudio({ placeName: "ReconnectedPlace" });
  await newMock.connect(bridge.url);

  // Await the queued command result
  const queuedResult = await queuePromise;
  check("queued command succeeds after reconnect", queuedResult.success);

  newMock.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  const playReconnectMock = new MockStudio({
    placeName: "ReconnectedPlayPlace",
    studioMode: "play",
  });
  await playReconnectMock.connect(bridge.url);
  await bridge.waitForPlugin(3000);
  check("bridge adopts play mode from reconnect hello", bridge.studioMode === "play");

  if (writeTool) {
    const adoptedPlayErr = (await writeTool.execute({
      path: "ServerScriptService.Main",
      source: "print('should also fail')",
    })) as { ok: boolean; error?: string; display?: string };
    check("mutations are blocked after playtest reconnect hello", !adoptedPlayErr.ok);
  }

  playReconnectMock.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  // ── Playtest connection-storm guard ───────────────────────────────────────
  // During a real playtest, Studio runs the plugin in several DataModels (edit +
  // a local server `run` + a local client `play`), all racing for the single
  // bridge slot. A live-playtest owner must NOT be kicked off by another
  // playtest DataModel, or they storm-reconnect forever.
  const runOwner = new MockStudio({ placeName: "RunOwner", studioMode: "run" });
  await runOwner.connect(bridge.url);
  await bridge.waitForPlugin(3000);
  check("run DataModel becomes the playtest owner", bridge.studioMode === "run");

  const playIntruder = new MockStudio({ placeName: "PlayIntruder", studioMode: "play" });
  await playIntruder.connect(bridge.url);
  await new Promise((resolve) => setTimeout(resolve, 200));
  check(
    "second playtest connection does not steal the slot from run owner",
    bridge.studioMode === "run" && bridge.pluginInfo?.placeName === "RunOwner",
  );
  playIntruder.close();
  runOwner.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  // A `play` (client) owner IS upgraded once to the `run` (server) DataModel so
  // we deterministically settle on the more authoritative server connection.
  const playFirst = new MockStudio({ placeName: "PlayFirst", studioMode: "play" });
  await playFirst.connect(bridge.url);
  await bridge.waitForPlugin(3000);
  check("play DataModel owns the slot initially", bridge.studioMode === "play");

  const runUpgrade = new MockStudio({ placeName: "RunUpgrade", studioMode: "run" });
  await runUpgrade.connect(bridge.url);
  await new Promise((resolve) => setTimeout(resolve, 200));
  check(
    "run upgrade takes over from a play owner",
    bridge.studioMode === "run" && bridge.pluginInfo?.placeName === "RunUpgrade",
  );
  playFirst.close();
  runUpgrade.close();

  await bridge.close();

  // Project handoff is a real disconnect, not a stale connected badge. Once
  // idle callers clear the expected project, the currently connected project
  // stays verified and the next disconnected project may claim the slot.
  const handoffEvents: Array<{ event: string; projectId: string }> = [];
  const handoffBridge = new StudioBridge({
    port: 4000,
    commandTimeoutMs: 5_000,
    onConnectionChange: (event, info) => {
      handoffEvents.push({ event, projectId: info.projectId });
    },
  });
  await handoffBridge.start();
  const firstProject = new MockStudio({
    placeName: "FirstProject",
    placeId: 7001,
    projectId: "project:first",
  });
  await firstProject.connect(handoffBridge.url);
  await handoffBridge.waitForPlugin(3_000);

  handoffBridge.selectProject("project:second");
  await new Promise((resolve) => setTimeout(resolve, 50));
  check("project selection truthfully disconnects the old bridge owner", !handoffBridge.connected);
  check(
    "project selection emits a disconnected owner event",
    handoffEvents.at(-1)?.event === "disconnected" && handoffEvents.at(-1)?.projectId === "project:first",
  );

  const secondProject = new MockStudio({
    placeName: "SecondProject",
    placeId: 7002,
    projectId: "project:second",
  });
  await secondProject.connect(handoffBridge.url);
  await handoffBridge.waitForPlugin(3_000);
  check(
    "selected project takes the released bridge slot",
    handoffBridge.connected && handoffBridge.pluginInfo?.projectId === "project:second",
  );

  const candidateProject = new MockStudio({
    placeName: "CandidateProject",
    placeId: 7003,
    projectId: "project:candidate",
  });
  await candidateProject.connect(handoffBridge.url);
  await new Promise((resolve) => setTimeout(resolve, 100));
  check(
    "rejected candidate does not evict the connected project",
    handoffBridge.connected && handoffBridge.pluginInfo?.projectId === "project:second",
  );

  handoffBridge.selectProject(null);
  check(
    "clearing idle selection preserves a verified live project",
    handoffBridge.connected && handoffBridge.targetVerified,
  );

  const idleCandidateProject = new MockStudio({
    placeName: "IdleCandidateProject",
    placeId: 7005,
    projectId: "project:idle-candidate",
  });
  await idleCandidateProject.connect(handoffBridge.url);
  await new Promise((resolve) => setTimeout(resolve, 100));
  check(
    "idle candidate cannot claim selection from a live verified project",
    handoffBridge.pluginInfo?.projectId === "project:second" && handoffBridge.targetVerified,
  );

  candidateProject.close();
  idleCandidateProject.close();
  firstProject.close();
  secondProject.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const newlyIdleProject = new MockStudio({
    placeName: "NewlyIdleProject",
    placeId: 7004,
    projectId: "project:new-idle",
  });
  await newlyIdleProject.connect(handoffBridge.url);
  await handoffBridge.waitForPlugin(3_000);
  check(
    "cleared selection lets a new disconnected project become the owner",
    handoffBridge.pluginInfo?.projectId === "project:new-idle",
  );
  newlyIdleProject.close();
  await handoffBridge.close();

  await oneWindowScenarios();
  await manualPlaytestScenarios();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * One Studio window at a time. Nothing locks the bridge on its own: once the
 * first window closes with no run pinning it, the next place is welcome. A
 * published place is filed by its PlaceId even when the plugin still says
 * `unpublished:` (it looked before Studio set PlaceId), and a playtest's
 * DataModels take the edit window's key.
 */
async function oneWindowScenarios(): Promise<void> {
  let lastConnected: import("./studioBridge.js").ConnectionInfo | null = null;
  const bridge = new StudioBridge({ port: 4006, commandTimeoutMs: 5_000, onConnectionChange: (event, info) => { if (event === "connected") lastConnected = info; } });
  await bridge.start();
  const first = new MockStudio({ placeName: "First", placeId: 0, universeId: 0, projectId: "unpublished:first", projectIdentitySource: "place_attribute" });
  await first.connect(bridge.url);
  await bridge.waitForPlugin(3_000);
  check("an unpublished place is filed under its own identity", bridge.placeKey === "unpublished:first");
  const second = new MockStudio({ placeName: "Second", placeId: 8102, projectId: "place:8102" });
  await second.connect(bridge.url);
  await sleep(100);
  check("a second window stands by while the first is connected", bridge.pluginInfo?.projectId === "unpublished:first");
  first.close();
  await sleep(50);
  await second.connect(bridge.url);
  await bridge.waitForPlugin(3_000);
  check("with nothing running, the next window is accepted once the first closes", bridge.placeKey === "place:8102");
  second.close();
  await sleep(50);

  // While a run pins the place, another place stays out even when the window drops.
  const pinned = new MockStudio({ placeName: "Pinned", placeId: 8103, projectId: "place:8103" });
  await pinned.connect(bridge.url);
  await bridge.waitForPlugin(3_000);
  bridge.selectProject(bridge.activeProjectId);
  pinned.close();
  await sleep(50);
  const intruder = new MockStudio({ placeName: "Intruder", placeId: 8104, projectId: "place:8104" });
  await intruder.connect(bridge.url);
  await sleep(100);
  check("a pinned place keeps the bridge while its window is away", !bridge.connected);
  bridge.selectProject(null);
  intruder.close();
  await sleep(50);

  // The plugin's identity is stale: it says unpublished, but the place reads a PlaceId now.
  const late = new MockStudio({ placeName: "Place1", placeId: 8105, universeId: 9105, projectId: "unpublished:late", projectIdentitySource: "place_attribute", playName: "Game" });
  await late.connect(bridge.url);
  await bridge.waitForPlugin(3_000);
  check("a published place is filed by its PlaceId, whatever the plugin calls it", bridge.placeKey === "place:8105");
  check("the connection says which key it is filed under", (lastConnected as import("./studioBridge.js").ConnectionInfo | null)?.projectKey === "place:8105");
  late.close();
  await bridge.close();
}

/**
 * The user pressed Play in Studio before (or while) asking Wright for work.
 * Wright must see the playtest, be able to stop it, and edit right after,
 * instead of reporting "transitioning" until the agent gives up.
 */
async function manualPlaytestScenarios(): Promise<void> {
  type ToolOut = { ok: boolean; error?: string; display?: string; code?: string; data?: Record<string, unknown> };
  const playBridge = new StudioBridge({ port: 4001, commandTimeoutMs: 5_000 });
  await playBridge.start();
  const tools = new Map(createRobloxTools(playBridge).map((tool) => [tool.name, tool]));
  const run = async (name: string, params: ToolParams = {}) =>
    (await tools.get(name)!.execute(params)) as ToolOut;

  const edit = new MockStudio({ placeName: "ManualPlay" });
  await edit.connect(playBridge.url);
  await playBridge.waitForPlugin(3_000);

  // A playtest launch that never produced a runtime DataModel leaves the host
  // suspecting a playtest. One inactive read used to pin "transitioning" for good.
  await playBridge.dispatch("start_playtest_session", { mode: "play" });
  edit.changeModeWithoutReconnect("edit");
  await playBridge.dispatch("get_playtest_output", { limit: 1 });
  check("stale playtest suspicion reproduces transitioning", playBridge.studioMode === "transitioning");
  const staleStarted = Date.now();
  const staleWrite = await run("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "AfterStale" } });
  check("edit guard settles a stale transitioning state instead of refusing", staleWrite.ok);
  check("settling the stale state does not wait", Date.now() - staleStarted < 2_000);
  check("target is verified edit after settling", playBridge.studioMode === "edit" && playBridge.targetVerified);

  // Studio's own Play button: a runtime DataModel for the same place connects
  // while the verified edit DataModel still owns the bridge.
  const runtime = new MockStudio({ placeName: "ManualPlay", studioMode: "run" });
  await runtime.connect(playBridge.url);
  await sleep(150);
  check("manually started playtest is detected as run mode", playBridge.studioMode === "run");
  check("runtime DataModel owns the bridge during a manual playtest", playBridge.pluginInfo?.studioMode === "run");

  const modeResult = await run("get_studio_mode");
  check("get_studio_mode reports the running playtest", modeResult.ok && modeResult.data?.playtestRunning === true &&
    String(modeResult.display).includes("stop_playtest"));

  const blockedStarted = Date.now();
  const blocked = await run("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "DuringPlay" } });
  check("edits during a manual playtest are refused with stop guidance", !blocked.ok && blocked.code === "playtest_active" &&
    String(blocked.error).includes("stop_playtest"));
  check("refusing during a live playtest does not wait", Date.now() - blockedStarted < 1_000);
  const secondStart = await run("start_playtest", { mode: "run" });
  check("start_playtest explains a playtest is already running", !secondStart.ok && String(secondStart.error).includes("already running"));

  // Stopping: the runtime confirms, then Studio destroys it and the edit
  // DataModel reconnects. stop_playtest waits for that handoff.
  const stopping = run("stop_playtest");
  await sleep(100);
  check("confirmed stop on a runtime owner blocks edits until the edit DataModel returns",
    playBridge.studioMode === "transitioning" && !playBridge.editTargetReady);
  runtime.close();
  await sleep(50);
  await edit.connect(playBridge.url);
  const stopped = await stopping;
  check("stop_playtest stops a playtest Wright did not start", stopped.ok);
  check("stop_playtest reports edits work again", stopped.data?.editReady === true &&
    String(stopped.display).includes("edits work again"));
  check("bridge is back in verified edit mode", playBridge.studioMode === "edit" && playBridge.targetVerified &&
    !playBridge.playtestMayBeActive);
  const afterStop = await run("create_instance", { className: "Part", parentPath: "Workspace", properties: { Name: "AfterPlay" } });
  check("edits work immediately after the manual playtest stops", afterStop.ok);

  // Edit DataModel retrying while the runtime still owns the bridge stays on standby.
  const runtimeAgain = new MockStudio({ placeName: "ManualPlay", studioMode: "play" });
  await runtimeAgain.connect(playBridge.url);
  await sleep(150);
  const editRetry = new MockStudio({ placeName: "ManualPlay" });
  await editRetry.connect(playBridge.url);
  await sleep(150);
  check("edit DataModel cannot take the bridge from a live playtest", playBridge.studioMode === "play");

  runtimeAgain.close();
  editRetry.close();
  edit.close();
  await playBridge.close();
}

main().catch((err) => {
  console.error("smoke test crashed:", err);
  process.exit(1);
});
