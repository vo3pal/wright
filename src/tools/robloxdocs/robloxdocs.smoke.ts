import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RobloxDocsStore, createRobloxDocsTools } from "./index.js";
import { cleanMarkdown, pageText } from "./format.js";
import { queryTokens } from "./indexer.js";
import { buildGuidance } from "../roblox/guidance.js";
import { buildSystemPrompt } from "../../agent/systemPrompt.js";
import type { ToolExecutionContext, ToolResult } from "../../agent/types.js";

const dump = (extra = false) => ({
  Version: 1,
  Classes: [
    { Name: "Instance", Superclass: "<<<ROOT>>>", Tags: ["NotCreatable"], Members: [
      { MemberType: "Property", Name: "Name", ValueType: { Category: "Primitive", Name: "string" }, Security: { Read: "None", Write: "None" } },
      { MemberType: "Function", Name: "FindFirstChild", Parameters: [{ Name: "name", Type: { Category: "Primitive", Name: "string" } }, { Name: "recursive", Type: { Category: "Primitive", Name: "bool" }, Default: "false" }], ReturnType: { Category: "Class", Name: "Instance" }, Security: "None" },
      { MemberType: "Function", Name: "Remove", Parameters: [], ReturnType: { Category: "Primitive", Name: "void" }, Security: "None", Tags: ["Deprecated"] },
    ] },
    { Name: "BasePart", Superclass: "Instance", Tags: ["NotCreatable"], Members: [
      { MemberType: "Property", Name: "Anchored", ValueType: { Category: "Primitive", Name: "bool" }, Security: { Read: "None", Write: "None" } },
      { MemberType: "Event", Name: "Touched", Parameters: [{ Name: "otherPart", Type: { Category: "Class", Name: "BasePart" } }], Security: "None" },
    ] },
    { Name: "Part", Superclass: "BasePart", Members: [] },
    { Name: "TweenService", Superclass: "Instance", Tags: ["NotCreatable", "Service"], Members: [
      { MemberType: "Function", Name: "Create", Parameters: [{ Name: "instance", Type: { Category: "Class", Name: "Instance" } }, { Name: "tweenInfo", Type: { Category: "DataType", Name: "TweenInfo" } }, { Name: "propertyTable", Type: { Category: "Group", Name: "Dictionary" } }], ReturnType: { Category: "Class", Name: "Tween" }, Security: "None" },
    ] },
    { Name: "CoreGuiThing", Superclass: "Instance", Members: [
      { MemberType: "Function", Name: "CreateSecret", Parameters: [], ReturnType: { Category: "Primitive", Name: "void" }, Security: "RobloxScriptSecurity" },
    ] },
    ...(extra ? [{ Name: "BrandNewService", Superclass: "Instance", Tags: ["Service"], Members: [] }] : []),
  ],
  Enums: [{ Name: "EasingStyle", Items: [{ Name: "Linear", Value: 0 }, { Name: "Sine", Value: 1 }] }],
});

const apiDocs = {
  "@roblox/globaltype/TweenService": { documentation: "Used to create <code>Tweens</code> which interpolate properties.", learn_more_link: "https://create.roblox.com/docs/reference/engine/classes/TweenService", code_sample: "" },
  "@roblox/globaltype/TweenService.Create": { documentation: "Creates a new <code>Tween</code>.", params: [{ name: "self", documentation: "x" }], learn_more_link: "https://create.roblox.com/docs/reference/engine/classes/TweenService#Create", code_sample: "local tween = TweenService:Create(part, info, goal)\ntween:Play()" },
  "@roblox/globaltype/BasePart.Anchored": { documentation: "Determines whether physics moves the part.", learn_more_link: "https://create.roblox.com/docs/reference/engine/classes/BasePart#Anchored", code_sample: "" },
  "@roblox/globaltype/BasePart.Touched": { documentation: "Fires when a part touches another part.", learn_more_link: "https://create.roblox.com/docs/reference/engine/classes/BasePart#Touched", code_sample: "" },
  "@roblox/enum/EasingStyle": { documentation: "Controls the motion of a Tween.", learn_more_link: "https://create.roblox.com/docs/reference/engine/enums/EasingStyle", code_sample: "" },
  "@roblox/global/task": { documentation: "Schedules threads.", keys: { wait: "@roblox/global/task.wait" }, learn_more_link: "https://create.roblox.com/docs/reference/engine/libraries/task", code_sample: "" },
  "@roblox/global/task.wait": { documentation: "Yields the current thread without throttling.", params: [{ name: "duration", documentation: "@roblox/global/task.wait/param/0" }], returns: [], learn_more_link: "https://create.roblox.com/docs/reference/engine/libraries/task#wait", code_sample: "" },
  "@roblox/global/task.wait/param/0": { documentation: "Seconds to wait." },
  "@roblox/global/CFrame": { documentation: "A position and orientation.", keys: { lookAt: "@roblox/global/CFrame.lookAt" }, learn_more_link: "https://create.roblox.com/docs/reference/engine/datatypes/CFrame", code_sample: "" },
  "@roblox/global/CFrame.lookAt": { documentation: "Returns a CFrame facing a point.", params: [{ name: "at", documentation: "x" }, { name: "lookAt", documentation: "y" }], returns: [], learn_more_link: "https://create.roblox.com/docs/reference/engine/datatypes/CFrame#lookAt", code_sample: "" },
};

const tweenYaml = `name: TweenService
type: class
summary: |
  Used to create \`Class.Tween|Tweens\`.
description: |
  \`Class.TweenService\` is used to create \`Class.Tween|Tweens\` which
  interpolate the properties of instances.
tags: [NotCreatable, Service]
methods:
  - name: TweenService:Create
    summary: |
      Creates a new \`Class.Tween\`.
    description: |
      The \`propertyTable\` parameter needs to be a dictionary. See
      [Tweens](../../../ui/animation.md) for more.
    parameters:
      - name: instance
        type: Instance
        default:
        summary: The instance to tween.
      - name: tweenInfo
        type: TweenInfo
        default:
        summary: The \`Datatype.TweenInfo\` to be used.
      - name: propertyTable
        type: Dictionary
        default:
        summary: Goal values.
    returns:
      - type: Tween
        summary: The new tween.
    tags: []
    security: None
    thread_safety: Unsafe
`;
const guideMd = `---
title: Raycasting
description: Raycasting detects collisions along a line.
---

<figure><img src="x.png" /></figure>

Cast a ray with \`Class.WorldRoot:Raycast()\`.

\`\`\`lua title="Basic Raycast" highlight="4"
local result = workspace:Raycast(origin, direction)
\`\`\`
`;

let version = "0.700.0.1";
let extraClass = false;
let offline = false;
const requests: string[] = [];
const fakeFetch: typeof fetch = async (input) => {
  const url = String(input);
  requests.push(url);
  if (offline) throw new TypeError("fetch failed");
  const text = (body: string, headers: Record<string, string> = {}) => new Response(body, { status: 200, headers });
  if (url.endsWith("/version.txt")) return text(version);
  if (url.endsWith("/Full-API-Dump.json")) return text(JSON.stringify(dump(extraClass)), { etag: `"d-${version}"` });
  if (url.endsWith("/api-docs/en-us.json")) return text(JSON.stringify(apiDocs));
  if (url.includes("/git/trees/")) return text(JSON.stringify({ sha: "tree1", tree: [
    { path: "content/en-us/workspace/raycasting.md" }, { path: "content/en-us/includes/snippet.md" }, { path: "content/en-us/reference/engine/classes/Part.yaml" },
    { path: "content/en-us/tutorials/use-case-tutorials/data-storage/save-player-data.md" },
  ] }), { etag: "\"t1\"" });
  if (url.endsWith("reference/engine/classes/TweenService.yaml")) return text(tweenYaml);
  if (url.endsWith("workspace/raycasting.md")) return text(guideMd);
  return new Response("missing", { status: 404 });
};

const dir = await mkdtemp(join(tmpdir(), "wright-docs-"));
const context = (): ToolExecutionContext => ({ signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "c", ordinal: 1 });
const text = (result: ToolResult | string): string => { assert.equal(typeof result === "object" && result.ok, true, JSON.stringify(result)); return (result as { display: string }).display; };

let clock = 1_000_000;
try {
  const store = new RobloxDocsStore({ dir, fetch: fakeFetch, now: () => clock });
  const [search, read] = createRobloxDocsTools(store, 6000);
  assert.equal(search!.name, "search_roblox_docs");
  assert.equal(read!.name, "read_roblox_docs");
  assert.equal(search!.readOnly, true);
  assert.match(search!.validate!({ query: "" }) ?? "", /1–200/);
  assert.equal(search!.validate!({ query: "tween" }), null);

  // First use downloads and indexes.
  const exact = text(await search!.execute({ query: "TweenService:Create" }, context()));
  assert.match(exact, /^Roblox engine docs \(client 0\.700\.0\.1/);
  assert.match(exact.split("\n")[1]!, /1\. TweenService:Create\(instance: Instance, tweenInfo: TweenInfo, propertyTable: Dictionary\): Tween/);
  assert.equal(store.status().version, "0.700.0.1");

  // Script spellings and subclasses resolve.
  assert.match(text(await search!.execute({ query: "workspace:Raycast" }, context())), /Raycasting/);
  const touch = text(await search!.execute({ query: "detect when part is touched" }, context()));
  assert.match(touch.split("\n")[1]!, /BasePart\.Touched/);
  assert.match(text(await search!.execute({ query: "save player data", kind: "guide" }, context())), /guide:tutorials\/use-case-tutorials\/data-storage\/save-player-data/);
  assert.doesNotMatch(text(await search!.execute({ query: "snippet" }, context())), /includes/);
  // Deprecated and internal APIs stay out of the way.
  const remove = text(await search!.execute({ query: "remove" }, context()));
  assert.doesNotMatch(remove, /Instance:Remove/);
  assert.match(text(await search!.execute({ query: "remove", includeDeprecated: true }, context())), /Instance:Remove\(\): \(\)  \[method; Deprecated\]/);
  const create = text(await search!.execute({ query: "create" }, context()));
  assert.ok(create.indexOf("TweenService:Create") < (create.indexOf("CreateSecret") === -1 ? Infinity : create.indexOf("CreateSecret")));

  // Reads use the full YAML page and Studio's code sample.
  const detail = text(await read!.execute({ name: "TweenService:Create" }, context()));
  assert.match(detail, /# TweenService:Create \(method of TweenService\)/);
  assert.match(detail, /TweenService:Create\(instance: Instance, tweenInfo: TweenInfo, propertyTable: Dictionary\): Tween/);
  assert.match(detail, /- tweenInfo: TweenInfo — The `TweenInfo` to be used\./);
  assert.match(detail, /See Tweens \(guide:ui\/animation\) for more\./, "links become guide ids and wrapped prose is joined");
  assert.match(detail, /## Code sample\n```lua\nlocal tween = TweenService:Create/);
  const cls = text(await read!.execute({ name: "TweenService" }, context()));
  assert.match(cls, /game:GetService\("TweenService"\)/);
  assert.match(cls, /## Methods \(1\)\n- Create\(instance: Instance/);
  assert.match(cls, /From Instance: properties: Name; methods: FindFirstChild/);
  // Inherited member through a subclass; missing YAML falls back to bundled docs.
  const anchored = text(await read!.execute({ name: "Part.Anchored" }, context()));
  assert.match(anchored, /# BasePart\.Anchored/);
  assert.match(anchored, /Determines whether physics moves the part\./);
  assert.match(anchored, /Full reference page unavailable/);
  assert.match(text(await read!.execute({ name: "Enum.EasingStyle" }, context())), /Enum\.EasingStyle\.Sine = 1/);
  assert.match(text(await read!.execute({ name: "task.wait" }, context())), /- duration — Seconds to wait\./);
  assert.match(text(await read!.execute({ name: "https://create.roblox.com/docs/reference/engine/classes/TweenService#Create" }, context())), /# TweenService:Create/);
  const guide = text(await read!.execute({ name: "guide:workspace/raycasting" }, context()));
  assert.match(guide, /# Raycasting \(guide\)/);
  assert.match(guide, /```lua\nlocal result = workspace:Raycast/);
  assert.doesNotMatch(guide, /<img|<figure|title="Basic/);
  const missing = await read!.execute({ name: "TweenServce" }, context()) as ToolResult;
  assert.equal(missing.ok, false);
  assert.match((missing as { error: string }).error, /Closest: TweenService/);

  // Paging prints an exact continuation call that resumes where it stopped.
  const long = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
  const first = pageText(long, "CFrame", 0, 500);
  const next = /read_roblox_docs\((\{.*\})\)/.exec(first);
  assert.ok(next, first);
  const nextArgs = JSON.parse(next[1]!) as { name: string; offset: number };
  assert.equal(nextArgs.name, "CFrame");
  assert.match(pageText(long, "CFrame", nextArgs.offset, 500), /^\n?line \d+/);
  assert.match(pageText(long, "CFrame", long.length - 10, 500), /\(end of CFrame\)$/);

  // Pages are cached on disk.
  const pageFetches = requests.filter(url => url.endsWith("TweenService.yaml")).length;
  await read!.execute({ name: "TweenService:Create" }, context());
  assert.equal(requests.filter(url => url.endsWith("TweenService.yaml")).length, pageFetches);

  // Same release: a due check only asks for version.txt.
  clock += 7 * 3600_000;
  requests.length = 0;
  await store.refresh();
  assert.deepEqual(requests.map(url => url.split("/").at(-1)), ["version.txt"]);

  // New Roblox release: re-download and re-index automatically.
  version = "0.701.0.2";
  extraClass = true;
  clock += 7 * 3600_000;
  await store.refresh();
  assert.equal(store.status().version, "0.701.0.2");
  assert.match(text(await search!.execute({ query: "BrandNewService" }, context())), /class BrandNewService/);

  // A fresh process loads from disk, and works offline.
  offline = true;
  const cold = new RobloxDocsStore({ dir, fetch: fakeFetch, now: () => clock });
  const [coldSearch] = createRobloxDocsTools(cold);
  assert.match(text(await coldSearch!.execute({ query: "TweenService" }, context())), /client 0\.701\.0\.2/);
  await cold.refresh();
  assert.match(cold.status().lastError ?? "", /fetch failed/);

  // No cache and no network is a clear tool error, not a crash.
  const empty = new RobloxDocsStore({ dir: join(dir, "none"), fetch: fakeFetch, now: () => clock });
  const failed = await createRobloxDocsTools(empty)[0]!.execute({ query: "tween" }, context()) as ToolResult;
  assert.equal(failed.ok, false);
  assert.match((failed as { error: string }).error, /Roblox docs unavailable/);

  // Text helpers and prompt wiring.
  assert.equal(cleanMarkdown("Use `Class.Tween|Tweens` and `Enum.EasingStyle|EasingStyle`, `Global.LuaGlobals.print()`."), "Use `Tweens` and `EasingStyle`, `print()`.");
  assert.ok(queryTokens("How do I use TweenService").includes("tween"));
  assert.match(buildGuidance(false, true), /Official Roblox API docs \(use heavily\)/);
  assert.match(buildGuidance(false, true), /If you have no idea what the syntax is, search first/);
  assert.doesNotMatch(buildGuidance(false, false), /search_roblox_docs/);
  assert.match(buildSystemPrompt([search!, read!]), /look it up with search_roblox_docs/);
  assert.doesNotMatch(buildSystemPrompt([]), /search_roblox_docs/);
  store.close();
  console.log("roblox docs smoke: ok");
} finally {
  await rm(dir, { recursive: true, force: true });
}
