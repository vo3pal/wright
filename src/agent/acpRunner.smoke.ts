// Antigravity runs: the profile folder Wright gives the CLI, the ACP stream
// translation, and whole runs against a stand-in for `agy acp`
// (fakeAntigravityCli.mjs). No Google sign-in and no model.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, AgentRunOptions } from "./agent.js";
import { CliAgent, FileCliSessionStore } from "./cliRunner.js";
import type { Message, Tool, ToolImage } from "./types.js";
import { ToolServer } from "../host/toolServer.js";
import { parseHostCommand } from "../host/protocol.js";
import { cliEnvironment, type CliCommand } from "../providers/cli/claudeCode.js";
import {
  AGY_TOOL_PREFIX, AcpError, AcpTranslator, acpFailureMessage, antigravityArgs, antigravityModelsFrom, antigravityPaths, antigravityStatus, antigravityUsage,
  acpUsage, checkSessionFile, findAntigravity, fitAgyToolListing, isRetryableModelError, isSessionFile, prepareAntigravityHome, probeAntigravity, splitModelError, updateAntigravity, withAgyToolNames,
} from "../providers/cli/antigravity.js";
import { antigravityCatalogModel } from "../providers/antigravityAdapter.js";

let passed = 0;
async function check(name: string, run: () => unknown | Promise<unknown>): Promise<void> {
  await run();
  passed++;
  console.log(`  ok   - ${name}`);
}

const fakePath = join(dirname(fileURLToPath(import.meta.url)), "fakeAntigravityCli.mjs");
const fake: CliCommand = { program: process.execPath, args: [fakePath] };
const signedOut: CliCommand = { program: process.execPath, args: [fakePath, "--fake-signed-out"] };
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

type Recorded = { kind: string; [key: string]: unknown };
const readRecord = (file: string): Recorded[] => {
  try { return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Recorded); } catch { return []; }
};

async function main(): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "wright-agy-"));
  const server = new ToolServer(40);
  try {
    const order: string[] = [];
    const tools: Tool[] = [
      { name: "get_tree", readOnly: true, risk: "read", description: "List children.", parameters: [{ name: "path", type: "string", required: true, description: "Path." }],
        execute: async (params) => ({ ok: true, display: `${String(params.path)} (deeper levels: slow_scan)\n  Baseplate (Part)\n  SpawnLocation (SpawnLocation)` }) },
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

    // ── The program, its folder and its arguments ──
    const dataDir = join(dir, "agy");
    const paths = antigravityPaths(dataDir);
    await check("Wright's profile folder holds an agent whose only built-in tool is the file viewer and keeps paid credits off", () => {
      prepareAntigravityHome(paths);
      const agent = readFileSync(join(paths.home, "config", "agents", "wright.md"), "utf8");
      assert.match(agent, /^---\nname: wright\n/);
      assert.match(agent, /\ntools: \[view_file\]\n/);
      assert.match(agent, /Resource offloaded to file:.*read_file/s);
      assert.match(agent, /\nsubagent: false\n/);
      assert.match(agent, /\ncommandExecutionPolicy: off\n/);
      const settingsFile = join(paths.home, "antigravity-cli", "settings.json");
      assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).useG1Credits, false);
      writeFileSync(settingsFile, JSON.stringify({ useG1Credits: true, auth: { type: "oauth-personal" } }));
      prepareAntigravityHome(paths);
      assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), { useG1Credits: false, auth: { type: "oauth-personal" } }, "Antigravity's own choices stay");
    });
    await check("the run arguments use that folder and agent, and never skip permissions", () => {
      const args = antigravityArgs(paths);
      assert.equal(args[0], "acp");
      assert.equal(args[args.indexOf("--agent") + 1], "wright");
      assert.equal(args[args.indexOf("--gemini-dir") + 1], paths.home);
      assert.ok(args.includes("--include-default-customizations=false") && args.includes("--process-per-session"));
      assert.ok(!args.some((arg) => /dangerously|sandbox=false/.test(arg)));
    });
    await check("the program is found on PATH or where Google's installer puts it, never as a shim", () => {
      const local = join(dir, "local");
      mkdirSync(join(local, "agy", "bin"), { recursive: true });
      writeFileSync(join(local, "agy", "bin", "agy.exe"), "");
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "agy.cmd"), "@echo off");
      assert.deepEqual(findAntigravity({ PATH: bin, LOCALAPPDATA: local }, "win32"), { program: join(local, "agy", "bin", "agy.exe"), args: [] });
      assert.equal(findAntigravity({ PATH: bin, USERPROFILE: join(dir, "nobody") }, "win32"), null);
    });
    await check("the child's environment is an allow-list: no Gemini or Google keys, no Wright secrets", () => {
      const env = cliEnvironment({ PATH: "/bin", USERPROFILE: "C:\\Users\\me", GEMINI_API_KEY: "g", GOOGLE_API_KEY: "g", GOOGLE_CLOUD_PROJECT: "p", GOOGLE_APPLICATION_CREDENTIALS: "c.json", WRIGHT_PROVIDER_API_KEY: "w" });
      assert.deepEqual(Object.keys(env).sort(), ["PATH", "USERPROFILE"]);
    });

    // ── Models, plan, sign-in ──
    await check("models come from the session's options; levels from its pairings; orchestrators are left out", () => {
      const models = antigravityModelsFrom({
        models: { availableModels: [{ modelId: "gemini-4-neon-low" }, { modelId: "gemini-4-neon-high" }, { modelId: "gemini-4-neon-xhigh" }, { modelId: "gemini-pro-orchestrator" }, { modelId: "claude-x-medium" }] },
        configOptions: [
          { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }, { value: "gemini-pro-orchestrator", name: "Orchestrator" }, { value: "claude-x", name: "Claude X" }, { value: "" }] },
          { id: "thought_level", currentValue: "high", options: [] },
        ],
      });
      assert.deepEqual(models.map((model) => [model.value, model.efforts, model.defaultEffort]), [["gemini-4-neon", ["low", "high", "xhigh"], "high"], ["claude-x", ["medium"], "medium"]]);
      const catalog = antigravityCatalogModel(models[0]!);
      assert.deepEqual([catalog.contextLength, catalog.pricing.promptPer1M, catalog.inputModalities], [1_048_576, null, ["text", "image"]]);
      assert.equal(antigravityCatalogModel(models[1]!).contextLength, 200_000);
    });
    await check("status reports version, email, plan and models, reuses one probe session, and updates cleanly", async () => {
      const recordFile = join(dir, "status.jsonl");
      const env = { ...cliEnvironment(), FAKE_AGY_RECORD: recordFile };
      const status = await antigravityStatus(fake, paths, { env });
      assert.deepEqual([status.installed, status.loggedIn, status.version, status.outdated, status.plan, status.email], [true, true, "1.5.22", false, "Google AI Pro", "user@example.com"]);
      assert.deepEqual(status.models?.map((model) => model.value), ["gemini-4-neon", "gemini-4-hydrogen", "claude-sonnet-5-5"]);
      await probeAntigravity(fake, paths, { env });
      const opened = readRecord(recordFile).filter((entry) => entry.kind === "session/new" || entry.kind === "session/resume").map((entry) => entry.kind);
      assert.deepEqual(opened, ["session/new", "session/resume"]);
      assert.equal((await antigravityStatus(null, paths)).installed, false);
      const old = await antigravityStatus(fake, paths, { env: { ...env, FAKE_AGY_VERSION: "1.2.16" } });
      assert.equal(old.tooOld, true);
      assert.match(old.problem ?? "", /too old.*agy update/);
      const versionFile = join(dir, "agy-ver.txt");
      writeFileSync(versionFile, "1.5.22");
      const updated = await updateAntigravity(fake, { env: { ...cliEnvironment(), FAKE_AGY_VERSION_FILE: versionFile, FAKE_AGY_NEXT_VERSION: "1.6.4" } });
      assert.equal(updated.ok, true);
      assert.equal(updated.previousVersion, "1.5.22");
      assert.equal(updated.version, "1.6.4");
    });
    await check("no way Wright starts agy lets its updater open a console window", async () => {
      const updaterFile = join(dir, "updater.txt");
      const env = { ...cliEnvironment(), FAKE_AGY_UPDATER_RECORD: updaterFile };
      await antigravityStatus(fake, paths, { env });
      await antigravityUsage(fake, paths, { env });
      const lines = readFileSync(updaterFile, "utf8").trim().split(/\r?\n/);
      assert.ok(lines.some((line) => line.startsWith("--version")) && lines.some((line) => line.startsWith("acp")) && lines.some((line) => line.startsWith("usage")));
      assert.deepEqual(lines.filter((line) => !line.endsWith(" true")), [], "agy reads only `true` as off");
    });
    await check("a missing sign-in is a state, not an error, and avoids starting ACP", async () => {
      const outRecord = join(dir, "signed-out.jsonl");
      const status = await antigravityStatus(signedOut, antigravityPaths(join(dir, "signed-out")), { env: { ...cliEnvironment(), FAKE_AGY_RECORD: outRecord } });
      assert.deepEqual([status.installed, status.loggedIn], [true, false]);
      assert.match(status.problem ?? "", /not signed in/);
      assert.deepEqual(readRecord(outRecord), [], "fast login --status detects signed-out without spawning agy acp");
    });
    await check("the CLI provider commands parse for Antigravity too", () => {
      for (const type of ["cli_provider_status", "cli_provider_login", "cli_provider_cancel_login", "cli_provider_logout", "cli_provider_update"]) {
        assert.equal(parseHostCommand(JSON.stringify({ id: "1", type, provider: "antigravity" }))?.type, type);
      }
    });

    // ── Translation ──
    await check("session updates become turns: a new one starts after a tool finished, and the summary field is dropped", () => {
      const translator = new AcpTranslator();
      const events = [
        ...translator.update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm." } }),
        ...translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking." } }),
        ...translator.update({ sessionUpdate: "tool_call", toolCallId: "call_1", name: `${AGY_TOOL_PREFIX}get_tree`, rawInput: { path: "Workspace", toolSummary: "x" }, status: "in_progress" }),
        ...translator.update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", name: `${AGY_TOOL_PREFIX}get_tree`, status: "completed" }),
        ...translator.update({ sessionUpdate: "usage_update", used: 900, size: 1000 }),
        ...translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } }),
        ...translator.finish("end_turn", { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }),
      ];
      assert.deepEqual(events.map((event) => event.type), [
        "message_start", "thinking_delta", "text_delta", "tool_start", "tool_arguments_delta", "block_stop", "context",
        "assistant", "message_end", "message_start", "text_delta", "assistant", "message_end",
      ]);
      const args = events.find((event) => event.type === "tool_arguments_delta");
      assert.ok(args?.type === "tool_arguments_delta" && args.json === '{"path":"Workspace"}');
      const firstAssistant = events.find((event) => event.type === "assistant");
      assert.ok(firstAssistant?.type === "assistant" && firstAssistant.content.length === 2 && firstAssistant.content[1]!.type === "tool_use" && firstAssistant.content[1]!.name === "get_tree");
      assert.equal(translator.finalText, "Done.");
      assert.ok(events.every((event) => event.type !== "message_end" || event.countsContext === false));
    });
    await check("a tool that is not Wright's is noted, and one that acts is marked risky", () => {
      const translator = new AcpTranslator();
      assert.deepEqual(translator.update({ sessionUpdate: "tool_call", toolCallId: "c", name: "run_command", kind: "execute" }), []);
      translator.update({ sessionUpdate: "tool_call", toolCallId: "d", name: "manage_task", kind: "other" });
      assert.deepEqual(translator.foreign, [{ name: "run_command", risky: true }, { name: "manage_task", risky: false }]);
      assert.deepEqual(translator.update({ sessionUpdate: "nonsense" }), []);
    });
    await check("the file viewer may open what agy saved for a session, and nothing else", () => {
      const brain = join(paths.home, "antigravity-cli", "brain");
      const view = (Path: unknown, name = "read_file") => isSessionFile(paths, { name, rawInput: { Path } });
      const picture = join(brain, "7441572a-2912", ".system_generated", "steps", "8", "media_0.png");
      assert.ok(view(picture));
      assert.ok(view(`file:///${picture.replaceAll("\\", "/")}`));
      // Windows usernames with spaces or accents arrive URL-encoded in file:// URIs.
      const spacedPaths = antigravityPaths(join(dir, "John Smith & José", "agy"));
      const spacedPic = join(spacedPaths.home, "antigravity-cli", "brain", "7441572a-2912", ".system_generated", "steps", "8", "media_0.png");
      const encodedUri = `file:///${spacedPic.replaceAll("\\", "/").split("/").map((seg, i) => (i === 0 && seg.endsWith(":") ? seg : encodeURIComponent(seg))).join("/")}`;
      assert.ok(isSessionFile(spacedPaths, { name: "read_file", rawInput: { Path: encodedUri } }), "URL-encoded spaces/Unicode in Windows home paths are accepted");
      const encodedNoScheme = spacedPic.replaceAll("\\", "/").split("/").map((seg, i) => (i === 0 && seg.endsWith(":") ? seg : encodeURIComponent(seg))).join("/");
      assert.ok(isSessionFile(spacedPaths, { name: "read_file", rawInput: { Path: encodedNoScheme } }), "percent-encoded paths without file:// are accepted");
      assert.ok(view(`"${picture}"`), "accidental wrapping quotes are stripped");
      assert.ok(view(join(brain, "7441572a-2912", ".system_generated", "steps", "8", "output.txt")));
      assert.ok(view(join(brain, "7441572a-2912", ".user_uploaded", "uploaded_media_1797126128548.jpg")));
      assert.ok(view(join(brain, "7441572a-2912", ".user_uploaded", "Screenshot (1) copy.png")), "uploaded filenames with spaces and parens are accepted");
      assert.deepEqual(checkSessionFile(paths, { name: "write_file", rawInput: { Path: picture } }), { ok: false, reason: "not_view_tool" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: join(brain, "7441572a-2912", ".system_generated", "logs", "transcript.jsonl") } }), { ok: false, reason: "bad_session_path" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: join(brain, "7441572a-2912", ".system_generated", "steps", "8", "sub", "media_0.png") } }), { ok: false, reason: "bad_filename" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: `${join(brain, "7441572a-2912", ".system_generated", "steps", "8")}/../../../../settings.json` } }), { ok: false, reason: "bad_session_path" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: `${join(brain, "7441572a-2912", ".system_generated", "steps", "8")}/../../../../../settings.json` } }), { ok: false, reason: "outside_session" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: join(paths.home, "antigravity-cli", "settings.json") } }), { ok: false, reason: "outside_session" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: join(paths.home, "..", "providers.json") } }), { ok: false, reason: "outside_session" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { path: picture } }), { ok: false, reason: "wrong_arg" });
      assert.deepEqual(checkSessionFile(paths, { name: "read_file", rawInput: { Path: undefined } }), { ok: false, reason: "missing_path" });
      const translator = new AcpTranslator(paths);
      translator.update({ sessionUpdate: "tool_call", toolCallId: "v", name: "read_file", kind: "read", rawInput: { Path: picture } });
      assert.deepEqual(translator.foreign, []);
      // A pending read_file whose rawInput arrives on the follow-up update is validated once arguments arrive.
      translator.update({ sessionUpdate: "tool_call", toolCallId: "v2", name: "read_file", kind: "read", status: "pending" });
      assert.deepEqual(translator.foreign, []);
      translator.update({ sessionUpdate: "tool_call_update", toolCallId: "v2", status: "in_progress", rawInput: { Path: picture } });
      assert.deepEqual(translator.foreign, []);
      translator.update({ sessionUpdate: "tool_call", toolCallId: "v3", name: "read_file", kind: "read", status: "pending" });
      translator.update({ sessionUpdate: "tool_call_update", toolCallId: "v3", status: "failed" });
      assert.deepEqual(translator.foreign, [{ name: "read_file", risky: true, detail: "missing_path" }]);
      translator.update({ sessionUpdate: "tool_call", toolCallId: "w", name: "read_file", kind: "read", rawInput: { Path: join(paths.home, "..", "providers.json") } });
      assert.deepEqual(translator.foreign, [
        { name: "read_file", risky: true, detail: "missing_path" },
        { name: "read_file", risky: true, detail: "outside_session" },
      ]);
    });
    await check("a ⚠ error line from agy is the model call failing, not the model's words", () => {
      assert.deepEqual(splitModelError("Plan.\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.\n"),
        { text: "Plan.", error: "INVALID_ARGUMENT (code 400): Request contains an invalid argument." });
      assert.deepEqual(splitModelError("⚠ Careful: this deletes parts."), { text: "⚠ Careful: this deletes parts.", error: null });
      assert.deepEqual(splitModelError("Watch for ⚠ INVALID_ARGUMENT (code 400) in logs, then continue."), { text: "Watch for ⚠ INVALID_ARGUMENT (code 400) in logs, then continue.", error: null });
      assert.ok(isRetryableModelError("INVALID_ARGUMENT (code 400): x") && !isRetryableModelError("RESOURCE_EXHAUSTED (code 429): x"));
      const translator = new AcpTranslator();
      translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "\n⚠ INVALID_ARGUMENT (code 400): " } });
      translator.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Request contains an invalid argument.\n" } });
      const events = translator.finish("end_turn", acpUsage(undefined));
      assert.equal(translator.modelError, "INVALID_ARGUMENT (code 400): Request contains an invalid argument.");
      assert.equal(translator.finalText, "");
      assert.ok(!events.some((event) => event.type === "assistant"), "nothing is saved as the model's reply");
      const plain = new AcpTranslator();
      plain.update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "All done." } });
      plain.finish("end_turn", acpUsage(undefined));
      assert.equal(plain.modelError, null);
    });
    await check("failures read as plain sentences", () => {
      assert.equal(acpFailureMessage(new Error("INVALID_ARGUMENT (code 400): Request contains an invalid argument."), null, "").code, "provider_rejected");
      assert.match(acpFailureMessage(new Error("INVALID_ARGUMENT (code 400): x"), null, "").message, /smaller parts/);
      assert.match(acpFailureMessage(new AcpError(-32000, "Authentication required"), null, "").message, /not signed in/);
      assert.equal(acpFailureMessage(new AcpError(-32603, "RESOURCE_EXHAUSTED: quota"), null, "").code, "provider_rate_limit");
      assert.match(acpFailureMessage(null, "refusal", "").message, /declined/);
      assert.match(acpFailureMessage(null, null, "line one\nboom").message, /ended unexpectedly\.\nline one\nboom/);
    });

    await check("a tool listing too big for agy keeps every tool, shortens the longest descriptions and moves them whole into the instructions", () => {
      const schema = { type: "object", properties: { path: { type: "string", description: "Where." } }, required: [], additionalProperties: false };
      const long = (name: string, size: number) => ({ name, parameters: schema,
        description: `Do the ${name} thing in one call. ${"More detail about how to use it well. ".repeat(Math.ceil(size / 38))}`.slice(0, size) });
      const listed = [long("small", 120), long("big", 3_000), long("bigger", 4_000), long("medium", 1_500)];
      const untouched = fitAgyToolListing(listed, 100_000);
      assert.equal(untouched.descriptions.size, 0);
      assert.equal(untouched.notes, "");
      const fitted = fitAgyToolListing(listed, 5_000);
      assert.deepEqual([...fitted.descriptions.keys()].sort(), ["big", "bigger"], "the longest go first, and only as many as needed");
      const bytes = listed.reduce((sum, tool) => sum + Buffer.byteLength(tool.name) + Buffer.byteLength(fitted.descriptions.get(tool.name) ?? tool.description) + Buffer.byteLength(JSON.stringify(tool.parameters)), 0);
      assert.ok(bytes <= 5_000, `${bytes} bytes`);
      assert.equal(fitted.descriptions.get("big"), "Do the big thing in one call. See Tool notes.");
      assert.ok(fitted.notes.startsWith("# Tool notes\n"));
      assert.ok(fitted.notes.includes(`## mcp_wright_big\n${listed[1]!.description}`) && fitted.notes.includes(`## mcp_wright_bigger\n${listed[2]!.description}`));
      assert.ok(fitted.notes.indexOf("## mcp_wright_big\n") < fitted.notes.indexOf("## mcp_wright_bigger\n"), "notes keep the tools' own order");
      assert.ok(!fitted.notes.includes("## mcp_wright_medium") && !fitted.notes.includes("## mcp_wright_small"));
      const unbroken = fitAgyToolListing([{ name: "one", parameters: schema, description: `${"word ".repeat(80)}and no full stop` }], 10);
      assert.ok(unbroken.descriptions.get("one")!.length < 300, "a description with no sentence break is cut at a word");
    });

    await check("tool names are written as agy publishes them, so the model has no bare name to copy (2026-12-14)", () => {
      const names = ["update_plan", "get_tree", "get_children", "grep", "wait", "screenshot"];
      assert.equal(withAgyToolNames("Call update_plan, then get_tree. Use `grep` or grep(\"x\").", names),
        "Call mcp_wright_update_plan, then mcp_wright_get_tree. Use `mcp_wright_grep` or mcp_wright_grep(\"x\").");
      assert.equal(withAgyToolNames("already mcp_wright_update_plan; my_update_plan, update_plans, Systems/update_plan, task.wait(1)", names),
        "already mcp_wright_update_plan; my_update_plan, update_plans, Systems/update_plan, task.wait(1)", "names inside other words, paths and methods stay");
      assert.equal(withAgyToolNames("wait for the screenshot, then grep the logs", names), "wait for the screenshot, then grep the logs", "one-word names stay plain words in prose");
      assert.equal(withAgyToolNames("  called get_children({\"path\":\"Workspace\"})", names), "  called mcp_wright_get_children({\"path\":\"Workspace\"})");
    });

    // ── Whole runs against the stand-in ──
    const sessions = new FileCliSessionStore(join(dir, "sessions.json"));
    const recordFile = join(dir, "record.jsonl");
    const system: Message = { role: "system", content: "You are Wright. Look with get_tree first, and take a `screenshot` to check." };
    let history: Message[] = [system];
    const agentFor = (threadKey: string, offered = tools, command = fake) => new CliAgent({
      command, backend: "antigravity", model: "gemini-4-hydrogen", reasoningEffort: "low", tools: offered, toolServer: server, dataDir, threadKey, sessions,
      routeKey: "antigravity:route", env: { ...cliEnvironment(), FAKE_AGY_RECORD: recordFile },
    });
    const run = async (threadKey: string, runId: string, text: string, options: AgentRunOptions = {}, extra: Partial<Message> = {}, offered = tools) => {
      const events: AgentEvent[] = [];
      const agent = agentFor(threadKey, offered);
      agent.setEventHandler((event) => events.push(event));
      const result = await agent.run([...history, { role: "user", content: text, runId, ...extra }], { runId, accessMode: "auto", ...options });
      return { result, events, agent, types: events.map((event) => event.type) };
    };

    writeFileSync(recordFile, "");
    const first = await run("chat", "run-1", "SCENARIO:tools build something");
    await check("a run streams thinking, text and tool calls as the usual events, in order", () => {
      const { types, result, events } = first;
      assert.equal(result.completed, true, result.finalText);
      assert.equal(types[0], "run_start");
      assert.equal(types.at(-1), "run_end");
      assert.deepEqual(types.filter((type) => ["turn_start", "tool_call_ready", "tool_start", "tool_end", "final"].includes(type)),
        ["turn_start", "tool_call_ready", "tool_start", "tool_end", "turn_start", "tool_call_ready", "tool_start", "tool_end", "turn_start", "final"]);
      assert.ok(types.includes("reasoning_delta") && types.includes("assistant_delta") && types.includes("tool_call_delta"));
      const budgets = events.filter((event) => event.type === "context_budget");
      assert.ok(budgets.length >= 1 && budgets.every((event) => event.type === "context_budget" && event.contextLength === 1048576 && event.routeKey === "antigravity:route" && event.source === "Antigravity"));
      assert.ok(events.every((event) => event.type !== "model_stream_end" || event.countsContext === false), "the prompt's usage spans many calls and is not the context size");
      assert.equal(result.finalText, "Saw 3 lines; create worked.");
      const ready = events.find((event) => event.type === "tool_call_ready");
      const started = events.find((event) => event.type === "tool_start");
      assert.ok(ready?.type === "tool_call_ready" && started?.type === "tool_start" && ready.toolCallId === started.toolCallId && started.name === "get_tree",
        "the tool server's call joins the call Antigravity announced");
      assert.deepEqual(events.map((event) => event.sequence), events.map((_, index) => index + 1));
    });
    await check("the run leaves a provider-neutral history: every call answered, in order, with usage", () => {
      const added = first.result.messages.slice(history.length);
      assert.deepEqual(added.map((message) => `${message.role}${message.tool_calls ? `:${message.tool_calls.map((call) => call.function.name)}` : ""}`),
        ["user", "assistant:get_tree", "tool", "assistant:create_instance", "tool", "assistant"]);
      assert.equal(added[1]!.content, "Looking at the place.");
      assert.equal(added[2]!.tool_call_id, added[1]!.tool_calls![0]!.id);
      assert.equal(JSON.parse(added[1]!.tool_calls![0]!.function.arguments).path, "Workspace");
      assert.equal(added.at(-1)!.content, "Saw 3 lines; create worked.");
      assert.ok(first.result.usage.totalTokens > 0 && first.result.usage.costUsd === 0);
    });
    await check("the program got Wright's tools, instructions, model and level, in its own folder", () => {
      const record = readRecord(recordFile);
      const start = record.find((entry) => entry.kind === "start") as unknown as { args: string[]; env: string[]; cwd: string };
      assert.equal(start.args[start.args.indexOf("--gemini-dir") + 1], paths.home);
      assert.equal(start.cwd, paths.work);
      assert.deepEqual(start.env.filter((name) => /API_KEY|GOOGLE_|GEMINI_/.test(name)), []);
      const opened = record.find((entry) => entry.kind === "session/new") as unknown as { cwd: string; system: string; eager: unknown; mcpServers: Array<{ name: string; type: string; headers: string[] }> };
      assert.equal(opened.cwd, paths.work);
      assert.match(opened.system, /^# Tool names\n/, "the prefix comes first, before anything names a tool");
      assert.ok(opened.system.includes("You are Wright. Look with mcp_wright_get_tree first, and take a `mcp_wright_screenshot` to check."),
        "the instructions name every tool as agy publishes it");
      const results = record.filter((entry) => entry.kind === "result") as unknown as Array<{ name: string; text: string }>;
      assert.match(results.find((entry) => entry.name === "mcp_wright_get_tree")!.text, /^Workspace \(deeper levels: mcp_wright_slow_scan\)/, "a result names tools in full too");
      assert.match(first.result.messages.find((message) => message.role === "tool")!.content, /^Workspace \(deeper levels: slow_scan\)/, "the saved history keeps the plain names");
      assert.deepEqual(opened.eager, ["wright"], "Wright's tools must be eager, or agy 1.5.26 hides them behind call_mcp_tool");
      assert.deepEqual(opened.mcpServers.map((entry) => [entry.name, entry.type, entry.headers]), [["wright", "http", ["Authorization"]]]);
      assert.deepEqual((record.find((entry) => entry.kind === "tools") as unknown as { names: string[] }).names, tools.map((tool) => tool.name));
      const sent = record.find((entry) => entry.kind === "prompt") as unknown as { model: string; thought: string };
      assert.deepEqual([sent.model, sent.thought], ["gemini-4-hydrogen", "low"]);
      assert.deepEqual(sessions.get("chat")?.runIds, ["run-1"]);
    });
    history = first.result.messages;

    const second = await run("chat", "run-2", "and then?");
    await check("the next message resumes the same session with only the new request", () => {
      assert.equal(second.result.finalText, "Heard: and then? [resumed]");
      assert.deepEqual(sessions.get("chat")?.runIds, ["run-1", "run-2"]);
    });
    history = second.result.messages;
    await check("a session Antigravity has lost is replaced once, from a transcript", async () => {
      sessions.set("lost", { sessionId: "gone-0001-0001", runIds: ["run-1", "run-2"] });
      const recovered = await run("lost", "run-3", "still there?");
      assert.equal(recovered.result.completed, true, recovered.result.finalText);
      assert.equal(recovered.result.finalText, "Heard: still there? [with transcript]");
      assert.notEqual(sessions.get("lost")?.sessionId, "gone-0001-0001");
    });

    history = [system];
    await check("an attached picture reaches the program as an ACP image block", async () => {
      const withPicture = await run("pictures", "run-4", "look at this", {}, { images: [{ mediaType: "image/png", data: PNG }] });
      assert.equal(withPicture.result.finalText, "Heard: look at this (+1 picture)");
    });
    await check("a tool's picture goes to the model, is stored, and stays out of events", async () => {
      const stored: ToolImage[][] = [];
      const shot = await run("pictures", "run-5", "SCENARIO:picture", {
        storeImages: async (images) => { stored.push(images); return images.map((image, index) => ({ id: `${index}`.padStart(24, "a"), mediaType: image.mediaType, bytes: 68 })); },
      });
      assert.equal(shot.result.finalText, "Result had 1 picture(s).");
      assert.equal(stored.length, 1);
      assert.ok(!JSON.stringify(shot.events).includes(PNG));
    });
    await check("Ask first pauses a change on the user's answer, and a refusal reaches the model", async () => {
      const asked: string[] = [];
      const denied = await run("approvals", "run-6", "SCENARIO:tools", {
        accessMode: "ask_first",
        requestApproval: async (request) => { asked.push(request.name); return "deny"; },
      });
      assert.deepEqual(asked, ["create_instance"]);
      assert.equal(denied.result.finalText, "Saw 3 lines; create was refused.");
      assert.equal(denied.events.filter((event) => event.type === "tool_start").length, 1, "a refused call never starts");
    });
    await check("Read only refuses a change even if the program asks for one", async () => {
      const readOnly = await run("approvals", "run-7", "SCENARIO:tools", { accessMode: "read_only" });
      assert.equal(readOnly.result.finalText, "Saw 3 lines; create was refused.");
    });
    await check("changes sent together still run one at a time, in the order asked", async () => {
      order.length = 0;
      const parallel = await run("order", "run-8", "SCENARIO:parallel");
      assert.equal(parallel.result.completed, true, parallel.result.finalText);
      assert.deepEqual(order, ["start A", "end A", "start B", "end B"]);
      const added = parallel.result.messages.slice(1);
      assert.deepEqual(added.map((message) => message.role), ["user", "assistant", "tool", "tool", "assistant"]);
      const ids = added[1]!.tool_calls!.map((call) => call.id);
      assert.deepEqual(added.slice(2, 4).map((message) => message.tool_call_id), ids, "each result answers the call it belongs to");
    });
    await check("a tool Wright did not give it is refused and the run is stopped", async () => {
      writeFileSync(recordFile, "");
      const foreign = await run("refused", "run-9", "SCENARIO:foreign");
      assert.equal(foreign.result.completed, false);
      const failure = foreign.events.find((event) => event.type === "run_failure");
      assert.ok(failure?.type === "run_failure" && /did not give it \(run_command\)/.test(failure.message) && failure.code === "cli_refused", JSON.stringify(failure));
      assert.ok(!foreign.types.includes("tool_start"));
      // Refused outright, or cancelled with the prompt it belonged to: never allowed.
      const answer = readRecord(recordFile).find((entry) => entry.kind === "foreign-answer") as { answer: { outcome: { outcome: string; optionId?: string } } } | undefined;
      assert.ok(!answer || answer.answer.outcome.optionId !== "allow", JSON.stringify(answer));
    });
    await check("the model may open a tool's saved picture, and any other file is refused and stops the run", async () => {
      writeFileSync(recordFile, "");
      const viewed = await run("viewer", "run-9a", "SCENARIO:view");
      assert.equal(viewed.result.completed, true, viewed.result.finalText);
      assert.equal(viewed.result.finalText, "Opened the picture.");
      assert.ok(!viewed.types.includes("tool_start"), "the viewer is not one of Wright's tools");
      writeFileSync(recordFile, "");
      const snooped = await run("viewer-refused", "run-9b", "SCENARIO:snoop");
      assert.equal(snooped.result.completed, false);
      const failure = snooped.events.find((event) => event.type === "run_failure");
      assert.ok(failure?.type === "run_failure" && /not a picture from one of Wright's tools.*outside the session folder/.test(failure.message) && failure.code === "cli_refused", JSON.stringify(failure));
      const answer = readRecord(recordFile).find((entry) => entry.kind === "view-answer") as { answer: { outcome: { optionId?: string } } } | undefined;
      assert.ok(!answer || answer.answer.outcome.optionId !== "allow", JSON.stringify(answer));
    });
    await check("sign-in, usage-limit and crash failures each say what happened", async () => {
      const signIn = await run("failures", "run-10", "SCENARIO:auth");
      assert.match(signIn.result.finalText, /not signed in/);
      const limit = await run("failures", "run-11", "SCENARIO:limit");
      assert.match(limit.result.finalText, /usage limit.*resets at 5pm/s);
      const crash = await run("failures", "run-12", "SCENARIO:crash");
      assert.match(crash.result.finalText, /Antigravity/);
      for (const failed of [signIn, limit, crash]) assert.deepEqual(failed.types.slice(-2), ["run_failure", "run_end"]);
    });
    await check("a refused reply resumes the same session once, asking for smaller replies", async () => {
      writeFileSync(recordFile, "");
      const once = await run("rejected", "run-15", "SCENARIO:rejected");
      assert.equal(once.result.completed, true, once.result.finalText);
      assert.match(once.result.finalText, /^Heard: Your last reply did not reach Wright.*keep each reply and each tool call small.*\[resumed\]$/s);
      const prompts = readRecord(recordFile).filter((entry) => entry.kind === "prompt") as unknown as Array<{ sessionId: string; resumed: boolean }>;
      assert.equal(prompts.length, 2);
      assert.ok(prompts[1]!.resumed && prompts[1]!.sessionId === prompts[0]!.sessionId, JSON.stringify(prompts));
      assert.ok(!once.result.messages.some((message) => message.role === "assistant" && /⚠/.test(message.content ?? "")), "the error is never saved as a reply");

      writeFileSync(recordFile, "");
      const always = await run("rejected-always", "run-16", "SCENARIO:rejectedAlways");
      assert.equal(always.result.completed, false);
      assert.match(always.result.finalText, /Google refused the model's reply.*smaller parts/s);
      const failure = always.events.find((event) => event.type === "run_failure");
      assert.ok(failure?.type === "run_failure" && failure.code === "provider_rejected", JSON.stringify(failure));
      assert.equal(readRecord(recordFile).filter((entry) => entry.kind === "prompt").length, 2, "one retry, not more");

      writeFileSync(recordFile, "");
      const limited = await run("limit-line", "run-17", "SCENARIO:limitLine");
      assert.equal(limited.result.completed, false);
      assert.match(limited.result.finalText, /usage limit/);
      assert.equal(readRecord(recordFile).filter((entry) => entry.kind === "prompt").length, 1, "a usage limit is not retried");
    });
    await check("a missing program is reported, not thrown", async () => {
      const agent = agentFor("missing", tools, { program: join(dir, "no-such-agy.exe"), args: [] });
      const result = await agent.run([system, { role: "user", content: "hi", runId: "run-13" }], { runId: "run-13" });
      assert.equal(result.completed, false);
      assert.match(result.finalText, /Antigravity could not be started/);
    });
    await check("Stop cancels the prompt and the tool it was waiting on", async () => {
      const events: AgentEvent[] = [];
      const agent = agentFor("stopping");
      agent.setEventHandler((event) => {
        events.push(event);
        if (event.type === "tool_start") setTimeout(() => agent.stop("Stopped by user."), 50);
      });
      const started = Date.now();
      const result = await agent.run([system, { role: "user", content: "SCENARIO:hang", runId: "run-14" }], { runId: "run-14", accessMode: "auto" });
      assert.ok(Date.now() - started < 8_000, "stop does not wait for the tool");
      assert.equal(result.terminationReason, "stopped");
      const end = events.find((event) => event.type === "tool_end");
      assert.ok(end?.type === "tool_end" && !end.ok);
      assert.ok(!events.some((event) => event.type === "run_failure"), "a stop is not a failure");
      assert.deepEqual(result.messages.slice(1).map((message) => message.role), ["user", "assistant", "tool"]);
    });
    const switchRun = async (threadKey: string, runId: string, change: { model: string; reasoningEffort?: "low" | "high"; label?: string }) => {
      const events: AgentEvent[] = [];
      const agent = agentFor(threadKey);
      agent.setEventHandler((event) => {
        events.push(event);
        if (event.type === "tool_start") agent.switchModel(change);
      });
      const result = await agent.run([system, { role: "user", content: "SCENARIO:switch", runId }], { runId, accessMode: "auto" });
      return { result, events };
    };
    await check("a model or level chosen mid-run is set on the running session", async () => {
      const { result, events } = await switchRun("switching", "run-15", { model: "gemini-4-neon", reasoningEffort: "high", label: "Gemini 4 Neon" });
      assert.equal(result.finalText, "Now on gemini-4-neon at high.");
      const switches = events.filter((event) => event.type === "model_switch");
      assert.deepEqual(switches.map((event) => event.type === "model_switch" && [event.model, event.reasoningEffort, event.label]), [["gemini-4-neon", "high", "Gemini 4 Neon"]]);
    });
    await check("a model the session refuses mid-run is left for the next message, and says so", async () => {
      const { result, events } = await switchRun("switch-refused", "run-16", { model: "gemini-unknown", reasoningEffort: "high" });
      assert.equal(result.completed, true);
      assert.equal(result.finalText, "Now on gemini-4-hydrogen at low.");
      assert.ok(!events.some((event) => event.type === "model_switch"));
      assert.ok(events.some((event) => event.type === "provider_notice" && event.code === "model_switch_deferred"));
    });
    await check("requestYield lets Antigravity finish the current inner iteration and exits cleanly before the next", async () => {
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
      assert.deepEqual(startedTools, ["get_tree"], "finishes the first iteration's tool call without running the next iteration's tool");
      assert.ok(!events.some((event) => event.type === "turn_start" && event.turn > 1), "never starts the next inner iteration");
      assert.ok(sessions.get("yielding")?.sessionId, "saves the session so the next message resumes seamlessly");
    });
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nacpRunner.smoke: ${passed} passed`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
