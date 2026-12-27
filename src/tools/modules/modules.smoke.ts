// Community modules: the catalog's shape, Rojo's file rules, the
// GitHub allow-list, and installs into MockStudio over a real bridge.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolParams, ToolResult } from "../../agent/types.js";
import { decideToolPolicy, toolRisk, approvalSummary } from "../../agent/policy.js";
import { MockStudio } from "../../bridge/mockStudio.js";
import { COMMAND_NAMES } from "../../bridge/protocol.js";
import { StudioBridge } from "../../bridge/studioBridge.js";
import { createRobloxTools } from "../roblox/index.js";
import { CATALOG, defaultParent, installOrder, searchCatalog, type CatalogModule } from "./catalog.js";
import { getAllowed, githubTarget, parseGitHub, rawUrl, type Fetcher } from "./github.js";
import { buildModuleTree, moduleFiles } from "./tree.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };
const sha = (text: string) => createHash("sha256").update(Buffer.from(text)).digest("hex");

// ── The shipped catalog ──
const sources = JSON.parse(readFileSync(new URL("./sources.json", import.meta.url), "utf8")) as { modules: Array<{ id: string; ref: string; repo: string }> };
check("every source is in the catalog, in order", JSON.stringify(sources.modules.map((entry) => entry.id)) === JSON.stringify(CATALOG.map((entry) => entry.id)));
for (const entry of CATALOG) {
  const source = sources.modules.find((candidate) => candidate.id === entry.id)!;
  check(`${entry.id}: pinned to a full commit of the repository sources.json names`, /^[0-9a-f]{40}$/.test(entry.commit) && entry.repo === source.repo && entry.ref === source.ref);
  check(`${entry.id}: every file has a hash and a size`, entry.files.length > 0 && entry.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256) && file.bytes > 0));
  check(`${entry.id}: the licence is named and its file pinned`, entry.licence.length > 0 && /^[0-9a-f]{64}$/.test(entry.licenceFile.sha256));
  check(`${entry.id}: says what it is for, when to use it and how to require it`, entry.purpose.length > 20 && entry.whenToUse.length > 20 && entry.usage.includes(entry.instanceName));
  check(`${entry.id}: a usable instance name and realm`, /^[A-Za-z_][\w]*$/.test(entry.instanceName) && ["server", "shared", "client"].includes(entry.realm));
  for (const dependency of entry.requires ?? []) check(`${entry.id}: requires ${dependency}, which is in the catalog`, CATALOG.some((candidate) => candidate.id === dependency));
}
check("timer installs Signal first", installOrder("timer").map((entry) => entry.id).join() === "signal,timer");
check("server modules go to ServerScriptService, others to ReplicatedStorage", defaultParent("server") === "ServerScriptService.Packages" && defaultParent("client") === "ReplicatedStorage.Packages");
check("searching for saving finds ProfileStore first", searchCatalog("save player data")[0]?.id === "profilestore");
check("a networking search names the networking modules only", searchCatalog("networking module for remotes").slice(0, 2).map((entry) => entry.id).join() === "comm,bytenet" &&
  !searchCatalog("networking module for remotes").some((entry) => ["zoneplus", "cmdr", "iris", "shake"].includes(entry.id)));
check("plurals and -ing forms match, filler words do not", searchCatalog("saving players")[0]?.id === "profilestore" && searchCatalog("a good module for me").length === 0);
check("a one-letter id still finds its module", searchCatalog("t")[0]?.id === "t");
check("tagged parts find Component, camera shake finds Shake", searchCatalog("kill brick on every lava part")[0]?.id === "component" && searchCatalog("camera shake")[0]?.id === "shake");
check("every requires entry of the new modules is in the catalog, and RbxUtil modules install their siblings", installOrder("comm").map((entry) => entry.id).join() === "signal,option,promise,comm" &&
  installOrder("component").map((entry) => entry.id).join() === "signal,symbol,trove,promise,component");

// ── An author's links, boiled down to one install ──
check("the repository linked most wins; wiki, issue and release links never become the path",
  JSON.stringify(githubTarget(["https://github.com/a/b/wiki/API", "https://github.com/a/b/issues", "https://github.com/a/b", "https://github.com/c/d", "https://github.com/a/b/releases/latest"])) === JSON.stringify({ repo: "a/b" }));
check("a link into the module's folder gives the path; a README link does not",
  JSON.stringify(githubTarget(["https://github.com/a/b/blob/main/README.md", "https://github.com/a/b/tree/main/src/Thing"])) === JSON.stringify({ repo: "a/b", ref: "main", path: "src/Thing" }));
check("links that are not repositories are ignored", githubTarget(["https://github.com/sponsors/a", "https://github.com/user-attachments/assets/x"]) === null);
check("searching for an area finds ZonePlus first", searchCatalog("zone")[0]?.id === "zoneplus");
check("no words lists everything", searchCatalog("").length === CATALOG.length);

// ── Rojo's rules ──
{
  const tree = buildModuleTree("Zone", [
    { path: "init.lua", text: "return {}" }, { path: "Signal.lua", text: "return 1" }, { path: "Enum/init.lua", text: "return 2" },
    { path: "Enum/Accuracy.lua", text: "return 3" }, { path: "Runner.server.luau", text: "print(1)" }, { path: "Client.client.lua", text: "print(2)" },
    { path: "Shared/Util.luau", text: "return 4" },
  ], false);
  check("a folder with init becomes that ModuleScript", tree.className === "ModuleScript" && tree.source === "return {}" && tree.name === "Zone");
  const child = (name: string) => tree.children.find((node) => node.name === name);
  check("a nested init folder becomes a ModuleScript with children", child("Enum")?.className === "ModuleScript" && child("Enum")?.children[0]?.name === "Accuracy");
  check(".server and .client become Script and LocalScript", child("Runner")?.className === "Script" && child("Client")?.className === "LocalScript");
  check("a folder without init stays a Folder", child("Shared")?.className === "Folder" && child("Shared")?.children[0]?.className === "ModuleScript");
  check("a single file becomes the root script, under the catalog's name", buildModuleTree("Icon", [{ path: "src/Thing.lua", text: "x" }], true).name === "Icon");
  assert.throws(() => buildModuleTree("Bad", [{ path: "A.lua", text: "" }, { path: "A/init.lua", text: "" }], false), /two children named A/);
  passed++;
  const picked = moduleFiles(["init.lua", "init.spec.lua", "__tests__/x.luau", "jest.config.luau", "docs/a.lua", "Thing.luau", "Model.rbxm", "wally.toml"]);
  check("tests, docs and tooling are left out", picked.files.join() === "Thing.luau,init.lua");
  check("instance files are reported, not installed", picked.unsupported.join() === "Model.rbxm");
}

// ── The GitHub allow-list ──
{
  check("owner/repo and links parse", parseGitHub("evaera/Cmdr")?.repo === "evaera/Cmdr" &&
    JSON.stringify(parseGitHub("https://github.com/1ForeverHD/ZonePlus/tree/main/src/Zone")) === JSON.stringify({ repo: "1ForeverHD/ZonePlus", ref: "main", path: "src/Zone" }));
  check("anything else does not", parseGitHub("https://evil.example/a/b") === null && parseGitHub("not a repo") === null);
  const answer = (status: number, body = "", headers: Record<string, string> = {}): Fetcher => async () => new Response(status >= 300 && status < 400 ? null : body, { status, headers });
  const refused = async (promise: Promise<unknown>, pattern: RegExp) => { await assert.rejects(promise, pattern); passed++; };
  await refused(getAllowed("https://pastebin.com/raw/x", answer(200, "x")), /only reads module code from GitHub/);
  await refused(getAllowed("http://raw.githubusercontent.com/a/b/c/d.lua", answer(200, "x")), /only reads module code from GitHub/);
  await refused(getAllowed(rawUrl("a/b", "c".repeat(40), "x.lua"), answer(301, "", { location: "https://elsewhere.example/x" })), /does not follow redirects/);
  await refused(getAllowed(rawUrl("a/b", "c".repeat(40), "x.lua"), answer(200, "x".repeat(50)), undefined, 10), /larger than/);
  await refused(getAllowed("https://api.github.com/repos/a/b", answer(403, "", { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 25 * 60) })),
    /limit of 60 anonymous requests.*resets in about 25 minutes.*Catalog modules/);
  await refused(getAllowed("https://api.github.com/repos/a/b", answer(429)), /limit of 60 anonymous requests.*Retry later/);
  await refused(getAllowed("https://api.github.com/repos/a/b", answer(403, "", { "x-ratelimit-remaining": "41" })), /GitHub refused .repos.a.b .HTTP 403/);
}

// ── Installs through the tools, into MockStudio ──
const signalText = "local Signal = {}\nreturn Signal\n";
const timerText = "local Signal = require(script.Parent.Signal)\nreturn {}\n";
const licenceText = "MIT License\n";
const fixture = (id: string, instanceName: string, path: string, text: string, requires?: string[]): CatalogModule => ({
  id, name: instanceName, instanceName, author: "fixture", repo: "fixture/rbxutil", ref: "main", root: `modules/${id}`, realm: "shared", licence: "MIT",
  tags: [id], purpose: `The ${id} fixture module for the install test.`, whenToUse: "Only in this test, to install something.", usage: `require(ReplicatedStorage.Packages.${instanceName})`,
  docs: "https://example.invalid", commit: "a".repeat(40), committedAt: null, version: "main@aaaaaaa", ...(requires ? { requires } : {}),
  files: [{ path, sha256: sha(text), bytes: text.length }], licenceFile: { path: "LICENSE", sha256: sha(licenceText), bytes: licenceText.length },
});
const catalog = [fixture("signal", "Signal", "init.luau", signalText), fixture("timer", "Timer", "init.luau", timerText, ["signal"])];
let served: Record<string, string> = {
  [rawUrl("fixture/rbxutil", "a".repeat(40), "modules/signal/init.luau")]: signalText,
  [rawUrl("fixture/rbxutil", "a".repeat(40), "modules/timer/init.luau")]: timerText,
  [rawUrl("fixture/rbxutil", "a".repeat(40), "LICENSE")]: licenceText,
};
const requested: string[] = [];
const fetcher: Fetcher = async (url) => {
  requested.push(url);
  return url in served ? new Response(served[url], { status: 200 }) : new Response("missing", { status: 404 });
};

const bridge = new StudioBridge({ port: 4033, commandTimeoutMs: 5_000 });
await bridge.start();
const mock = new MockStudio({ autoReconnectTransitions: true });
await mock.connect(bridge.url);
await bridge.waitForPlugin(2_000);
const tools = new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: catalog }).map((tool) => [tool.name, tool]));
const run = async (name: string, params: ToolParams = {}): Promise<ToolResult> => {
  const tool = tools.get(name)!;
  const invalid = tool.validate?.(params);
  if (invalid) return { ok: false, code: "invalid", error: invalid };
  const result = await tool.execute(params);
  return typeof result === "string" ? { ok: true, display: result } : result;
};

try {
  check("both tools are published, and both plugin commands exist", tools.has("search_modules") && tools.has("install_module") &&
    (COMMAND_NAMES as readonly string[]).includes("install_module") && (COMMAND_NAMES as readonly string[]).includes("list_modules"));
  const install = tools.get("install_module")!;
  check("a catalog install is an edit; a GitHub install is irreversible and asks outside Full auto",
    toolRisk(install, { id: "timer" }) === "edit" && toolRisk(install, { github: "a/b" }) === "irreversible" && decideToolPolicy("auto", "irreversible") === "ask");
  check("the approval card names the repository and says nobody reviewed it",
    /github\.com\/someone\/thing\/src/.test(approvalSummary(install, { github: "someone/thing", path: "src" }).title) && /nobody at Wright has read it/.test(approvalSummary(install, { github: "someone/thing" }).detail ?? ""));
  check("pass id or github, not both or neither", (await run("install_module", {})).ok === false && (await run("install_module", { id: "timer", github: "a/b" })).ok === false);
  check("an unknown id names the catalog", !(await run("install_module", { id: "nope" })).ok);

  let result = await run("search_modules", { query: "timer" });
  check("search shows what is not installed yet", result.ok && result.display.includes("timer: Timer") && result.display.includes("not installed"));

  result = await run("install_module", { id: "timer" });
  check("installing Timer installs Signal beside it first", result.ok && result.display.includes("Installed Timer") && result.display.includes("Also installed Signal"));
  check("both landed in ReplicatedStorage.Packages, which was created", !!mock.findByPath("ReplicatedStorage.Packages.Timer") && !!mock.findByPath("ReplicatedStorage.Packages.Signal"));
  check("the source arrived intact, and the licence went to _Licenses", mock.findByPath("ReplicatedStorage.Packages.Timer")?.source === timerText && !!mock.findByPath("ReplicatedStorage.Packages._Licenses.Timer"));
  check("the result says how to require it", result.ok && result.display.includes("require(ReplicatedStorage.Packages.Timer)"));

  result = await run("search_modules", { query: "timer" });
  check("search now reports it installed, with its version", result.ok && result.display.includes("installed at ReplicatedStorage.Packages.Timer (main@aaaaaaa)"));
  result = await run("install_module", { id: "timer" });
  check("a second install changes nothing and says how to update", result.ok && result.display.includes("already installed") && result.display.includes("replace true"));
  result = await run("install_module", { id: "timer", replace: true });
  check("replace updates Wright's own install", result.ok && result.display.startsWith("Updated Timer"));

  mock.addScript("ReplicatedStorage.Packages", "Mine", "ModuleScript", "return 'mine'");
  served = { ...served };
  const mine = fixture("mine", "Mine", "init.luau", signalText);
  const guarded = new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: [mine] }).map((tool) => [tool.name, tool]));
  served[rawUrl("fixture/rbxutil", "a".repeat(40), "modules/mine/init.luau")] = signalText;
  const clash = await guarded.get("install_module")!.execute({ id: "mine", replace: true }) as ToolResult;
  check("code Wright did not install is never replaced, even with replace", !clash.ok && /did not install it/.test(clash.error) && mock.findByPath("ReplicatedStorage.Packages.Mine")?.source === "return 'mine'");

  served[rawUrl("fixture/rbxutil", "a".repeat(40), "modules/signal/init.luau")] = "return 'tampered'";
  const tamperedTools = new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: [fixture("signal", "Signal2", "init.luau", signalText)] }).map((tool) => [tool.name, tool]));
  const tampered = await tamperedTools.get("install_module")!.execute({ id: "signal" }) as ToolResult;
  check("a file that differs from the catalog stops the install", !tampered.ok && tampered.code === "hash_mismatch" && !mock.findByPath("ReplicatedStorage.Packages.Signal2"));

  // A module from its author's GitHub: listed, fetched, scanned.
  const commit = "b".repeat(40);
  served = {
    "https://api.github.com/repos/someone/coolmodule": JSON.stringify({ default_branch: "main", license: { spdx_id: "MIT" }, archived: false }),
    "https://api.github.com/repos/someone/coolmodule/commits/main": JSON.stringify({ sha: commit }),
    [`https://api.github.com/repos/someone/coolmodule/git/trees/${commit}?recursive=1`]: JSON.stringify({ tree: [
      { path: "src/init.luau", type: "blob" }, { path: "src/Helper.luau", type: "blob" }, { path: "src/init.spec.luau", type: "blob" }, { path: "LICENSE", type: "blob" }] }),
    [rawUrl("someone/coolmodule", commit, "src/init.luau")]: "local Helper = require(script.Helper)\nreturn {}\n",
    [rawUrl("someone/coolmodule", commit, "src/Helper.luau")]: "return loadstring('return 1')\n",
    [rawUrl("someone/coolmodule", commit, "LICENSE")]: licenceText,
  };
  requested.length = 0;
  result = await run("install_module", { github: "https://github.com/someone/coolmodule/tree/main/src" });
  check("a GitHub module installs under the repository's name, tests left out", result.ok && !!mock.findByPath("ReplicatedStorage.Packages.coolmodule.Helper") &&
    !requested.some((url) => url.includes("spec")));
  check("its licence is reported, and risky scripts are flagged for reading", result.ok && result.display.includes("Licence: MIT") && result.display.includes("SAFETY CHECK") && result.display.includes("Helper"));
  check("only GitHub was contacted", requested.every((url) => url.startsWith("https://api.github.com/") || url.startsWith("https://raw.githubusercontent.com/")));
  check("without a saved-modules file nothing is saved", result.ok && !result.display.includes("Saved to the user's module catalog"));

  // ── Nothing in the catalog: the DevForum's Community Resources, in the same call ──
  {
    const threads = [
      { topicId: 1, title: "Ragdolls for everyone", url: "https://devforum.roblox.com/t/1", author: "maker", likes: 120, posts: 40, createdAt: "2025-01-01T00:00:00.000Z",
        github: ["https://github.com/maker/Ragdoll/wiki", "https://github.com/maker/Ragdoll"], assets: [], excerpt: "A ragdoll module." },
      { topicId: 2, title: "Ragdoll model", url: "https://devforum.roblox.com/t/2", author: "other", likes: 3, github: [], assets: [777], excerpt: "A model." },
      { topicId: 3, title: "Signals again", url: "https://devforum.roblox.com/t/3", author: "sleitnick", likes: 9, github: ["https://github.com/fixture/rbxutil"], assets: [], excerpt: "Signal." },
    ];
    const asked: string[] = [];
    const forumTools = new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: catalog,
      findResources: async (query) => { asked.push(query); return threads; } }).map((tool) => [tool.name, tool]));
    const search = async (params: ToolParams) => await forumTools.get("search_modules")!.execute(params) as ToolResult;
    let found = await search({ query: "ragdoll" });
    check("no catalog match searches the forum in the same call and gives the install call", found.ok && asked.join() === "ragdoll" &&
      found.display.includes('install_module {"github":"maker/Ragdoll"}') && /120 likes, 40 posts, posted 2025-01-01/.test(found.display) && /untrusted/.test(found.display));
    check("a thread with only a Creator Store model says to insert it with keepScripts", found.ok && /Creator Store model 777: insert_asset with keepScripts/.test(found.display));
    check("a thread for a module the catalog pins offers the catalog install", found.ok && found.display.includes('install_module {"id":"signal"} (already in the catalog'));
    check("threads come back as data too", ((found.data as { community: Array<{ install?: unknown }> }).community).length === 3);
    asked.length = 0;
    found = await search({ query: "timer" });
    check("a catalog match does not search the forum unless asked", found.ok && asked.length === 0 && !found.display.includes("Community Resources"));
    found = await search({ query: "timer", community: true });
    check("community true searches it beside the catalog", found.ok && asked.join() === "timer" && found.display.includes("Install with install_module id") && found.display.includes("Community Resources"));
    const broken = new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: catalog, findResources: async () => { throw new Error("forum down"); } }).map((tool) => [tool.name, tool]));
    found = await broken.get("search_modules")!.execute({ query: "ragdoll" }) as ToolResult;
    check("a forum that cannot be reached says so and names the fallback", found.ok && /could not be searched \(forum down\)/.test(found.display) && /search_devforum/.test(found.display));
  }

  // ── A GitHub install without a path uses the folder its Rojo project names ──
  {
    const rojoCommit = "c".repeat(40);
    served = {
      ...served,
      "https://api.github.com/repos/maker/Ragdoll": JSON.stringify({ default_branch: "main", license: { spdx_id: "MIT" }, archived: false }),
      "https://api.github.com/repos/maker/Ragdoll/commits/main": JSON.stringify({ sha: rojoCommit }),
      [`https://api.github.com/repos/maker/Ragdoll/git/trees/${rojoCommit}?recursive=1`]: JSON.stringify({ tree: [
        { path: "default.project.json", type: "blob" }, { path: "src/init.luau", type: "blob" }, { path: "src/Joints.luau", type: "blob" }, { path: "demo/Place.server.luau", type: "blob" }, { path: "LICENSE", type: "blob" }] }),
      [rawUrl("maker/Ragdoll", rojoCommit, "default.project.json")]: JSON.stringify({ name: "Ragdoll", tree: { $path: "src" } }),
      [rawUrl("maker/Ragdoll", rojoCommit, "src/init.luau")]: "return require(script.Joints)\n",
      [rawUrl("maker/Ragdoll", rojoCommit, "src/Joints.luau")]: "return {}\n",
      [rawUrl("maker/Ragdoll", rojoCommit, "LICENSE")]: licenceText,
    };
    requested.length = 0;
    const result = await run("install_module", { github: "maker/Ragdoll" });
    check("it installs src as the module, named after the repository, and leaves the demo out", result.ok && mock.findByPath("ReplicatedStorage.Packages.Ragdoll")?.source === "return require(script.Joints)\n" &&
      !!mock.findByPath("ReplicatedStorage.Packages.Ragdoll.Joints") && !requested.some((url) => url.includes("demo/")));
  }

  // ── A GitHub install is saved as the user's own catalog entry ──
  const savedDir = mkdtempSync(join(tmpdir(), "wright-modules-"));
  try {
    const savedPath = join(savedDir, "modules", "saved.json");
    const withSaving = () => new Map(createRobloxTools(bridge, undefined, { fetchModules: fetcher, moduleCatalog: catalog, savedModulesPath: savedPath }).map((tool) => [tool.name, tool]));
    let saving = withSaving();
    const exec = async (name: string, params: ToolParams) => {
      const tool = saving.get(name)!;
      const invalid = tool.validate?.(params);
      return invalid ? { ok: false as const, code: "invalid", error: invalid } : await tool.execute(params) as ToolResult;
    };
    result = await exec("install_module", { github: "someone/coolmodule", path: "src", parentPath: "ServerScriptService.Packages", about: "Cool helpers for testing saved modules." });
    check("a GitHub install says it was saved, under the module's name", result.ok && /Saved to the user's module catalog as "coolmodule"/.test(result.display) && existsSync(savedPath));
    const stored = JSON.parse(readFileSync(savedPath, "utf8")) as { modules: Array<CatalogModule & { saved: { metaId: string; parentPath: string } }> };
    const entry = stored.modules[0]!;
    check("the entry is pinned to the approved commit with a hash per file", stored.modules.length === 1 && entry.commit === commit && entry.files.length === 2 &&
      entry.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256)) && entry.licenceFile?.path === "LICENSE" && entry.saved.metaId === "github:someone/coolmodule/src" && entry.saved.parentPath === "ServerScriptService.Packages");

    saving = withSaving();
    const reinstall = saving.get("install_module")!;
    check("installing the saved entry is an edit, not irreversible", toolRisk(reinstall, { id: "coolmodule" }) === "edit" && decideToolPolicy("auto", "edit") === "allow");
    check("its card says these are the files the user approved", /the same files you approved/.test(approvalSummary(reinstall, { id: "coolmodule" }).detail ?? ""));
    result = await exec("search_modules", { query: "cool helpers" });
    check("search lists the saved module, marked as the user's, and sees it installed", result.ok && result.display.includes("coolmodule: coolmodule") &&
      result.display.includes("saved by the user from github.com/someone/coolmodule") && /Now: installed at \w+\.Packages\.coolmodule/.test(result.display));
    result = await exec("install_module", { id: "coolmodule" });
    check("installing it again where it is changes nothing", result.ok && result.display.includes("already installed"));

    requested.length = 0;
    result = await exec("install_module", { id: "coolmodule", parentPath: "ReplicatedStorage.Shared" });
    check("it installs into another place from the pinned files, with no API requests", result.ok && !!mock.findByPath("ReplicatedStorage.Shared.coolmodule.Helper") &&
      requested.length > 0 && requested.every((url) => url.startsWith("https://raw.githubusercontent.com/someone/coolmodule/" + commit)));
    check("its scripts are scanned again", result.ok && result.display.includes("SAFETY CHECK") && result.display.includes("the copy the user approved and saved"));
    check("the require it shows names where it went, not where it went first", result.ok && result.display.includes("require(ReplicatedStorage.Shared.coolmodule)") &&
      !result.display.includes("require(ServerScriptService.Packages.coolmodule)"));

    served[rawUrl("someone/coolmodule", commit, "src/Helper.luau")] = "return 'changed'\n";
    result = await exec("install_module", { id: "coolmodule", parentPath: "ReplicatedStorage.Other" });
    check("a file that differs from the saved copy stops the install", !result.ok && result.code === "hash_mismatch" && !mock.findByPath("ReplicatedStorage.Other.coolmodule"));

    result = await exec("install_module", { github: "someone/coolmodule", path: "src", parentPath: "ReplicatedStorage.Again" });
    check("installing the same folder from GitHub again keeps one entry and its id", result.ok && /as "coolmodule"/.test(result.display) &&
      (JSON.parse(readFileSync(savedPath, "utf8")) as { modules: unknown[] }).modules.length === 1);
  } finally {
    rmSync(savedDir, { recursive: true, force: true });
  }
} finally {
  mock.close();
  await bridge.close();
}

console.log(`modules.smoke: ${passed} passed`);
