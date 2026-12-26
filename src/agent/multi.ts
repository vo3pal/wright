import { CodeMode, Tool as CodeTool, toolError } from "@opencode/codemode";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import type { Tool, ToolResult } from "./types.js";
import { coerceParams } from "./validation.js";
import { toProviderTool } from "./toolSchema.js";

export interface MultiLimits {
  timeoutMs: number;
  maxToolCalls: number;
  maxOutputBytes: number;
}

const DEFAULT_LIMITS: MultiLimits = {
  timeoutMs: 10 * 60_000,
  maxToolCalls: 5000,
  maxOutputBytes: 16_000,
};

/** Compose the published tools without giving generated code host access. */
export function createMultiTool(tools: readonly Tool[], limits = DEFAULT_LIMITS): Tool {
  const available = tools.filter((tool) =>
    !["multi", "batch_ops", "execute_dop", "plan_dop"].includes(tool.name),
  );
  return {
    name: "multi",
    description:
      "Run one JavaScript program that calls the real Studio tools through tools.<name>(params). " +
      "Use loops for mass creation, await dependent calls, and Promise.all for independent reads. " +
      "Each function accepts the same JSON parameters as its published tool and returns {ok, display, data}. " +
      "Use returned data.path for children. Writes run in invocation order and keep their normal guards, " +
      "verification, diagnostics and individual undo steps. A failed call stops further tool work; " +
      "earlier completed changes remain applied. Return a concise result with important paths. " +
      "The confined JavaScript subset supports loops, arrays, objects, async/await and Promise.all; " +
      "imports, process, filesystem, network, timers and recursive multi are unavailable. " +
      "Await every call. Limits: 5000 calls, 10 minutes, 16000 output bytes. " +
      `Available functions: ${available.map((tool) => `tools.${tool.name}`).join(", ")}.`,
    parameters: [
      { name: "label", type: "string", required: true, description: "Name the action in 2–5 plain words, e.g. Create platforms. Avoid workflow narration or status slogans." },
      { name: "code", type: "string", required: true, description: "JavaScript body calling tools.<name> with their published parameters. Use await and return a concise JSON value." },
    ],
    example: JSON.stringify({
      label: "Build platforms",
      code: 'const folder = await tools.create_instance({className: "Folder", parentPath: "Workspace", properties: {Name: "Platforms"}});\nfor (let i = 0; i < 20; i++) {\n  await tools.create_instance({className: "Part", parentPath: folder.data.path, properties: {Name: `Platform${i + 1}`, Anchored: true, Size: [8, 1, 8], Position: [i * 10, 5, 0]}});\n}\nreturn {path: folder.data.path, platforms: 20};',
    }),
    validate: (params) => {
      if (typeof params.label !== "string" || !params.label.trim() || params.label.length > 160) {
        return "label must be a short non-empty description (at most 160 characters).";
      }
      if (typeof params.code !== "string" || !params.code.trim() || params.code.length > 128_000) {
        return "code must be a non-empty JavaScript body (at most 128000 characters).";
      }
      return null;
    },
    execute: async (params, context) => {
      const parentId = context?.toolCallId ?? randomUUID();
      const completed: Array<{ toolCallId: string; name: string; ok: boolean; path?: string; error?: string }> = [];
      const pending = new Set<Promise<unknown>>();
      let ordinal = 0;
      let stopped: ToolResult | undefined;
      let barrier = Promise.resolve();
      const reads = new Set<Promise<void>>();
      const readSlots = Array.from({ length: 8 }, () => Promise.resolve());
      let readIndex = 0;
      const runtimeTools = Object.fromEntries(available.map((tool) => [tool.name, CodeTool.make({
        description: tool.description,
        input: toProviderTool(tool).parameters as CodeTool.JsonSchema,
        output: { type: "object" },
        execute: (input) => Effect.tryPromise({
          try: (runtimeSignal) => {
            const index = ++ordinal;
            // Studio operation IDs use ':' between session, run and call.
            // Keep child IDs free of ':' so progress/reconciliation can join.
            const toolCallId = `multi-${randomUUID()}`;
            const signal = context ? AbortSignal.any([context.signal, runtimeSignal]) : runtimeSignal;
            const run = async (): Promise<ToolResult> => {
              signal.throwIfAborted();
              if (stopped) throw new Error("Not executed: an earlier multi call failed. Inspect that failure before retrying.");
              let result: ToolResult;
              if (!input || typeof input !== "object" || Array.isArray(input)) {
                result = { ok: false, code: "invalid_tool_arguments", error: `${tool.name} requires one parameter object.` };
              } else if (context?.executeTool) {
                result = await context.executeTool(tool.name, input as Record<string, unknown>, toolCallId, index, signal);
              } else {
                // Direct invocation (tests and embedding) follows the same preflight.
                const coerced = coerceParams(tool, input as Record<string, unknown>);
                const invalid = coerced.ok ? tool.validate?.(coerced.values) : coerced.message;
                if (!coerced.ok || invalid) {
                  result = { ok: false, code: "invalid_tool_arguments", error: invalid ?? "Invalid tool arguments." };
                } else {
                  const raw = await tool.execute(coerced.values, {
                    sessionId: "multi", runId: parentId, turn: 0, ...context,
                    signal, toolCallId, ordinal: index,
                  });
                  result = typeof raw === "string" ? { ok: true, display: raw } : raw;
                }
              }
              const data = result.data && typeof result.data === "object" ? result.data as Record<string, unknown> : undefined;
              completed.push({ toolCallId, name: tool.name, ok: result.ok,
                ...(typeof data?.path === "string" ? { path: data.path } : {}),
                ...(!result.ok ? { error: result.error } : {}),
              });
              if (!result.ok) {
                stopped = result;
                throw new Error(result.error);
              }
              return result;
            };
            // Reads may overlap; writes wait for prior reads and writes. Later
            // reads wait for the last write. This preserves invocation order.
            const slot = readIndex++ % readSlots.length;
            const task = tool.readOnly ? Promise.all([barrier, readSlots[slot]]).then(run)
              : Promise.all([barrier, ...reads]).then(run);
            const settled = task.then(() => {}, () => {});
            if (tool.readOnly) {
              readSlots[slot] = settled;
              reads.add(settled);
              void settled.then(() => reads.delete(settled));
            } else {
              barrier = settled;
              reads.clear();
            }
            pending.add(task);
            void settled.then(() => pending.delete(task));
            return task;
          },
          catch: (error) => toolError(error instanceof Error ? error.message : String(error)),
        }),
      })]));
      let outcome: CodeMode.Result;
      try {
        outcome = await Effect.runPromise(CodeMode.execute({ tools: runtimeTools, code: String(params.code), limits }),
          context ? { signal: context.signal } : undefined);
      } catch (error) {
        // Return a durable partial outcome even when the external Stop signal
        // interrupts the interpreter. Continuation must retain completed work.
        outcome = { ok: false, toolCalls: [], error: { kind: "ExecutionFailure",
          message: context?.signal.aborted ? "Grouped work was cancelled." : error instanceof Error ? error.message : String(error),
        } };
      } finally {
        // An interpreter interruption must not leave a Studio write running
        // after the parent result. The bridge resolves cancellation first.
        await Promise.allSettled([...pending]);
      }
      const successCount = completed.filter((call) => call.ok).length;
      const retainedCalls = completed.length <= 20 ? completed : [...completed.slice(0, 5), ...completed.slice(-15)];
      const data = {
        successCount,
        totalCount: completed.length,
        calls: retainedCalls,
        omittedCalls: completed.length - retainedCalls.length,
        ...(outcome.truncated ? { outputTruncated: true } : {}),
        ...(outcome.ok ? { value: outcome.value } : { diagnostic: outcome.error }),
        ...(outcome.ok && outcome.warnings ? { warnings: outcome.warnings } : {}),
      };
      if (!outcome.ok || stopped?.ok === false || outcome.warnings?.some((warning) => warning.kind === "TimeoutExceeded")) {
        const failure = stopped?.ok === false ? stopped : undefined;
        const failureSummary = `${failure?.error ?? (!outcome.ok ? outcome.error.message : "Unfinished tool work was interrupted. Await every call.")} ${successCount} call(s) completed; earlier changes remain applied.`;
        return { ok: false, code: failure?.code ?? (context?.signal.aborted ? "multi_cancelled" : "multi_failed"), indeterminate: failure?.indeterminate,
          error: `${failureSummary}\nPartial results: ${JSON.stringify(data)}`, data: { ...data, failureSummary } };
      }
      return { ok: true, display: `${params.label}: ${successCount} tool call(s) completed.\n${JSON.stringify(outcome.value)}`, data };
    },
  };
}
