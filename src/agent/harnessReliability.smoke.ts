import assert from "node:assert/strict";
import { Agent, type AgentEvent, type AgentOptions } from "./agent.js";
import { coerceParams } from "./validation.js";
import { compactContext } from "./contextCompaction.js";
import { withInactivityTimeout } from "../providers/stream.js";
import type { Message, Tool } from "./types.js";
import type { ProviderAdapter, ProviderRequest, ProviderStreamEvent } from "../providers/types.js";

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, run: () => void | Promise<void>) => tests.push([name, run]);
const call = (index: number, name: string, args = "{}", id = `call-${index}`): ProviderStreamEvent =>
  ({type: "tool_call_delta", index, id, name, arguments: args});
const done: ProviderStreamEvent[] = [{type: "text_delta", text: "Done."}, {type: "finish", reason: "stop"}];
function adapter(batches: ProviderStreamEvent[][]): ProviderAdapter {
  return {id: "compatible", displayName: "Offline harness fixture", listModels: async () => [],
    stream: async function* () {
      const batch = batches.shift();
      assert(batch, "Unexpected provider request");
      yield* batch;
    }};
}
const tool = (name: string, execute: Tool["execute"], readOnly = false): Tool =>
  ({name, description: name, parameters: [], execute, readOnly});
const batch = (...calls: ProviderStreamEvent[]) => [...calls, {type: "finish", reason: "tool_calls"} as ProviderStreamEvent];

test("invalid scalar values cannot silently become source text or numeric zero", () => {
  for (const type of ["string", "number", "integer"] as const) {
    const spec: Tool = {...tool("write", () => "ok"), parameters: [{name: "value", description: "value", required: true, type}]};
    for (const value of [null, [], {}, true, ...(type === "string" ? [] : ["", " "])]) {
      assert.equal(coerceParams(spec, {value}).ok, false, `${type} accepted ${JSON.stringify(value)}`);
    }
  }
});

test("required parameters cannot be inherited from Object.prototype", () => {
  const spec: Tool = {...tool("write", () => "ok"), parameters: [{name: "toString", description: "text", required: true, type: "string"}]};
  assert.equal(coerceParams(spec, {}).ok, false);
});

test("mixed invalid batches defer mutations and permit corrected execution", async () => {
  let writes = 0;
  const result = await new Agent({model: "fixture", verbose: false, tools: [tool("write", () => {writes++; return "written";})],
    adapter: adapter([batch(call(0, "write", "{"), call(1, "write")), batch(call(0, "write", "{}", "corrected")), done])}).run("Write once");
  assert.equal(writes, 1);
  assert(result.completed);
  assert(result.messages.some(m => m.tool_call_id === "call-1" && m.tool_outcome?.code === "tool_skipped"));
});

test("safe recovery reads use output archiving and durable checkpoints", async () => {
  const snapshots: Message[][] = [];
  let archives = 0;
  const result = await new Agent({model: "fixture", verbose: false, memory: {maxToolResultLength: 1000},
    tools: [tool("read", () => "x".repeat(12000), true)],
    adapter: adapter([batch(call(0, "missing"), call(1, "read")), done])}).run("Read", {
      checkpoint: async messages => {snapshots.push(structuredClone(messages));},
      archiveContext: () => {archives++; return "fixture-archive";},
    });
  assert(result.completed);
  assert.equal(archives, 1);
  assert(snapshots.some(messages => messages.at(-1)?.tool_call_id === "call-1"), "Read outcome was not checkpointed before recovery");
});

test("a task checkpoint preceding malformed arguments is saved through the normal pipeline", async () => {
  const snapshots: Message[][] = [];
  const checkpoint = {objective: "Finish", constraints: [], decisions: [], evidence: [], remaining: ["Verify"]};
  const result = await new Agent({model: "fixture", verbose: false,
    tools: [tool("update_task_checkpoint", () => ({ok: true, display: "Saved", data: {taskCheckpoint: checkpoint}}))],
    adapter: adapter([batch(call(0, "update_task_checkpoint"), call(1, "missing")), done])}).run("Finish", {
      checkpoint: async messages => {snapshots.push(structuredClone(messages));},
    });
  assert(result.completed);
  assert(snapshots.some(messages => messages.at(-2)?.tool_call_id === "call-0" &&
    messages.at(-1)?.internalContext === "task_checkpoint" && messages.at(-1)!.content.includes("Verify")));
});

test("parallel cancellation retains settled read outcomes in call order", async () => {
  const controller = new AbortController();
  const result = await new Agent({model: "fixture", verbose: false,
    tools: [tool("read", async (_params, context) => {
      if (context!.ordinal === 2) controller.abort("stop after reads");
      return `confirmed-${context!.ordinal}`;
    }, true)], adapter: adapter([batch(call(0, "read"), call(1, "read"))])}).run("Read", {signal: controller.signal});
  assert.equal(result.terminationReason, "stopped");
  assert.deepEqual(result.messages.filter(m => m.role === "tool").map(m => m.content), ["confirmed-1", "confirmed-2"]);
});

test("parallel cancellation preserves success when a sibling aborts", async () => {
  const controller = new AbortController();
  const result = await new Agent({model: "fixture", verbose: false,
    tools: [tool("read", async (_params, context) => {
      if (context!.ordinal === 2) {controller.abort("stop"); throw Object.assign(new Error("stop"), {name: "AbortError"});}
      return "confirmed";
    }, true)], adapter: adapter([batch(call(0, "read"), call(1, "read"))])}).run("Read", {signal: controller.signal});
  assert.equal(result.terminationReason, "stopped");
  assert.equal(result.messages.find(m => m.tool_call_id === "call-0")?.content, "confirmed");
});

test("duplicate tool IDs never execute ambiguous operations", async () => {
  let writes = 0;
  const result = await new Agent({model: "fixture", verbose: false, maxRetries: 0,
    tools: [tool("write", () => {writes++; return "written";})],
    adapter: adapter([batch(call(0, "write", "{}", "duplicate"), call(1, "write", "{}", "duplicate"))])}).run("Write");
  assert.equal(writes, 0);
  assert.equal(result.completed, false);
});

test("unnamed calls cannot be silently dropped from a partial batch", async () => {
  let writes = 0;
  const result = await new Agent({model: "fixture", verbose: false, maxRetries: 0,
    tools: [tool("write", () => {writes++; return "written";})],
    adapter: adapter([batch(call(0, ""), call(1, "write"))])}).run("Write");
  assert.equal(writes, 0);
  assert.equal(result.completed, false);
});

const compactionHistory: Message[] = [{role: "system", content: "Rules"}, {role: "user", content: "Original task"},
  ...Array.from({length: 30}, (_, i): Message => ({role: "assistant", content: `Evidence ${i}: ` + "x".repeat(700)}))];
const summaryRequest: ProviderRequest = {model: "fixture", messages: compactionHistory, tools: [], sessionId: "offline", timeoutMs: 20, configureReasoningEffort: false};
const compact = (provider: ProviderAdapter, signal: AbortSignal) => compactContext({
  messages: compactionHistory, adapter: provider, request: summaryRequest, signal, target: 1500, allowance: 10000,
  measure: messages => Math.ceil(JSON.stringify(messages).length / 4),
});
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Compaction failed to settle within 500ms")), 500);
  })]);} finally {clearTimeout(timer!);}
}

test("a stalled summary falls back instead of hanging the agent", async () => {
  let streamSignal: AbortSignal | undefined;
  const stalled: ProviderAdapter = {...adapter([]), async *stream(_request, signal) {
    streamSignal = signal;
    await new Promise(() => {});
  }};
  const result = await bounded(compact(stalled, new AbortController().signal));
  assert.equal(result.strategy, "fallback");
  assert(streamSignal?.aborted);
});

test("Stop interrupts compaction even when the adapter ignores cancellation", async () => {
  const controller = new AbortController();
  const stalled: ProviderAdapter = {...adapter([]), async *stream() {
    controller.abort("Stopped during compaction");
    await new Promise(() => {});
  }};
  await assert.rejects(bounded(compact(stalled, controller.signal)), /Stopped during compaction/);
});

test("a pre-cancelled stream never starts provider iteration", async () => {
  const controller = new AbortController();
  controller.abort("Already stopped");
  let started = false;
  const read = async () => {
    for await (const _ of withInactivityTimeout(async function* () {started = true; yield* done;},
      controller.signal, 20, "compatible", "Fixture")) { /* drain */ }
  };
  await assert.rejects(read(), /Already stopped/);
  assert.equal(started, false);
});

test("cancellation leaves queued reads unstarted and records settled ones", async () => {
  const controller = new AbortController();
  const started: number[] = [];
  const result = await new Agent({model: "fixture", verbose: false,
    tools: [tool("read", async (_params, context) => {
      started.push(context!.ordinal);
      if (context!.ordinal === 2) controller.abort("stop queued work");
      return `confirmed-${context!.ordinal}`;
    }, true)], adapter: adapter([batch(...Array.from({length: 8}, (_, i) => call(i, "read")))])}).run("Read", {signal: controller.signal});
  assert.deepEqual(started, [1, 2]);
  const outcomes = result.messages.filter(m => m.role === "tool");
  assert.equal(outcomes.length, 8);
  assert(outcomes.slice(0, 2).every(m => m.tool_outcome?.ok));
  assert(outcomes.slice(2).every(m => m.tool_outcome?.code === "tool_skipped"));
});

test("a summary without a confirmed stop is discarded", async () => {
  const summary = JSON.stringify({objective: "Unconfirmed summary", constraints: [], decisions: [], progress: [], remaining: [], evidence: []});
  const result = await compact(adapter([[{type: "text_delta", text: summary}, {type: "finish", reason: null}]]), new AbortController().signal);
  assert.equal(result.strategy, "fallback");
  assert(!result.messages.some(m => m.content.includes("Unconfirmed summary")));
});

test("native compaction has a deadline and can fall back", async () => {
  let nativeSignal: AbortSignal | undefined;
  const native: ProviderAdapter = {...adapter([done]), compact: async (_request, signal) => {
    nativeSignal = signal;
    return new Promise(() => {});
  }};
  const result = await bounded(compactContext({messages: compactionHistory, adapter: native,
    request: summaryRequest, signal: new AbortController().signal, target: 1500, allowance: 10000,
    measure: messages => Math.ceil(JSON.stringify(messages).length / 4), archive: () => "archive", nativeAllowed: true}));
  assert.equal(result.strategy, "fallback");
  assert(nativeSignal?.aborted);
});

test("Stop interrupts an uncooperative native compaction request", async () => {
  const controller = new AbortController();
  const native: ProviderAdapter = {...adapter([]), compact: async () => {
    controller.abort("Stopped native compaction");
    return new Promise(() => {});
  }};
  await assert.rejects(bounded(compactContext({messages: compactionHistory, adapter: native,
    request: summaryRequest, signal: controller.signal, target: 1500, allowance: 10000,
    measure: messages => Math.ceil(JSON.stringify(messages).length / 4), archive: () => "archive", nativeAllowed: true})), /Stopped native compaction/);
});

test("stalled token counting uses the local estimate and preserves responsiveness", async () => {
  let countingSignal: AbortSignal | undefined;
  const counting: ProviderAdapter = {...adapter([done]), countInputTokens: async (_request, signal) => {
    countingSignal = signal;
    return new Promise(() => {});
  }};
  const result = await bounded(new Agent({model: "fixture", verbose: false, tools: [], adapter: counting,
    requestTimeoutMs: 20, memory: {maxInputTokens: 6000}}).run([
      {role: "system", content: "Rules"}, {role: "user", content: "x".repeat(15000)},
    ]));
  assert(result.completed);
  assert(countingSignal?.aborted);
});

test("invalid provider token counts cannot bypass the input budget", async () => {
  for (const value of [NaN, Infinity, -1, 0, 1.5]) {
    let requests = 0;
    const counting: ProviderAdapter = {...adapter([]), countInputTokens: async () => value,
      async *stream() {requests++; yield* done;}};
    const result = await new Agent({model: "fixture", verbose: false, tools: [], adapter: counting,
      memory: {maxInputTokens: 4000}}).run([{role: "system", content: "Rules"}, {role: "user", content: "x".repeat(50000)}]);
    assert.equal(requests, 0, `Unsafe request sent after token count ${value}`);
    assert.equal(result.completed, false);
  }
});

test("Stop settles a read even when the tool ignores its signal", async () => {
  const controller = new AbortController();
  const events: AgentEvent[] = [];
  const result = await bounded(new Agent({model: "fixture", verbose: false,
    tools: [tool("read", async () => {controller.abort("Stop stuck read"); return new Promise(() => {});}, true)],
    adapter: adapter([batch(call(0, "read"))]), onEvent: event => events.push(event),
  }).run("Read", {signal: controller.signal}));
  assert.equal(result.terminationReason, "stopped");
  assert(result.messages.some(m => m.tool_outcome?.code === "tool_cancelled"));
  assert(events.some(e => e.type === "tool_end" && !e.ok));
});

test("a read deadline returns an actionable error to the model", async () => {
  let readSignal: AbortSignal | undefined;
  const result = await bounded(new Agent({model: "fixture", verbose: false, readToolTimeoutMs: 20,
    tools: [tool("read", async (_params, context) => {readSignal = context!.signal; return new Promise(() => {});}, true)],
    adapter: adapter([batch(call(0, "read")), done]),
  } as AgentOptions).run("Read"));
  assert(result.completed);
  assert(readSignal?.aborted);
  assert(result.messages.some(m => m.tool_outcome?.code === "tool_timeout" && m.content.includes("timed out")));
});

test("a failed final checkpoint cannot report a completed run", async () => {
  const events: AgentEvent[] = [];
  const result = await new Agent({model: "fixture", verbose: false, tools: [], adapter: adapter([done]),
    onEvent: event => events.push(event)}).run("Finish", {checkpoint: async messages => {
      if (messages.some(m => m.role === "assistant" && m.content === "Done.")) throw new Error("Disk full");
    }});
  assert.equal(result.completed, false);
  assert.equal(result.terminationReason, "checkpoint_failed");
  assert(result.finalText.includes("Disk full"));
  assert(!events.some(e => e.type === "final"));
  assert(events.some(e => e.type === "run_end" && !e.completed && e.reason === "checkpoint_failed"));
});

test("checkpoint failures before mutation are identified as persistence failures", async () => {
  let writes = 0;
  const result = await new Agent({model: "fixture", verbose: false,
    tools: [tool("write", () => {writes++; return "written";})],
    adapter: adapter([batch(call(0, "write"))])}).run("Write", {checkpoint: async messages => {
      if (messages.some(m => m.tool_calls?.length)) throw new Error("Disk unavailable");
    }});
  assert.equal(writes, 0);
  assert.equal(result.terminationReason, "checkpoint_failed");
  assert(!result.finalText.includes("model provider"));
});

test("late read callbacks cannot contaminate a later run", async () => {
  let settleLate: (() => void) | undefined;
  let request = 0;
  const events: AgentEvent[] = [];
  const lateAdapter: ProviderAdapter = {...adapter([]), async *stream() {
    request++;
    if (request === 1) yield* batch(call(0, "read"));
    else {
      if (request === 3) {
        settleLate!();
        await Promise.resolve();
      }
      yield* done;
    }
  }};
  const agent = new Agent({model: "fixture", verbose: false, readToolTimeoutMs: 20, adapter: lateAdapter,
    onEvent: event => events.push(event), tools: [tool("read", async (_params, context) => new Promise(resolve => {
      settleLate = () => {
        context!.reportScriptBeforeSource!("Old source");
        context!.bindPlaytestSession!("old-session", "run");
        resolve("Late read result");
      };
    }), true)]});
  assert((await agent.run("First read", {runId: "first-run"})).completed);
  assert((await agent.run("Next task", {runId: "second-run"})).completed);
  assert(!events.some(e => e.runId === "second-run" && (e.type === "script_before_source" || e.type === "playtest_session_bound")));
  assert.equal(events.filter(e => e.type === "tool_end").length, 1);
});

test("reordering equivalent arguments cannot evade repeated-failure protection", async () => {
  const inspect: Tool = {...tool("inspect", () => ({ok: false, error: "Target is absent"})), parameters: [
    {name: "path", description: "Path", required: true, type: "string"},
    {name: "depth", description: "Depth", required: true, type: "integer"},
  ]};
  const attempts = ['{"path":"missing","depth":1}', '{"depth":1,"path":"missing"}', '{"path":"missing","depth":1}',
    '{"depth":1,"path":"missing"}', '{"path":"missing","depth":1}'];
  const result = await new Agent({model: "fixture", verbose: false, tools: [inspect],
    adapter: adapter([...attempts.map((args, i) => batch(call(0, "inspect", args, `failed-${i}`))), done])}).run("Inspect");
  assert.equal(result.completed, false);
  assert.equal(result.iterations, 5);
});

let failures = 0;
for (const [name, run] of tests) {
  try {await run(); console.log(`ok - ${name}`);}
  catch (error) {failures++; console.error(`FAIL - ${name}`, error);}
}
assert.equal(failures, 0, `${failures} harness reliability regressions`);
