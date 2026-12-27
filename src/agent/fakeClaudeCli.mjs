// A stand-in for the Claude Code program, for cliRunner.smoke.ts. It speaks the
// same stream-json lines and calls the tool server it is given over HTTP, so
// the runner is exercised end to end without a model or a sign-in.
//
// The request text picks the script: "tools", "parallel", "foreign", "auth",
// "limit", "crash", "hang", or anything else for a plain answer.
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const out = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);

if (args.includes("--version")) {
  const versionFile = process.env.FAKE_CLAUDE_VERSION_FILE;
  let version = process.env.FAKE_CLAUDE_VERSION ?? "2.1.259";
  if (versionFile) {
    try { version = readFileSync(versionFile, "utf8").trim() || version; } catch { /* default */ }
  }
  process.stdout.write(`${version} (Claude Code)\n`);
  process.exit(0);
}
if (args.includes("update")) {
  const next = process.env.FAKE_CLAUDE_NEXT_VERSION ?? "2.1.358";
  if (process.env.FAKE_CLAUDE_VERSION_FILE) writeFileSync(process.env.FAKE_CLAUDE_VERSION_FILE, next);
  process.stdout.write(`Successfully updated to version ${next}\n`);
  process.exit(0);
}
if (args.includes("auth")) {
  // A flag, not a variable: the real environment given to the program is an allow-list.
  const signedIn = args.includes("--fake-signed-in");
  if (args.includes("status")) {
    process.stdout.write(JSON.stringify(signedIn
      ? { loggedIn: true, authMethod: "claude.ai", email: "user@example.com", subscriptionType: "max" }
      : { loggedIn: false, authMethod: "none" }));
    process.exit(signedIn ? 0 : 1);
  }
  process.exit(0);
}

const record = process.env.FAKE_CLAUDE_RECORD;
if (record) writeFileSync(record, JSON.stringify({ args, env: Object.keys(process.env), cwd: process.cwd(), system: flag("--system-prompt-file") ? readFileSync(flag("--system-prompt-file"), "utf8") : null }));

const resume = flag("--resume");
if (resume && resume.startsWith("gone-")) {
  process.stderr.write(`No conversation found with session ID: ${resume}\n`);
  process.exit(1);
}
const sessionId = resume ?? flag("--session-id") ?? "fake-session-0001";
let model = flag("--model") ?? "default";
let effort = flag("--effort") ?? "default";
let fastMode = JSON.parse(flag("--settings") ?? "{}").fastMode === true;
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const queue = [];
let waiting = null;
let interrupted = false;
let switched = () => undefined;
const switchedOnce = new Promise((resolve) => { switched = resolve; });
lines.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "control_request" && message.request?.subtype === "initialize") {
    out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { fast_mode_state: "off", models: [
      { value: "default", resolvedModel: "claude-future[1m]", displayName: "Default (recommended)", supportsFastMode: true, supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "bogus"] },
      { value: "haiku", resolvedModel: "claude-haiku-4-5", displayName: "Haiku" },
    ] } } });
    return;
  }
  if (message.type === "control_request" && (message.request?.subtype === "set_model" || message.request?.subtype === "apply_flag_settings")) {
    if (message.request.subtype === "set_model") model = message.request.model ?? "default";
    else if (message.request.settings?.effortLevel) effort = message.request.settings.effortLevel;
    else if (typeof message.request.settings?.fastMode === "boolean") fastMode = message.request.settings.fastMode;
    out({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
    switched();
    return;
  }
  if (message.type === "control_request" && message.request?.subtype === "interrupt") {
    interrupted = true;
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "", num_turns: 1, terminal_reason: "interrupted", usage: {} });
    process.exit(0);
  }
  if (waiting) { const resolve = waiting; waiting = null; resolve(message); } else queue.push(message);
});
lines.on("close", () => { if (waiting) process.exit(0); });
const next = () => queue.length ? Promise.resolve(queue.shift()) : new Promise((resolve) => { waiting = resolve; });

const config = flag("--mcp-config") ? JSON.parse(readFileSync(flag("--mcp-config"), "utf8")).mcpServers.wright : null;
let rpcId = 0;
async function rpc(method, params) {
  const id = ++rpcId;
  const response = await fetch(config.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...config.headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`tool server answered ${response.status}: ${text}`);
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => JSON.parse(line.slice(6)));
    return data.find((entry) => entry.id === id).result;
  }
  return JSON.parse(text).result;
}

let messageCount = 0;
const usage = (input, output) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens_details: { thinking_tokens: 5 } });
const stream = (event) => out({ type: "stream_event", event, session_id: sessionId, parent_tool_use_id: null });
function begin() { messageCount++; stream({ type: "message_start", message: { id: `msg_${messageCount}` } }); }
function end(stopReason) {
  stream({ type: "message_delta", delta: { stop_reason: stopReason }, usage: usage(1000 * messageCount, 20) });
  stream({ type: "message_stop" });
}
function say(index, text) {
  stream({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
  for (const part of text.match(/.{1,12}/gs) ?? []) stream({ type: "content_block_delta", index, delta: { type: "text_delta", text: part } });
  stream({ type: "content_block_stop", index });
  out({ type: "assistant", message: { id: `msg_${messageCount}`, content: [{ type: "text", text }] }, parent_tool_use_id: null });
}
function think(index, text) {
  stream({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
  stream({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: text } });
  stream({ type: "content_block_stop", index });
  out({ type: "assistant", message: { id: `msg_${messageCount}`, content: [{ type: "thinking", thinking: text }] }, parent_tool_use_id: null });
}
function announce(index, id, name, input) {
  const json = JSON.stringify(input);
  stream({ type: "content_block_start", index, content_block: { type: "tool_use", id, name: `mcp__wright__${name}`, input: {} } });
  stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 8) } });
  stream({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(8) } });
  stream({ type: "content_block_stop", index });
  out({ type: "assistant", message: { id: `msg_${messageCount}`, content: [{ type: "tool_use", id, name: `mcp__wright__${name}`, input }] }, parent_tool_use_id: null });
}
async function call(id, name, input) {
  const result = await rpc("tools/call", { name, arguments: input, _meta: { "claudecode/toolUseId": id, progressToken: rpcId + 1 } });
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result.content, is_error: result.isError }] }, parent_tool_use_id: null });
  return result;
}
function finish(text, extra = {}) {
  out({ type: "result", subtype: "success", is_error: false, result: text, num_turns: messageCount, terminal_reason: "completed", usage: usage(1000, 40),
    modelUsage: { "claude-opus-5": { inputTokens: 1000, outputTokens: 40, contextWindow: 1_000_000 } }, ...extra });
}

const first = await next();
const request = (first.message?.content ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
const images = (first.message?.content ?? []).filter((block) => block.type === "image").length;
let tools = [];
if (config) {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
  tools = (await rpc("tools/list", {})).tools.map((tool) => `mcp__wright__${tool.name}`);
} else {
  try {
    const parsed = JSON.parse(request);
    if (parsed && typeof parsed === "object" && typeof parsed.first_request === "string") {
      const titleJson = JSON.stringify({ title: "Inspect workspace tools" });
      out({ type: "system", subtype: "init", session_id: sessionId, model, tools: [], mcp_servers: [] });
      begin();
      say(0, titleJson);
      end("end_turn");
      finish(titleJson);
      lines.close();
      process.stdin.destroy();
      process.exit(0);
    }
  } catch { /* not a JSON metadata task */ }
}
// Only the newest text block is the request; an earlier one may be a transcript that quotes old requests.
const scenario = /SCENARIO:([a-z]+)/.exec(request.split(String.fromCharCode(10)).at(-1) ?? "")?.[1] ?? "plain";
out({ type: "system", subtype: "init", session_id: sessionId, model, tools: scenario === "foreign" ? [...tools, "Bash"] : tools,
  mcp_servers: [{ name: "wright", status: scenario === "disconnected" ? "failed" : "connected" }] });

switch (scenario) {
  case "plan": {
    const input = { note: "Systems/Diving/Oxygen/Warning", edits: [{ op: "write", text: "Pulse below 20%." }] };
    begin();
    announce(0, "toolu_plan", "update_plan", input);
    end("tool_use");
    await call("toolu_plan", "update_plan", input);
    begin();
    say(0, "Any references?");
    end("end_turn");
    finish("Any references?");
    break;
  }
  case "tools": {
    begin();
    think(0, "I should look first.");
    say(1, "Looking at the place.");
    announce(2, "toolu_read_1", "get_tree", { path: "Workspace" });
    end("tool_use");
    const tree = await call("toolu_read_1", "get_tree", { path: "Workspace" });
    begin();
    announce(0, "toolu_write_1", "create_instance", { className: "Part", parentPath: "Workspace" });
    end("tool_use");
    const made = await call("toolu_write_1", "create_instance", { className: "Part", parentPath: "Workspace" });
    begin();
    const summary = `${fastMode ? "Fast. " : ""}Saw ${tree.content[0].text.split("\n").length} lines; create ${made.isError ? "was refused" : "worked"}.`;
    say(0, summary);
    end("end_turn");
    finish(summary);
    break;
  }
  case "switch": {
    begin();
    announce(0, "toolu_switch", "get_tree", { path: "Workspace" });
    end("tool_use");
    await call("toolu_switch", "get_tree", { path: "Workspace" });
    await Promise.race([switchedOnce, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    begin();
    const now = `Now on ${model} at ${effort}.${fastMode ? " Fast." : ""}`;
    say(0, now);
    end("end_turn");
    finish(now);
    break;
  }
  case "parallel": {
    begin();
    announce(0, "toolu_a", "create_instance", { className: "A", parentPath: "Workspace" });
    announce(1, "toolu_b", "create_instance", { className: "B", parentPath: "Workspace" });
    announce(2, "toolu_c", "get_tree", { path: "Lighting" });
    end("tool_use");
    // Sent together: the server must still run the two changes in the order asked.
    await Promise.all([
      call("toolu_a", "create_instance", { className: "A", parentPath: "Workspace" }),
      call("toolu_b", "create_instance", { className: "B", parentPath: "Workspace" }),
      call("toolu_c", "get_tree", { path: "Lighting" }),
    ]);
    begin();
    say(0, "Made both.");
    end("end_turn");
    finish("Made both.");
    break;
  }
  case "picture": {
    begin();
    announce(0, "toolu_shot", "screenshot", {});
    end("tool_use");
    const shot = await call("toolu_shot", "screenshot", {});
    begin();
    const seen = `Result had ${shot.content.filter((block) => block.type === "image").length} picture(s).`;
    say(0, seen);
    end("end_turn");
    finish(seen);
    break;
  }
  case "hang": {
    begin();
    announce(0, "toolu_slow", "slow_scan", {});
    end("tool_use");
    await call("toolu_slow", "slow_scan", {}).catch(() => undefined);
    if (!interrupted) await new Promise((resolve) => setTimeout(resolve, 60_000));
    break;
  }
  case "foreign":
  case "disconnected":
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    break;
  case "auth":
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 401, result: "Invalid API key · Please run /login", num_turns: 1, terminal_reason: "api_error", usage: {} });
    process.exitCode = 1;
    break;
  case "limit":
    out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "Claude usage limit reached. Your limit will reset at 5pm.", num_turns: 1, terminal_reason: "api_error", usage: {} });
    process.exitCode = 1;
    break;
  case "crash":
    process.stderr.write("fatal: something broke inside the fake\n");
    process.exit(3);
    break;
  default: {
    begin();
    const answer = `Heard: ${request.split("\n").at(-1)}${images ? ` (+${images} picture)` : ""}${resume ? " [resumed]" : ""}${request.includes("<earlier_conversation>") ? " [with transcript]" : ""}`;
    say(0, answer);
    end("end_turn");
    finish(answer);
  }
}
lines.close();
process.stdin.destroy();
