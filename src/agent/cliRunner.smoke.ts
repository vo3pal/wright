// Claude Code runs: the tool server's defences, the program's environment and
// arguments, and whole runs against a stand-in CLI (fakeClaudeCli.mjs).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, AgentRunOptions } from "./agent.js";
import { CliAgent, FileCliSessionStore, cliFailureMessage, renderTranscript } from "./cliRunner.js";
import type { Message, Tool, ToolImage } from "./types.js";
import { ToolServer } from "../host/toolServer.js";
import { parseHostCommand } from "../host/protocol.js";
import {
  CLAUDE_RUN_ENV, claudeCodeModels, claudeCodeStatus, claudeMcpConfig, claudeRunArgs, claudeUpdateCommand, cliEnvironment,
  detectClaudeInstallMethod, findClaudeCode, runCli, translateClaudeLine, updateClaudeCode,
  type CliCommand,
} from "../providers/cli/claudeCode.js";
import { claudeCatalogModel } from "../providers/claudeCodeAdapter.js";

let passed = 0;
async function check(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
  await run();
  passed++;
  console.log(`  ok   - ${name}`);
}

const fake: CliCommand = { program: process.execPath, args: [join(dirname(fileURLToPath(import.meta.url)), "fakeClaudeCli.mjs")] };
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A raw request, so headers a normal client would never send can be tested. */
function raw(url: string, options: { method?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: string; type: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = httpRequest({ host: target.hostname, port: target.port, path: target.pathname, method: options.method ?? "POST", headers: options.headers, agent: false }, (response) => {
      let body = "";
      response.on("data", (chunk) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, type: String(response.headers["content-type"] ?? "") }));
    });
    request.on("error", reject);
    request.end(options.body);
  });
}

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "wright-cli-"));
  const server = new ToolServer(40);
  try {
    // ── Tools the stand-in CLI calls ──
    const order: string[] = [];
    const tools: Tool[] = [
      { name: "get_tree", readOnly: true, risk: "read", description: "List children.", parameters: [{ name: "path", type: "string", required: true, description: "Path." }],
        execute: async (params) => ({ ok: true, display: `${String(params.path)}\n  Baseplate (Part)\n  SpawnLocation (SpawnLocation)` }) },
      { name: "create_instance", description: "Create an instance.", parameters: [
          { name: "className", type: "string", required: true, description: "Class." }, { name: "parentPath", type: "string", required: true, description: "Parent." }],
        execute: async (params) => {
          order.push(`start ${String(params.className)}`);
          await new Promise((resolve) => setTimeout(resolve, params.className === "A" ? 120 : 10));
          order.push(`end ${String(params.className)}`);
          return { ok: true, display: `Created ${String(params.className)}.` };
        } },
      { name: "screenshot", readOnly: true, risk: "read", description: "Take a picture.", parameters: [],
        execute: async () => ({ ok: true, display: "Viewport, 1x1 pixels.", images: [{ mediaType: "image/png", data: PNG, width: 1, height: 1 }] }) },
      { name: "slow_scan", readOnly: true, risk: "read", description: "Slow.", parameters: [],
        execute: (_params, context) => new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ ok: true, display: "done" }), 30_000);
          context?.signal.addEventListener("abort", () => { clearTimeout(timer); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); });
        }) },
    ];

    // ── Tool server ──
    const calls: string[] = [];
    const handle = await server.register({
      name: "wright", tools,
      call: async (name, args, signal) => {
        calls.push(name);
        if (name === "wait") await new Promise((resolve) => { const timer = setTimeout(resolve, 5_000); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(undefined); }); });
        if (name === "pause") await new Promise((resolve) => setTimeout(resolve, 150));
        return { text: `ran ${name} ${JSON.stringify(args)}${signal.aborted ? " (aborted)" : ""}`, isError: false };
      },
    });
    const auth = { Authorization: `Bearer ${handle.token}`, "Content-Type": "application/json" };
    // A null id sends a notification: a message that expects no answer.
    const rpc = (method: string, params: unknown = {}, id: number | null = 1, headers: Record<string, string> = auth) =>
      raw(handle.url, { headers, body: JSON.stringify({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params }) });

    await check("the server listens on loopback only, on a port of its own", () => {
      assert.match(handle.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      assert.ok(handle.token.length >= 40);
    });
    await check("a request from a web page is refused whatever else it carries", async () => {
      const response = await rpc("tools/list", {}, 1, { ...auth, Origin: "http://evil.example" });
      assert.equal(response.status, 403);
      assert.equal((await rpc("tools/list", {}, 1, { ...auth, Origin: "null" })).status, 403);
    });
    await check("a request under another host name is refused", async () => {
      assert.equal((await rpc("tools/list", {}, 1, { ...auth, Host: "evil.example" })).status, 403);
      assert.equal((await rpc("tools/list", {}, 1, { ...auth, Host: `127.0.0.1:${Number(new URL(handle.url).port) + 1}` })).status, 403);
    });
    await check("no token, a wrong token and a malformed one all get nothing", async () => {
      assert.equal((await rpc("tools/list", {}, 1, { "Content-Type": "application/json" })).status, 401);
      assert.equal((await rpc("tools/list", {}, 1, { ...auth, Authorization: `Bearer ${"x".repeat(43)}` })).status, 401);
      assert.equal((await rpc("tools/list", {}, 1, { ...auth, Authorization: `Basic ${handle.token}` })).status, 401);
      assert.equal(calls.length, 0);
    });
    await check("only POST of JSON to the one path is served", async () => {
      assert.equal((await raw(handle.url, { method: "GET", headers: auth })).status, 405);
      assert.equal((await raw(handle.url, { method: "DELETE", headers: auth })).status, 405);
      assert.equal((await raw(handle.url.replace("/mcp", "/other"), { headers: auth, body: "{}" })).status, 404);
      assert.equal((await raw(handle.url, { headers: { ...auth, "Content-Type": "text/plain" }, body: "{}" })).status, 415);
      assert.equal((await raw(handle.url, { headers: auth, body: "{not json" })).status, 400);
      assert.equal((await raw(handle.url, { headers: auth, body: "[]" })).status, 400);
    });
    await check("an oversized request is refused before it is read in", async () => {
      const response = await raw(handle.url, { headers: { ...auth, "Content-Length": String(5 * 1024 * 1024) }, body: "" }).catch(() => ({ status: 413 }));
      assert.equal(response.status, 413);
    });
    await check("initialize, ping, tools/list and unknown methods answer as JSON-RPC", async () => {
      const init = JSON.parse((await rpc("initialize", { protocolVersion: "2025-03-26" })).body);
      assert.equal(init.result.protocolVersion, "2025-03-26");
      assert.equal(init.result.serverInfo.name, "wright");
      assert.equal(JSON.parse((await rpc("initialize", { protocolVersion: "1999-01-01" })).body).result.protocolVersion, "2025-06-18");
      assert.deepEqual(JSON.parse((await rpc("ping")).body).result, {});
      const listed = JSON.parse((await rpc("tools/list")).body).result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean }; inputSchema: { type: string } }>;
      assert.deepEqual(listed.map((tool) => [tool.name, tool.annotations.readOnlyHint]), [["get_tree", true], ["create_instance", false], ["screenshot", true], ["slow_scan", true]]);
      assert.equal(listed[0]!.inputSchema.type, "object");
      assert.equal(JSON.parse((await rpc("resources/list")).body).error.code, -32601);
      assert.equal((await rpc("notifications/initialized", {}, null)).status, 202);
    });
    await check("a tool call answers as an event stream and passes the client's hints along", async () => {
      const response = await rpc("tools/call", { name: "get_tree", arguments: { path: "Workspace" } }, 7);
      assert.match(response.type, /text\/event-stream/);
      const data = response.body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      assert.deepEqual(data.at(-1), { jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: 'ran get_tree {"path":"Workspace"}' }], isError: false } });
    });
    await check("a call that waits keeps its client informed with progress", async () => {
      const response = await rpc("tools/call", { name: "pause", arguments: {}, _meta: { progressToken: "p1" } }, 8);
      const data = response.body.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
      assert.ok(data.filter((entry) => entry.method === "notifications/progress" && entry.params.progressToken === "p1").length >= 2);
      assert.equal(data.at(-1).id, 8);
    });
    await check("closing a session stops its calls in flight and its token stops working", async () => {
      const waiting = rpc("tools/call", { name: "wait", arguments: {} }, 9);
      await new Promise((resolve) => setTimeout(resolve, 60));
      handle.close();
      assert.match((await waiting).body, /aborted/);
      assert.equal((await rpc("tools/list")).status, 401);
    });

    // ── The program's environment and arguments ──
    await check("the child's environment is an allow-list: no keys, endpoints or other secrets", () => {
      const env = cliEnvironment({
        PATH: "/bin", Path: "C:\\bin", USERPROFILE: "C:\\Users\\me", NODE_EXTRA_CA_CERTS: "ca.pem", HTTPS_PROXY: "http://proxy", CLAUDE_CONFIG_DIR: "D:\\claude",
        ANTHROPIC_API_KEY: "sk-ant-secret", ANTHROPIC_AUTH_TOKEN: "sk-or-secret", ANTHROPIC_BASE_URL: "https://openrouter.ai/api", ANTHROPIC_MODEL: "other/model",
        CLAUDE_CODE_USE_BEDROCK: "1", OPENROUTER_API_KEY: "sk-or-x", WRIGHT_PROVIDER_API_KEY: "wright-secret", GITHUB_TOKEN: "ghp_x", AWS_SECRET_ACCESS_KEY: "aws",
      }, CLAUDE_RUN_ENV);
      assert.deepEqual(Object.keys(env).filter((name) => /ANTHROPIC|BEDROCK|OPENROUTER|WRIGHT|GITHUB|AWS/.test(name)), []);
      assert.equal(env.PATH, "/bin");
      assert.equal(env.Path, "C:\\bin");
      assert.equal(env.NODE_EXTRA_CA_CERTS, "ca.pem");
      assert.equal(env.CLAUDE_CONFIG_DIR, "D:\\claude");
      assert.equal(env.CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT, "0");
      // With no built-in tools, a tool held back for tool search could never be loaded: every Wright tool is declared up front.
      assert.equal(env.ENABLE_TOOL_SEARCH, "false");
      assert.equal(env.CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
    });
    await check("run arguments switch off built-in tools, settings and prompts, and allow only Wright's server", () => {
      const args = claudeRunArgs({ model: "sonnet", effort: "high", systemPromptFile: "s.md", mcpConfigFile: "m.json", sessionId: "abc" });
      const value = (name: string) => args[args.indexOf(name) + 1];
      assert.equal(value("--tools"), "");
      assert.equal(value("--setting-sources"), "");
      assert.equal(value("--allowedTools"), "mcp__wright");
      assert.equal(value("--permission-prompts"), "none");
      assert.equal(value("--effort"), "high");
      assert.equal(value("--session-id"), "abc");
      for (const flag of ["--strict-mcp-config", "--disable-slash-commands", "-p"]) assert.ok(args.includes(flag), flag);
      assert.ok(!args.some((arg) => /dangerously|bypassPermissions/.test(arg)));
      const resumed = claudeRunArgs({ model: "sonnet", effort: "ultra", systemPromptFile: "s.md", mcpConfigFile: "m.json", resume: "old", sessionId: "new" });
      assert.equal(resumed[resumed.indexOf("--resume") + 1], "old");
      assert.ok(!resumed.includes("--session-id") && !resumed.includes("--effort"));
      const config = JSON.parse(claudeMcpConfig("http://127.0.0.1:1/mcp", "tok"));
      assert.deepEqual(Object.keys(config.mcpServers), ["wright"]);
      assert.equal(config.mcpServers.wright.headers.Authorization, "Bearer tok");
    });
    await check("the program is found without ever running a .cmd shim, including quoted PATH and WinGet/Bun locations", () => {
      const bin = join(dir, "npm");
      const packaged = join(bin, "node_modules", "@anthropic-ai", "claude-code", "bin");
      mkdirSync(packaged, { recursive: true });
      writeFileSync(join(bin, "claude.cmd"), "@echo off");
      assert.equal(findClaudeCode({ PATH: bin }, "win32"), null);
      writeFileSync(join(packaged, "claude.exe"), "");
      assert.deepEqual(findClaudeCode({ PATH: `${join(dir, "empty")};"${bin}"` }, "win32"), { program: join(packaged, "claude.exe"), args: [] });
      assert.equal(findClaudeCode({ PATH: join(dir, "empty"), USERPROFILE: join(dir, "nobody") }, "win32"), null);
      const wingetPkg = join(dir, "local", "Microsoft", "WinGet", "Packages", "Anthropic.ClaudeCode_8wekyb3d8bbwe");
      mkdirSync(wingetPkg, { recursive: true });
      writeFileSync(join(wingetPkg, "claude.exe"), "");
      assert.deepEqual(findClaudeCode({ PATH: "", LOCALAPPDATA: join(dir, "local"), USERPROFILE: join(dir, "nobody") }, "win32"), { program: join(wingetPkg, "claude.exe"), args: [] });
      assert.equal(detectClaudeInstallMethod(join(packaged, "claude.exe")), "npm");
      assert.equal(claudeUpdateCommand("npm"), "npm install -g @anthropic-ai/claude-code@latest");
      assert.equal(detectClaudeInstallMethod(join(wingetPkg, "claude.exe")), "winget");
      assert.equal(claudeUpdateCommand("winget"), "winget upgrade Anthropic.ClaudeCode");
      assert.equal(detectClaudeInstallMethod("C:\\Users\\me\\.local\\bin\\claude.exe"), "native");
      assert.equal(claudeUpdateCommand("native"), "claude update");
    });
    await check("runCli settles cleanly on timeout and updateClaudeCode runs in place", async () => {
      const timed = await runCli({ program: process.execPath, args: ["-e", "setTimeout(() => {}, 10000)"] }, [], { timeoutMs: 250 });
      assert.equal(timed.timedOut, true);
      const versionFile = join(dir, "claude-ver.txt");
      writeFileSync(versionFile, "2.1.259");
      const res = await updateClaudeCode(fake, { env: { ...cliEnvironment(), FAKE_CLAUDE_VERSION_FILE: versionFile, FAKE_CLAUDE_NEXT_VERSION: "2.1.358" } });
      assert.equal(res.ok, true);
      assert.equal(res.previousVersion, "2.1.259");
      assert.equal(res.version, "2.1.358");
    });
    await check("stream lines translate, and bad or foreign lines are ignored", () => {
      assert.deepEqual(translateClaudeLine("not json"), []);
      assert.deepEqual(translateClaudeLine("[1,2]"), []);
      assert.deepEqual(translateClaudeLine(JSON.stringify({ type: "stream_event", parent_tool_use_id: "toolu_x", event: { type: "message_start" } })), []);
      assert.deepEqual(translateClaudeLine(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "mcp__wright__get_tree" } } })),
        [{ type: "tool_start", index: 2, id: "toolu_1", name: "get_tree" }]);
      const [result] = translateClaudeLine(JSON.stringify({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "limit", usage: { input_tokens: 5 } }));
      assert.ok(result?.type === "result" && !result.ok && result.errorStatus === 429 && result.usage.inputTokens === 5);
    });
    await check("status and models come from the program itself", async () => {
      const out = await claudeCodeStatus(fake);
      assert.deepEqual([out.installed, out.loggedIn, out.version, out.outdated], [true, false, "2.1.259", false]);
      assert.equal((await claudeCodeStatus(null)).installed, false);
      const models = await claudeCodeModels(fake);
      assert.deepEqual(models.map((model) => [model.value, model.efforts]), [["default", ["low", "medium", "high"]], ["haiku", []]]);
      const catalog = claudeCatalogModel(models[0]!);
      assert.equal(catalog.name, "Default (claude-future)");
      assert.deepEqual(catalog.serviceTiers, ["default", "priority"]);
      assert.equal(catalog.contextLength, 1_000_000);
      assert.equal(catalog.pricing.promptPer1M, null);
    });
    await check("the CLI provider commands parse, for the known providers only", () => {
      for (const type of ["cli_provider_status", "cli_provider_login", "cli_provider_cancel_login", "cli_provider_logout", "cli_provider_update"]) {
        assert.equal(parseHostCommand(JSON.stringify({ id: "1", type, provider: "claude-code" }))?.type, type);
        assert.equal(parseHostCommand(JSON.stringify({ id: "1", type, provider: "other" })), null);
      }
    });

    // ── Whole runs against the stand-in ──
    const sessions = new FileCliSessionStore(join(dir, "sessions.json"));
    const recordFile = join(dir, "record.json");
    const system: Message = { role: "system", content: "You are Wright." };
    let history: Message[] = [system];
    const agentFor = (threadKey: string, offered = tools) => new CliAgent({
      command: fake, model: "default", reasoningEffort: "high", tools: offered, toolServer: server, dataDir: join(dir, "cc"), threadKey, sessions, routeKey: "claude-code:route",
      env: cliEnvironment(process.env, { ...CLAUDE_RUN_ENV, FAKE_CLAUDE_RECORD: recordFile }),
    });
    const run = async (threadKey: string, runId: string, text: string, options: AgentRunOptions = {}, extra: Partial<Message> = {}, offered = tools) => {
      const events: AgentEvent[] = [];
      const agent = agentFor(threadKey, offered);
      agent.setEventHandler((event) => events.push(event));
      const result = await agent.run([...history, { role: "user", content: text, runId, ...extra }], { runId, accessMode: "auto", ...options });
      return { result, events, agent, types: events.map((event) => event.type) };
    };

    const first = await run("chat", "run-1", "SCENARIO:tools build something");
    await check("a run streams text, thinking and tool calls as the usual events, in order", () => {
      const { types, result, events } = first;
      assert.equal(types[0], "run_start");
      assert.equal(types.at(-1), "run_end");
      assert.deepEqual(types.filter((type) => ["turn_start", "tool_call_ready", "tool_start", "tool_end", "final"].includes(type)),
        ["turn_start", "tool_call_ready", "tool_start", "tool_end", "turn_start", "tool_call_ready", "tool_start", "tool_end", "turn_start", "final"]);
      assert.ok(types.includes("reasoning_delta") && types.includes("assistant_delta") && types.includes("tool_call_delta") && types.includes("context_budget"));
      const budget = events.find((event) => event.type === "context_budget");
      assert.ok(budget?.type === "context_budget" && budget.routeKey === "claude-code:route" && budget.model === "default", "the meter matches budgets by route and model");
      assert.equal(result.completed, true);
      assert.equal(result.finalText, "Saw 3 lines; create worked.");
      assert.equal(result.iterations, 3);
      const ready = events.find((event) => event.type === "tool_call_ready");
      const started = events.find((event) => event.type === "tool_start");
      assert.ok(ready?.type === "tool_call_ready" && started?.type === "tool_start" && ready.toolCallId === started.toolCallId && started.name === "get_tree");
      assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1));
    });
    await check("the run leaves a provider-neutral history: every call answered, in order", () => {
      const added = first.result.messages.slice(history.length);
      assert.deepEqual(added.map((message) => `${message.role}${message.tool_calls ? `:${message.tool_calls.map((call) => call.function.name)}` : ""}`),
        ["user", "assistant:get_tree", "tool", "assistant:create_instance", "tool", "assistant"]);
      assert.equal(added[1]!.content, "Looking at the place.");
      assert.equal(added[2]!.tool_call_id, added[1]!.tool_calls![0]!.id);
      assert.equal(added.at(-1)!.content, "Saw 3 lines; create worked.");
      assert.ok(added.slice(1).every((message) => message.runId === "run-1"));
      assert.ok(first.result.usage.totalTokens > 0 && first.result.usage.costUsd === 0);
    });
    await check("the program ran with Wright's arguments, in its own folder, without the host's secrets", () => {
      const record = JSON.parse(readFileSync(recordFile, "utf8")) as { args: string[]; env: string[]; cwd: string; system: string };
      assert.equal(record.args[record.args.indexOf("--tools") + 1], "");
      assert.equal(record.args[record.args.indexOf("--model") + 1], "default");
      assert.ok(record.args.includes("--session-id"));
      assert.match(record.system, /^You are Wright\./);
      assert.match(record.system, /mcp__wright__get_tree/);
      assert.equal(record.cwd.replace(/\\/g, "/").split("/").slice(-2).join("/"), "cc/work");
      assert.deepEqual(record.env.filter((name) => /^ANTHROPIC_|API_KEY$/.test(name)), []);
    });
    await check("the run's token file is gone afterwards, and the session is remembered", () => {
      assert.deepEqual(readdirSync(join(dir, "cc", "runs")), []);
      assert.deepEqual(sessions.get("chat")?.runIds, ["run-1"]);
    });
    history = first.result.messages;

    const second = await run("chat", "run-2", "and then?");
    await check("the next message continues the same session with only the new request", () => {
      assert.equal(second.result.finalText, "Heard: and then? [resumed]");
      assert.deepEqual(sessions.get("chat")?.runIds, ["run-1", "run-2"]);
      assert.equal(sessions.get("chat")?.sessionId, first.events.length ? sessions.get("chat")!.sessionId : "");
    });
    history = second.result.messages;

    await check("a chat whose history the session does not hold starts fresh from a transcript", async () => {
      const trimmed = history.filter((message) => message.runId !== "run-2");
      const saved = history;
      history = trimmed;
      const third = await run("chat", "run-3", "what now");
      history = saved;
      assert.equal(third.result.finalText, "Heard: what now [with transcript]");
      assert.deepEqual(sessions.get("chat")?.runIds, ["run-1", "run-3"]);
    });
    await check("a session the program has lost is replaced once, without failing the run", async () => {
      sessions.set("lost", { sessionId: "gone-0001-0001", runIds: ["run-1", "run-2"] });
      const recovered = await run("lost", "run-4", "still there?");
      assert.equal(recovered.result.completed, true);
      assert.equal(recovered.result.finalText, "Heard: still there? [with transcript]");
      assert.notEqual(sessions.get("lost")?.sessionId, "gone-0001-0001");
    });
    await check("a transcript keeps the newest turns and marks what it is", () => {
      const text = renderTranscript(history);
      assert.match(text, /^<earlier_conversation>/);
      assert.match(text, /User: SCENARIO:tools build something/);
      assert.match(text, /called get_tree\(\{"path":"Workspace"\}\)/);
      assert.match(text, /Assistant: Heard: and then\? \[resumed\]/);
      const short = renderTranscript(history, 200);
      assert.ok(short.includes("[The oldest turns are left out.]") && short.includes("and then?") && !short.includes("build something"));
      assert.equal(renderTranscript([system]), "");
    });

    history = [system];
    await check("an attached picture reaches the program with the request", async () => {
      const withPicture = await run("pictures", "run-5", "look at this", {}, { images: [{ mediaType: "image/png", data: PNG }] });
      assert.equal(withPicture.result.finalText, "Heard: look at this (+1 picture)");
    });
    await check("a tool's picture goes to the model, is stored, and stays out of events", async () => {
      const stored: ToolImage[][] = [];
      const shot = await run("pictures", "run-6", "SCENARIO:picture", {
        storeImages: async (images) => { stored.push(images); return images.map((image, index) => ({ id: `${index}`.padStart(24, "a"), mediaType: image.mediaType, bytes: 68 })); },
      });
      assert.equal(shot.result.finalText, "Result had 1 picture(s).");
      assert.equal(stored.length, 1);
      const end = shot.events.find((event) => event.type === "tool_end");
      assert.ok(end?.type === "tool_end" && end.result.ok && end.result.media?.length === 1 && !("images" in end.result && end.result.images));
      assert.ok(!JSON.stringify(shot.events).includes(PNG));
    });

    await check("Ask first pauses a change on the user's answer, and a refusal reaches the model", async () => {
      const asked: string[] = [];
      const denied = await run("approvals", "run-7", "SCENARIO:tools", {
        accessMode: "ask_first",
        requestApproval: async (request) => { asked.push(request.name); return "deny"; },
      });
      assert.deepEqual(asked, ["create_instance"]);
      assert.equal(denied.result.finalText, "Saw 3 lines; create was refused.");
      assert.ok(denied.types.includes("approval_requested") && denied.types.includes("approval_resolved"));
      const ends = denied.events.filter((event) => event.type === "tool_end");
      assert.ok(ends[1]?.type === "tool_end" && !ends[1].ok && /declined/.test(ends[1].preview));
      assert.equal(denied.events.filter((event) => event.type === "tool_start").length, 1, "a refused call never starts");
    });
    await check("Read only refuses a change even if the program asks for one", async () => {
      const readOnly = await run("approvals", "run-8", "SCENARIO:tools", { accessMode: "read_only" });
      assert.equal(readOnly.result.finalText, "Saw 3 lines; create was refused.");
      const offered = await run("approvals", "run-9", "SCENARIO:tools", { accessMode: "read_only" }, {}, tools.filter((tool) => tool.readOnly));
      const end = offered.events.filter((event) => event.type === "tool_end")[1];
      assert.ok(end?.type === "tool_end" && !end.ok && /Unknown tool/.test(end.preview), "a tool that was not offered cannot be called");
    });
    await check("changes sent together still run one at a time, in the order asked", async () => {
      order.length = 0;
      const parallel = await run("order", "run-10", "SCENARIO:parallel");
      assert.equal(parallel.result.completed, true, parallel.result.finalText);
      assert.deepEqual(order, ["start A", "end A", "start B", "end B"]);
      const added = parallel.result.messages.slice(1);
      assert.deepEqual(added.map((message) => message.role), ["user", "assistant", "tool", "tool", "tool", "assistant"]);
      assert.deepEqual(added.slice(2, 5).map((message) => message.tool_call_id), ["toolu_a", "toolu_b", "toolu_c"]);
    });

    await check("a program that starts with tools Wright did not give it is stopped before anything runs", async () => {
      const foreign = await run("refused", "run-11", "SCENARIO:foreign");
      assert.equal(foreign.result.completed, false);
      assert.match(foreign.result.finalText || "", /^$|tools Wright did not give it/);
      const failure = foreign.events.find((event) => event.type === "run_failure");
      assert.ok(failure?.type === "run_failure" && /tools Wright did not give it \(Bash\)/.test(failure.message) && failure.code === "cli_refused");
      assert.ok(!foreign.types.includes("tool_start"));
      const disconnected = await run("refused", "run-12", "SCENARIO:disconnected");
      const second = disconnected.events.find((event) => event.type === "run_failure");
      assert.ok(second?.type === "run_failure" && /could not connect to Wright's Studio tools/.test(second.message));
    });
    await check("sign-in, usage-limit and crash failures each say what happened", async () => {
      const signIn = await run("failures", "run-13", "SCENARIO:auth");
      assert.equal(signIn.result.terminationReason, "provider_incomplete");
      assert.match(signIn.result.finalText, /not signed in/);
      const limit = await run("failures", "run-14", "SCENARIO:limit");
      assert.match(limit.result.finalText, /usage limit.*reset at 5pm/s);
      const crash = await run("failures", "run-15", "SCENARIO:crash");
      assert.match(crash.result.finalText, /ended unexpectedly \(exit code 3\)[\s\S]*something broke/);
      assert.deepEqual(cliFailureMessage(null, 1, "").message, "Claude Code ended unexpectedly (exit code 1).");
      for (const failed of [signIn, limit, crash]) assert.deepEqual(failed.types.slice(-2), ["run_failure", "run_end"]);
    });
    await check("a missing program is reported, not thrown", async () => {
      const agent = new CliAgent({ command: { program: join(dir, "no-such-claude.exe"), args: [] }, model: "default", tools, toolServer: server,
        dataDir: join(dir, "cc"), threadKey: "missing", sessions });
      const result = await agent.run([system, { role: "user", content: "hi", runId: "run-16" }], { runId: "run-16" });
      assert.equal(result.completed, false);
      assert.match(result.finalText, /could not be started/);
    });
    await check("Stop interrupts the program and the tool it was waiting on", async () => {
      const events: AgentEvent[] = [];
      const agent = agentFor("stopping");
      agent.setEventHandler((event) => {
        events.push(event);
        if (event.type === "tool_start") setTimeout(() => agent.stop("Stopped by user."), 50);
      });
      const started = Date.now();
      const result = await agent.run([system, { role: "user", content: "SCENARIO:hang", runId: "run-17" }], { runId: "run-17", accessMode: "auto" });
      assert.ok(Date.now() - started < 8_000, "stop does not wait for the tool");
      assert.equal(result.terminationReason, "stopped");
      assert.equal(result.completed, false);
      const end = events.find((event) => event.type === "tool_end");
      assert.ok(end?.type === "tool_end" && !end.ok);
      assert.ok(!events.some((event) => event.type === "run_failure"), "a stop is not a failure");
      const added = result.messages.slice(1);
      assert.deepEqual(added.map((message) => message.role), ["user", "assistant", "tool"]);
      assert.equal(agent.stop(), false);
    });
    await check("a speed-only change reaches Claude Code without switching models or effort", async () => {
      const agent = agentFor("speed");
      agent.setEventHandler((event) => {
        if (event.type === "tool_start") agent.switchModel({ model: "default", reasoningEffort: "high", fastMode: true });
      });
      const result = await agent.run([system, { role: "user", content: "SCENARIO:switch", runId: "run-speed" }], { runId: "run-speed", accessMode: "auto" });
      assert.equal(result.finalText, "Now on default at high. Fast.");
    });
    await check("requestYield lets Claude Code finish the current inner iteration and exits cleanly before the next", async () => {
      const events: AgentEvent[] = [];
      const agent = agentFor("yielding");
      agent.setEventHandler((event) => {
        events.push(event);
        if (event.type === "reasoning_delta") agent.requestYield();
      });
      const result = await agent.run([system, { role: "user", content: "SCENARIO:tools", runId: "run-yield" }], { runId: "run-yield", accessMode: "auto" });
      assert.equal(result.completed, true);
      assert.equal(result.terminationReason, "completed");
      assert.ok(!events.some((event) => event.type === "run_failure"), "a graceful yield is not a failure");
      const startedTools = events.filter((event) => event.type === "tool_start").map((event) => event.type === "tool_start" ? event.name : "");
      assert.deepEqual(startedTools, ["get_tree", "create_instance"], "finishes the current iteration's tool calls cleanly");
      assert.ok(!events.some((event) => event.type === "turn_start" && event.turn > 1), "never starts the next inner iteration");
      assert.ok(sessions.get("yielding")?.sessionId, "saves the session so the next message resumes seamlessly");
    });
    await check("a model or effort chosen mid-run reaches Claude Code before its next model call", async () => {
      const events: AgentEvent[] = [];
      const agent = agentFor("switch");
      agent.setEventHandler((event) => {
        events.push(event);
        if (event.type === "tool_start") agent.switchModel({ model: "haiku", reasoningEffort: "low", label: "Haiku" });
      });
      const result = await agent.run([system, { role: "user", content: "SCENARIO:switch", runId: "run-switch" }], { runId: "run-switch", accessMode: "auto" });
      assert.equal(result.finalText, "Now on haiku at low.");
      const switches = events.filter((event) => event.type === "model_switch");
      assert.deepEqual(switches.map((event) => event.type === "model_switch" && [event.model, event.reasoningEffort, event.label]), [["haiku", "low", "Haiku"]]);
      assert.ok(events.findIndex((event) => event.type === "model_switch") < events.map((event) => event.type).lastIndexOf("turn_start"),
        "the notice comes before the call that uses the new model");
      const lastBudget = [...events].reverse().find((event) => event.type === "context_budget");
      assert.ok(lastBudget?.type === "context_budget" && lastBudget.model === "haiku", "the meter follows the model in use");
    });
    await check("owned resources are released at the end of every run", async () => {
      const cleaned: string[] = [];
      const agent = new CliAgent({ command: fake, model: "default", tools, toolServer: server, dataDir: join(dir, "cc"), threadKey: "cleanup", sessions,
        env: cliEnvironment(process.env, CLAUDE_RUN_ENV), onStopCleanup: async ({ runId }) => { cleaned.push(runId); } });
      await agent.run([system, { role: "user", content: "hello", runId: "run-18" }], { runId: "run-18" });
      assert.deepEqual(cleaned, ["run-18"]);
    });
    await check("the session file survives a restart and ignores damage", () => {
      const reopened = new FileCliSessionStore(join(dir, "sessions.json"));
      assert.deepEqual(reopened.get("chat")?.runIds, ["run-1", "run-3"]);
      writeFileSync(join(dir, "broken.json"), '{"a":{"sessionId":"../../etc","runIds":[]},"b":7,"c":{"sessionId":"good-session-id","runIds":["r"]}}');
      const damaged = new FileCliSessionStore(join(dir, "broken.json"));
      assert.equal(damaged.get("a"), undefined);
      assert.equal(damaged.get("b"), undefined);
      assert.deepEqual(damaged.get("c"), { sessionId: "good-session-id", runIds: ["r"] });
      assert.ok(existsSync(join(dir, "sessions.json")));
    });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\ncliRunner.smoke: ${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
