#!/usr/bin/env tsx
// Wright's Studio tools as an MCP server over stdio.
// Claude Code, Codex, Cursor or any MCP client can drive Studio through the
// Wright plugin, and Wright's own agent loop can be compared against them.
//
// It opens the Studio bridge itself, so close the Wright app first (they share
// port 48271), or set WRIGHT_BRIDGE_PORT for both. Example client config:
//   { "command": "npx", "args": ["tsx", "<repo>/scripts/mcp-server.mts"] }
//
// Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout. Logs go to stderr.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { StudioBridge } from "../src/bridge/studioBridge.js";
import { createRobloxTools } from "../src/tools/roblox/index.js";
import { toProviderTool } from "../src/agent/toolSchema.js";
import type { Tool, ToolExecutionContext, ToolResult } from "../src/agent/types.js";

const PROTOCOL_VERSION = "2025-06-18";
const log = (message: string) => process.stderr.write(`[wright-mcp] ${message}\n`);

const port = Number(process.env.WRIGHT_BRIDGE_PORT) || undefined;
const bridge = new StudioBridge({ port, minimumPluginVersion: "1.0.0" });
let bridgeError: string | null = null;
try {
  await bridge.start();
  log(`Studio bridge listening on ${bridge.url}`);
} catch (error) {
  bridgeError = error instanceof Error ? error.message : String(error);
  log(`Studio bridge unavailable: ${bridgeError}`);
}

// multi composes calls through the agent loop, so it is not offered here.
const tools: Tool[] = createRobloxTools(bridge).filter((tool) => tool.name !== "multi");
const byName = new Map(tools.map((tool) => [tool.name, tool]));
const sessionId = `mcp-${randomUUID()}`;

function toolList() {
  return tools.map((tool) => {
    const schema = toProviderTool(tool);
    return {
      name: schema.name,
      description: schema.description,
      inputSchema: schema.parameters,
      ...(tool.readOnly ? { annotations: { readOnlyHint: true } } : {}),
    };
  });
}

async function callTool(name: string, args: Record<string, unknown>) {
  const tool = byName.get(name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  if (bridgeError) return { content: [{ type: "text", text: bridgeError }], isError: true };
  const validation = tool.validate?.(args as never);
  if (validation) return { content: [{ type: "text", text: validation }], isError: true };
  const controller = new AbortController();
  const context: ToolExecutionContext = {
    signal: controller.signal, sessionId, runId: "mcp", turn: 1, toolCallId: randomUUID(), ordinal: 1,
  };
  try {
    const raw = await tool.execute(args as never, context);
    const result: ToolResult = typeof raw === "string" ? { ok: true, display: raw } : raw;
    const text = (result.ok ? result.display : result.error).replace(/^__noTruncate__/, "");
    return { content: [{ type: "text", text }], isError: !result.ok };
  } catch (error) {
    return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

function reply(id: unknown, result: unknown) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}
function fail(id: unknown, code: number, message: string) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

const lines = createInterface({ input: process.stdin, terminal: false });
for await (const line of lines) {
  if (!line.trim()) continue;
  let message: { id?: unknown; method?: string; params?: Record<string, unknown> };
  try { message = JSON.parse(line); } catch { fail(null, -32700, "Parse error"); continue; }
  const { id, method, params } = message;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case "initialize":
        reply(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "wright-studio", version: "0.1.0" },
          instructions: "Tools act on the Roblox Studio place connected through the Wright plugin. Read before editing; script tools verify and diff their writes.",
        });
        break;
      case "notifications/initialized":
      case "notifications/cancelled":
        break;
      case "ping":
        reply(id, {});
        break;
      case "tools/list":
        reply(id, { tools: toolList() });
        break;
      case "tools/call":
        // Calls run concurrently; one slow Studio command never blocks the rest.
        void callTool(String(params?.name ?? ""), (params?.arguments as Record<string, unknown>) ?? {}).then((result) => reply(id, result));
        break;
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  } catch (error) {
    if (isRequest) fail(id, -32603, error instanceof Error ? error.message : String(error));
  }
}
await bridge.close();
