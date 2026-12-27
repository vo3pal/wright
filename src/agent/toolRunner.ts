/**
 * Runs one tool call the same way for every kind of run: Wright's own agent
 * loop, and a CLI agent (Claude Code) that reaches the tools through the host's
 * tool server. It owns argument validation, the access-mode policy, the
 * approval prompt, the start and end events, and storing a result's pictures.
 */
import { randomUUID } from "node:crypto";
import { OperationTimeoutError, withDeadline } from "../asyncOperation.js";
import type { AgentEventPayload, AgentRunOptions, ToolApprovalAnswer } from "./agent.js";
import { CraftHints } from "./craftHints.js";
import { EvidenceLedger } from "./evidence.js";
import { PLAN_MODE_EXTRA_TOOLS, approvalSummary, decideToolPolicy, planIconProblem, toolRisk } from "./policy.js";
import { withoutImages } from "./toolImages.js";
import type { ConnectionNeed, Tool, ToolCall, ToolExecutionContext, ToolParams, ToolResult } from "./types.js";
import { coerceParams } from "./validation.js";

export function coerceToolResult(raw: ToolResult | string): ToolResult {
  if (typeof raw === "string") return { ok: true, display: raw };
  return raw;
}

export function abortError(reason?: unknown): Error {
  const error = new Error(
    typeof reason === "string" && reason.length > 0 ? reason : "Operation cancelled.",
  );
  error.name = "AbortError";
  return error;
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal.reason);
}

export function isAbortError(err: unknown): boolean {
  return (err as { name?: string })?.name === "AbortError";
}

export function redactToolParams(
  params: Record<string, unknown>,
  toolName?: string,
): Record<string, unknown> {
  const redactValue = (value: unknown): unknown => {
    if (typeof value === "string") return `[redacted ${value.length} characters]`;
    return "[redacted]";
  };
  const visit = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(visit);
    if (!value || typeof value !== "object") return value;
    const sourceProperty = String((value as Record<string, unknown>).property ?? "") === "Source";
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => {
      const lower = key.toLowerCase();
      // update_todos is explicitly a user-visible planning surface. Hiding its
      // content produces broken `[redacted …]` task cards and provides no
      // privacy benefit; the model already authored these short status labels.
      const visibleTodoText = toolName === "update_todos" &&
        (lower === "content" || lower === "activeform");
      if ((toolName === "multi" && lower === "code") || (!visibleTodoText && ["source", "content", "old", "new", "prompt", "systemprompt"].includes(lower))) {
        return [key, redactValue(child)];
      }
      if (lower === "value" && sourceProperty) return [key, redactValue(child)];
      return [key, visit(child)];
    }));
  };
  return visit(params) as Record<string, unknown>;
}

export type PreparedToolCall =
  | {
      ok: true;
      args: Record<string, unknown>;
      tool: Tool;
      params: ToolParams;
    }
  | {
      ok: false;
      args: Record<string, unknown>;
      result: Extract<ToolResult, { ok: false }>;
      parseError: boolean;
    };

/** What a run supplies for gating and storage. A subset of the agent's run options. */
export type ToolRunHooks = Pick<AgentRunOptions, "accessMode" | "requestApproval" | "storeImages">;

export interface ToolRunnerDeps {
  tools: Tool[];
  sessionId: string;
  /** Deadline for read-only tools. Mutations keep the bridge's own settlement. */
  readToolTimeoutMs: number;
  emit: (payload: AgentEventPayload) => void;
  log: (message: string) => void;
}

export class ToolRunner {
  private hooks: ToolRunHooks | undefined;
  /** The user chose "Allow edits for this run" on an approval card. */
  private runEditsAllowed = false;
  /** Exact calls the user denied in this run; repeats are refused unasked. */
  private readonly deniedCalls = new Set<string>();
  /** Sign-ins the user chose not to make in this run; later calls that need one are refused unasked. */
  private readonly declinedConnections = new Set<string>();
  /** What this run changed and what it checked afterwards, for the finish gate and the run report. */
  readonly evidence = new EvidenceLedger();
  /** Reminders of saved pictures, image generation and modules, given with the result that needs them. */
  private readonly hints = new CraftHints(() => new Set(this.deps.tools.map((tool) => tool.name)));

  constructor(private readonly deps: ToolRunnerDeps) {}

  /** Start a run: its hooks apply, and what the user allowed or denied before is forgotten. */
  beginRun(hooks: ToolRunHooks | undefined): void {
    this.hooks = hooks;
    this.runEditsAllowed = false;
    this.deniedCalls.clear();
    this.declinedConnections.clear();
    this.evidence.reset();
    this.hints.reset();
  }

  /** Parse, coerce and validate one call without running it. */
  prepare(call: ToolCall): PreparedToolCall {
    const name = call.function.name;
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(call.function.arguments || "{}");
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {
          ok: false,
          args,
          parseError: true,
          result: {
            ok: false,
            code: "invalid_tool_arguments",
            error: `Tool arguments for "${name}" must be one JSON object. Re-emit the "${name}" call with an object of its declared parameters.`,
          },
        };
      }
      args = parsed as Record<string, unknown>;
    } catch {
      return {
        ok: false,
        args,
        parseError: true,
        result: {
          ok: false,
          code: "invalid_tool_arguments",
          error: `Could not parse tool arguments as JSON. Re-emit the "${name}" call with valid JSON arguments.`,
        },
      };
    }

    const tool = this.deps.tools.find((candidate) => candidate.name === name);
    if (!tool) {
      return {
        ok: false,
        args,
        parseError: false,
        result: {
          ok: false,
          code: "unknown_tool",
          error: `Unknown tool "${name}". Available tools: ${this.deps.tools.map((candidate) => candidate.name).join(", ")}.`,
        },
      };
    }

    const coerced = coerceParams(tool, args);
    if (!coerced.ok) {
      return {
        ok: false,
        args,
        parseError: false,
        result: { ok: false, code: "invalid_tool_arguments", error: coerced.message },
      };
    }
    const validationError = tool.validate?.(coerced.values);
    if (validationError) {
      return {
        ok: false,
        args,
        parseError: false,
        result: { ok: false, code: "invalid_tool_arguments", error: validationError },
      };
    }
    return { ok: true, args, tool, params: coerced.values };
  }

  /**
   * Run one call through the access policy, the approval prompt and the tool,
   * emitting its start and end. Refused and invalid calls get an outcome too.
   */
  async execute(
    call: ToolCall,
    turn: number,
    ordinal: number,
    runId: string,
    signal: AbortSignal,
    prepared = this.prepare(call),
    parentToolCallId?: string,
  ): Promise<{ result: ToolResult; params: Record<string, unknown> }> {
    const name = call.function.name;
    const startedAt = Date.now();
    let started = false;
    const start = (params: Record<string, unknown>) => {
      if (started) return;
      started = true;
      this.deps.emit({
        type: "tool_start",
        turn,
        toolCallId: call.id,
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ordinal,
        name,
        params: redactToolParams(params, name),
      });
    };
    const finish = (result: ToolResult, params: Record<string, unknown>, announce = true) => {
      if (announce && (result.ok || result.code !== "tool_skipped")) start(params);
      const text = result.ok ? result.display : result.error;
      this.evidence.record(name, params, result, call.id);
      this.deps.emit({
        type: "tool_end",
        turn,
        toolCallId: call.id,
        ...(parentToolCallId ? { parentToolCallId } : {}),
        ordinal,
        name,
        params: redactToolParams(params, name),
        ok: result.ok,
        durationMs: Date.now() - startedAt,
        preview: text.slice(0, 600),
        // Picture bytes stay out of events; `media` references carry them.
        result: withoutImages(result),
      });
      // Appended after the event: the note is for the model, not the chat's row.
      const notes = this.hints.observe(name, params, result.ok, !!parentToolCallId);
      if (result.ok && result.media?.length && !(name === "find_saved_images" && params.scope === "chat")) {
        notes.push(`Picture references for this chat, in order: ${result.media.map((image) => `${JSON.stringify(image.label || name)} = chat:${image.id}`).join("; ")}. ` +
          "To show one in your reply use ![description](chat:ID) with its exact ID; never a file path. These sources also work in generate_image references.");
      }
      if (!notes.length) return { result, params };
      const note = `\n\n${notes.join("\n\n")}`;
      return { result: result.ok ? { ...result, display: result.display + note } : { ...result, error: result.error + note }, params };
    };

    throwIfAborted(signal);
    if (!prepared.ok) {
      if (prepared.parseError) {
        this.deps.emit({ type: "parse_error", turn, message: prepared.result.error });
      }
      return finish(prepared.result, prepared.args);
    }

    this.deps.log(`\n[tool call] ${name}(keys: ${Object.keys(prepared.args).join(", ") || "none"})`);

    const { params } = prepared;
    let tool = prepared.tool;
    // Decided synchronously unless the user must be asked: an extra await here
    // would let queued parallel reads start after a stop.
    const gate = this.gateToolCall(tool, params, parentToolCallId);
    if (tool.prepareApproval && gate === "ask") {
      const action = await tool.prepareApproval(params, runId, signal);
      if (!("summary" in action)) return finish(action, params);
      throwIfAborted(signal);
      tool = { ...tool, execute: action.execute, describeApproval: () => action.summary, connection: undefined };
    }
    // A call that cannot run without a sign-in asks for that instead of a yes: connecting it is the user's yes to this call.
    const need = gate === null || gate === "ask" ? tool.connection?.(params) ?? null : null;
    const refused = need ? await this.askConnection(call, tool, params, need, turn, runId, signal)
      : gate === "ask" ? await this.askApproval(call, tool, params, turn, runId, signal) : gate;
    // A refused call never started, so it gets an outcome without a start.
    if (refused) return finish(refused, params, false);
    start(params);
    let acceptingToolEvents = true;
    const context: ToolExecutionContext = {
      signal,
      sessionId: this.deps.sessionId,
      runId,
      turn,
      toolCallId: call.id,
      ordinal,
      bindPlaytestSession: (sessionId, mode) => {
        if (acceptingToolEvents) this.deps.emit({ type: "playtest_session_bound", turn, toolCallId: call.id, sessionId, mode });
      },
      evidenceReport: () => this.evidence.report(),
      reportScriptBeforeSource: (source) => {
        if (acceptingToolEvents) this.deps.emit({ type: "script_before_source", turn, toolCallId: call.id, source });
      },
      executeTool: async (childName, childParams, childId, childOrdinal, childSignal) => {
        const child: ToolCall = { id: childId, type: "function", function: {
          name: childName, arguments: JSON.stringify(childParams),
        } };
        const executed = await this.execute(child, turn, childOrdinal, runId, childSignal,
          this.prepare(child), call.id);
        // The child's pictures are stored and shown; grouped code gets text only.
        return withoutImages(executed.result);
      },
    };

    try {
      const raw = tool.readOnly
        ? await withDeadline(readSignal => tool.execute(params, {...context, signal: readSignal}), signal, this.deps.readToolTimeoutMs, `Read tool "${name}"`)
        : await tool.execute(params, context);
      const result = await this.storeResultImages(coerceToolResult(raw), runId, call.id);
      return finish(result, params);
    } catch (err) {
      const detail = (err ?? {}) as { code?: string; indeterminate?: boolean; data?: unknown };
      if (detail.indeterminate) {
        return finish({
          ok: false,
          code: detail.code ?? "indeterminate",
          indeterminate: true,
          data: detail.data,
          error: err instanceof Error ? err.message : String(err),
        }, params);
      }
      if (isAbortError(err) || signal.aborted) {
        if (tool.readOnly) return finish({ok: false, code: "tool_cancelled", error: "Read cancelled before a result was available."}, params);
        if (parentToolCallId) return finish({ ok: false, code: "tool_cancelled", indeterminate: true,
          error: "Mutation interrupted before Studio confirmed its outcome. Inspect the target before retrying." }, params);
        throw abortError(signal.reason);
      }
      if (tool.readOnly && err instanceof OperationTimeoutError) return finish({ok: false, code: "tool_timeout", error: err.message}, params);
      return finish({
          ok: false,
          code: detail.code ?? "tool_execution_failed",
          indeterminate: detail.indeterminate,
          data: detail.data,
          error: err instanceof Error ? err.message : String(err),
        }, params);
    } finally {
      acceptingToolEvents = false;
    }
  }

  /**
   * Apply the run's access mode to one validated call: null when it may run,
   * a refusal to report, or "ask" when the user must decide.
   */
  private gateToolCall(tool: Tool, params: ToolParams, parentToolCallId?: string): Extract<ToolResult, { ok: false }> | "ask" | null {
    const mode = this.hooks?.accessMode;
    const refuse = (error: string): Extract<ToolResult, { ok: false }> => ({ ok: false, code: "permission_denied", error });
    if (tool.prepareApproval && (!mode || parentToolCallId)) return refuse("Cloud changes require individual approval in Wright.");
    if (!mode) return null;
    if (mode === "plan" && tool.name === "generate_image") {
      const problem = planIconProblem(params);
      if (problem) return refuse(problem);
    }
    const risk = toolRisk(tool, params);
    if (parentToolCallId) {
      // The grouped call was authorized as a whole, which covers its edits.
      // Outside Full auto, an irreversible action needs its own decision.
      if (risk === "irreversible" && mode !== "full_auto") return refuse(`${tool.name} cannot run inside a grouped call because it needs its own approval. Call it directly.`);
      return risk !== "read" && (mode === "read_only" || mode === "plan") ? refuse(mode === "plan" ? "Plan mode: this run writes the plan and cannot change Studio." : "Read only mode: this run cannot change Studio.") : null;
    }
    let outcome = decideToolPolicy(mode, risk);
    if (tool.prepareApproval && outcome === "allow") outcome = "ask";
    // Generating a new icon in Plan mode always asks.
    if (mode === "plan" && risk !== "read" && PLAN_MODE_EXTRA_TOOLS.has(tool.name)) outcome = "ask";
    else if (outcome === "ask" && risk === "edit" && this.runEditsAllowed) outcome = "allow";
    if (outcome === "allow") return null;
    if (outcome === "deny") {
      return refuse(mode === "plan"
        ? "Plan mode: this run writes the plan and cannot change Studio. Put what you would build into the plan; the user switches the mode to build it."
        : "Read only mode: this run cannot change Studio. Explain the change you would make; the user can switch modes to apply it.");
    }
    if (this.deniedCalls.has(JSON.stringify([tool.name, params]))) {
      return refuse("The user already declined this exact action in this run. Do not ask again; say what you wanted to do and ask how they want to proceed.");
    }
    if (!this.hooks?.requestApproval) return refuse("This action needs the user's approval, and no approval prompt is available in this session.");
    return "ask";
  }

  /**
   * Pause one call until the user answers. The wait ends only with an answer
   * or with the run stopping; it never times out into an approval.
   */
  private async askApproval(
    call: ToolCall,
    tool: Tool,
    params: ToolParams,
    turn: number,
    runId: string,
    signal: AbortSignal,
  ): Promise<Extract<ToolResult, { ok: false }> | null> {
    const requestApproval = this.hooks?.requestApproval;
    if (!requestApproval) return null;
    const risk = toolRisk(tool, params);
    const key = JSON.stringify([tool.name, params]);
    const refuse = (error: string): Extract<ToolResult, { ok: false }> => ({ ok: false, code: "permission_denied", error });
    const approvalId = randomUUID();
    const summary = approvalSummary(tool, params);
    this.deps.emit({ type: "approval_requested", turn, toolCallId: call.id, approvalId, name: tool.name, risk, summary });
    let answer: ToolApprovalAnswer;
    try {
      answer = await requestApproval({ approvalId, runId, toolCallId: call.id, name: tool.name, risk, summary }, signal);
    } catch (error) {
      this.deps.emit({ type: "approval_resolved", turn, toolCallId: call.id, approvalId, outcome: "cancelled" });
      if (!isAbortError(error) && !signal.aborted) throw error;
      // A definite outcome: nothing ran, so the stop is not "unconfirmed".
      return { ok: false, code: "tool_skipped", error: "Stopped while waiting for approval. This action did not run." };
    }
    this.deps.emit({ type: "approval_resolved", turn, toolCallId: call.id, approvalId,
      outcome: answer === "deny" ? "denied" : answer === "approve_run" && risk === "edit" ? "approved_run" : "approved" });
    if (answer === "deny") {
      this.deniedCalls.add(key);
      return refuse("The user declined this action, so it did not run. Do not retry it or make the same change another way. Say what you wanted to do and ask how they want to proceed.");
    }
    if (answer === "approve_run" && risk === "edit") this.runEditsAllowed = true;
    return null;
  }

  /**
   * Pause one call until the user connects the sign-in it needs, or cancels.
   * Like an approval it ends only with an answer or with the run stopping. A
   * cancel holds for the rest of the run, so a set of pictures asks once.
   */
  private async askConnection(
    call: ToolCall,
    tool: Tool,
    params: ToolParams,
    need: ConnectionNeed,
    turn: number,
    runId: string,
    signal: AbortSignal,
  ): Promise<Extract<ToolResult, { ok: false }> | null> {
    if (this.declinedConnections.has(need.service)) return { ok: false, code: "permission_denied", error: need.declined };
    const requestApproval = this.hooks?.requestApproval;
    if (!requestApproval) {
      return { ok: false, code: "not_connected", error: `${tool.name} needs a sign-in that is not connected, and this session cannot ask the user for it. Carry on without it and say so.` };
    }
    const risk = toolRisk(tool, params);
    const approvalId = randomUUID();
    this.deps.emit({ type: "approval_requested", turn, toolCallId: call.id, approvalId, name: tool.name, risk, summary: need.summary, connect: need.service });
    let answer: ToolApprovalAnswer;
    try {
      answer = await requestApproval({ approvalId, runId, toolCallId: call.id, name: tool.name, risk, summary: need.summary, connect: need.service }, signal);
    } catch (error) {
      this.deps.emit({ type: "approval_resolved", turn, toolCallId: call.id, approvalId, outcome: "cancelled" });
      if (!isAbortError(error) && !signal.aborted) throw error;
      return { ok: false, code: "tool_skipped", error: "Stopped while waiting for the sign-in. This action did not run." };
    }
    this.deps.emit({ type: "approval_resolved", turn, toolCallId: call.id, approvalId, outcome: answer === "deny" ? "denied" : "approved" });
    if (answer === "deny") {
      this.declinedConnections.add(need.service);
      return { ok: false, code: "permission_denied", error: need.declined };
    }
    // The answer says it is connected; the tool is the one that knows.
    return tool.connection?.(params)
      ? { ok: false, code: "not_connected", error: `The sign-in ${tool.name} needs did not arrive, so it did not run. Carry on without it and say so.` }
      : null;
  }

  /** Save a result's pictures so its event can carry references. */
  private async storeResultImages(result: ToolResult, runId: string, toolCallId: string): Promise<ToolResult> {
    if (!result.ok || !result.images?.length || !this.hooks?.storeImages) return result;
    try {
      return { ...result, media: await this.hooks.storeImages(result.images, { runId, toolCallId }) };
    } catch (error) {
      this.deps.log(`[media] could not store tool images: ${error instanceof Error ? error.message : String(error)}`);
      return result;
    }
  }
}
