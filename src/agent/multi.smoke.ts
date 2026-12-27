import assert from "node:assert/strict";
import { Agent, type AgentEvent } from "./agent.js";
import { createMultiTool } from "./multi.js";
import type { Tool, ToolResult } from "./types.js";
import type { ProviderAdapter, ProviderRequest } from "../providers/types.js";

const applied: string[] = [];
const create: Tool = {
  name: "create_instance",
  parameters: [{ name: "name", type: "string", required: true, description: "Name" }, { name: "parent", type: "string", required: true, description: "Parent" }],
  description: "Create an instance",
  validate: (params) => params.name === "invalid" ? "Invalid instance name." : null,
  execute: (params) => {
    const path = `${params.parent}.${params.name}`;
    applied.push(path);
    return { ok: true, display: `Created ${path}`, data: { path } };
  },
};
const multi = createMultiTool([create]);
const code = 'const folder = await tools.create_instance({name: "Platforms", parent: "Workspace"});\nfor (let i = 0; i < 300; i++) {\n  await tools.create_instance({name: `Platform${i + 1}`, parent: folder.data.path});\n}\nreturn {path: folder.data.path, count: 300};';
const built = await multi.execute({ label: "Build platforms", code }) as ToolResult;
assert.equal(built.ok, true);
assert.equal(applied.length, 301);
assert.equal(applied.at(-1), "Workspace.Platforms.Platform300");
assert.deepEqual((built.data as any).value, { path: "Workspace.Platforms", count: 300 });
assert.equal((built.data as any).calls.length, 20, "retained model result must stay compact");

const before = applied.length;
const failed = await multi.execute({ label: "Fail halfway", code: 'await tools.create_instance({name: "First", parent: "Workspace"});\nawait tools.create_instance({name: "invalid", parent: "Workspace"});\nawait tools.create_instance({name: "Never", parent: "Workspace"});' }) as ToolResult;
assert.equal(failed.ok, false);
assert.equal(applied.length, before + 1);
assert.equal((failed.data as any).successCount, 1);
assert.equal((failed.data as any).calls.at(-1).ok, false);
assert.match(!failed.ok ? failed.error : "", /Workspace.First/, "model-visible failures preserve completed paths");

for (const unsafe of ['return process.env;', 'return tools.create_instance.constructor("return process")();', 'await tools.multi({code: "return 1"});', 'import fs from "node:fs";']) {
  const count: number = applied.length;
  const result = await multi.execute({ label: "Check confinement", code: unsafe }) as ToolResult;
  assert.equal(result.ok, false, unsafe);
  assert.equal(applied.length, count);
}
const invalid = await multi.execute({ label: "Bad params", code: 'await tools.create_instance({name: "Missing parent"});' }) as ToolResult;
assert.equal(invalid.ok, false);
assert.match(!invalid.ok ? invalid.error : "", /parent.*required/);
const limited = createMultiTool([create], { timeoutMs: 1000, maxToolCalls: 2, maxOutputBytes: 1000 });
const count = applied.length;
assert.equal((await limited.execute({ label: "Limit calls", code: 'for (let i = 0; i < 10; i++) await tools.create_instance({name: `Limited${i}`, parent: "Workspace"});' }) as ToolResult).ok, false);
assert.equal(applied.length, count + 2);
const timeout = createMultiTool([], { timeoutMs: 30, maxToolCalls: 1, maxOutputBytes: 1000 });
assert.equal((await timeout.execute({ label: "Bound loops", code: 'while (true) {}' }) as ToolResult).ok, false);

let activeReads = 0;
let peakReads = 0;
const order: string[] = [];
const read: Tool = { name: "read", readOnly: true, description: "Read", parameters: [], execute: async () => {
  activeReads++;
  peakReads = Math.max(peakReads, activeReads);
  order.push("read-start");
  await new Promise((resolve) => setTimeout(resolve, 5));
  activeReads--;
  order.push("read-end");
  return { ok: true, display: "Read" };
} };
const write: Tool = { name: "write", description: "Write", parameters: [], execute: async () => {
  assert.equal(activeReads, 0, "writes wait for prior reads");
  order.push("write");
  return { ok: true, display: "Wrote" };
} };
const mixed = createMultiTool([read, write]);
assert.equal((await mixed.execute({ label: "Read and write", code: 'const reads = []; for (let i = 0; i < 20; i++) reads.push(tools.read({})); const write = tools.write({}); const after = tools.read({}); await Promise.all([...reads, write, after]);' }) as ToolResult).ok, true);
assert.ok(peakReads > 1 && peakReads <= 8);
assert.equal(order.at(-3), "write");

let cleanedUp = false;
const slow: Tool = { name: "slow", description: "Slow mutation", parameters: [], execute: async (_params, context) => {
  assert.ok(context);
  await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => {
    setTimeout(() => { cleanedUp = true; resolve(); }, 15);
  }, { once: true }));
  return { ok: false, code: "cancelled", error: "Mutation rolled back.", data: { rolledBack: true } };
} };
const timed = createMultiTool([slow], { timeoutMs: 30, maxToolCalls: 5, maxOutputBytes: 1000 });
const interrupted = await timed.execute({ label: "Cancel write", code: 'await tools.slow({});' }) as ToolResult;
assert.equal(interrupted.ok, false);
assert.equal(cleanedUp, true, "parent result waits for in-flight mutation cleanup");

const events: AgentEvent[] = [];
const requests: ProviderRequest[] = [];
const adapter: ProviderAdapter = {
  id: "openrouter", displayName: "Multi test", listModels: async () => [],
  stream: async function* (request) {
    requests.push(structuredClone(request));
    if (requests.length === 1) {
      yield { type: "tool_call_delta", index: 0, id: "group", name: "multi", arguments: JSON.stringify({ label: "Build platforms", code }) };
      yield { type: "finish", reason: "tool_calls" };
    } else {
      yield { type: "text_delta", text: "Created platforms." };
      yield { type: "finish", reason: "stop" };
    }
  },
};
const agent = new Agent({ adapter, model: "test", tools: [create, multi], verbose: false, onEvent: (event) => events.push(event) });
const result = await agent.run("Build 300 platforms");
assert.equal(result.completed, true);
assert.equal(requests.length, 2, "300 creations need one model tool turn plus its final answer");
const starts = events.filter((event) => event.type === "tool_start");
const ends = events.filter((event) => event.type === "tool_end");
assert.equal(starts.length, 302);
assert.equal(ends.length, 302);
assert.equal(starts.filter((event) => event.parentToolCallId === "group").length, 301);
assert.ok(starts.filter((event) => event.parentToolCallId).every((event) => !event.toolCallId.includes(":")), "child IDs preserve Studio operation correlation");
assert.equal(new Set(starts.map((event) => event.toolCallId)).size, 302);
assert.equal(ends.at(-1)?.name, "multi");
assert.ok(starts.find((event) => event.name === "multi")?.params.code?.toString().startsWith("[redacted"));
assert.equal(requests[1]!.messages.filter((message) => message.role === "tool").length, 1, "children must not become orphan native tool results");

const stopController = new AbortController();
const stoppedEvents: AgentEvent[] = [];
let stopCleanedUp = false;
let startSlow!: () => void;
const slowStarted = new Promise<void>((resolve) => { startSlow = resolve; });
const stoppable: Tool = {
  name: "stoppable", description: "Mutation with confirmed cancellation", parameters: [],
  execute: async (_params, context) => {
    assert.ok(context);
    const cancellation = new Promise<void>((resolve) => context.signal.addEventListener("abort", () => {
      setTimeout(() => { stopCleanedUp = true; resolve(); }, 15);
    }, { once: true }));
    startSlow();
    await cancellation;
    return { ok: false, code: "cancelled", error: "Mutation rolled back.", data: { rolledBack: true } };
  },
};
let stopRequests = 0;
const stopAdapter: ProviderAdapter = {
  id: "openrouter", displayName: "Stop test", listModels: async () => [],
  stream: async function* () {
    stopRequests++;
    yield { type: "tool_call_delta", index: 0, id: "stop-group", name: "multi", arguments: JSON.stringify({ label: "Stoppable group", code: 'await tools.stoppable({}); await tools.create_instance({name: "NeverAfterStop", parent: "Workspace"});' }) };
    yield { type: "finish", reason: "tool_calls" };
  },
};
const stoppedAgent = new Agent({ adapter: stopAdapter, model: "test", tools: [create, stoppable, createMultiTool([create, stoppable])], verbose: false, onEvent: (event) => stoppedEvents.push(event) });
const stopCount = applied.length;
const stopping = stoppedAgent.run("Stop a grouped mutation", { signal: stopController.signal });
await slowStarted;
stopController.abort("User stopped the task.");
const stopResult = await stopping;
assert.equal(stopResult.terminationReason, "stopped");
assert.equal(stopCleanedUp, true);
assert.equal(applied.length, stopCount, "queued mutations never start after Stop");
assert.equal(stopRequests, 1);
assert.ok(stoppedEvents.some((event) => event.type === "tool_end" && event.parentToolCallId === "stop-group" && event.ok === false), "cancelled child has a settled transcript result");
assert.ok(stoppedEvents.some((event) => event.type === "tool_end" && event.toolCallId === "stop-group" && event.result.data), "Stop retains the parent's partial outcomes for continuation");
console.log("Multi: mass creation, real dispatch, confinement, validation, partial failure, ordering, cancellation and bounded output passed.");
