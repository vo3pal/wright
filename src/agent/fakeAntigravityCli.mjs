// A stand-in for the Antigravity CLI (`agy acp`), for acpRunner.smoke.ts and
// antigravity.smoke.ts. It speaks the Agent Client Protocol the real program
// speaks (checked against agy 1.5.22) and calls the MCP server it is given
// over HTTP, so a run is exercised end to end without a model or a sign-in.
//
// The request text picks the script: "tools", "parallel", "foreign", "auth",
// "limit", "crash", "hang", "picture", "view", "snoop", or anything else for a
// plain answer.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const given = process.argv.slice(2);
const recordArg = given.find((arg) => arg.startsWith("--fake-record="));
const args = given.filter((arg) => arg !== recordArg);
const out = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);

// Each way Wright starts the program leaves a line here, so a test can see it never let agy's updater run.
if (process.env.FAKE_AGY_UPDATER_RECORD) appendFileSync(process.env.FAKE_AGY_UPDATER_RECORD, `${args[0]} ${process.env.AGY_CLI_DISABLE_AUTO_UPDATE ?? "unset"}\n`);
if (args.includes("--version")) {
  const versionFile = process.env.FAKE_AGY_VERSION_FILE;
  let version = process.env.FAKE_AGY_VERSION ?? "1.5.22";
  if (versionFile) {
    try { version = readFileSync(versionFile, "utf8").trim() || version; } catch { /* default */ }
  }
  process.stdout.write(`${version}\n`);
  process.exit(0);
}
if (args.includes("update")) {
  const next = process.env.FAKE_AGY_NEXT_VERSION ?? "1.6.4";
  if (process.env.FAKE_AGY_VERSION_FILE) writeFileSync(process.env.FAKE_AGY_VERSION_FILE, next);
  process.stdout.write(`Updated agy to ${next}\n`);
  process.exit(0);
}
if (args.includes("login") && args.includes("--status")) {
  const signedIn = !args.includes("--fake-signed-out");
  if (signedIn) {
    process.stdout.write("Signed in as user@example.com (Google OAuth).\n");
    process.exit(0);
  }
  process.stdout.write("Not signed in.\n");
  process.exit(1);
}
// The shape agy 1.5.22 prints for `agy usage --json`.
if (args[0] === "usage") {
  const bucket = (id, window, remaining, reset) => ({ id, name: window === "5h" ? "Five Hour Limit Remaining" : "Weekly Limit Remaining", window, remaining_fraction: remaining, reset_time: reset });
  process.stdout.write(`${JSON.stringify({ conversation_id: "", status: "SUCCESS", response: "", command: { name: "usage", data: { groups: [
    { name: "Gemini Models", buckets: [bucket("gemini-weekly", "weekly", 0.75, "2026-12-09T18:45:19Z"), bucket("gemini-5h", "5h", 0.4, "2026-12-02T23:45:19Z")] },
    { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1, "1970-01-01T00:00:00Z"), bucket("3p-5h", "5h", 1, "1970-01-01T00:00:00Z")] },
  ] } } })}\n`);
  process.exit(0);
}
// A flag, not a variable: the real environment given to the program is an allow-list.
const signedIn = !args.includes("--fake-signed-out");
// The host passes the program an allow-listed environment, so a host-level test names the file in an argument instead.
const record = process.env.FAKE_AGY_RECORD ?? recordArg?.slice("--fake-record=".length);
const note = (entry) => { if (record) appendFileSync(record, `${JSON.stringify(entry)}\n`); };
note({ kind: "start", args, env: Object.keys(process.env), cwd: process.cwd() });

const MODELS = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon", levels: ["low", "medium", "high", "xhigh"] },
  { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", levels: ["low", "medium", "high", "xhigh"] },
  { value: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", levels: [] },
  { value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", levels: ["low", "medium", "high"] },
];
const sessions = new Map();
let sessionCount = 0;
let nextId = 1000;
const waiting = new Map();
const AUTH = { code: -32000, message: "Authentication required" };

function sessionShape(state) {
  const model = MODELS.find((entry) => entry.value === state.model);
  return {
    models: {
      availableModels: MODELS.flatMap((entry) => entry.levels.length ? entry.levels.map((level) => ({ modelId: `${entry.value}-${level}`, name: `${entry.name} (${level})` })) : [{ modelId: entry.value, name: entry.name }]),
      currentModelId: `${state.model}-${state.thought}`,
    },
    configOptions: [
      { id: "model", category: "model", type: "select", currentValue: state.model, options: MODELS.map((entry) => ({ value: entry.value, name: entry.name })) },
      { id: "thought_level", category: "thought_level", type: "select", currentValue: state.thought, options: (model?.levels ?? []).map((level) => ({ value: level, name: level })) },
      { id: "mode", category: "mode", type: "select", currentValue: "default", options: [{ value: "default", name: "Default" }] },
    ],
    _meta: { antigravity: { tier: { name: "Google AI Pro", id: "g1-pro-tier" } } },
  };
}

const update = (sessionId, body) => out({ method: "session/update", params: { sessionId, update: body } });
const ask = (method, params) => new Promise((resolve) => { const id = ++nextId; waiting.set(id, resolve); out({ id, method, params }); });

async function mcp(state, method, params) {
  const server = state.mcpServers.find((entry) => entry.name === "wright");
  const headers = Object.fromEntries((server.headers ?? []).map((header) => [header.name, header.value]));
  const id = ++nextId;
  const response = await fetch(server.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    signal: state.abort.signal,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`tool server answered ${response.status}: ${text}`);
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    return text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6))).find((entry) => entry.id === id).result;
  }
  return JSON.parse(text).result;
}

let callCount = 0;
/** Announce a call, ask permission, run it on Wright's server when allowed, and report it. */
async function tool(state, name, input, kind = "other") {
  const toolCallId = `call_${++callCount}${Date.now() % 1000}`;
  const shown = { ...input, toolSummary: `Run ${name}` };
  const call = { toolCallId, name, args: shown, rawInput: shown, kind, title: `Run ${name}` };
  update(state.id, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
  update(state.id, { sessionUpdate: "tool_call_update", ...call, status: "pending" });
  const answer = await ask("session/request_permission", { sessionId: state.id, toolCall: { sessionUpdate: "tool_call", ...call, status: "pending" },
    options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
  if (answer?.outcome?.optionId !== "allow") {
    update(state.id, { sessionUpdate: "tool_call_update", ...call, status: "failed", rawOutput: "denied" });
    return { denied: true };
  }
  update(state.id, { sessionUpdate: "tool_call_update", ...call, status: "in_progress" });
  const result = await mcp(state, "tools/call", { name: name.replace(/^mcp_wright_/, ""), arguments: input, _meta: { progressToken: `${toolCallId}:1` } });
  const text = (result.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const pictures = (result.content ?? []).filter((block) => block.type === "image").length;
  note({ kind: "result", name, text });
  update(state.id, { sessionUpdate: "tool_call_update", ...call, status: "completed", rawOutput: text, content: [{ type: "content", content: { type: "text", text } }] });
  return { text, pictures, isError: result.isError === true };
}

function say(state, text) {
  for (const part of text.match(/.{1,12}/gs) ?? []) update(state.id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
}
const think = (state, text) => update(state.id, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
const usage = (input) => ({ inputTokens: input, outputTokens: 40, cachedReadTokens: 300, cachedWriteTokens: 0, thoughtTokens: 10, totalTokens: input + 340 });

async function prompt(state, blocks) {
  const text = blocks.filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const pictures = blocks.filter((block) => block.type === "image").length;
  note({ kind: "prompt", sessionId: state.id, text, pictures, model: state.model, thought: state.thought, resumed: state.resumed });
  // The request is the last text block; an earlier one may be the chat's transcript.
  const request = blocks.filter((block) => block.type === "text").at(-1)?.text ?? "";
  if (state.mcpServers.length === 0) {
    try {
      const parsed = JSON.parse(request);
      if (parsed && typeof parsed === "object" && typeof parsed.first_request === "string") {
        say(state, JSON.stringify({ title: "Inspect workspace tools" }));
        return { stopReason: "end_turn", usage: usage(120) };
      }
    } catch { /* not a JSON metadata task */ }
  }
  const scenario = /SCENARIO:(\w+)/.exec(request)?.[1];
  update(state.id, { sessionUpdate: "usage_update", used: 1200, size: 1048576 });
  if (scenario === "auth") throw AUTH;
  if (scenario === "limit") throw { code: -32603, message: "RESOURCE_EXHAUSTED: You have exhausted your quota for this model. It resets at 5pm." };
  if (scenario === "crash") {
    process.stderr.write("something broke inside agy\n");
    process.exit(3);
  }
  if (scenario === "plan") {
    await tool(state, "mcp_wright_update_plan", { note: "Systems/Diving/Oxygen/Warning", edits: [{ op: "write", text: "Pulse below 20%." }] });
    say(state, "Any references?");
    return { stopReason: "end_turn", usage: usage(5000) };
  }
  if (scenario === "tools") {
    think(state, "Planning the work.");
    say(state, "Looking at the place.");
    const tree = await tool(state, "mcp_wright_get_tree", { path: "Workspace" });
    update(state.id, { sessionUpdate: "usage_update", used: 2400, size: 1048576 });
    const created = await tool(state, "mcp_wright_create_instance", { className: "Part", parentPath: "Workspace" });
    const lines = (tree.text ?? "").split("\n").length;
    say(state, `Saw ${lines} lines; create ${created.denied || created.isError || /declined|refused|not allowed/i.test(created.text ?? "") ? "was refused" : "worked"}.`);
    return { stopReason: "end_turn", usage: usage(5000) };
  }
  if (scenario === "parallel") {
    say(state, "Two at once.");
    const first = tool(state, "mcp_wright_create_instance", { parentPath: "Workspace", className: "A" });
    const second = tool(state, "mcp_wright_create_instance", { className: "B", parentPath: "Workspace" });
    await Promise.all([first, second]);
    say(state, "Both done.");
    return { stopReason: "end_turn", usage: usage(3000) };
  }
  if (scenario === "foreign") {
    say(state, "Let me run a command.");
    const call = { toolCallId: "call_shell", name: "run_command", kind: "execute", title: "Run run_command", rawInput: { CommandLine: "whoami" } };
    update(state.id, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
    const answer = await ask("session/request_permission", { sessionId: state.id, toolCall: call,
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    note({ kind: "foreign-answer", answer });
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    return { stopReason: state.cancelled ? "cancelled" : "end_turn", usage: usage(100) };
  }
  // agy saves a tool's picture in the session's folder and the model opens it with the file viewer (agy 1.5.30).
  if (scenario === "view" || scenario === "snoop") {
    const home = args[args.indexOf("--gemini-dir") + 1];
    const Path = scenario === "view" ? join(home, "antigravity-cli", "brain", state.id, ".system_generated", "steps", "2", "media_0.png") : join(home, "..", "notes.txt");
    const call = { toolCallId: "call_view", name: "read_file", kind: "read", title: "File media_0.png", rawInput: { Path } };
    update(state.id, { sessionUpdate: "tool_call", ...call, status: "in_progress" });
    const answer = await ask("session/request_permission", { sessionId: state.id, toolCall: call,
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }] });
    note({ kind: "view-answer", answer });
    const allowed = answer?.outcome?.optionId === "allow";
    update(state.id, { sessionUpdate: "tool_call_update", ...call, status: allowed ? "completed" : "failed" });
    if (scenario === "snoop") await new Promise((resolve) => setTimeout(resolve, 2_000));
    else say(state, allowed ? "Opened the picture." : "Could not open the picture.");
    return { stopReason: state.cancelled ? "cancelled" : "end_turn", usage: usage(100) };
  }
  if (scenario === "hang") {
    say(state, "Scanning.");
    await tool(state, "mcp_wright_slow_scan", {}).catch(() => undefined);
    return { stopReason: "cancelled", usage: usage(100) };
  }
  // A failed model call: agy 1.5.22 says it as a line of the reply and ends the turn as if the model had answered.
  // "[always]" rides along in the error, so Wright's retry note (which quotes it) fails again.
  if (scenario === "rejected" || scenario === "rejectedAlways" || request.includes("[always]")) {
    think(state, "Writing one very large call.");
    say(state, `\n⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.${scenario === "rejected" ? "" : " [always]"}\n`);
    return { stopReason: "end_turn", usage: usage(2000) };
  }
  if (scenario === "limitLine") {
    say(state, "Starting.\n⚠ RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model.\n");
    return { stopReason: "end_turn", usage: usage(500) };
  }
  if (scenario === "switch") {
    await tool(state, "mcp_wright_get_tree", { path: "Workspace" });
    await new Promise((resolve) => setTimeout(resolve, 150));
    say(state, `Now on ${state.model} at ${state.thought}.`);
    return { stopReason: "end_turn", usage: usage(1500) };
  }
  if (scenario === "picture") {
    const shot = await tool(state, "mcp_wright_screenshot", {});
    say(state, `Result had ${shot.pictures} picture(s).`);
    return { stopReason: "end_turn", usage: usage(800) };
  }
  const ask_ = request;
  const where = state.resumed ? " [resumed]" : text.includes("<earlier_conversation>") ? " [with transcript]" : "";
  say(state, `Heard: ${ask_.trim()}${pictures ? ` (+${pictures} picture)` : ""}${where}`);
  return { stopReason: "end_turn", usage: usage(1000) };
}

async function handle(message) {
  const { id, method, params = {} } = message;
  const reply = (result) => out({ id, result });
  const fail = (error) => out({ id, error: { code: error.code ?? -32603, message: error.message ?? String(error) } });
  try {
    switch (method) {
      case "initialize":
        note({ kind: "initialize", params });
        return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} }, auth: { logout: {} } },
          agentInfo: { name: "Antigravity ACP Server", version: "1.5.22" }, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }] });
      case "authenticate":
        note({ kind: "authenticate", params });
        return reply({ _meta: { antigravity: { tier: { name: "Google AI Pro" } } } });
      case "logout":
        note({ kind: "logout" });
        return reply({});
      case "session/new":
      case "session/resume": {
        if (!signedIn) return fail(AUTH);
        if (method === "session/resume" && (!sessions.has(params.sessionId) && String(params.sessionId).startsWith("gone-"))) return fail({ code: -32603, message: `Failed to read session ${params.sessionId}` });
        const state = { id: method === "session/new" ? `fake-agy-${++sessionCount}-${process.pid}` : params.sessionId, model: "gemini-4-neon", thought: "high",
          mcpServers: params.mcpServers ?? [], resumed: method === "session/resume", abort: new AbortController(), cancelled: false };
        sessions.set(state.id, state);
        note({ kind: method, sessionId: state.id, cwd: params.cwd, mcpServers: state.mcpServers.map((server) => ({ ...server, headers: (server.headers ?? []).map((header) => header.name) })),
          system: params._meta?.antigravity?.systemPrompt?.append ?? null, eager: params._meta?.antigravity?.eagerMcpServers ?? null });
        if (state.mcpServers.length) {
          await mcp(state, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "antigravity-client", version: "v1.0.0" } });
          const listed = await mcp(state, "tools/list", {});
          note({ kind: "tools", names: listed.tools.map((entry) => entry.name),             // Measured as AGY_TOOL_LISTING_BUDGET is: name, description and schema.
            bytes: listed.tools.reduce((sum, entry) => sum + Buffer.byteLength(entry.name) + Buffer.byteLength(entry.description) + Buffer.byteLength(JSON.stringify(entry.inputSchema)), 0),
            descriptions: Object.fromEntries(listed.tools.map((entry) => [entry.name, entry.description])) });
        }
        update(state.id, { sessionUpdate: "usage_update", used: 0, size: 1048576 });
        return reply({ sessionId: state.id, ...sessionShape(state) });
      }
      case "session/set_config_option": {
        const state = sessions.get(params.sessionId);
        if (!state) return fail({ code: -32002, message: "Session not found" });
        if (params.configId === "model") {
          const model = MODELS.find((entry) => entry.value === params.value);
          if (!model) return fail({ code: -32602, message: `Unknown model ID: ${params.value}` });
          state.model = model.value;
          if (!model.levels.includes(state.thought)) state.thought = model.levels.at(-1) ?? "";
        } else if (params.configId === "thought_level") {
          const model = MODELS.find((entry) => entry.value === state.model);
          if (!model.levels.includes(params.value)) return fail({ code: -32602, message: `Thinking level "${params.value}" is not offered for model "${model.name}"` });
          state.thought = params.value;
        }
        return reply(sessionShape(state));
      }
      case "session/prompt": {
        const state = sessions.get(params.sessionId);
        if (!state) return fail({ code: -32002, message: "Session not found" });
        return reply(await prompt(state, params.prompt ?? []));
      }
      case "session/close":
        sessions.delete(params.sessionId);
        return reply({});
      default:
        return fail({ code: -32601, message: `Method not found: ${method}` });
    }
  } catch (error) {
    if (error?.name === "AbortError") return reply({ stopReason: "cancelled", usage: usage(0) });
    return fail(error);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && !message.method) {
    const resolve = waiting.get(message.id);
    waiting.delete(message.id);
    resolve?.(message.result);
    return;
  }
  if (message.method === "session/cancel") {
    const state = sessions.get(message.params?.sessionId);
    note({ kind: "cancel" });
    if (state) { state.cancelled = true; state.abort.abort(); }
    for (const resolve of waiting.values()) resolve({ outcome: { outcome: "cancelled" } });
    waiting.clear();
    return;
  }
  void handle(message);
});
lines.on("close", () => setTimeout(() => process.exit(0), 50));
