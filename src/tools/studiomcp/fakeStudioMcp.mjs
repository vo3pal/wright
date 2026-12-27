// A stand-in for Roblox Studio's MCP server (StudioMCP.exe), for
// studiomcp.smoke.ts. It speaks the same newline-delimited JSON-RPC over stdio,
// so the client is exercised end to end without Studio.
//
// Flags, because the real environment given to the program is an allow-list:
//   --record=<file>     append every message received, and the environment's names, as JSON lines
//   --studios=<json>    what list_roblox_studios answers (default: one window on place 4242)
//   --studios-file=<file>   the same, read once when the program starts: a server that never notices a later Studio
//   --find-after=<ms>   answer an empty list until this long after starting
//   --delay=<ms>        how long a generator takes
//   --mesh=fail|hang|crash   what generate_mesh does instead of succeeding
//   --no-start          never answer initialize
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const record = option("record");
const note = (value) => { if (record) appendFileSync(record, `${JSON.stringify(value)}\n`); };
const out = (value) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
const startedAt = Date.now();
const studios = JSON.parse(option("studios-file") ? readFileSync(option("studios-file"), "utf8") : option("studios") ?? '[{"id":"studio-1","name":"Place3 (4242)","mode":"Edit","placeId":4242,"universeId":77,"persistedToCloud":true}]');
const findAfter = Number(option("find-after") ?? 0);
const delay = Number(option("delay") ?? 0);
const text = (value, isError = false) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }], ...(isError ? { isError: true } : {}) });

note({ env: Object.keys(process.env) });
// Real servers log to stdout now and then; the client must not choke on it.
process.stdout.write("StudioMCP stand-in starting\n");

const TOOLS = ["list_roblox_studios", "generate_mesh", "generate_material", "generate_animation", "execute_luau", "script_read"];
const timers = new Map();

createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  note({ received: message });
  if (message.method === "initialize") {
    if (args.includes("--no-start")) return;
    out({ id: message.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "RobloxStudio", version: "1.0.0" }, capabilities: { tools: {} } } });
    return;
  }
  if (message.method === "notifications/initialized") {
    // The server asks the client two things: one every client answers, one Wright declines.
    out({ id: "srv-ping", method: "ping" });
    out({ id: "srv-roots", method: "roots/list" });
    return;
  }
  if (message.method === "notifications/cancelled") {
    const timer = timers.get(message.params?.requestId);
    if (timer) clearTimeout(timer);
    return;
  }
  if (message.method === "tools/list") {
    out({ id: message.id, result: { tools: TOOLS.map((name) => ({ name, inputSchema: { type: "object", properties: {} } })) } });
    return;
  }
  if (message.method !== "tools/call") {
    if (message.id !== undefined && message.method) out({ id: message.id, error: { code: -32601, message: "Method not found" } });
    return;
  }
  const { name, arguments: input = {} } = message.params ?? {};
  const answer = (result) => {
    if (!delay || name === "list_roblox_studios") { out({ id: message.id, result }); return; }
    timers.set(message.id, setTimeout(() => out({ id: message.id, result }), delay));
  };
  if (name === "list_roblox_studios") {
    answer(text({ studios: Date.now() - startedAt >= findAfter ? studios : [] }));
  } else if (name === "generate_mesh") {
    const mode = option("mesh");
    if (mode === "hang") return;
    if (mode === "crash") { process.stderr.write("generation service unreachable\n"); process.exit(3); }
    if (mode === "fail") answer(text("The prompt was rejected by moderation.", true));
    else answer(text({ generationName: "gen-123", tag: "RBX_GENERATED_1", prompt: input.textPrompt }));
  } else if (name === "generate_material") {
    answer(text({ BaseMaterial: input.baseMaterial, Name: input.materialId }));
  } else if (name === "generate_animation") {
    answer(text("Animation generated and saved as rbxassetid://80694882933003 on rig Workspace.Rig."));
  } else {
    answer(text(`ran ${name}`));
  }
});
