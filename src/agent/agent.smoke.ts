import { Agent, terminationMessage, type AgentEvent } from "./agent.js";
import { condenseHistory, fitContextBudget, repairInterruptedToolHistory, truncateToolResult } from "./memory.js";
import { repeatedReadNote } from "./outputCache.js";
import { ReadProgressTracker } from "./readProgress.js";
import { buildSystemPrompt } from "./systemPrompt.js";
import type { Message, Tool } from "./types.js";
import { effectiveReasoningEffort, resolveReasoningCapabilities } from "../host/modelReasoning.js";
import { ProviderError, type ProviderAdapter, type ProviderRequest, type ProviderStreamEvent } from "../providers/index.js";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed++;
    console.log(`  ok   - ${name}`);
  } else {
    failed++;
    console.log(`  FAIL - ${name}`);
  }
}

type Attempt =
  | { chunks: unknown[] }
  | { chunks: unknown[]; error: Error }
  | { waitForAbort: true };

function fakeAdapter(
  attempts: Attempt[],
  seenOptions: Array<Record<string, unknown>> = [],
  seenRequests: Array<Record<string, unknown>> = [],
): ProviderAdapter {
  return {
    id: "openrouter",
    displayName: "Fake provider",
    listModels: async () => [],
    stream: async function* (
      request: ProviderRequest,
      signal: AbortSignal,
    ): AsyncIterable<ProviderStreamEvent> {
      seenRequests.push(structuredClone(request) as unknown as Record<string, unknown>);
      seenOptions.push({ signal, headers: request.headers });
      const attempt = attempts.shift();
      if (!attempt) throw new Error("No fake model attempt configured.");
      if ("waitForAbort" in attempt) {
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
        return;
      }
      for (const raw of attempt.chunks) {
        const chunk = raw as {
          choices?: Array<{
            delta?: {
              content?: string;
              reasoning?: string;
              reasoning_details?: Array<Record<string, unknown>>;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>;
        };
        const choice = chunk.choices?.[0];
        const delta = choice?.delta;
        for (const detail of delta?.reasoning_details ?? []) {
          yield { type: "reasoning_detail", detail };
        }
        const detailText = delta?.reasoning_details
          ?.map((detail) => detail.summary ?? detail.text ?? detail.thinking)
          .filter((value): value is string => typeof value === "string")
          .join("");
        const reasoning = delta?.reasoning ?? detailText;
        if (reasoning) yield { type: "reasoning_delta", text: reasoning };
        for (const call of delta?.tool_calls ?? []) {
          yield {
            type: "tool_call_delta",
            index: call.index ?? 0,
            id: call.id,
            name: call.function?.name,
            arguments: call.function?.arguments,
          };
        }
        if (delta?.content) yield { type: "text_delta", text: delta.content };
        if (choice?.finish_reason != null) yield { type: "finish", reason: choice.finish_reason };
      }
      if ("error" in attempt) throw attempt.error;
    },
  };
}

async function compatibleRequestTest(): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  const agent = new Agent({
    adapter: fakeAdapter(
      [{ chunks: [contentChunk("compatible response"), contentChunk("", "stop")] }],
      [],
      requests,
    ),
    model: "custom-model",
    tools: [],
    provider: "openrouter",
    verbose: false,
  });
  const result = await agent.run("hello");
  const request = requests[0];
  check("compatible providers complete a standard streamed request", result.completed);
  check(
    "compatible requests omit optional OpenAI streaming extensions",
    !!request && !("stream_options" in request),
  );
}

function modelReasoningMetadataTest(): void {
  const mandatory = resolveReasoningCapabilities(
    "google/gemini-thinking",
    {
      supported_efforts: ["high", "medium", "low", "minimal"],
      default_effort: "medium",
      default_enabled: true,
      mandatory: true,
    },
    true,
  );
  check("mandatory model metadata removes the Off choice", mandatory.reasoningMandatory && !mandatory.reasoningEfforts.includes("none"));
  check("mandatory models enforce their base effort", effectiveReasoningEffort("none", mandatory) === "medium");

  const pro = resolveReasoningCapabilities("openai/gpt-5-pro", undefined, false);
  check("fixed-effort models expose only their required effort", pro.reasoningMandatory && pro.reasoningEfforts.join() === "high");
}

function promptProgressGuidanceTest(): void {
  const prompt = buildSystemPrompt([]);
  check(
    "system prompt requests concise visible progress updates",
    prompt.includes("visible progress updates") && prompt.includes("private chain-of-thought"),
  );
  check(
    "system prompt asks for concrete change locations and root-cause summaries",
    prompt.includes("### What happened") &&
      prompt.includes("where") &&
      prompt.includes("exact script or instance"),
  );
  check(
    "system prompt keeps Markdown formatting guidance concise",
    prompt.includes("simple Markdown") && prompt.includes("Tables must include a separator row"),
  );
  check(
    "system prompt explains input reference pills and output links",
    prompt.includes('"path":"StarterGui.HealthBar"') &&
      prompt.includes("Do not pass \"@HealthBar\"") &&
      prompt.includes("replyLink") &&
      prompt.includes("[@HealthBar](studio:StarterGui.HealthBar)") &&
      prompt.includes("Never invent a path"),
  );
  check(
    "system prompt gives models a native JSON tool-call contract",
    prompt.includes("Tool-call format") && prompt.includes("create_ui_tree") && prompt.includes("not in Markdown"),
  );
}

function contentChunk(text: string, finishReason: string | null = null): unknown {
  return {
    choices: [{ delta: text ? { content: text } : {}, finish_reason: finishReason }],
  };
}

function reasoningChunk(text: string): unknown {
  return { choices: [{ delta: { reasoning: text }, finish_reason: null }] };
}

function toolChunk(
  index: number,
  fragment: { id?: string; name?: string; arguments?: string },
  finishReason: string | null = null,
): unknown {
  return {
    choices: [{
      delta: {
        tool_calls: [{
          index,
          id: fragment.id,
          function: { name: fragment.name, arguments: fragment.arguments },
        }],
      },
      finish_reason: finishReason,
    }],
  };
}

async function retryEventsTest(): Promise<void> {
  const transient = new Error("connection dropped");
  transient.name = "APIConnectionError";
  const seenOptions: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [contentChunk("discard me")], error: transient },
      { chunks: [contentChunk("final answer"), contentChunk("", "stop")] },
    ], seenOptions),
    model: "fake",
    tools: [{
      name: "noop",
      description: "noop",
      parameters: [],
      execute: () => ({ ok: true, display: "ok" }),
    }],
    maxRetries: 1,
    verbose: false,
    responseCache: { enabled: true },
    onEvent: (event) => events.push(event),
  });

  const result = await agent.run("test retry", { runId: "retry-run" });
  check("retry returns only the successful model text", result.finalText === "final answer");
  check("successful stop finish reason completes", result.completed && result.terminationReason === "completed");
  check("failed streamed attempt is explicitly discarded", events.some((event) => event.type === "model_attempt_discarded"));
  check("retry event identifies the next attempt", events.some((event) => event.type === "model_retry" && event.nextAttempt === 2));
  check("every event carries stable run identity", events.every((event) => event.runId === "retry-run" && event.sessionId.length > 0));
  check("event sequence is monotonic", events.every((event, index) => event.sequence === index + 1));
  check("tool-bearing requests never enable response caching", seenOptions.every((options) => !(options.headers as Record<string, string> | undefined)?.["X-OpenRouter-Cache"]));
}

async function emptyProviderRecoveryTest(): Promise<void> {
  const upstreamEmpty = new ProviderError({
    provider: "openrouter",
    message: "Provider returned an empty response",
    retryable: false,
  });
  const requests: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  let executions = 0;
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [toolChunk(0, { id: "read-1", name: "inspect", arguments: "{}" }), contentChunk("", "tool_calls")] },
      { chunks: [], error: upstreamEmpty },
      { chunks: [contentChunk("The inspection is complete."), contentChunk("", "stop")] },
    ], [], requests),
    model: "fake",
    tools: [{ name: "inspect", description: "Inspect", parameters: [], execute: () => {
      executions++;
      return { ok: true, display: "inspected" };
    } }],
    maxRetries: 1,
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  const result = await agent.run("inspect then answer");
  check("empty upstream response retries and completes without repeating Studio tools",
    result.completed && executions === 1 && requests.length === 3 &&
    events.some((event) => event.type === "model_retry" && event.reason === "empty provider response"));
  const retryMessages = requests[2]?.messages as Array<{ role: string; content: string }> | undefined;
  check("empty response retry preserves the prior tool result",
    retryMessages?.some((message) => message.role === "tool" && message.content === "inspected") === true);

  const cleanEmpty = new Agent({
    adapter: fakeAdapter([
      { chunks: [contentChunk("", "stop")] },
      { chunks: [contentChunk("Recovered"), contentChunk("", "stop")] },
    ]),
    model: "fake",
    tools: [],
    maxRetries: 1,
    verbose: false,
  });
  const cleanResult = await cleanEmpty.run("answer");
  check("a successful but blank model stream also retries once", cleanResult.completed && cleanResult.finalText === "Recovered");

  const exhaustedRequests: Array<Record<string, unknown>> = [];
  const unavailable = new Agent({
    adapter: fakeAdapter([
      { chunks: [], error: upstreamEmpty },
      { chunks: [], error: upstreamEmpty },
      { chunks: [], error: upstreamEmpty },
    ], [], exhaustedRequests),
    model: "fake",
    tools: [],
    maxRetries: 4,
    verbose: false,
  });
  const unavailableResult = await unavailable.run("answer");
  check("empty response retries stop after three attempts with a specific diagnostic",
    exhaustedRequests.length === 3 && !unavailableResult.completed &&
    unavailableResult.finalText.includes("empty response after bounded retries"));
}

async function structuredToolEventTest(): Promise<void> {
  const events: AgentEvent[] = [];
  let sawContext = false;
  const tool: Tool = {
    name: "count_items",
    description: "count",
    parameters: [{ name: "count", description: "count", required: true, type: "integer" }],
    execute: (params, context) => {
      sawContext = !!context?.signal && context.toolCallId === "call-1";
      return {
        ok: true,
        display: `count=${params.count}`,
        data: { count: params.count, rows: [1, 2, 3] },
        operation: { commandId: "command-1", operationId: "operation-1" },
      };
    },
  };
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [
        contentChunk("I’ll inspect the count before running the tool. "),
        toolChunk(0, { id: "call-1", name: "count_items", arguments: '{"count":"3"}' }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ]),
    model: "fake",
    tools: [tool],
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  const result = await agent.run("count");
  const start = events.find((event) => event.type === "tool_start");
  const end = events.find((event) => event.type === "tool_end");
  check("tool receives cancellable execution context", sawContext);
  check("tool_start contains coerced params", start?.type === "tool_start" && start.params.count === 3);
  check("tool events carry call ID and ordinal", start?.type === "tool_start" && start.toolCallId === "call-1" && start.ordinal === 1);
  check("tool_end carries the full structured result", end?.type === "tool_end" && end.result.ok && (end.result.data as { rows?: number[] }).rows?.length === 3);
  check("tool operation metadata survives the event", end?.type === "tool_end" && end.result.operation?.operationId === "operation-1");
  check("stream announces tool position before execution", events.some((event) => event.type === "tool_call_announced") && events.some((event) => event.type === "tool_call_ready"));
  const commentaryIndex = events.findIndex((event) => event.type === "assistant_delta");
  const toolReadyIndex = events.findIndex((event) => event.type === "tool_call_ready");
  check("visible commentary can precede a tool call", commentaryIndex >= 0 && toolReadyIndex > commentaryIndex);
  const delta = events.find((event) => event.type === "tool_call_delta");
  check("stream emits incremental tool-call progress", delta?.type === "tool_call_delta" && delta.argumentChars > 0 && delta.name === "count_items");
  check("tool loop continues to a final answer", result.completed && result.finalText === "done");
}

async function streamingScriptBeforeSourceTest(): Promise<void> {
  const events: AgentEvent[] = [];
  const path = "ServerScriptService.Main";
  const args = JSON.stringify({ path, source: "local value = 2\n" });
  const split = args.indexOf('"source"');
  const tool: Tool = {
    name: "write_script",
    description: "test streamed source preview",
    parameters: [
      { name: "path", description: "path", required: true, type: "string" },
      { name: "source", description: "source", required: true, type: "string" },
    ],
    execute: (params, context) => {
      context?.reportScriptBeforeSource?.("local value = 1\n");
      return { ok: true, display: "written", data: { path, previousSource: "local value = 1\n", afterSource: params.source } };
    },
  };
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [
        toolChunk(0, { id: "write-call", name: "write_script", arguments: args.slice(0, split) }),
        toolChunk(0, { arguments: args.slice(split) }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ]),
    model: "fake",
    tools: [tool],
    verbose: false,
    readScriptSource: async (requestedPath) => requestedPath === path ? { source: "local value = 1\n", className: "ModuleScript" } : undefined,
    onEvent: (event) => events.push(event),
  });
  await agent.run("rewrite the script");
  const firstSourceIndex = events.findIndex((event) => event.type === "script_before_source" && event.queueId);
  const readyIndex = events.findIndex((event) => event.type === "tool_call_ready");
  const startIndex = events.findIndex((event) => event.type === "tool_start");
  check("the original script reaches the UI before a streamed edit executes", firstSourceIndex >= 0 && firstSourceIndex < readyIndex && readyIndex < startIndex);
  check("the live edit reports its script type before execution", events.some((event) => event.type === "script_before_source" && event.queueId && event.className === "ModuleScript"));
  check("tool execution reports its authoritative pre-edit source", events.some((event) => event.type === "script_before_source" && event.toolCallId === "write-call" && event.source === "local value = 1\n"));
}

async function visibleTodoEventTest(): Promise<void> {
  const events: AgentEvent[] = [];
  const todoText = "Inspect the lobby hierarchy";
  const activeForm = "Inspecting the lobby hierarchy";
  const tool: Tool = {
    name: "update_todos",
    description: "visible plan",
    parameters: [{ name: "todos", description: "todos", required: true, type: "array" }],
    execute: (params) => ({ ok: true, display: "updated", data: { todos: params.todos } }),
  };
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [
        toolChunk(0, {
          id: "todo-call",
          name: "update_todos",
          arguments: JSON.stringify({ todos: [{ content: todoText, activeForm, status: "in_progress" }] }),
        }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ]),
    model: "fake",
    tools: [tool],
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  await agent.run("plan it");
  const publicEvents = JSON.stringify(events);
  check(
    "user-visible todo labels are not privacy-redacted",
    publicEvents.includes(todoText) && publicEvents.includes(activeForm) &&
      !publicEvents.includes("[redacted 27 characters]"),
  );
}

async function malformedToolRecoveryTest(): Promise<void> {
  const events: AgentEvent[] = [];
  const requests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [
        toolChunk(0, { id: "bad-call", name: "count_items", arguments: '{"count":' }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [
        toolChunk(0, { id: "good-call", name: "count_items", arguments: '{"count":4}' }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [contentChunk("recovered"), contentChunk("", "stop")] },
    ], [], requests),
    model: "fake",
    tools: [{
      name: "count_items",
      description: "count",
      example: '{"count":4}',
      parameters: [{ name: "count", description: "count", required: true, type: "integer" }],
      execute: (params) => {
        executions++;
        return { ok: true, display: `count=${params.count}` };
      },
    }],
    verbose: false,
    onEvent: (event) => events.push(event),
  });

  const result = await agent.run("recover malformed tool call");
  const repairMessages = requests[1]?.messages as Array<Record<string, unknown>> | undefined;
  check("malformed tool call is reported without executing", executions === 1 && events.some((event) => event.type === "parse_error"));
  check(
    "malformed tool call is removed before the repair request",
    !!repairMessages &&
      !repairMessages.some((message) => Array.isArray(message.tool_calls) && message.tool_calls.some((call) => (call as { id?: string }).id === "bad-call")) &&
      repairMessages.some((message) => message.role === "user" &&
        String(message.content).includes("SYSTEM TOOL-CALL REPAIR") &&
        String(message.content).includes('Valid example arguments: {"count":4}')),
  );
  check("model can repair malformed arguments and finish", result.completed && result.finalText === "recovered");
}

async function normalizedToolHistoryTest(): Promise<void> {
  const requests: ProviderRequest[] = [];
  let executions = 0;
  const adapter: ProviderAdapter = {id: "openai", displayName: "Fixture", listModels: async () => [],
    async *stream(request) {
      requests.push(structuredClone(request));
      if (requests.length === 1) {
        yield {type: "tool_call_delta", index: 0, id: "coerced", name: "count_items", arguments: '{"count":"4","items":"[1,2]"}'};
        yield {type: "continuation", items: [{type: "function_call", call_id: "coerced", name: "count_items", arguments: '{"count":"4","items":"[1,2]"}'}]};
        yield {type: "finish", reason: "tool_calls"};
      } else {
        yield {type: "text_delta", text: "Finished"};
        yield {type: "finish", reason: "stop"};
      }
    }};
  const result = await new Agent({adapter, model: "fixture", verbose: false, tools: [{name: "count_items", description: "Count",
    parameters: [{name: "count", type: "integer", required: true, description: "Count"},
      {name: "items", type: "array", required: true, description: "Items"}],
    execute: (params) => {executions++; check("tool executes validated values", params.count === 4 && Array.isArray(params.items)); return "Applied";},
  }]}).run("Count items");
  const replay = requests[1]?.messages.find((message) => message.tool_calls?.[0]?.id === "coerced");
  check("coerced arguments are replayed in schema-valid form", result.completed && executions === 1 &&
    replay?.tool_calls?.[0]?.function.arguments === '{"count":4,"items":[1,2]}');
  check("native replay cannot reintroduce unnormalized arguments", !!replay && replay.provider_items === undefined);
}

async function providerFailureRecoveryTest(): Promise<void> {
  let executions = 0;
  const requests: Array<Record<string, unknown>> = [];
  const agent = new Agent({model: "fake", verbose: false, maxRetries: 1,
    adapter: fakeAdapter([
      {chunks: [toolChunk(0, {id: "applied-once", name: "write_fixture", arguments: "{}"}), contentChunk("", "tool_calls")]},
      {chunks: [toolChunk(0, {id: "discarded", name: "write_fixture", arguments: "{}"})],
        error: new ProviderError({provider: "openai", code: "server_error", message: "Temporarily unavailable", retryable: true})},
      {chunks: [contentChunk("Recovered", "stop")]},
    ], [], requests), tools: [{name: "write_fixture", description: "Write", parameters: [], execute: () => {executions++; return "Applied";}}],
  });
  const result = await agent.run("Apply and verify");
  const retryHistory = requests[2]?.messages as Message[];
  check("temporary provider recovery neither repeats confirmed writes nor executes partial calls", result.completed && executions === 1 &&
    retryHistory.some((message) => message.tool_call_id === "applied-once") &&
    !retryHistory.some((message) => message.tool_calls?.some((call) => call.id === "discarded")));

  for (const fixture of [{status: 401, code: "invalid_api_key", action: "Settings"}, {status: 429, code: "insufficient_quota", action: "billing"}]) {
    const seen: Array<Record<string, unknown>> = [];
    const failed = await new Agent({model: "fake", tools: [], verbose: false,
      adapter: fakeAdapter([{chunks: [], error: new ProviderError({provider: "openai", ...fixture,
        message: "Fixture provider detail", retryable: false, requestId: "fixture-request"})}], [], seen),
    }).run("Task");
    check(`${fixture.code} is actionable without retrying`, !failed.completed && seen.length === 1 &&
      failed.finalText.includes(fixture.action) && failed.finalText.includes("Fixture provider detail") && failed.finalText.includes("fixture-request"));
  }

  // A plan's usage limit gets its own code, so the failure card knows not to retry it every half minute.
  const limitEvents: AgentEvent[] = [];
  const limitRequests: Array<Record<string, unknown>> = [];
  const limited = await new Agent({model: "fake", tools: [], verbose: false, onEvent: (event) => limitEvents.push(event),
    adapter: fakeAdapter([{chunks: [], error: new ProviderError({provider: "chatgpt", status: 429, code: "usage_limit_reached",
      message: "The usage limit has been reached", retryable: false})}], [], limitRequests),
  }).run("Task");
  const limitFailure = limitEvents.find((event) => event.type === "run_failure");
  check("a plan usage limit ends the run once, with its own code and plain advice", !limited.completed && limitRequests.length === 1 &&
    limitFailure?.type === "run_failure" && limitFailure.code === "usage_limit" &&
    limited.finalText.includes("plan's usage limit") && limited.finalText.includes("another model or provider") && !limited.finalText.includes("Try again"));
  const briefEvents: AgentEvent[] = [];
  await new Agent({model: "fake", tools: [], verbose: false, onEvent: (event) => briefEvents.push(event),
    adapter: fakeAdapter([{chunks: [], error: new ProviderError({provider: "openai", status: 429, message: "Too many requests", retryable: false})}], [], []),
  }).run("Task");
  const briefFailure = briefEvents.find((event) => event.type === "run_failure");
  check("an ordinary rate limit keeps the rate_limit code", briefFailure?.type === "run_failure" && briefFailure.code === "rate_limit");
}

async function repeatedToolFailureLimitTest(): Promise<void> {
  const events: AgentEvent[] = [];
  const requests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const validatedTool: Tool = {
    name: "build_tree",
    description: "Build a tree",
    parameters: [{
      name: "tree", description: "Tree root", required: true, type: "object",
      schema: { type: "object", properties: { class: { type: "string" } }, required: ["class"] },
    }],
    validate: (params) =>
      typeof (params.tree as { class?: unknown }).class === "string"
        ? null : "tree.class must be a non-empty Roblox class name.",
    execute: () => { executions++; return { ok: true, display: "built" }; },
  };
  const invalid = '{"tree":{"props":{"Name":"UI"}}}';
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [toolChunk(0, { id: "bad-1", name: "build_tree", arguments: invalid }), contentChunk("", "tool_calls")] },
      { chunks: [toolChunk(0, { id: "bad-2", name: "build_tree", arguments: invalid }), contentChunk("", "tool_calls")] },
      { chunks: [toolChunk(0, { id: "bad-3", name: "build_tree", arguments: invalid }), contentChunk("", "tool_calls")] },
      { chunks: [toolChunk(0, { id: "bad-4", name: "build_tree", arguments: invalid }), contentChunk("", "tool_calls")] },
      { chunks: [toolChunk(0, { id: "bad-5", name: "build_tree", arguments: invalid }), contentChunk("", "tool_calls")] },
    ], [], requests),
    model: "fake", tools: [validatedTool], verbose: false,
    onEvent: (event) => events.push(event),
  });
  const result = await agent.run("build UI");
  const providerTool = (requests[0]?.tools as Array<{ parameters?: { properties?: Record<string, { required?: string[] }> } }> | undefined)?.[0];
  check("nested tool schema reaches the provider", providerTool?.parameters?.properties?.tree?.required?.includes("class") === true);
  check("invalid nested calls never execute and repeated unchanged errors are bounded", executions === 0 && requests.length === 5 &&
    !result.completed && events.some((event) => event.type === "run_failure"));
  check("a third identical validation error earns a corrective note first",
    (requests[3]?.messages as Message[]).some((message) => message.role === "user" && message.content.includes("failed three times")));

  let failedExecutions = 0;
  const failing = new Agent({
    adapter: fakeAdapter([0, 1, 2, 3, 4].map((index) => ({
      chunks: [toolChunk(0, { id: `fail-${index}`, name: "bad_path", arguments: "{}" }), contentChunk("", "tool_calls")],
    }))),
    model: "fake",
    tools: [{ name: "bad_path", description: "Fail", parameters: [], execute: () => {
      failedExecutions++; return { ok: false, error: "Instance not found" };
    } }],
    verbose: false,
  });
  const failedResult = await failing.run("edit missing script");
  check("five identical Studio failures terminate the run", failedExecutions === 5 &&
    !failedResult.completed && failedResult.terminationReason === "provider_incomplete");

  const uncertainRequests: Array<Record<string, unknown>> = [];
  const uncertain = new Agent({
    adapter: fakeAdapter([{ chunks: [
      toolChunk(0, { id: "uncertain-write", name: "write_script", arguments: "{}" }),
      contentChunk("", "tool_calls"),
    ] }, { chunks: [contentChunk("Re-read it; the write is in place.", "stop")] }], [], uncertainRequests),
    model: "fake",
    tools: [{ name: "write_script", description: "Write", parameters: [], execute: () => ({
      ok: false, indeterminate: true, error: "Readback did not confirm the write",
    }) }],
    verbose: false,
  });
  const uncertainResult = await uncertain.run("write script");
  check("an unconfirmed mutation is reconciled by the model instead of ending the run",
    uncertainResult.completed && uncertainResult.iterations === 2 &&
    (uncertainRequests[1]?.messages as Message[]).some((message) => message.role === "user" && message.content.includes("did not confirm")));
}

async function reasoningSignatureRecoveryTest(): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  const signedReasoning = {
    type: "reasoning.text",
    text: "I will call the tool.",
    signature: "opaque-signature",
    id: "reasoning-1",
    format: "anthropic-claude-v1",
    index: 0,
  };
  const signatureError = new Error("400 Corrupted thought signature.");
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [
        { choices: [{ delta: { reasoning_details: [signedReasoning] }, finish_reason: null }] },
        toolChunk(0, { id: "call-1", name: "noop", arguments: "{}" }),
        contentChunk("", "tool_calls"),
      ] },
      { chunks: [], error: signatureError },
      { chunks: [contentChunk("continued after repair"), contentChunk("", "stop")] },
    ], [], requests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => ({ ok: true, display: "ok" }) }],
    verbose: false,
  });

  const result = await agent.run("recover signed reasoning");
  const rejectedHistory = requests[1]?.messages as Array<Record<string, unknown>> | undefined;
  const repairedHistory = requests[2]?.messages as Array<Record<string, unknown>> | undefined;
  check(
    "reasoning metadata is present before a signature-rejection recovery",
    !!rejectedHistory && rejectedHistory.some((message) => Array.isArray(message.reasoning_details)),
  );
  check(
    "signature recovery retries once without opaque reasoning metadata",
    !!repairedHistory && !repairedHistory.some((message) => Array.isArray(message.reasoning_details)) && result.completed,
  );
}

async function finishAndCancellationTest(): Promise<void> {
  const lengthRequests: Array<Record<string, unknown>> = [];
  const lengthAgent = new Agent({
    adapter: fakeAdapter([
      { chunks: [contentChunk("partial"), contentChunk("", "length")] },
      { chunks: [contentChunk("the rest"), contentChunk("", "stop")] },
    ], [], lengthRequests),
    model: "fake",
    tools: [],
    verbose: false,
  });
  const lengthResult = await lengthAgent.run("length");
  check("a length finish asks the model to continue in smaller pieces", lengthResult.completed && lengthResult.finalText === "the rest");
  check(
    "the continuation keeps the partial text and explains the cut-off",
    (lengthRequests[1]?.messages as Message[]).some((message) => message.role === "assistant" && message.content === "partial") &&
    (lengthRequests[1]?.messages as Message[]).at(-1)?.content.includes("cut off") === true,
  );

  const events: AgentEvent[] = [];
  const controller = new AbortController();
  let cleanupRan = false;
  const cancelAgent = new Agent({
    adapter: fakeAdapter([{ waitForAbort: true }]),
    model: "fake",
    tools: [],
    verbose: false,
    onEvent: (event) => events.push(event),
    onStopCleanup: async () => { cleanupRan = true; },
  });
  const running = cancelAgent.run("cancel", { signal: controller.signal });
  setTimeout(() => controller.abort("cancel test"), 20);
  const cancelled = await running;
  check("abort ends the run as stopped", !cancelled.completed && cancelled.terminationReason === "stopped");
  check("cancelled attempt is retracted", events.some((event) => event.type === "model_attempt_discarded" && event.reason === "cancelled"));
  check("stop safety cleanup runs before run_end", cleanupRan && events.findIndex((event) => event.type === "stop_cleanup_end") < events.findIndex((event) => event.type === "run_end"));
}

async function reasoningContinuationTest(): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  let executions = 0;
  const agent = new Agent({
    adapter: fakeAdapter([
      { chunks: [reasoningChunk("x".repeat(17_000)), contentChunk("", "length")] },
      { chunks: [reasoningChunk("I can proceed"), toolChunk(0, { id: "call-rescue", name: "noop", arguments: "{}" }, "tool_calls")] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ], [], requests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => { executions++; return { ok: true, display: "ok" }; } }],
    reasoningEffort: "max",
    configureReasoningEffort: true,
    onEvent: (event) => events.push(event),
    verbose: false,
  });
  const result = await agent.run("do the work");
  check(
    "long reasoning pauses and continues in a new model turn",
    result.completed && executions === 1 &&
    events.some((event) => event.type === "model_stream_end" && event.finishReason === "reasoning_pause") &&
    events.filter((event) => event.type === "reasoning_delta").length === 2 &&
    !events.some((event) => event.type === "model_attempt_discarded") &&
    requests.length === 3,
  );
  check(
    "continuation keeps the selected reasoning effort and allows more thought",
    requests.every((request) => request.reasoningEffort === "max") &&
    (requests[1]?.messages as Array<{ content?: string }>).at(-1)?.content?.includes("You may think further") === true,
  );
  check(
    "the next request and saved history retain the exact previous reasoning",
    (requests[1]?.messages as Array<{ role: string; reasoning?: string }>).some((message) =>
      message.role === "assistant" && message.reasoning?.includes("x".repeat(17_000))) &&
    result.messages.some((message) => message.role === "assistant" && message.reasoning?.includes("x".repeat(17_000))),
  );
  const condensed = condenseHistory([
    { role: "system", content: "system" },
    { role: "user", content: "earlier task" },
    { role: "assistant", content: "earlier answer" },
    { role: "user", content: "do the work" },
    ...result.messages.slice(2),
  ], { maxDetailedTurns: 1, maxToolResultLength: 8_000 });
  check(
    "history condensation keeps continuation notes within the original user turn",
    condensed.some((message) => message.role === "assistant" && message.reasoning?.includes("x".repeat(17_000))) &&
    condensed.some((message) => message.role === "user" && message.content.startsWith("SYSTEM REASONING CONTINUATION")),
  );

  const limitRequests: Array<Record<string, unknown>> = [];
  const limitAgent = new Agent({
    adapter: fakeAdapter([
      { chunks: [reasoningChunk("unfinished thought"), contentChunk("", "length")] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ], [], limitRequests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => ({ ok: true, display: "ok" }) }],
    reasoningEffort: "max",
    verbose: false,
  });
  const limitResult = await limitAgent.run("do the work");
  check(
    "readable reasoning that reaches a provider limit also continues",
    limitResult.completed && limitRequests.length === 2 &&
    (limitRequests[1]?.messages as Array<{ reasoning?: string }>).some((message) => message.reasoning?.includes("unfinished thought")),
  );

  const stuckRequests: Array<Record<string, unknown>> = [];
  const stuck = new Agent({
    adapter: fakeAdapter([
      { chunks: [reasoningChunk("x".repeat(17_000)), contentChunk("", "length")] },
      { chunks: [reasoningChunk("x".repeat(17_000)), contentChunk("", "length")] },
      { chunks: [reasoningChunk("x".repeat(17_000)), contentChunk("", "length")] },
    ], [], stuckRequests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => ({ ok: true, display: "ok" }) }],
    reasoningEffort: "max",
    configureReasoningEffort: true,
    maxIterations: 3,
    verbose: false,
  });
  const stuckResult = await stuck.run("do the work");
  check(
    "repeated pauses retain every reasoning step up to the normal iteration limit",
    !stuckResult.completed && stuckResult.terminationReason === "iteration_limit" &&
    stuckRequests.length === 3 &&
    stuckRequests.every((request) => request.reasoningEffort === "max") &&
    stuckResult.messages.filter((message) => message.role === "assistant" && message.reasoning?.includes("x".repeat(17_000))).length === 3,
  );

  const hiddenRequests: Array<Record<string, unknown>> = [];
  const hidden = new Agent({
    adapter: fakeAdapter([
      { chunks: [contentChunk("", "length")] },
      { chunks: [contentChunk("", "length")] },
      { chunks: [contentChunk("", "length")] },
    ], [], hiddenRequests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => ({ ok: true, display: "ok" }) }],
    reasoningEffort: "max",
    configureReasoningEffort: true,
    verbose: false,
  });
  const hiddenResult = await hidden.run("do the work");
  check(
    "a repeated provider output limit ends incomplete after two continuations",
    !hiddenResult.completed && hiddenResult.terminationReason === "length" && hiddenRequests.length === 3,
  );

  const offRequests: Array<Record<string, unknown>> = [];
  const off = new Agent({
    adapter: fakeAdapter([
      { chunks: [reasoningChunk("x".repeat(17_000)), contentChunk("", "length")] },
      { chunks: [contentChunk("done"), contentChunk("", "stop")] },
    ], [], offRequests),
    model: "fake",
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => ({ ok: true, display: "ok" }) }],
    reasoningEffort: "none",
    configureReasoningEffort: true,
    verbose: false,
  });
  const offResult = await off.run("do the work");
  check(
    "continuation never changes a user's chosen reasoning effort",
    offResult.completed && offRequests.every((request) => request.reasoningEffort === "none"),
  );
}

async function activeLongReasoningTest(): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  let executions = 0;
  const agent = new Agent({ adapter: fakeAdapter([
    { chunks: [reasoningChunk("x".repeat(17_000)),
      toolChunk(0, { id: "long-call", name: "noop", arguments: "{}" }, "tool_calls")] },
    { chunks: [contentChunk("done", "stop")] },
  ], [], requests), model: "fake", tools: [{ name: "noop", description: "noop", parameters: [],
    execute: () => { executions++; return "ok"; } }], verbose: false });
  const result = await agent.run("complete a task that needs substantial reasoning");
  check("active long reasoning reaches its tool call without restarting the model",
    result.completed && executions === 1 && requests.length === 2 &&
    (requests[1]?.messages as Message[]).some((message) => message.role === "tool" && message.tool_call_id === "long-call"));
}

async function recoverableToolErrorsTest(): Promise<void> {
  for (const mixed of [false, true]) {
    const requests: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];
    const executedPaths: string[] = [];
    const attempts: Attempt[] = Array.from({ length: 4 }, (_, index) => ({ chunks: [
      toolChunk(0, { id: `failed-${index}`, name: "inspect", arguments: JSON.stringify({ path: `missing-${index}` }) }),
      toolChunk(1, { id: `skip-${index}`, name: "inspect", arguments: '{"path":"must-be-skipped"}' }),
      ...(mixed ? [toolChunk(2, { id: `invalid-${index}`, name: "inspect", arguments: JSON.stringify({ [`typo${index}`]: "x" }) })] : []),
      contentChunk("", "tool_calls"),
    ] }));
    attempts.push({ chunks: [toolChunk(0, { id: "corrected", name: "inspect", arguments: '{"path":"actual"}' }, "tool_calls")] },
      { chunks: [contentChunk("done", "stop")] });
    const agent = new Agent({ adapter: fakeAdapter(attempts, [], requests), model: "fake", verbose: false,
      onEvent: (event) => events.push(event),
      tools: [{ name: "inspect", description: "Inspect a path", parameters: [
        { name: "path", description: "Path", type: "string", required: true },
      ], execute: (params) => {
        executedPaths.push(String(params.path));
        return params.path === "actual" ? { ok: true, display: "Found it" } : { ok: false, error: "Instance not found" };
      } }] });
    const result = await agent.run("find the right target and finish");
    check(`${mixed ? "mixed" : "normal"} tool errors permit revised approaches beyond three failures`,
      result.completed && executedPaths.join() === "missing-0,missing-1,missing-2,missing-3,actual");
    check(`${mixed ? "mixed" : "normal"} failed batches return skipped outcomes before replanning`,
      requests.slice(1, 5).every((value) => (value.messages as Message[]).some((message) =>
        message.role === "tool" && message.tool_call_id?.startsWith("skip-") && message.content.startsWith("Not executed:"))));
    check(`${mixed ? "mixed" : "normal"} skipped calls settle in the UI without an execution event`,
      events.filter((event) => event.type === "tool_end" && !event.result.ok && event.result.code === "tool_skipped").length === 4 &&
      !events.some((event) => event.type === "tool_start" && event.toolCallId.startsWith("skip-")));
  }
}

async function progressAwareTimeoutTest(): Promise<void> {
  let stalledAttempts = 0;
  const recoveringAdapter: ProviderAdapter = {
    id: "openrouter",
    displayName: "Fake provider",
    listModels: async () => [],
    stream: async function* (_request, signal) {
      stalledAttempts++;
      if (stalledAttempts === 1) {
        await new Promise<void>((_resolve, reject) => {
          const rejectAbort = () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          };
          if (signal.aborted) rejectAbort();
          else signal.addEventListener("abort", rejectAbort, { once: true });
        });
        return;
      }
      yield { type: "text_delta", text: "recovered" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const recoveringAgent = new Agent({
    adapter: recoveringAdapter,
    model: "fake",
    tools: [],
    verbose: false,
    requestTimeoutMs: 10,
    maxRetries: 1,
  });
  const recovered = await recoveringAgent.run("recover a stalled stream");
  check(
    "one stalled model stream is retried safely",
    recovered.completed && recovered.finalText === "recovered" && stalledAttempts === 2,
  );

  const activeAdapter: ProviderAdapter = {
    id: "openrouter",
    displayName: "Fake provider",
    listModels: async () => [],
    stream: async function* () {
      for (let index = 0; index < 4; index++) {
        await new Promise((resolve) => setTimeout(resolve, 8));
        yield { type: "reasoning_delta", text: `thought ${index} ` };
      }
      yield { type: "text_delta", text: "finished" };
      yield { type: "finish", reason: "stop" };
    },
  };
  const activeAgent = new Agent({
    adapter: activeAdapter,
    model: "fake",
    tools: [],
    verbose: false,
    requestTimeoutMs: 15,
    maxRetries: 0,
  });
  const active = await activeAgent.run("allow active long thinking");
  check(
    "active reasoning may outlive the per-gap inactivity deadline",
    active.completed && active.finalText === "finished",
  );
}

async function reasoningAndTruncationTest(): Promise<void> {
  const events: AgentEvent[] = [];
  const opaque = {
    type: "provider_encrypted",
    signature: "signed-value",
    provider_extra: { nested: true },
  };
  const agent = new Agent({
    adapter: fakeAdapter([{ chunks: [
      { choices: [{ delta: { reasoning: "Checked the constraints. ", reasoning_details: [opaque], content: "ok" }, finish_reason: null }] },
      contentChunk("", "stop"),
    ] }]),
    model: "fake",
    tools: [],
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  const result = await agent.run("reasoning");
  const assistant = [...result.messages].reverse().find((message) => message.role === "assistant");
  check("opaque reasoning fields are preserved", JSON.stringify(assistant?.reasoning_details?.[0]) === JSON.stringify(opaque));
  check("plain reasoning is preserved for provider continuity", assistant?.reasoning === "Checked the constraints. ");
  check("provider reasoning is emitted on its separate UI channel", events.some((event) => event.type === "reasoning_delta" && event.text === "Checked the constraints. "));

  const whitespaceEvents: AgentEvent[] = [];
  const whitespaceAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [
      { choices: [{ delta: { reasoning: "   \n" }, finish_reason: null }] },
      contentChunk("done"),
      contentChunk("", "stop"),
    ] }]),
    model: "fake",
    tools: [],
    verbose: false,
    onEvent: (event) => whitespaceEvents.push(event),
  });
  await whitespaceAgent.run("whitespace reasoning");
  check("whitespace-only reasoning is not emitted", !whitespaceEvents.some((event) => event.type === "reasoning_delta"));

  const spacedReasoningEvents: AgentEvent[] = [];
  const spacedReasoningAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [
      { choices: [{ delta: { reasoning: "Checking" }, finish_reason: null }] },
      { choices: [{ delta: { reasoning: " " }, finish_reason: null }] },
      { choices: [{ delta: { reasoning: "the design." }, finish_reason: null }] },
      { choices: [{ delta: { reasoning: "\n\n" }, finish_reason: null }] },
      { choices: [{ delta: { reasoning: "Planning the build." }, finish_reason: null }] },
      contentChunk("Done."),
      contentChunk("", "stop"),
    ] }]),
    model: "fake",
    tools: [],
    verbose: false,
    onEvent: (event) => spacedReasoningEvents.push(event),
  });
  await spacedReasoningAgent.run("reasoning boundaries");
  check(
    "reasoning stream preserves standalone spaces and paragraph breaks",
    spacedReasoningEvents
      .filter((event) => event.type === "reasoning_delta")
      .map((event) => event.text)
      .join("") === "Checking the design.\n\nPlanning the build.",
  );

  const leakedTrace = "I will inspect every script and repeatedly reconsider each possible issue before I provide the user-facing result. ".repeat(3);
  const echoEvents: AgentEvent[] = [];
  const echoAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [
      { choices: [{ delta: { reasoning: leakedTrace }, finish_reason: null }] },
      contentChunk(leakedTrace.slice(0, 45)),
      contentChunk(leakedTrace.slice(45)),
      contentChunk("\n\nThe inspection is complete and no issues were found."),
      contentChunk("", "stop"),
    ] }]),
    model: "fake",
    tools: [],
    verbose: false,
    onEvent: (event) => echoEvents.push(event),
  });
  const echoResult = await echoAgent.run("reasoning echo");
  const publicText = echoEvents
    .filter((event): event is Extract<AgentEvent, { type: "assistant_delta" }> => event.type === "assistant_delta")
    .map((event) => event.text)
    .join("");
  check("provider reasoning echoed into content is not emitted publicly", !publicText.includes(leakedTrace));
  check("a public answer following a reasoning echo is preserved", echoResult.finalText === "The inspection is complete and no issues were found.");

  const openAiRequests: Array<Record<string, unknown>> = [];
  const directAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [contentChunk("ok"), contentChunk("", "stop")] }], [], openAiRequests),
    model: "gpt-5.6-sol",
    tools: [],
    provider: "openai",
    reasoningEffort: "xhigh",
    verbose: false,
  });
  await directAgent.run("reasoning effort");
  check("direct OpenAI requests keep xhigh effort", openAiRequests[0]?.reasoningEffort === "xhigh");

  const routerRequests: Array<Record<string, unknown>> = [];
  const routerAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [contentChunk("ok"), contentChunk("", "stop")] }], [], routerRequests),
    model: "openai/gpt-5.6-sol",
    tools: [],
    provider: "openrouter",
    reasoningEffort: "max",
    verbose: false,
  });
  await routerAgent.run("max reasoning effort");
  check("OpenRouter requests preserve max effort for the adapter", routerRequests[0]?.reasoningEffort === "max");

  const defaultRequests: Array<Record<string, unknown>> = [];
  const defaultAgent = new Agent({
    adapter: fakeAdapter([{ chunks: [contentChunk("ok"), contentChunk("", "stop")] }], [], defaultRequests),
    model: "provider-controlled-reasoning",
    tools: [],
    provider: "openrouter",
    reasoningEffort: "medium",
    configureReasoningEffort: false,
    verbose: false,
  });
  await defaultAgent.run("provider default reasoning");
  check("provider-controlled reasoning omits an unsupported effort override", defaultRequests[0]?.configureReasoningEffort === false);
  check("no-truncate marker is stripped and honored", truncateToolResult("__noTruncate__abcdef", { maxToolResultLength: 3 }) === "abcdef");
}

async function privacyAndSettledCancellationTest(): Promise<void> {
  const fakeSecret = "WRIGHT_FAKE_SECRET_12345";
  const events: AgentEvent[] = [];
  const controller = new AbortController();
  const tool: Tool = {
    name: "write_secret_test",
    description: "test-only secret write",
    parameters: [{ name: "source", description: "source", required: true, type: "string" }],
    execute: async () => {
      // Simulate a plugin that receives cancellation, rolls back, and still
      // returns its structured final outcome before the agent terminates.
      controller.abort("stop after plugin settlement");
      await new Promise((resolve) => setTimeout(resolve, 5));
      return {
        ok: false,
        code: "cancel_unconfirmed",
        indeterminate: true,
        error: "Studio could not prove the final mutation state.",
      };
    },
  };
  const agent = new Agent({
    adapter: fakeAdapter([{ chunks: [
      toolChunk(0, {
        id: "secret-call",
        name: "write_secret_test",
        arguments: JSON.stringify({ source: fakeSecret }),
      }),
      contentChunk("", "tool_calls"),
    ] }]),
    model: "fake",
    tools: [tool],
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  const result = await agent.run("privacy", { signal: controller.signal });
  const publicEvents = JSON.stringify(events);
  const persistedAction = JSON.stringify(result.turnLog);
  check(
    "settled indeterminate cancellation has its own terminal reason",
    !result.completed && result.terminationReason === "indeterminate" &&
    result.finalText.includes("could not prove"),
  );
  check(
    "tool secrets are redacted from public events and turn records",
    !publicEvents.includes(fakeSecret) && !persistedAction.includes(fakeSecret) &&
    publicEvents.includes("[redacted"),
  );
}

async function interruptedToolBatchTest(): Promise<void> {
  const legacy: Message[] = [
    { role: "assistant", content: "", runId: "old-run", tool_calls: [
      { id: "old-call", type: "function", function: { name: "mutate", arguments: "{}" } },
    ] },
    { role: "user", content: "continue", runId: "new-run" },
  ];
  const repaired = repairInterruptedToolHistory(legacy);
  check("old interrupted histories are repaired before the next user message",
    repaired[1]?.role === "tool" && repaired[1]?.tool_call_id === "old-call" &&
    repaired[1]?.runId === "old-run" && repaired[2]?.role === "user" && legacy.length === 2);
  check("old missing outcomes remain unknown instead of claiming success",
    repaired[1]?.content.includes("may have changed") === true);
  for (const mode of ["stop", "indeterminate", "failures", "mixed"] as const) {
    const controller = new AbortController();
    let executed = 0;
    const tool: Tool = {
      name: "mutate", description: "mutation", parameters: [],
      execute: () => {
        executed++;
        if (mode === "stop") controller.abort("stop batch");
        return mode === "stop" ? { ok: true, display: "Applied first change" }
          : { ok: false, error: "Could not confirm change", indeterminate: mode !== "failures" };
      },
    };
    const requests: Array<Record<string, unknown>> = [];
    const calls = Array.from({ length: 4 }, (_, index) => toolChunk(index, {
      id: `batch-${index}`, name: "mutate", arguments: mode === "mixed" && index === 3 ? "{" : "{}",
    }));
    const agent = new Agent({ adapter: fakeAdapter([
      { chunks: [...calls, contentChunk("", "tool_calls")] },
      { chunks: [contentChunk("Resumed", "stop")] },
    ], [], requests), model: "fake", tools: [tool], verbose: false,
      maxIterations: mode === "failures" ? 1 : undefined });
    const result = await agent.run("batch", { signal: controller.signal });
    check(`${mode}: later mutations are not executed`, executed === 1);
    await agent.run([...result.messages, { role: "user", content: "continue" }]);
    const history = requests[1]?.messages as Message[];
    const balanced = history.every((message, index) => {
      if (!message.tool_calls?.length) return true;
      const results: Message[] = [];
      for (let next = index + 1; history[next]?.role === "tool"; next++) results.push(history[next]!);
      return message.tool_calls.every((call) => results.some((item) => item.tool_call_id === call.id));
    });
    check(`${mode}: continuation has a result for every tool call`, balanced);
  }
}

async function incompleteToolBatchTest(): Promise<void> {
  for (const finish of ["length", "content_filter", null]) {
    let executed = 0;
    const agent = new Agent({ adapter: fakeAdapter([{ chunks: [
      toolChunk(0, { id: "valid", name: "mutate", arguments: "{}" }),
      toolChunk(1, { id: "partial", name: "mutate", arguments: "{" }),
      contentChunk("", finish),
    ] }]), model: "fake", tools: [{ name: "mutate", description: "mutation", parameters: [],
      execute: () => { executed++; return "changed"; },
    }], verbose: false, maxIterations: 1 });
    const result = await agent.run("incomplete batch");
    check(`${finish}: incomplete response executes no mutations`, executed === 0);
    // A cut-off reply asks the model to continue; content filtering still ends the run.
    check(`${finish}: incomplete finish is not completed`, !result.completed &&
      result.terminationReason === (finish === "content_filter" ? "content_filter" : "iteration_limit"));
  }
}

function contextSnapshotRegressionTest(): void {
  const snapshot = "Source of NetworkClient:\n" + "local value = 1\n".repeat(100) + "return Network\n";
  const history: Message[] = [{ role: "system", content: "system" }, { role: "user", content: "finish the networking module" }];
  for (let index = 0; index < 5; index++) {
    history.push({ role: "assistant", content: "Checking the module.", reasoning: index === 0 ? "opaque".repeat(2_000) : "think",
      tool_calls: [{ id: `read-${index}`, type: "function", function: { name: "read_script", arguments: JSON.stringify({ path: `NetworkClient${index}`, startLine: 1, endLine: 200 }) } }] },
      { role: "tool", tool_call_id: `read-${index}`, content: snapshot, tool_outcome: { ok: true } });
  }
  const budget = JSON.stringify(history).length - 5_000;
  const compact = fitContextBudget(history, budget);
  const records = compact.filter((message) => message.internalContext === "summary");
  check("budget compaction stops after the first sufficient round", records.length === 1 && JSON.stringify(compact).length <= budget);
  check("compacted reads retain complete script contents instead of a 300-character prefix", records[0]?.content.includes(snapshot) === true);
  check("operation records are internal user context rather than assistant replies", records.every((message) => message.role === "user") && !compact.some((message) => message.role === "assistant" && message.content.includes("Tools called this turn")));
  check("recent native tool rounds are kept verbatim", compact.includes(history.at(-2)!) && compact.includes(history.at(-1)!));
  const recent: Message[] = [{role:"system",content:"system"},{role:"user",content:"finish the networking package"}];
  for (let index = 0; index < 2; index++) recent.push(
    {role:"assistant",content:"",reasoning:"signed".repeat(3000),tool_calls:[{id:`recent-${index}`,type:"function",function:{name:"write_script",arguments:JSON.stringify({path:`Network.Module${index}`,source:"return {}"})}}]},
    {role:"tool",tool_call_id:`recent-${index}`,content:`Wrote Network.Module${index}; diagnostics passed.`,tool_outcome:{ok:true}});
  const recentCompact = fitContextBudget(recent, 20_000);
  check("oversized recent reasoning compacts complete rounds to fit the budget", JSON.stringify(recentCompact).length <= 20_000 && recentCompact.some((message) => message.internalContext === "summary" && message.content.includes("Network.Module0") && message.content.includes("APPLIED")));
  check("recent fallback keeps the latest native round intact when it fits", recentCompact.includes(recent.at(-2)!) && recentCompact.includes(recent.at(-1)!));
  const smallest = fitContextBudget(recent, 3_000);
  check("the latest oversized round retains its executed outcome in a summary", JSON.stringify(smallest).length <= 3_000 && !smallest.some((message) => message.role === "tool" || message.tool_calls?.length) && smallest.some((message) => message.content.includes("Wrote Network.Module1; diagnostics passed.")));
  const detailed = condenseHistory(compact, { maxDetailedTurns: 1 });
  check("internal summaries do not split the original user turn", detailed.filter((message) => message.role === "tool").length === 4);
  const oldTurn = condenseHistory([...history, { role: "assistant", content: "Finished the module." }, { role: "user", content: "next request" }], { maxDetailedTurns: 1 });
  check("old-turn action summaries stay separate from visible assistant answers", oldTurn.some((message) => message.internalContext === "summary") && oldTurn.find((message) => message.role === "assistant")?.content === "Finished the module.");
  const legacy = fitContextBudget([{ role: "user", content: "continue" }, { role: "assistant", content: "Earlier operation record (inspect fresh state if needed):\nread_script — APPLIED" }], 10_000);
  check("saved legacy operation records migrate out of assistant prose", legacy[1]?.role === "user" && legacy[1]?.internalContext === "summary");
  const tight = fitContextBudget(history, 7_000);
  check("unavoidable snapshot truncation is explicitly marked", tight.some((message) => message.internalContext === "summary" && message.content.includes("[TRUNCATED:")));
  check("adjacent operation summaries share one internal message", tight.filter((message) => message.internalContext === "summary").length === 1);
  const held: Message[] = [{ role: "user", content: "task" },
    { role: "assistant", content: "", tool_calls: [{ id: "original", type: "function", function: { name: "read_script", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "original", content: snapshot, tool_outcome: { ok: true } }];
  const unchanged = repeatedReadNote(held, "read_script", snapshot) ?? "";
  check("a repeated read whose text is still in the conversation costs one line", unchanged.includes("tool result original.") && unchanged.length < 400);
  check("a repeated read is sent in full once the earlier result is gone", repeatedReadNote(held.slice(0, 2), "read_script", snapshot) === undefined &&
    repeatedReadNote(held, "read_script", snapshot + "\n-- edited") === undefined && repeatedReadNote(held, "write_script", snapshot) === undefined);
  const skillText = `__noTruncate__Skill wright-ui (Wright).\n\n${"Quick reference line.\n".repeat(40)}`;
  const withSkill: Message[] = [
    { role: "assistant", content: "", tool_calls: [{ id: "skill-1", type: "function", function: { name: "load_skill", arguments: '{"name":"wright-ui"}' } }] },
    { role: "tool", tool_call_id: "skill-1", content: skillText, tool_outcome: { ok: true } }];
  const skillAgain = repeatedReadNote(withSkill, "load_skill", skillText) ?? "";
  check("a skill loaded again in the same conversation costs one line naming the first", skillAgain.startsWith("Skill text is unchanged from tool result skill-1.") && skillAgain.length < 400);
  const skillRestored = fitContextBudget([...withSkill,
    { role: "assistant", content: "", tool_calls: [{ id: "skill-2", type: "function", function: { name: "load_skill", arguments: '{"name":"wright-ui"}' } }] },
    { role: "tool", tool_call_id: "skill-2", content: skillAgain, tool_outcome: { ok: true } }], 10_000);
  check("and compaction expands it back to the skill text", skillRestored.at(-1)?.content === skillText);
  const expanded = fitContextBudget([...held,
    { role: "assistant", content: "", tool_calls: [{ id: "repeat", type: "function", function: { name: "read_script", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "repeat", content: unchanged, tool_outcome: { ok: true } }], 10_000);
  check("one-line repeated reads regain their snapshot before compaction", expanded.at(-1)?.content === snapshot);
  const repeated: Message[] = history.map((message) => message.tool_calls
    ? { ...message, tool_calls: message.tool_calls.map((call) => ({ ...call, function: { ...call.function, arguments: '{"path":"NetworkClient","startLine":1,"endLine":200}' } })) }
    : message);
  const deduplicated = fitContextBudget(repeated, budget);
  check("superseded read scopes keep a reference to the latest successful snapshot", deduplicated.some((message) => message.internalContext === "summary" && message.content.includes("superseded by later successful read read-4")) && deduplicated.at(-1)?.content === snapshot);
  const referenceOnly: Message[] = [{ role: "user", content: "task" },
    { role: "assistant", content: "", tool_calls: [{ id: "old", type: "function", function: { name: "read_script", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "old", content: snapshot, tool_outcome: { ok: true } },
    { role: "assistant", content: "", tool_calls: [{ id: "pointer", type: "function", function: { name: "read_script", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "pointer", content: "Fresh Studio read is unchanged from tool result old. Reuse that snapshot; no values were omitted from the earlier result.", tool_outcome: { ok: true } }];
  check("legacy reference-only reads regain their full snapshot before compaction", fitContextBudget(referenceOnly, 10_000).at(-1)?.content === snapshot);
  const oldRecords = condenseHistory([...legacy, { role: "user", content: "next task" }], { maxDetailedTurns: 1 });
  check("legacy operation evidence survives condensation even without a final answer", oldRecords.some((message) => message.internalContext === "summary" && message.content.includes("read_script — APPLIED")));
  const prompt = buildSystemPrompt([]);
  check("system instructions preserve the user's language and prohibit internal-record echoes", prompt.includes("language of the") && prompt.includes("Never copy operation-record headers"));
}

function readProgressRegressionTest(): void {
  const tracker = new ReadProgressTracker();
  const result = { ok: true as const, display: "source" };
  const params = { path: "NetworkClient", startLine: 1, endLine: 200 };
  tracker.observe("read_script", params, result);
  tracker.observe("get_studio_mode", {}, { ok: true, display: "edit" });
  tracker.observe("read_script", { endLine: 200, path: "NetworkClient", startLine: 1 }, result);
  check("metadata reads and reordered argument keys do not bypass repeat detection", tracker.observe("read_script", params, result) === "warn");
  for (let count = 0; count < 4; count++) tracker.observe("read_script", params, result);
  check("repeated siblings get a recovery opportunity before stopping", tracker.takeRecoveryPrompt()?.includes("three times") === true);
  check("continued unchanged reads after recovery are bounded", tracker.observe("read_script", params, result) === "stop");
  check("a fresh external source change allows a new review", tracker.observe("read_script", params, { ok: true, display: "changed source" }) === undefined);
  tracker.observe("read_script", params, result);
  tracker.observe("read_script", params, result);
  tracker.observe("patch_script", {}, { ok: true, display: "applied" });
  check("mutations reset stale read-loop evidence and pending recovery", tracker.takeRecoveryPrompt() === undefined && tracker.observe("read_script", params, result) === undefined);
  const eofTracker = new ReadProgressTracker();
  const eofResult = { ok: true as const, display: "__noTruncate__Source of NetworkClient (lines 1-162 of 162):\nreturn Network" };
  eofTracker.observe("read_script", params, eofResult);
  eofTracker.observe("read_script", { ...params, endLine: 162 }, eofResult);
  check("equivalent requests beyond EOF cannot disguise repeated complete reads", eofTracker.observe("read_script", { ...params, endLine: 300 }, eofResult) === "warn");
}

async function iterationLimitCheckpointTest(): Promise<void> {
  const events: AgentEvent[] = [], requests: Array<Record<string, unknown>> = [];
  let cleaned = 0;
  const path = "ServerScriptService.Main";
  const attempts: Attempt[] = Array.from({ length: 5 }, (_, index) => ({ chunks: [
    ...(index === 0 ? [contentChunk("I will also fix ServerScriptService.PlannedOnly.")] : []),
    toolChunk(0, { id: `limit-${index}`, name: index === 0 ? "write_script" : "read_script", arguments: JSON.stringify({ path }) }),
    contentChunk("", "tool_calls"),
  ] }));
  attempts.push({ chunks: [contentChunk("Finished using the saved changes.", "stop")] });
  const agent = new Agent({ model: "fake", maxIterations: 5, verbose: false, memory: { maxDetailedTurns: 1 },
    adapter: fakeAdapter(attempts, [], requests), onEvent: (event) => events.push(event),
    onStopCleanup: async () => { cleaned++; },
    tools: ["write_script", "read_script"].map((name) => ({ name, description: name,
      parameters: [{ name: "path", description: "script path", required: true, type: "string" }],
      execute: () => ({ ok: true, display: name === "write_script" ? "written" : "current source" }),
    })) });
  const result = await agent.run("Create a secure networking module.");
  const checkpoint = result.messages.at(-1)!;
  check("iteration limits are reported visibly as unfinished runs", !result.completed && result.terminationReason === "iteration_limit" && events.some((event) => event.type === "run_failure" && event.message.includes("5 model rounds")));
  check("the model receives its remaining turn budget before the limit", (requests[1]?.messages as Message[]).some((message) => message.internalContext === "summary" && message.content.includes("Only 3 further model turns")));
  check("bounded stops clean up owned resources before run_end", cleaned === 1 && events.findIndex((event) => event.type === "stop_cleanup_end") < events.findIndex((event) => event.type === "run_end"));
  check("the saved checkpoint distinguishes executed script changes from promises", checkpoint.internalContext === "summary" && checkpoint.content.includes('write_script: 1') && checkpoint.content.includes(path) && !checkpoint.content.includes("PlannedOnly"));
  const resumed = await agent.run([...result.messages, { role: "user", content: "Continue" }]);
  const resumedHistory = requests[5]?.messages as Message[];
  check("Continue retains the original request and execution checkpoint in the same task", resumed.completed && resumedHistory.some((message) => message.content === "Create a secure networking module.") && resumedHistory.some((message) => message.content === checkpoint.content) && resumedHistory.filter((message) => message.role === "tool").length === 5);
  const wrappedContinuation = condenseHistory([...result.messages, { role: "user", content: '<project_state project_id="place:1">\nRecent instance creations: Main\n</project_state>\n\nContinue' }], { maxDetailedTurns: 1 });
  check("Studio state injected before Continue does not disguise a continuation as a new task", wrappedContinuation.filter((message) => message.role === "tool").length === 5);

  const controller = new AbortController();
  let cancellationCleanup = 0;
  const cancelled = new Agent({ model: "fake", maxIterations: 1, verbose: false,
    adapter: fakeAdapter([{ chunks: [toolChunk(0, { id: "last", name: "noop", arguments: "{}" }), contentChunk("", "tool_calls")] }]),
    tools: [{ name: "noop", description: "noop", parameters: [], execute: () => "observed" }],
    onStopCleanup: async () => { cancellationCleanup++; controller.abort("Stopped during cleanup."); },
  });
  const cancelledResult = await cancelled.run("task", { signal: controller.signal });
  check("cancellation during limit cleanup remains stopped and cleans up only once", cancelledResult.terminationReason === "stopped" && cancellationCleanup === 1);
}

async function unchangedReadLoopTest(): Promise<void> {
  const read = (index: number) => ({ chunks: [toolChunk(0, { id: `read-loop-${index}`, name: "read_script", arguments: '{}' }), contentChunk("", "tool_calls")] });
  const snapshot = "Source of NetworkClient:\n" + "return Network\n".repeat(100);
  const tools: Tool[] = [
    { name: "read_script", description: "read source", parameters: [], execute: () => ({ ok: true, display: snapshot }) },
    { name: "patch_script", description: "patch source", parameters: [], execute: () => ({ ok: true, display: "patched" }) },
  ];
  const requests: Array<Record<string, unknown>> = [], events: AgentEvent[] = [];
  const recovering = new Agent({ model: "fake", tools, verbose: false, memory: { maxDetailedTurns: 1 },
    adapter: fakeAdapter([read(1), read(2), read(3), { chunks: [toolChunk(0, { id: "patch", name: "patch_script", arguments: '{}' }), contentChunk("", "tool_calls")] }, read(4), { chunks: [contentChunk("Finished.", "stop")] }], [], requests),
    onEvent: (event) => events.push(event) });
  const recovered = await recovering.run("Finish the module.");
  const fourthHistory = requests[3]?.messages as Message[];
  check("read-loop recovery reaches the next model request after three unchanged reads", fourthHistory.at(-1)?.internalContext === "read_recovery");
  check("the model can recover with a mutation and verification", recovered.completed && recovered.finalText === "Finished.");
  check("internal recovery prompts are never emitted as assistant text", !events.some((event) => event.type === "assistant_delta" && event.text.includes("SYSTEM READ-LOOP")));
  check("recovery context does not prematurely condense current-turn tools", (requests[4]?.messages as Message[]).filter((message) => message.role === "tool").length === 4);
  let mutations = 0;
  const stoppedEvents: AgentEvent[] = [];
  const stuckRequests: Array<Record<string, unknown>> = [];
  const stuck = new Agent({ model: "fake", tools: [tools[0]!, { ...tools[1]!, execute: () => { mutations++; return { ok: true, display: "patched" }; } }], verbose: false,
    onEvent: (event) => stoppedEvents.push(event),
    adapter: fakeAdapter([...Array.from({ length: 5 }, (_, index) => read(index)), { chunks: [
      toolChunk(0, { id: "last-read", name: "read_script", arguments: '{}' }),
      toolChunk(1, { id: "next-patch", name: "patch_script", arguments: '{}' }), contentChunk("", "tool_calls"),
    ] }, { chunks: [contentChunk("Finished.", "stop")] }], [], stuckRequests) });
  const stopped = await stuck.run("Finish the module.");
  const afterSixth = stuckRequests[6]?.messages as Message[] | undefined;
  check("persistent unchanged reads never end a run on their own", stopped.completed && stopped.iterations === 7);
  check("six unchanged reads give the model a firm note instead", !!afterSixth?.some((message) => message.role === "user" && message.content.includes("six times")));
  check("a mutation after the read loop still runs", mutations === 1 && !stoppedEvents.some((event) => event.type === "run_failure"));
}

/** Heal requests the provider names a fix for; every ending explains itself. */
async function providerHealingTest(): Promise<void> {
  const requests: Array<Record<string, unknown>> = [];
  const temperatureError = new ProviderError({ provider: "openrouter", status: 400, message: "Unsupported parameter: 'temperature' is not supported with this model." });
  const healed = await new Agent({
    adapter: fakeAdapter([{ chunks: [], error: temperatureError }, { chunks: [contentChunk("ok", "stop")] }], [], requests),
    model: "fake", tools: [], verbose: false, temperature: 0.2,
  }).run("hello");
  check("a rejected temperature is dropped and the request retried once", healed.completed &&
    requests[0]?.temperature === 0.2 && requests[1]?.temperature === undefined);

  const defaults: Array<Record<string, unknown>> = [];
  await new Agent({ adapter: fakeAdapter([{ chunks: [contentChunk("ok", "stop")] }], [], defaults), model: "fake", tools: [], verbose: false }).run("hello");
  check("temperature is not sent unless configured", defaults[0]?.temperature === undefined);

  const creditRequests: Array<Record<string, unknown>> = [];
  const notices: AgentEvent[] = [];
  const creditError = new ProviderError({ provider: "openrouter", status: 402, message: "This request requires more credits, or fewer max_tokens. You requested up to 16000 tokens, but can only afford 3712." });
  const credits = await new Agent({
    adapter: fakeAdapter([{ chunks: [], error: creditError }, { chunks: [contentChunk("ok", "stop")] }], [], creditRequests),
    model: "fake", tools: [], verbose: false, maxTokens: 16_000, onEvent: (event) => notices.push(event),
  }).run("hello");
  check("an unaffordable max_tokens is lowered to what the account can afford", credits.completed &&
    creditRequests[1]?.maxOutputTokens === 3340 && notices.some((event) => event.type === "provider_notice" && event.code === "low_credits"));

  const ended: AgentEvent[] = [];
  const empty = await new Agent({
    adapter: fakeAdapter([0, 1, 2].map(() => ({ chunks: [contentChunk("", "stop")] }))),
    model: "fake", tools: [], verbose: false, onEvent: (event) => ended.push(event),
  }).run("hello");
  check("repeated empty replies are retried, then end with a visible reason", !empty.completed &&
    ended.some((event) => event.type === "run_failure" && event.message.trim().length > 0) && ended.at(-1)?.type === "run_end");
  check("every termination reason has a sentence and a next step",
    ["length", "content_filter", "empty_response", "provider_incomplete", "indeterminate", "iteration_limit", "checkpoint_failed"]
      .every((reason) => /Press|Check|Rephrase/.test(terminationMessage(reason))));
}

async function midRunModelSwitchTest(): Promise<void> {
  const signedReasoning = { type: "reasoning.text", text: "Plan the change.", signature: "opaque-signature", id: "reasoning-1", format: "anthropic-claude-v1", index: 0 };
  const firstTurn = (): Attempt => ({ chunks: [
    { choices: [{ delta: { reasoning_details: [signedReasoning] }, finish_reason: null }] },
    toolChunk(0, { id: "call-1", name: "inspect", arguments: "{}" }),
    contentChunk("", "tool_calls"),
  ] });
  const run = async (model: string, reasoningEffort: "low" | "high", next: { model: string; reasoningEffort: "low" | "high"; serviceTier?: "ultrafast" }) => {
    const requests: Array<Record<string, unknown>> = [];
    const events: AgentEvent[] = [];
    const agent: Agent = new Agent({
      adapter: fakeAdapter([firstTurn(), { chunks: [contentChunk("done"), contentChunk("", "stop")] }], [], requests),
      model,
      reasoningEffort,
      tools: [{ name: "inspect", description: "inspect", parameters: [], execute: () => {
        agent.switchModel(next);
        return { ok: true, display: "ok" };
      } }],
      verbose: false,
      onEvent: (event) => events.push(event),
    });
    const result = await agent.run("switch while working");
    return { requests, events, result };
  };

  const moved = await run("anthropic/claude-sonnet", "low", { model: "openai/gpt-5", reasoningEffort: "high" });
  check("a mid-run model switch leaves the call already made on the old model",
    moved.requests[0]?.model === "anthropic/claude-sonnet" && moved.requests[0]?.reasoningEffort === "low");
  check("a mid-run model switch reaches the very next model call",
    moved.requests[1]?.model === "openai/gpt-5" && moved.requests[1]?.reasoningEffort === "high" && moved.result.completed);
  check("a switch to another model family drops reasoning that family cannot read",
    !(moved.requests[1]?.messages as Array<Record<string, unknown>>).some((message) => message.reasoning_details !== undefined));
  const switchEvents = moved.events.filter((event) => event.type === "model_switch");
  const switchAt = moved.events.findIndex((event) => event.type === "model_switch");
  const secondCall = moved.events.map((event) => event.type).lastIndexOf("model_stream_start");
  check("the switch is reported once, before the call that uses it",
    switchEvents.length === 1 && switchEvents[0]?.type === "model_switch" && switchEvents[0].model === "openai/gpt-5" &&
    switchEvents[0].reasoningEffort === "high" && switchAt >= 0 && switchAt < secondCall);

  const effort = await run("anthropic/claude-sonnet", "low", { model: "anthropic/claude-sonnet", reasoningEffort: "high" });
  check("a mid-run effort change reaches the next model call on the same model",
    effort.requests[1]?.model === "anthropic/claude-sonnet" && effort.requests[1]?.reasoningEffort === "high");
  check("an effort change keeps the model's own reasoning",
    (effort.requests[1]?.messages as Array<Record<string, unknown>>).some((message) => Array.isArray(message.reasoning_details)));

  const same = await run("anthropic/claude-sonnet", "low", { model: "anthropic/claude-sonnet", reasoningEffort: "low" });
  check("choosing what the run already uses changes nothing", !same.events.some((event) => event.type === "model_switch"));
  const faster = await run("gpt-6.2-sol", "high", { model: "gpt-6.2-sol", reasoningEffort: "high", serviceTier: "ultrafast" });
  check("speed changes at the next call without disturbing reasoning or reporting a model switch",
    faster.requests[0]?.serviceTier === undefined && faster.requests[1]?.serviceTier === "ultrafast" &&
    faster.requests[1]?.reasoningEffort === "high" && !faster.events.some((event) => event.type === "model_switch"));
}

async function midGenerationYieldTest(): Promise<void> {
  // 1. Requesting a yield while the model is thinking/streaming finishes the
  //    current generation and its tool call cleanly, then exits before the next
  //    inner iteration without calling the model again or emitting a failure.
  let toolRan = 0;
  let agent!: Agent;
  const requests: Array<Record<string, unknown>> = [];
  const events: AgentEvent[] = [];
  const adapter: ProviderAdapter = {
    id: "openrouter",
    displayName: "Fake",
    async *stream(request: ProviderRequest) {
      requests.push(request as unknown as Record<string, unknown>);
      yield { type: "reasoning_delta", text: "Thinking through step 1..." };
      // User hits Ctrl+Enter mid-thought! Must NOT abort this generation.
      agent.requestYield();
      yield { type: "text_delta", text: "Checking Workspace first." };
      yield { type: "tool_call_delta", index: 0, id: "call-yield-1", name: "inspect", arguments: "{}" };
      yield { type: "finish", reason: "tool_calls" };
    },
    listModels: async () => [],
  };
  agent = new Agent({
    adapter,
    model: "fake",
    tools: [{ name: "inspect", description: "inspect", readOnly: true, parameters: [], execute: () => { toolRan++; return { ok: true, display: "Workspace ok" }; } }],
    verbose: false,
    onEvent: (event) => events.push(event),
  });
  const yielded = await agent.run("Do two things");
  check("mid-generation yield finishes the active thinking and tool iteration without starting a second model call",
    yielded.completed && yielded.terminationReason === "completed" && requests.length === 1 && toolRan === 1);
  check("mid-generation yield preserves the completed tool result in history and does not emit an empty final",
    yielded.messages.some((m) => m.role === "tool" && m.tool_call_id === "call-yield-1" && m.content === "Workspace ok") &&
    !events.some((e) => e.type === "final") && !events.some((e) => e.type === "run_failure"));

  // 2. Requesting a yield while a final text reply is streaming finishes that
  //    reply and skips unfinished-todo / verification reminder loops.
  let replyRequests = 0;
  let replyAgent!: Agent;
  const replyEvents: AgentEvent[] = [];
  const replyAdapter: ProviderAdapter = {
    id: "openrouter",
    displayName: "Fake",
    async *stream() {
      replyRequests++;
      yield { type: "reasoning_delta", text: "Finishing thought." };
      replyAgent.requestYield();
      yield { type: "text_delta", text: "Here is what I found." };
      yield { type: "finish", reason: "stop" };
    },
    listModels: async () => [],
  };
  replyAgent = new Agent({ adapter: replyAdapter, model: "fake", tools: [], verbose: false, onEvent: (e) => replyEvents.push(e) });
  const replyResult = await replyAgent.run([
    { role: "system", content: "sys" },
    { role: "user", internalContext: "task_state", content: 'CURRENT TASK STATE:\n{"todos":[{"id":"1","content":"step","status":"in_progress"}]}' },
    { role: "user", content: "hi" },
  ]);
  check("mid-generation yield on a text reply finishes it cleanly and skips follow-up reminder rounds",
    replyResult.completed && replyRequests === 1 && replyResult.finalText === "Here is what I found." &&
    replyEvents.some((e) => e.type === "assistant_delta" && e.text === "Here is what I found.") &&
    !replyEvents.some((e) => e.type === "final"));
}

async function main(): Promise<void> {
  await providerHealingTest();
  contextSnapshotRegressionTest();
  readProgressRegressionTest();
  await iterationLimitCheckpointTest();
  await unchangedReadLoopTest();
  await interruptedToolBatchTest();
  await incompleteToolBatchTest();
  modelReasoningMetadataTest();
  promptProgressGuidanceTest();
  await compatibleRequestTest();
  await retryEventsTest();
  await emptyProviderRecoveryTest();
  await structuredToolEventTest();
  await streamingScriptBeforeSourceTest();
  await visibleTodoEventTest();
  await malformedToolRecoveryTest();
  await normalizedToolHistoryTest();
  await providerFailureRecoveryTest();
  await repeatedToolFailureLimitTest();
  await reasoningSignatureRecoveryTest();
  await midRunModelSwitchTest();
  await midGenerationYieldTest();
  await finishAndCancellationTest();
  await reasoningContinuationTest();
  await activeLongReasoningTest();
  await recoverableToolErrorsTest();
  await progressAwareTimeoutTest();
  await reasoningAndTruncationTest();
  await privacyAndSettledCancellationTest();
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("agent smoke test crashed:", error);
  process.exit(1);
});
