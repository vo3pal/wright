// Roblox's own generators: the client for Studio's MCP server
// against a stand-in program, and the generate_mesh, generate_material and
// generate_animation tools against a stand-in client. Nothing here starts
// Studio's real server or reaches Roblox.
import { strict as assert } from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { approvalSummary, decideToolPolicy, toolRisk } from "../../agent/policy.js";
import { workKinds } from "../../agent/evidence.js";
import type { Tool, ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import type { UIState } from "../../agent/uiState.js";
import { STUDIO_MCP_TOOLS, StudioMcpClient, StudioMcpError, parseStudios, studioMcpEnvironment, studioMcpProgramIn, type StudioInstance, type StudioMcpAnswer, type StudioMcpOptions } from "./client.js";
import { parseHostCommand } from "../../host/protocol.js";
import { MAX_GENERATIONS_PER_RUN, createGeneratorTools, pickStudio, studioMcpStatus, type ConnectedPlace, type GeneratorClient, type PlaceChild } from "./index.js";

let passed = 0;
const check = (name: string, condition: unknown) => { assert.ok(condition, name); passed++; };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(condition: () => boolean, ms = 3_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (condition()) return true;
  return condition();
}
const codeOf = async (work: Promise<unknown>) => work.then(() => "resolved", (error: unknown) => error instanceof StudioMcpError ? error.code : (error as Error).name);

const dir = mkdtempSync(join(tmpdir(), "wright-studio-mcp-"));
const fake = fileURLToPath(new URL("./fakeStudioMcp.mjs", import.meta.url));
let files = 0;
const clients: StudioMcpClient[] = [];
function server(flags: string[] = [], extra: Partial<StudioMcpOptions> = {}) {
  const record = join(dir, `record-${++files}.jsonl`);
  const client = new StudioMcpClient({ command: () => ({ program: process.execPath, args: [fake, `--record=${record}`, ...flags] }), discoveryMs: 4_000, ...extra });
  clients.push(client);
  const lines = () => existsSync(record) ? readFileSync(record, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { env?: string[]; received?: { id?: unknown; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { code?: number } } }) : [];
  const received = () => lines().flatMap((line) => line.received ? [line.received] : []);
  return { client, lines, received, toolCalls: () => received().filter((message) => message.method === "tools/call").map((message) => message.params as { name: string; arguments: Record<string, unknown> }) };
}

try {
  // ── Reading Studio's launcher and its answers ──
  {
    const program = "C:\\Users\\dev\\AppData\\Local\\Roblox\\Versions\\version-8d7a1009c17e4ff8\\StudioMCP.exe";
    const launcher = `@echo off\r\nif exist "${program}" ( "${program}" %* ) else (for /f "tokens=2*" %%A in ('reg query HKEY_CURRENT_USER\\Software\\Roblox\\RobloxStudio /v ContentFolder') do (\r\n"%%B/..\\StudioMCP.exe" %*\r\n))`;
    check("the program is read out of Studio's launcher", studioMcpProgramIn(launcher, (path) => path === program) === program);
    check("a launcher whose program is gone gives nothing, and its registry line is not taken for a path", studioMcpProgramIn(launcher, () => false) === null && studioMcpProgramIn(launcher, (path) => path.includes("%")) === null);
    check("a launcher that names some other program is refused", studioMcpProgramIn('"C:\\Windows\\System32\\cmd.exe" /c calc', () => true) === null && studioMcpProgramIn('"StudioMCP.exe"', () => true) === null);

    const env = studioMcpEnvironment({ PATH: "p", LocalAppData: "l", SystemRoot: "s", OPENAI_API_KEY: "k", WRIGHT_BRIDGE_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "c", HTTPS_PROXY: "x" });
    check("the server's environment is an allow-list", Object.keys(env).sort().join() === "LocalAppData,PATH,SystemRoot");

    const rows = parseStudios('{"studios":[{"id":"a","name":"Place3 (4242)","mode":"Edit","placeId":"4242","universeId":7},{"id":"b","name":"Baseplate.rbxl","mode":"Play","file":"C:\\\\places\\\\Baseplate.rbxl"},{"name":"no id"},null]}');
    check("the list of Studio windows is read", rows.length === 2 && rows[0]!.placeId === 4242 && rows[0]!.mode === "Edit" && rows[1]!.placeId === undefined && rows[1]!.file === "C:\\places\\Baseplate.rbxl");
    check("an empty list and a bare list are read", parseStudios('{"studios":[]}').length === 0 && parseStudios('[{"id":"z"}]')[0]!.id === "z");
    check("an answer that is not a list is an error, not an empty list", (() => { try { parseStudios("Studio is busy"); return false; } catch (error) { return error instanceof StudioMcpError && error.code === "bad_answer"; } })());
    check("only the generators and window list can be called", STUDIO_MCP_TOOLS.join() === "list_roblox_studios,generate_mesh,generate_material,generate_animation");
  }

  // ── The client against a stand-in server ──
  {
    process.env.WRIGHT_TEST_SECRET = "must not reach the server";
    const { client, lines, received } = server(["--find-after=900"]);
    const started = Date.now();
    const studios = await client.studios();
    check("a server that has just started is given time to find Studio", studios.length === 1 && studios[0]!.id === "studio-1" && studios[0]!.placeId === 4242 && Date.now() - started >= 800);
    check("the server never sees the host's environment", !lines()[0]!.env!.includes("WRIGHT_TEST_SECRET"));
    const first = received().find((message) => message.method === "initialize")!;
    check("it introduces itself as wright", (first.params as { clientInfo?: { name?: string } }).clientInfo?.name === "wright");
    await until(() => received().some((message) => message.id === "srv-roots"));
    check("a ping from the server is answered and other requests are declined", JSON.stringify(received().find((message) => message.id === "srv-ping")?.result) === "{}" && received().find((message) => message.id === "srv-roots")?.error?.code === -32601);
    const again = Date.now();
    await client.studios();
    check("later calls reuse the running server", Date.now() - again < 500 && lines().filter((line) => line.env).length === 1);
    const mesh = await client.call("generate_mesh", { textPrompt: "a chest", studio_id: "studio-1" });
    check("a tool call returns the server's text", mesh.ok && JSON.parse(mesh.text).prompt === "a chest");
    check("a tool off the list is refused before anything is sent", await codeOf(client.call("execute_luau" as never, { code: "print(1)" })) === "not_allowed" &&
      !received().some((message) => message.method === "tools/call" && (message.params as { name?: string }).name === "execute_luau"));
    client.close();
    await client.studios();
    check("after close the next call starts the server again", lines().filter((line) => line.env).length === 2);
    delete process.env.WRIGHT_TEST_SECRET;
  }
  {
    const { client } = server(["--studios=[]"], { discoveryMs: 500 });
    const started = Date.now();
    const none = await client.studios();
    check("no Studio after the wait is an empty list", none.length === 0 && Date.now() - started >= 450 && Date.now() - started < 3_000);
  }
  {
    const file = join(dir, "studios.json");
    writeFileSync(file, "[]");
    const { client, lines } = server([`--studios-file=${file}`], { discoveryMs: 300 });
    check("a new server with no Studio is asked once, not restarted", (await client.studios()).length === 0 && lines().filter((line) => line.env).length === 1);
    writeFileSync(file, JSON.stringify([{ id: "late", name: "Place3 (4242)", mode: "Edit", placeId: 4242 }]));
    await sleep(350);
    const found = await client.studios();
    check("a running server that missed a Studio switched on later is replaced by a fresh one", found[0]?.id === "late" && lines().filter((line) => line.env).length === 2);
  }
  {
    const { client } = server(["--mesh=fail"]);
    const answer = await client.call("generate_mesh", { textPrompt: "x" });
    check("a result the server marks as an error is not ok", !answer.ok && /moderation/.test(answer.text));
  }
  {
    const { client, received } = server(["--delay=8000"]);
    await client.studios();
    const controller = new AbortController();
    const call = codeOf(client.call("generate_mesh", { textPrompt: "x" }, { signal: controller.signal }));
    await sleep(150);
    controller.abort();
    check("stopping the run ends the call at once", await call === "AbortError");
    check("and tells the server the request is cancelled", await until(() => received().some((message) => message.method === "notifications/cancelled" && typeof message.params?.requestId === "number")));
    const stopped = new AbortController();
    stopped.abort();
    check("a call made after the stop is never sent", await codeOf(client.call("generate_mesh", { textPrompt: "y" }, { signal: stopped.signal })) === "AbortError" &&
      received().filter((message) => message.method === "tools/call" && (message.params as { name?: string }).name === "generate_mesh").length === 1);
  }
  {
    const { client, received } = server(["--mesh=hang"]);
    check("a call the server never answers times out", await codeOf(client.call("generate_mesh", { textPrompt: "x" }, { timeoutMs: 300 })) === "timeout");
    check("and is cancelled on the server", await until(() => received().some((message) => message.method === "notifications/cancelled")));
  }
  {
    const { client, lines } = server(["--mesh=crash"]);
    check("a server that dies mid-call fails the call", await codeOf(client.call("generate_mesh", { textPrompt: "x" })) === "not_running");
    check("and the next call starts a new one", (await client.studios()).length === 1 && lines().filter((line) => line.env).length === 2);
  }
  {
    const { client, lines } = server([], { idleMs: 150 });
    await client.studios();
    await sleep(600);
    await client.studios();
    check("an idle server is stopped and started again when needed", lines().filter((line) => line.env).length === 2);
  }
  {
    const missing = new StudioMcpClient({ command: () => null });
    const error = await missing.studios().then(() => null, (reason: unknown) => reason as StudioMcpError);
    check("no launcher means the server is not set up, with the clicks that set it up", error?.code === "not_set_up" && /Manage MCP Servers/.test(error.message));
    const gone = new StudioMcpClient({ command: async () => ({ program: join(dir, "no-such-program.exe"), args: [] }) });
    check("a program that cannot be started is reported", await codeOf(gone.studios()) === "not_running");
    const { client } = server(["--no-start"], { startTimeoutMs: 300 });
    check("a server that never answers its first message times out", await codeOf(client.studios()) === "timeout");
  }

  // ── Which Studio window ──
  {
    const place: ConnectedPlace = { placeId: 4242, placeName: "Place3" };
    const edit: StudioInstance = { id: "a", name: "Place3 (4242)", mode: "Edit", placeId: 4242 };
    const other: StudioInstance = { id: "b", name: "Obby (9000)", mode: "Edit", placeId: 9000 };
    const picked = pickStudio(place, [other, edit]);
    check("the window with Wright's place is chosen by its place id", picked.ok && picked.studio.id === "a");
    const wrong = pickStudio(place, [other]);
    check("a server that only reaches another place is refused", !wrong.ok && wrong.code === "studio_mcp_other_place" && /Obby/.test(wrong.error) && /Place3/.test(wrong.error));
    const none = pickStudio(place, []);
    check("no window at all says how to switch the server on", !none.ok && none.code === "studio_mcp_off" && /Enable Studio as MCP server/.test(none.error));
    const playing = pickStudio(place, [{ ...edit, mode: "Play" }]);
    check("a place that is playtesting is refused", !playing.ok && playing.code === "playtest_active");
    const both = pickStudio(place, [{ ...edit, id: "play", mode: "Play" }, edit]);
    check("listed once editing and once playing, the editing one is chosen", both.ok && both.studio.id === "a");
    const twice = pickStudio(place, [edit, { ...edit, id: "c" }]);
    check("the same place open in two windows is refused", !twice.ok && twice.code === "studio_mcp_ambiguous");
    const local: ConnectedPlace = { placeId: 0, placeName: "Baseplate.rbxl" };
    const file = pickStudio(local, [edit, { id: "f", name: "Baseplate.rbxl", mode: "Edit", file: "C:\\places\\Baseplate.rbxl" }]);
    check("an unpublished place is matched among the windows with no place id", file.ok && file.studio.id === "f");
    const files2 = pickStudio(local, [{ id: "f", name: "Baseplate.rbxl", mode: "Edit" }, { id: "g", name: "Castle.rbxl", mode: "Edit" }]);
    check("two unpublished places are told apart by name", files2.ok && files2.studio.id === "f");
    const unnamed = pickStudio({ placeId: 0, placeName: "Place1" }, [{ id: "f", mode: "Edit" }, { id: "g", mode: "Edit" }]);
    check("and refused when the name does not settle it", !unnamed.ok && unnamed.code === "studio_mcp_ambiguous");
  }

  // ── What Settings is told ──
  {
    const place: ConnectedPlace = { placeId: 4242, placeName: "Place3" };
    const edit: StudioInstance = { id: "a", name: "Place3 (4242)", mode: "Edit", placeId: 4242 };
    const reaching = (studios: StudioInstance[]) => ({ studios: async () => studios });
    const failing = (error: Error) => ({ studios: async (): Promise<StudioInstance[]> => { throw error; } });
    const on = await studioMcpStatus(reaching([edit]), place);
    check("the server reaching Wright's place is connected", on.state === "connected" && /Place3/.test(on.detail) && on.studios.join() === "Place3 (4242)");
    check("a playtest is still connected, and says generating waits", (await studioMcpStatus(reaching([{ ...edit, mode: "Play" }]), place)).detail.includes("playtest"));
    const off = await studioMcpStatus(reaching([]), place);
    check("no Studio window is off", off.state === "off" && off.studios.length === 0);
    const other = await studioMcpStatus(reaching([{ id: "b", name: "Obby (9000)", mode: "Edit", placeId: 9000 }]), place);
    check("another place's window is named", other.state === "other_place" && /Obby \(9000\)/.test(other.detail) && /Place3/.test(other.detail));
    check("two windows on one place are not connected", (await studioMcpStatus(reaching([edit, { ...edit, id: "c" }]), place)).state === "other_place");
    const unplugged = await studioMcpStatus(reaching([edit]), null);
    check("without Wright's plugin the server is on but the place is unknown", unplugged.state === "no_place" && /Place3 \(4242\)/.test(unplugged.detail));
    check("no launcher is not set up", (await studioMcpStatus(failing(new StudioMcpError("not_set_up", "x")), place)).state === "not_set_up");
    const broken = await studioMcpStatus(failing(new StudioMcpError("not_running", "Studio's MCP server could not start: ENOENT")), place);
    check("a server that cannot start is an error with its reason", broken.state === "error" && /ENOENT/.test(broken.detail));
    check("no client at all (not Windows, or a stand-in Studio) is unavailable", (await studioMcpStatus(null, place)).state === "unavailable");
    check("the status command is part of the host protocol", parseHostCommand(JSON.stringify({ id: "1", type: "studio_mcp_status" }))?.type === "studio_mcp_status");
  }

  // ── The tools ──
  {
    const calls: Array<{ name: string; args: Record<string, unknown>; timeoutMs?: number }> = [];
    let studios: StudioInstance[] = [{ id: "studio-1", name: "Place3 (4242)", mode: "Edit", placeId: 4242 }];
    let place: ConnectedPlace | null = { placeId: 4242, placeName: "Place3" };
    let blocked: ToolResult | null = null;
    let tree: Record<string, PlaceChild[] | null> = {};
    let respond: (name: string, args: Record<string, unknown>) => Promise<StudioMcpAnswer> | StudioMcpAnswer = () => ({ ok: true, text: "{}" });
    let studioCalls = 0;
    const creations: string[] = [];
    const client: GeneratorClient = {
      studios: async () => { studioCalls++; return studios; },
      call: async (name, args, options) => { calls.push({ name, args, timeoutMs: options?.timeoutMs }); return respond(name, args); },
    };
    const tools = createGeneratorTools({
      client, place: () => place, guard: () => blocked, children: async (path) => tree[path] ?? null,
      uiState: { addCreation: (path: string, className: string) => { creations.push(`${path}:${className}`); } } as unknown as UIState,
    });
    const tool = (name: string) => tools.find((candidate) => candidate.name === name) as Tool;
    const mesh = tool("generate_mesh"), material = tool("generate_material"), animation = tool("generate_animation");
    const context = (runId: string, signal = new AbortController().signal) => ({ signal, sessionId: "s", runId, turn: 1, toolCallId: "c", ordinal: 0 }) as ToolExecutionContext;
    const run = async (which: Tool, params: ToolParams, runId = "run-1") => await which.execute(params, context(runId)) as ToolResult;
    const reset = () => { calls.length = 0; creations.length = 0; tree = { Workspace: [{ path: "Workspace.Baseplate", className: "Part" }], MaterialService: [] }; };

    check("there are three tools", tools.map((candidate) => candidate.name).join() === "generate_mesh,generate_material,generate_animation");
    check("a mesh and a material are edits; an animation always asks", toolRisk(mesh, { prompt: "a chest" }) === "edit" && toolRisk(material, {}) === "edit" && toolRisk(animation, { prompt: "wave" }) === "irreversible" &&
      decideToolPolicy("auto", "edit") === "allow" && decideToolPolicy("ask_first", "edit") === "ask" && decideToolPolicy("auto", "irreversible") === "ask" && decideToolPolicy("read_only", "edit") === "deny");
    const meshCard = approvalSummary(mesh, { prompt: "a small chest" });
    check("the mesh card names Roblox, the allowance and the prompt", /Roblox/.test(meshCard.title) && /generation allowance/.test(meshCard.detail ?? "") && meshCard.preview?.text === "a small chest");
    const clipCard = approvalSummary(animation, { prompt: "wave" });
    check("the animation card says it publishes to the account and which rig", /publishes it to your Roblox account/.test(clipCard.detail ?? "") && /default rig/.test(clipCard.detail ?? "") &&
      /Workspace\.Hero/.test(approvalSummary(animation, { prompt: "wave", rigPath: "Workspace.Hero" }).detail ?? ""));
    check("a generated mesh counts as building, to be proven by a screenshot", workKinds("generate_mesh", { prompt: "a chest" }).join() === "build" && workKinds("generate_material", {}).length === 0);

    check("a prompt is required", /what to make/.test(mesh.validate!({ prompt: " " }) ?? "") && /movement/.test(animation.validate!({ prompt: "" }) ?? ""));
    check("a very long prompt is refused", /under 1000/.test(mesh.validate!({ prompt: "x".repeat(1_001) }) ?? ""));
    check("size must be three positive numbers", /three numbers/.test(mesh.validate!({ prompt: "a chest", size: [4, 3] }) ?? "") && /three numbers/.test(mesh.validate!({ prompt: "a chest", size: [4, 0, 3] }) ?? "") && mesh.validate!({ prompt: "a chest", size: [4, 3, 3] }) === null);
    check("maxTriangles keeps to Roblox's range", /12 to 20000/.test(mesh.validate!({ prompt: "a chest", maxTriangles: 50_000 }) ?? "") && mesh.validate!({ prompt: "a chest", maxTriangles: 5_000 }) === null);
    check("parts are at most 8 names without commas", /1 to 8/.test(mesh.validate!({ prompt: "a car", parts: Array.from({ length: 9 }, (_, index) => `p${index}`) }) ?? "") && /1 to 8/.test(mesh.validate!({ prompt: "a car", parts: ["body, wheel"] }) ?? ""));
    check("a material needs a plain name and a real base material", /name must be/.test(material.validate!({ name: "../x", prompt: "moss", baseMaterial: "Brick" }) ?? "") &&
      /baseMaterial must be one of/.test(material.validate!({ name: "Moss", prompt: "moss", baseMaterial: "Jelly" }) ?? "") && material.validate!({ name: "Mossy Brick", prompt: "moss", baseMaterial: "Brick" }) === null);
    check("an animation is 1 to 30 seconds", /1 to 30/.test(animation.validate!({ prompt: "wave", duration: 45 }) ?? "") && animation.validate!({ prompt: "wave", duration: 2 }) === null);

    // A mesh, start to finish.
    reset();
    respond = (_name, args) => {
      tree.Workspace = [...tree.Workspace!, { path: "Workspace.a small wooden chest", className: "Model" }];
      return { ok: true, text: JSON.stringify({ generationName: "gen-1", prompt: args.textPrompt }) };
    };
    const made = await run(mesh, { prompt: "a small wooden chest", size: [4, 3, 3], maxTriangles: 5_000 });
    check("a mesh is asked of the window with Wright's place, as one piece", calls.length === 1 && calls[0]!.name === "generate_mesh" &&
      JSON.stringify(calls[0]!.args) === JSON.stringify({ textPrompt: "a small wooden chest", segmentation: "none", size: { x: 4, y: 3, z: 3 }, maxTriangles: 5_000, studio_id: "studio-1" }));
    check("it is given ten minutes", calls[0]!.timeoutMs === 600_000);
    check("the result names what appeared in Workspace", made.ok && /Workspace\.a small wooden chest \(Model\)/.test(made.display) && (made.data as { path?: string }).path === "Workspace.a small wooden chest" && !/Baseplate/.test(made.display));
    check("and says to place it and look at it", made.ok && /transform_instance/.test(made.display) && /screenshot/.test(made.display) && /gen-1/.test(made.display));
    check("the new model is remembered as a creation", creations.join() === "Workspace.a small wooden chest:Model");

    reset();
    await run(mesh, { prompt: "a toy car", parts: ["body", "left wheel", "right wheel"] });
    check("named parts are sent as explicit pieces", calls[0]!.args.segmentation === "explicit" && calls[0]!.args.partNames === "body, left wheel, right wheel");

    reset();
    tree.Workspace = [{ path: "Workspace.Rock", className: "Model" }];
    respond = () => { tree.Workspace = [...tree.Workspace!, { path: "Workspace.Rock", className: "Model" }]; return { ok: true, text: "done" }; };
    const twin = await run(mesh, { prompt: "a rock" });
    check("a new model with the name of an old one is still found", twin.ok && (twin.data as { added: PlaceChild[] }).added.length === 1);

    reset();
    respond = () => ({ ok: true, text: "done" });
    const nowhere = await run(mesh, { prompt: "a rock" });
    check("nothing new in Workspace is said plainly", nowhere.ok && /Nothing new appeared/.test(nowhere.display));
    reset();
    tree.Workspace = null;
    const blind = await run(mesh, { prompt: "a rock" });
    check("an unreadable Workspace is not reported as empty", blind.ok && /could not list Workspace/.test(blind.display));

    reset();
    respond = () => ({ ok: true, text: "x".repeat(5_000) });
    const long = await run(mesh, { prompt: "a rock" });
    check("a long answer from Roblox is cut", long.ok && long.display.length < 2_500);

    // Refusals that never reach Roblox.
    reset();
    blocked = { ok: false, code: "playtest_active", error: "Cannot generate: a Studio playtest is running." };
    const paused = await run(mesh, { prompt: "a rock" });
    check("nothing is generated while the place cannot be edited", !paused.ok && paused.code === "playtest_active" && calls.length === 0);
    blocked = null;
    place = null;
    const offline = await run(mesh, { prompt: "a rock" });
    check("nothing is generated when Wright is not connected to a place", !offline.ok && offline.code === "studio_not_connected" && calls.length === 0);
    place = { placeId: 4242, placeName: "Place3" };
    studios = [];
    const off = await run(mesh, { prompt: "a rock" });
    check("a server that sees no Studio gives the setup clicks and no retry", !off.ok && off.code === "studio_mcp_off" && /Manage MCP Servers/.test(off.error) && /do not retry/.test(off.error) && calls.length === 0);
    studios = [{ id: "other", name: "Obby (9000)", mode: "Edit", placeId: 9000 }];
    const elsewhere = await run(mesh, { prompt: "a rock" });
    check("a generation is never sent to another place's window", !elsewhere.ok && elsewhere.code === "studio_mcp_other_place" && calls.length === 0);
    studios = [{ id: "studio-1", name: "Place3 (4242)", mode: "Edit", placeId: 4242 }];

    // Failures from the server.
    reset();
    respond = () => ({ ok: false, text: "The prompt was rejected by moderation." });
    const refused = await run(mesh, { prompt: "a rock" });
    check("Roblox's refusal is passed on", !refused.ok && refused.code === "studio_generation" && /did not make the mesh/.test(refused.error) && /moderation/.test(refused.error));
    respond = () => { throw new StudioMcpError("timeout", "Studio's MCP server did not answer within 600 seconds."); };
    const late = await run(mesh, { prompt: "a rock" });
    check("a generation that timed out may still arrive, and says so", !late.ok && late.indeterminate === true && late.code === "studio_generation_unconfirmed" && /look before generating again/.test(late.error));
    respond = () => { throw new StudioMcpError("not_running", "Studio's MCP server stopped (code 3)."); };
    const died = await run(mesh, { prompt: "a rock" });
    check("so does one whose server died", !died.ok && died.indeterminate === true);
    const setup: GeneratorClient = { studios: async () => { throw new StudioMcpError("not_set_up", "Studio's MCP server is not set up on this computer. In Studio, open Assistant…"); }, call: client.call };
    const unset = await (createGeneratorTools({ client: setup, place: () => place, guard: () => null, children: async () => [] })[0]!.execute({ prompt: "a rock" }, context("r")) as Promise<ToolResult>);
    check("a server that is not set up is not an unconfirmed generation", !unset.ok && unset.code === "studio_mcp_off" && unset.indeterminate !== true);
    const stop = new AbortController();
    respond = () => { stop.abort(); const error = new Error("Operation cancelled."); error.name = "AbortError"; throw error; };
    check("stopping the run stops the tool", await (mesh.execute({ prompt: "a rock" }, context("run-stop", stop.signal)) as Promise<ToolResult>).then(() => false, (error: Error) => error.name === "AbortError"));

    // A run cannot loop through the allowance.
    reset();
    respond = () => ({ ok: true, text: "done" });
    for (let index = 0; index < MAX_GENERATIONS_PER_RUN; index++) await run(mesh, { prompt: `rock ${index}` }, "run-cap");
    const capped = await run(material, { name: "Moss", prompt: "moss", baseMaterial: "Rock" }, "run-cap");
    check("a run stops at its cap, whichever generator it used", calls.length === MAX_GENERATIONS_PER_RUN && !capped.ok && capped.code === "generation_cap");
    check("another run starts from zero", (await run(mesh, { prompt: "a rock" }, "run-cap-2")).ok);

    // A material.
    reset();
    respond = (_name, args) => {
      tree.MaterialService = [{ path: "MaterialService.MossyBrick", className: "MaterialVariant" }];
      return { ok: true, text: JSON.stringify({ BaseMaterial: args.baseMaterial, Name: args.materialId }) };
    };
    const brick = await run(material, { name: "MossyBrick", prompt: "old red brick with moss", baseMaterial: "Brick" }, "run-2");
    check("a material is asked for in Roblox's own terms", JSON.stringify(calls[0]!.args) === JSON.stringify({ materialPattern: "Regular", materialId: "MossyBrick", baseMaterial: "Brick", materialDescription: "old red brick with moss", studio_id: "studio-1" }) && calls[0]!.timeoutMs === 300_000);
    check("the result says which two properties use it", brick.ok && /Material "Brick" and MaterialVariant "MossyBrick"/.test(brick.display) && /MaterialService\.MossyBrick/.test(brick.display) && (brick.data as { name: string }).name === "MossyBrick");
    reset();
    respond = () => ({ ok: true, text: JSON.stringify({ BaseMaterial: "Grass", Name: "Moss_2" }) });
    const renamed = await run(material, { name: "Moss", prompt: "soft moss", baseMaterial: "Grass", pattern: "Organic" }, "run-2");
    check("the names Roblox reports win over the ones asked for", calls[0]!.args.materialPattern === "Organic" && renamed.ok && /MaterialVariant "Moss_2"/.test(renamed.display));

    // An animation.
    reset();
    respond = () => {
      tree.Workspace = [...tree.Workspace!, { path: "Workspace.Rig", className: "Model" }];
      tree["ServerStorage.RBX_ASSISTANT_ANIMGEN"] = [{ path: "ServerStorage.RBX_ASSISTANT_ANIMGEN.Wave", className: "KeyframeSequence" }];
      return { ok: true, text: "Animation generated and saved as rbxassetid://80694882933003." };
    };
    const wave = await run(animation, { prompt: "wave hello with the right hand", duration: 2 }, "run-3");
    check("an animation is asked for with its length and no rig", JSON.stringify(calls[0]!.args) === JSON.stringify({ textPrompt: "wave hello with the right hand", duration: 2, studio_id: "studio-1" }));
    check("the result gives the animation id and says it was published", wave.ok && (wave.data as { animationId?: string }).animationId === "rbxassetid://80694882933003" && /published to the user's Roblox account/.test(wave.display));
    check("and names the rig Studio added and the clip it kept", wave.ok && /Workspace\.Rig is a rig Studio added/.test(wave.display) && /RBX_ASSISTANT_ANIMGEN\.Wave \(KeyframeSequence\)/.test(wave.display));
    reset();
    respond = () => ({ ok: true, text: "Saved the clip on the rig." });
    const onRig = await run(animation, { prompt: "sword swing", rigPath: "Workspace.Hero" }, "run-3");
    check("a named rig is passed on, and an answer with no id is shown as it came", calls[0]!.args.instance_path === "Workspace.Hero" && onRig.ok && /Roblox's answer below says where it is/.test(onRig.display) && /Saved the clip on the rig/.test(onRig.display));
    check("each generation looks up the Studio window afresh", studioCalls > 10);
  }

  // ── Tool, client and stand-in server together ──
  {
    const { client, toolCalls } = server();
    const tree: PlaceChild[] = [];
    const tools = createGeneratorTools({ client, place: () => ({ placeId: 4242, placeName: "Place3" }), guard: () => null, children: async (path) => path === "MaterialService" ? tree : null });
    const result = await tools[1]!.execute({ name: "MossyBrick", prompt: "old red brick with moss", baseMaterial: "Brick" }, { signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "c", ordinal: 0 }) as ToolResult;
    const sent = toolCalls().find((call) => call.name === "generate_material");
    check("end to end, the material request reaches the server with the window's id", result.ok && sent?.arguments.studio_id === "studio-1" && sent.arguments.materialId === "MossyBrick" && /MaterialVariant "MossyBrick"/.test(result.display));
    const elsewhere = createGeneratorTools({ client, place: () => ({ placeId: 5, placeName: "Other" }), guard: () => null, children: async () => null });
    const refused = await elsewhere[0]!.execute({ prompt: "a rock" }, { signal: new AbortController().signal, sessionId: "s", runId: "r", turn: 1, toolCallId: "c", ordinal: 0 }) as ToolResult;
    check("end to end, another place's window gets no generation", !refused.ok && refused.code === "studio_mcp_other_place" && !toolCalls().some((call) => call.name === "generate_mesh"));
  }
} finally {
  for (const client of clients) client.close();
  await sleep(100);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`studiomcp.smoke: ${passed} checks passed`);
