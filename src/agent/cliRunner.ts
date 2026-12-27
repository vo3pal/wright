/**
 * A run driven by a CLI agent (Claude Code) instead of Wright's own model
 * loop. The CLI thinks and decides; every tool call it makes comes back to
 * this process through the host's tool server and runs through the same
 * `ToolRunner` as any other run, so validation, the access mode, approval
 * prompts and stored pictures behave identically.
 *
 * It offers the three members the host uses from `Agent` (`run`,
 * `setEventHandler`, `stop`) and emits the same events, so the transcript,
 * storage and replay need no changes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentEvent, AgentEventHandler, AgentEventPayload, AgentOptions, AgentResult, AgentRunOptions } from "./agent.js";
import { truncateToolResult } from "./memory.js";
import { projectScriptToolDraft } from "./toolDraft.js";
import { ToolRunner, isAbortError, redactToolParams } from "./toolRunner.js";
import { toProviderTool } from "./toolSchema.js";
import type { Message, ReasoningEffort, Tool, ToolCall, ToolImage, TurnRecord, TurnUsage, UsageTotals } from "./types.js";
import type { ToolCallOutcome, ToolServer, ToolSessionHandle } from "../host/toolServer.js";
import {
  CLAUDE_RUN_ENV, CLAUDE_TOOL_PREFIX, CLAUDE_TOOL_SERVER, claudeMcpConfig, claudeRunArgs, claudeSwitchRequests, cliEnvironment, translateClaudeLine,
  type CliCommand, type CliEvent, type CliUsage,
} from "../providers/cli/claudeCode.js";
import {
  AGY_TOOL_NAMES_NOTE, AGY_TOOL_PREFIX, AcpError, AcpTranslator, acpFailureMessage, acpInitializeParams, acpSessionMeta, acpToolServer, acpUsage,
  AGY_VIEW_TOOL, antigravityPaths, fitAgyToolListing, isSessionFile, isAuthError, isRetryableModelError, modelErrorRetryPrompt, startAntigravity, withAgyToolNames,
  type AcpConnection, type SessionFileRejection,
} from "../providers/cli/antigravity.js";

const SESSION_FILE_REASON_TEXT: Partial<Record<SessionFileRejection, string>> = {
  missing_path: "no file path was given",
  wrong_arg: "wrong path argument name",
  outside_session: "path was outside the session folder",
  bad_session_path: "path was not a saved tool result or upload",
  bad_filename: "invalid filename",
};

const TRANSCRIPT_CHARS = 30_000;
const STDERR_TAIL = 4_000;
const MAX_SAVED_SESSIONS = 400;

/** Which CLI session holds which of a chat's turns. */
export interface CliSession {
  sessionId: string;
  /** The runs whose turns the session contains, oldest first. */
  runIds: string[];
}

export interface CliSessionStore {
  get(key: string): CliSession | undefined;
  set(key: string, session: CliSession): void;
  delete(key: string): void;
}

/**
 * Sessions kept in one small JSON file. Losing it costs nothing but a fresh
 * CLI session: the chat's own history is in Wright's thread storage.
 */
export class FileCliSessionStore implements CliSessionStore {
  private sessions: Map<string, CliSession> | null = null;

  constructor(private readonly file: string) {}

  private load(): Map<string, CliSession> {
    if (this.sessions) return this.sessions;
    const sessions = new Map<string, CliSession>();
    try {
      const saved = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, unknown>;
      for (const [key, value] of Object.entries(saved)) {
        const entry = value as Partial<CliSession> | null;
        if (entry && typeof entry.sessionId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(entry.sessionId) &&
            Array.isArray(entry.runIds) && entry.runIds.every((id) => typeof id === "string")) {
          sessions.set(key, { sessionId: entry.sessionId, runIds: entry.runIds });
        }
      }
    } catch {
      // Missing or unreadable: start empty.
    }
    return this.sessions = sessions;
  }

  private save(): void {
    const sessions = this.load();
    while (sessions.size > MAX_SAVED_SESSIONS) sessions.delete(sessions.keys().next().value!);
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const temporary = `${this.file}.tmp`;
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(sessions)));
      renameSync(temporary, this.file);
    } catch {
      // Not being able to remember a session only means the next run starts a new one.
    }
  }

  get(key: string): CliSession | undefined {
    return this.load().get(key);
  }

  set(key: string, session: CliSession): void {
    const sessions = this.load();
    sessions.delete(key);
    sessions.set(key, session);
    this.save();
  }

  delete(key: string): void {
    if (this.load().delete(key)) this.save();
  }
}

/** Which program drives the run: Claude Code (stream-json) or the Antigravity CLI (Agent Client Protocol). */
export type CliBackend = "claude-code" | "antigravity";

export interface CliAgentOptions {
  command: CliCommand;
  /** Defaults to Claude Code. */
  backend?: CliBackend;
  model: string;
  reasoningEffort?: ReasoningEffort;
  fastMode?: boolean;
  tools: Tool[];
  toolServer: ToolServer;
  /** Folder that holds the CLI's working directory and each run's files. */
  dataDir: string;
  /** Identifies the chat in the session store. */
  threadKey: string;
  sessions: CliSessionStore;
  maxToolResultLength?: number;
  readToolTimeoutMs?: number;
  sessionId?: string;
  /** The model's context window when known, for the context meter. */
  contextWindow?: number | null;
  /** The catalog route the model came from; the context meter only counts budgets from the route it shows. */
  routeKey?: string;
  onEvent?: AgentEventHandler;
  readScriptSource?: AgentOptions["readScriptSource"];
  onStopCleanup?: AgentOptions["onStopCleanup"];
  /** Claude Code reported the subscription's limits (`rate_limit_event`). */
  onRateLimit?: (info: Record<string, unknown>) => void;
  /** Replaces the child's environment. For tests. */
  env?: Record<string, string>;
}

function emptyTotals(): UsageTotals {
  return { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, costUsd: 0 };
}

/** Usage in Wright's terms. A subscription run has no per-token price, so cost stays zero. */
function turnUsage(usage: CliUsage): TurnUsage {
  const promptTokens = usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  return {
    promptTokens,
    completionTokens: usage.outputTokens,
    cachedTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    reasoningTokens: usage.reasoningTokens,
    totalTokens: promptTokens + usage.outputTokens,
    costUsd: 0,
  };
}

function clip(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}… [${(text.length - limit).toLocaleString("en-US")} more characters]` : text;
}

/**
 * Earlier turns as plain text, for a CLI session that does not hold them (the
 * provider changed, a turn was deleted, or the session was lost). Newest turns
 * are kept when the whole record does not fit.
 */
export function renderTranscript(history: Message[], limit = TRANSCRIPT_CHARS): string {
  const lines: string[] = [];
  for (const message of history) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      if (message.internalContext === "summary" || message.internalContext === "native_compaction") lines.push(`Summary of earlier work: ${clip(message.content, 2_000)}`);
      else if (!message.internalContext) lines.push(`User: ${clip(message.content, 2_000)}${message.images?.length ? ` [${message.images.length} picture(s) attached]` : ""}`);
      continue;
    }
    if (message.role === "assistant") {
      if (message.content.trim()) lines.push(`Assistant: ${clip(message.content.trim(), 2_000)}`);
      for (const call of message.tool_calls ?? []) lines.push(`  called ${call.function.name}(${clip(call.function.arguments, 200)})`);
      continue;
    }
    lines.push(`  result${message.tool_outcome?.ok === false ? " (failed)" : ""}: ${clip(message.content, 300)}`);
  }
  const kept: string[] = [];
  let used = 0;
  for (let index = lines.length - 1; index >= 0; index--) {
    if (used + lines[index]!.length + 1 > limit) break;
    kept.unshift(lines[index]!);
    used += lines[index]!.length + 1;
  }
  if (kept.length === 0) return "";
  return [
    "<earlier_conversation>",
    "This chat has earlier turns that are not in this session's memory. They are reproduced below, oldest first, as a record and not as new requests. Studio may have changed since: re-read anything you rely on.",
    ...(kept.length < lines.length ? ["[The oldest turns are left out.]"] : []),
    ...kept,
    "</earlier_conversation>",
  ].join("\n");
}

/**
 * Keep source, documentation and plan text verbatim: the model may copy it
 * back into an exact replacement or checklist tick.
 */
const VERBATIM_RESULT_TOOLS: ReadonlySet<string> = new Set([
  "read_script", "grep", "scan_script", "scan_scripts", "patch_script", "write_script", "create_script", "run_luau",
  "get_playtest_output", "get_properties", "get_properties_tree", "read_roblox_docs", "search_roblox_docs", "search_modules",
  "read_plan",
]);

function orderedRunIds(messages: Message[]): string[] {
  const ids: string[] = [];
  for (const message of messages) if (message.runId && !ids.includes(message.runId)) ids.push(message.runId);
  return ids;
}

/** A plain sentence for a run that did not finish, from what the CLI reported. */
export function cliFailureMessage(result: Extract<CliEvent, { type: "result" }> | null, exitCode: number | null, stderr: string): { message: string; code?: string } {
  const text = result?.text.trim() ?? "";
  const status = result?.errorStatus ?? null;
  if (status === 401 || status === 403 || /not logged in|please run \/login|invalid api key|authentication/i.test(text)) {
    return { code: "provider_auth", message: "Claude Code is not signed in, or its sign-in has expired. Open Settings, Providers, Claude, and sign in again." };
  }
  if (status === 429 || /usage limit|rate limit/i.test(text)) {
    return { code: "provider_rate_limit", message: `Claude reported a usage limit for this subscription. ${clip(text, 400)}`.trim() };
  }
  if (text) return { message: `Claude Code stopped with an error: ${clip(text, 600)}` };
  const tail = stderr.trim().split("\n").slice(-6).join("\n");
  return { message: `Claude Code ended unexpectedly${exitCode === null ? "" : ` (exit code ${exitCode})`}.${tail ? `\n${clip(tail, 600)}` : ""}` };
}

export class CliAgent {
  private readonly toolRunner: ToolRunner;
  private readonly sessionId: string;
  private onEvent?: AgentEventHandler;
  private activeRun: { runId: string; controller: AbortController; yieldRequested: boolean; onYield?: () => void } | null = null;
  private eventState: { runId: string; sequence: number } | null = null;
  private model: string;
  private reasoningEffort?: ReasoningEffort;
  private fastMode: boolean;
  private label?: string;
  private live: (() => void) | null = null;

  constructor(private readonly options: CliAgentOptions) {
    this.sessionId = options.sessionId ?? randomUUID();
    this.onEvent = options.onEvent;
    this.model = options.model;
    this.reasoningEffort = options.reasoningEffort;
    this.fastMode = !!options.fastMode;
    this.toolRunner = new ToolRunner({
      tools: options.tools,
      sessionId: this.sessionId,
      readToolTimeoutMs: options.readToolTimeoutMs ?? 60_000,
      emit: (payload) => this.emit(payload),
      log: () => undefined,
    });
  }

  setEventHandler(handler?: AgentEventHandler): void {
    this.onEvent = handler;
  }

  stop(reason = "Stopped by user."): boolean {
    if (!this.activeRun || this.activeRun.controller.signal.aborted) return false;
    this.activeRun.controller.abort(reason);
    return true;
  }

  /**
   * Ask the active CLI run to finish its current inner iteration (the
   * in-flight model generation and any tool calls it requested) and exit
   * cleanly so a newly sent user message can take over immediately.
   */
  requestYield(): boolean {
    if (!this.activeRun || this.activeRun.controller.signal.aborted) return false;
    if (this.activeRun.yieldRequested) return true;
    this.activeRun.yieldRequested = true;
    this.activeRun.onYield?.();
    return true;
  }

  switchModel(change: { model: string; reasoningEffort?: ReasoningEffort; label?: string; fastMode?: boolean }): void {
    if (change.model === this.model && change.reasoningEffort === this.reasoningEffort && !!change.fastMode === this.fastMode) return;
    this.fastMode = !!change.fastMode;
    this.model = change.model;
    this.reasoningEffort = change.reasoningEffort;
    this.label = change.label;
    if (this.live) this.live();
    else if (this.activeRun) this.emitSwitch();
  }

  private emitSwitch(to: { model: string; reasoningEffort?: ReasoningEffort; label?: string } = { model: this.model, reasoningEffort: this.reasoningEffort, label: this.label }): void {
    this.emit({ type: "model_switch", model: to.model, ...(to.reasoningEffort ? { reasoningEffort: to.reasoningEffort } : {}), ...(to.label ? { label: to.label } : {}) });
  }

  private emit(payload: AgentEventPayload): void {
    try {
      if (!this.eventState) return;
      this.onEvent?.({
        ...payload,
        sessionId: this.sessionId,
        runId: this.eventState.runId,
        sequence: ++this.eventState.sequence,
        timestamp: Date.now(),
      } as AgentEvent);
    } catch {
      // Rendering must never interrupt the run.
    }
  }

  async run(task: string | Message[], runOptions: AgentRunOptions = {}): Promise<AgentResult> {
    if (this.activeRun) throw new Error(`Agent run ${this.activeRun.runId} is already active.`);
    const runId = runOptions.runId ?? randomUUID();
    const controller = new AbortController();
    const relayAbort = () => controller.abort(runOptions.signal?.reason);
    if (runOptions.signal) {
      if (runOptions.signal.aborted) relayAbort();
      else runOptions.signal.addEventListener("abort", relayAbort, { once: true });
    }
    this.activeRun = { runId, controller, yieldRequested: false };
    this.eventState = { runId, sequence: 0 };
    this.toolRunner.beginRun(runOptions);

    const { options } = this;
    const backend = options.backend ?? "claude-code";
    const label = backend === "antigravity" ? "Antigravity" : "Claude Code";
    // agy's model sees each tool as mcp_wright_<name>: what it reads names them in full, so it never copies a bare name.
    const agyToolNames = backend === "antigravity" ? options.tools.map((tool) => toProviderTool(tool).name) : null;
    const forModel = (text: string): string => agyToolNames ? withAgyToolNames(text, agyToolNames) : text;
    const wallStart = Date.now();
    const input: Message[] = typeof task === "string" ? [{ role: "user", content: task, runId }] : task;
    const systemPrompt = input[0]?.role === "system" ? input[0].content : "";
    const body = input.filter((message) => message.role !== "system");
    // This run's own messages: the request and the context the host placed before it.
    const firstCurrent = body.findIndex((message) => message.runId === runId);
    const current = firstCurrent >= 0 ? body.slice(firstCurrent) : body.slice(-1);
    const history = firstCurrent >= 0 ? body.slice(0, firstCurrent) : body.slice(0, -1);
    const historyRuns = orderedRunIds(history);

    const added: Message[] = [];
    const turnLog: TurnRecord[] = [];
    const usage = emptyTotals();
    let turn = 0;
    let finalText = "";
    let completed = false;
    let reason: AgentResult["terminationReason"] = "provider_incomplete";
    let failure: { message: string; code?: string } | null = null;

    this.emit({ type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort });

    const outcome = (text: string, isError: boolean, images?: ToolImage[]): ToolCallOutcome => ({ text, isError, ...(images?.length ? { images } : {}) });
    /** Announced calls by the CLI's own id, so a tool call arriving over MCP joins its place in the transcript. */
    const announced = new Map<string, { turn: number; ordinal: number }>();
    /** Announced calls no tool-server request has claimed yet, for a client that does not send the call's id (Antigravity). */
    const unclaimed: Array<{ id: string; name: string; json: string }> = [];
    let unannounced = 0;
    const claim = (name: string, args: unknown): string | null => {
      const json = canonicalJson(args ?? {});
      const exact = unclaimed.findIndex((entry) => entry.name === name && entry.json === json);
      const index = exact >= 0 ? exact : unclaimed.findIndex((entry) => entry.name === name);
      return index >= 0 ? unclaimed.splice(index, 1)[0]!.id : null;
    };

    let inFlightTools = 0;
    let onToolSettled: (() => void) | null = null;

    const callTool = async (name: string, args: unknown, callSignal: AbortSignal, meta: Record<string, unknown>): Promise<ToolCallOutcome> => {
      inFlightTools++;
      try {
      const hinted = meta["claudecode/toolUseId"];
      const valid = typeof hinted === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(hinted);
      if (valid) {
        const index = unclaimed.findIndex((entry) => entry.id === hinted);
        if (index >= 0) unclaimed.splice(index, 1);
      }
      const toolCallId = valid ? hinted : claim(name, args) ?? `cli-${randomUUID()}`;
      const place = announced.get(toolCallId) ?? { turn: Math.max(1, turn), ordinal: 100 + ++unannounced };
      const call: ToolCall = { id: toolCallId, type: "function", function: { name, arguments: JSON.stringify(args ?? {}) } };
      const signal = AbortSignal.any([controller.signal, callSignal]);
      let result;
      let params: Record<string, unknown> = {};
      try {
        ({ result, params } = await this.toolRunner.execute(call, place.turn, place.ordinal, runId, signal));
      } catch (error) {
        if (!isAbortError(error) && !signal.aborted) throw error;
        result = { ok: false as const, code: "tool_cancelled", indeterminate: true, error: "Interrupted before Studio confirmed the outcome. Inspect the target before retrying." };
      }
      const text = truncateToolResult(result.ok ? result.display : result.error, { maxToolResultLength: options.maxToolResultLength ?? 8_000 });
      added.push({
        role: "tool", tool_call_id: toolCallId, content: text, runId,
        tool_outcome: { ok: result.ok, ...(!result.ok ? { code: result.code, indeterminate: result.indeterminate } : {}) },
      });
      turnLog.push({
        turn: place.turn, durationMs: 0, usage: turnUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }),
        action: { kind: "tool_call", name, params: redactToolParams(params, name) },
        toolResult: { ok: result.ok, body: text },
      });
      await runOptions.checkpoint?.([...input, ...orderToolResults(added)]).catch(() => undefined);
      // Script source and raw output stay exactly as they are: the model may copy them back into an edit.
      return outcome(result.ok && VERBATIM_RESULT_TOOLS.has(name) ? text : forModel(text), !result.ok, result.ok ? result.images : undefined);
      } finally {
        inFlightTools = Math.max(0, inFlightTools - 1);
        onToolSettled?.();
      }
    };

    let handle: ToolSessionHandle | null = null;
    const runDir = join(options.dataDir, "runs", runId.replace(/[^A-Za-z0-9_-]/g, "_"));
    const workDir = join(options.dataDir, "work");
    let stopCleanupDone = false;
    const cleanupOwned = async (why: string) => {
      if (!options.onStopCleanup || stopCleanupDone) return;
      stopCleanupDone = true;
      this.emit({ type: "stop_cleanup_start" });
      try {
        await options.onStopCleanup({ runId, reason: why });
        this.emit({ type: "stop_cleanup_end", success: true });
      } catch (error) {
        this.emit({ type: "stop_cleanup_end", success: false, error: error instanceof Error ? error.message : String(error) });
      }
    };

    try {
      // agy leaves the largest tools out of the model's view once the listing is too big: shorten declarations to fit, full text in the instructions.
      const listed = backend === "antigravity" ? options.tools.map(toProviderTool).map((schema) => ({ ...schema, description: forModel(schema.description) })) : [];
      const fitted = backend === "antigravity" ? fitAgyToolListing(listed) : null;
      const descriptions = fitted ? new Map(listed.map((tool) => [tool.name, fitted.descriptions.get(tool.name) ?? tool.description] as const)) : undefined;
      handle = await options.toolServer.register({ name: CLAUDE_TOOL_SERVER, tools: options.tools, call: callTool, descriptions });
      const instructions = backend === "antigravity"
        ? `${AGY_TOOL_NAMES_NOTE}\n\n${forModel(`${systemPrompt}${fitted?.notes ? `\n\n${fitted.notes}` : ""}`)}\n`
        : `${systemPrompt}\n\n# Tool names\nYour tools are published with the prefix ${CLAUDE_TOOL_PREFIX}. A tool these instructions call get_tree is ${CLAUDE_TOOL_PREFIX}get_tree, and so on for every tool. You have no other tools: no shell, no files, no web.\n`;
      const systemPromptFile = join(runDir, "system.md");
      const mcpConfigFile = join(runDir, "mcp.json");
      // Antigravity takes both over the protocol; Claude Code reads them from files that go with the run.
      if (backend === "claude-code") {
        mkdirSync(runDir, { recursive: true, mode: 0o700 });
        mkdirSync(workDir, { recursive: true });
        writeFileSync(systemPromptFile, instructions, { mode: 0o600 });
        writeFileSync(mcpConfigFile, claudeMcpConfig(handle.url, handle.token), { mode: 0o600 });
      }

      const saved = options.sessions.get(options.threadKey);
      const sameHistory = !!saved && saved.runIds.length === historyRuns.length && saved.runIds.every((id, index) => id === historyRuns[index]);
      let resume = sameHistory ? saved!.sessionId : undefined;
      // Set when Antigravity's model call failed: the same session gets one more try with this note instead of the message.
      let retryPrompt: string | null = null;
      let retriedModelError = false;

      for (let attempt = 0; attempt < 3; attempt++) {
        if (controller.signal.aborted) break;
        const newSessionId = randomUUID();
        const transcript = resume ? "" : forModel(renderTranscript(history));
        const content: Array<Record<string, unknown>> = [];
        if (retryPrompt) content.push({ type: "text", text: retryPrompt });
        else if (transcript) content.push({ type: "text", text: transcript });
        for (const message of retryPrompt ? [] : current) {
          if (message.role !== "user") continue;
          if (message.content) {
            const instructions = message.internalContext === "project_state" && message.content.startsWith("PLAN MODE:");
            content.push({ type: "text", text: instructions ? forModel(message.content) : message.content });
          }
          for (const image of message.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: image.mediaType, data: image.data } });
        }
        if (content.length === 0) content.push({ type: "text", text: "Continue." });

        const driveState: DriveState = {
          contextWindow: options.contextWindow ?? null, startTurn: turn, announced, unclaimed, added, usage, runId,
          inFlightTools: () => inFlightTools,
          setOnToolSettled: (handler) => { onToolSettled = handler; },
        };
        if (backend === "antigravity") {
          const ended = await this.driveAcp(content, controller, driveState, { resume, instructions, url: handle.url, token: handle.token });
          turn = ended.turn;
          if (ended.sessionId) options.sessions.set(options.threadKey, { sessionId: ended.sessionId, runIds: [...historyRuns, runId] });
          if (controller.signal.aborted) break;
          if (ended.yielded) {
            completed = true;
            reason = "completed";
            finalText = "";
            break;
          }
          if (ended.refused) {
            failure = { message: ended.refused, code: "cli_refused" };
            break;
          }
          if (resume && ended.lost) {
            options.sessions.delete(options.threadKey);
            resume = undefined;
            retryPrompt = null;
            continue;
          }
          // Google refused the model's reply (most often one that grew too large) or failed on its side. The session
          // still holds every earlier step, so it carries on once, with a note asking for smaller replies.
          if (ended.modelError && ended.sessionId && !retriedModelError && isRetryableModelError(ended.modelError)) {
            retriedModelError = true;
            resume = ended.sessionId;
            retryPrompt = modelErrorRetryPrompt(ended.modelError);
            continue;
          }
          if (ended.ok) {
            completed = true;
            reason = "completed";
            finalText = ended.text;
          } else {
            failure = acpFailureMessage(ended.error ?? (ended.modelError ? new Error(ended.modelError) : null), ended.stopReason, ended.stderr);
            finalText = failure.message;
          }
          break;
        }

        const child = spawn(options.command.program, [...options.command.args, ...claudeRunArgs({
          model: this.model, effort: this.reasoningEffort, fastMode: this.fastMode, systemPromptFile, mcpConfigFile,
          ...(resume ? { resume } : { sessionId: newSessionId }),
        })], {
          cwd: workDir,
          env: options.env ?? cliEnvironment(process.env, CLAUDE_RUN_ENV),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
        const ended = await this.drive(child, content, controller, driveState);
        turn = ended.turn;
        if (ended.sessionId) {
          // Whatever happens next, the session now holds this run's turn.
          options.sessions.set(options.threadKey, { sessionId: ended.sessionId, runIds: [...historyRuns, runId] });
        }
        if (controller.signal.aborted) break;
        if (ended.yielded) {
          completed = true;
          reason = "completed";
          finalText = "";
          break;
        }
        if (ended.refused) {
          failure = { message: ended.refused, code: "cli_refused" };
          break;
        }
        // A session that no longer exists: start a fresh one from the saved history, once.
        if (resume && !ended.sessionId && !ended.result) {
          options.sessions.delete(options.threadKey);
          resume = undefined;
          continue;
        }
        if (ended.result?.ok) {
          completed = true;
          reason = "completed";
          finalText = ended.result.text.trim();
        } else {
          failure = cliFailureMessage(ended.result, ended.exitCode, ended.stderr);
          finalText = failure.message;
        }
        break;
      }
    } catch (error) {
      if (!isAbortError(error) && !controller.signal.aborted) {
        const text = error instanceof Error ? error.message : String(error);
        failure = { message: /ENOENT/.test(text) ? `${label} could not be started. Check that it is still installed, then try again.` : `${label} could not be started: ${clip(text, 400)}` };
        finalText = failure.message;
      }
    } finally {
      handle?.close();
      try { rmSync(runDir, { recursive: true, force: true }); } catch { /* the token in it has already expired */ }
    }

    if (controller.signal.aborted) {
      completed = false;
      reason = "stopped";
      failure = null;
      finalText = typeof controller.signal.reason === "string" ? controller.signal.reason : "Stopped by user.";
    }
    await cleanupOwned(reason === "stopped" ? finalText : "Run ended; release owned resources.");

    // Every call the model made must have an answer in the saved history.
    const answered = new Set(added.filter((message) => message.role === "tool").map((message) => message.tool_call_id));
    for (const message of [...added]) {
      for (const call of message.role === "assistant" ? message.tool_calls ?? [] : []) {
        if (answered.has(call.id)) continue;
        added.splice(added.indexOf(message) + 1, 0, {
          role: "tool", tool_call_id: call.id, runId,
          tool_outcome: { ok: false, code: "tool_skipped" },
          content: "Not executed: the run ended before this call started.",
        });
      }
    }
    const messages = [...input, ...orderToolResults(added)];
    await runOptions.checkpoint?.(messages).catch(() => undefined);

    if (completed) {
      if (finalText.trim()) {
        turnLog.push({ turn: Math.max(1, turn), durationMs: 0, usage: turnUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }), action: { kind: "final", text: finalText } });
        // The CLI runs its own loop, so there is no finish gate here; the report still says what was proven.
        const report = (runOptions.verification ?? (runOptions.accessMode ? "require" : "off")) === "off" ? null : this.toolRunner.evidence.report();
        if (report) this.emit({ type: "run_report", report });
        this.emit({ type: "final", turn: Math.max(1, turn), text: finalText });
      }
    } else if (failure) {
      turnLog.push({ turn: Math.max(1, turn), durationMs: 0, usage: turnUsage({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }), action: { kind: "error", message: failure.message } });
      this.emit({ type: "run_failure", turn: Math.max(1, turn), message: failure.message, ...(failure.code ? { code: failure.code } : {}) });
    }
    this.emit({ type: "run_end", completed, reason });
    runOptions.signal?.removeEventListener("abort", relayAbort);
    this.activeRun = null;
    this.eventState = null;
    return {
      finalText, messages, iterations: Math.max(1, turn), completed, usage, sessionId: this.sessionId,
      turnLog, wallMs: Date.now() - wallStart, terminationReason: reason,
    };
  }

  /** Turn one program's events into run events. Both programs share it, so the transcript cannot differ between them. */
  private eventHandler(
    state: DriveState,
    progress: DriveProgress,
    controller: AbortController,
    hooks: { stop: () => void; endInput: () => void; source: string; maxOutputTokens: number },
  ): (event: CliEvent) => void {
    const { options } = this;
    return (event: CliEvent) => {
      switch (event.type) {
        case "session": {
          progress.sessionId = event.sessionId || null;
          const foreign = event.tools.filter((tool) => !tool.startsWith(CLAUDE_TOOL_PREFIX));
          if (foreign.length > 0) {
            progress.refused = `Claude Code started with tools Wright did not give it (${foreign.slice(0, 5).join(", ")}), so the run was stopped before anything ran. Update Claude Code, then try again.`;
          } else if (!event.toolServerConnected) {
            progress.refused = "Claude Code could not connect to Wright's Studio tools, so the run was stopped. Try again; if it keeps happening, restart Wright.";
          }
          if (progress.refused) hooks.stop();
          return;
        }
        case "message_start":
          progress.turn++;
          progress.attemptId = randomUUID();
          progress.turnStartedAt = Date.now();
          progress.assistant = null;
          progress.ordinal = 0;
          progress.pending.clear();
          this.emit({ type: "turn_start", turn: progress.turn, maxTurns: Math.max(progress.turn, 64) });
          this.emit({ type: "model_stream_start", turn: progress.turn });
          this.emit({ type: "model_attempt_start", turn: progress.turn, attempt: 1, attemptId: progress.attemptId });
          return;
        case "text_delta":
          this.emit({ type: "assistant_delta", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, text: event.text });
          return;
        case "thinking_delta":
          this.emit({ type: "reasoning_delta", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, text: event.text });
          return;
        case "tool_start":
          progress.pending.set(event.index, { id: event.id, name: event.name, json: "" });
          this.emit({ type: "tool_call_announced", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, queueId: `${progress.attemptId}:${event.index}`, index: event.index });
          this.emit({ type: "tool_call_delta", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, queueId: `${progress.attemptId}:${event.index}`, index: event.index, name: event.name, argumentChars: 0 });
          return;
        case "tool_arguments_delta": {
          const entry = progress.pending.get(event.index);
          if (!entry) return;
          entry.json += event.json;
          const queueId = `${progress.attemptId}:${event.index}`;
          const scriptDraft = projectScriptToolDraft(entry.name, entry.json);
          this.emit({ type: "tool_call_delta", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, queueId, index: event.index, name: entry.name, argumentChars: entry.json.length, scriptDraft });
          // Show the script as it was before an edit streams in, exactly as Wright's own loop does.
          if (options.readScriptSource && scriptDraft?.path && (scriptDraft.operation === "write" || scriptDraft.operation === "patch") && !progress.beforeReads.has(queueId)) {
            progress.beforeReads.add(queueId);
            const atTurn = progress.turn;
            void Promise.resolve().then(() => options.readScriptSource!(scriptDraft.path!, controller.signal)).then((snapshot) => {
              if (snapshot === undefined || controller.signal.aborted) return;
              this.emit({ type: "script_before_source", turn: atTurn, queueId, source: typeof snapshot === "string" ? snapshot : snapshot.source,
                className: typeof snapshot === "string" ? undefined : snapshot.className });
            }).catch(() => undefined);
          }
          return;
        }
        case "block_stop": {
          const entry = progress.pending.get(event.index);
          if (!entry) return;
          progress.pending.delete(event.index);
          state.announced.set(entry.id, { turn: progress.turn, ordinal: ++progress.ordinal });
          let parsed: unknown = {};
          try { parsed = JSON.parse(entry.json || "{}"); } catch { /* matched by name alone */ }
          state.unclaimed.push({ id: entry.id, name: entry.name, json: canonicalJson(parsed) });
          this.emit({ type: "tool_call_ready", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, queueId: `${progress.attemptId}:${event.index}`, index: event.index, toolCallId: entry.id, name: entry.name });
          return;
        }
        case "message_end": {
          const used = turnUsage(event.usage);
          for (const key of Object.keys(used) as Array<keyof TurnUsage>) state.usage[key] += used[key];
          const finishReason = event.stopReason === "tool_use" ? "tool_calls" : event.stopReason === "end_turn" ? "stop" : event.stopReason === "max_tokens" ? "length" : event.stopReason;
          this.emit({ type: "model_stream_end", turn: progress.turn, attempt: 1, attemptId: progress.attemptId, durationMs: Date.now() - progress.turnStartedAt, usage: used, finishReason, ...(event.countsContext === false ? { countsContext: false } : {}) });
          if (event.countsContext !== false && used.promptTokens > 0) {
            const window = state.contextWindow ?? 200_000;
            this.emit({ type: "context_budget", inputTokens: used.promptTokens, maxInputTokens: window, maxOutputTokens: hooks.maxOutputTokens, contextLength: window,
              source: hooks.source, estimated: false, compacted: false, model: this.model, turn: progress.turn, ...(options.routeKey ? { routeKey: options.routeKey } : {}) });
          }
          return;
        }
        case "context":
          state.contextWindow = event.size;
          this.emit({ type: "context_budget", inputTokens: event.used, maxInputTokens: event.size, maxOutputTokens: hooks.maxOutputTokens, contextLength: event.size,
            source: hooks.source, estimated: false, compacted: false, model: this.model, turn: Math.max(1, progress.turn), ...(options.routeKey ? { routeKey: options.routeKey } : {}) });
          return;
        case "assistant": {
          // A CLI may send one message per block; they belong to the same model turn.
          if (!progress.assistant) {
            progress.assistant = { role: "assistant", content: "", runId: state.runId };
            state.added.push(progress.assistant);
          }
          for (const block of event.content) {
            if (block.type === "text") progress.assistant.content = progress.assistant.content ? `${progress.assistant.content}\n\n${block.text}` : block.text;
            else (progress.assistant.tool_calls ??= []).push({ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input) } });
          }
          return;
        }
        case "rate_limit":
          options.onRateLimit?.(event.info);
          return;
        case "result":
          if (this.fastMode && event.fastModeProblem) {
            this.emit({ type: "provider_notice", code: "fast_mode_unavailable", message: event.fastModeProblem });
          }
          progress.result = event;
          if (event.contextWindow) state.contextWindow = event.contextWindow;
          // The turn is over: closing its input lets the program exit.
          hooks.endInput();
          return;
      }
    };
  }

  /** Feed one Claude Code child its request and turn its output into run events until it exits. */
  private async drive(
    child: ChildProcess,
    content: Array<Record<string, unknown>>,
    controller: AbortController,
    state: DriveState,
  ): Promise<{ turn: number; sessionId: string | null; result: Extract<CliEvent, { type: "result" }> | null; exitCode: number | null; stderr: string; refused: string | null; yielded: boolean }> {
    const progress = newProgress(state.startTurn);
    let stderr = "";

    const write = (value: unknown) => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) child.stdin.write(`${JSON.stringify(value)}\n`);
    };
    child.stdin?.on("error", () => undefined);
    child.stderr?.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL); });

    let killTimer: NodeJS.Timeout | null = null;
    let yieldTimer: NodeJS.Timeout | null = null;
    let yielded = false;
    let inModelTurn = false;
    let turnFinished = false;
    let turnToolCalls = 0;
    let completedTurnTools = 0;
    const triggerYield = () => {
      if (yielded || controller.signal.aborted) return;
      yielded = true;
      if (yieldTimer) { clearTimeout(yieldTimer); yieldTimer = null; }
      write({ type: "control_request", request_id: `wright-stop-${randomUUID()}`, request: { subtype: "interrupt" } });
      killTimer ??= setTimeout(() => child.kill(), 1_500);
    };
    const maybeScheduleYield = () => {
      if (yielded || controller.signal.aborted || !this.activeRun?.yieldRequested) return;
      if (inModelTurn || !turnFinished || state.inFlightTools() > 0) return;
      if (turnToolCalls === 0 || completedTurnTools < turnToolCalls) return;
      yieldTimer ??= setTimeout(triggerYield, 200);
    };
    const onAbort = () => {
      // Ask it to stop cleanly so the session stays resumable, then insist.
      if (yieldTimer) { clearTimeout(yieldTimer); yieldTimer = null; }
      write({ type: "control_request", request_id: `wright-stop-${randomUUID()}`, request: { subtype: "interrupt" } });
      killTimer ??= setTimeout(() => child.kill(), 1_500);
    };
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
    if (this.activeRun) this.activeRun.onYield = maybeScheduleYield;
    state.setOnToolSettled(() => {
      completedTurnTools++;
      maybeScheduleYield();
    });

    const handle = this.eventHandler(state, progress, controller, {
      stop: () => child.kill(), endInput: () => child.stdin?.end(), source: "Claude Code", maxOutputTokens: 32_000,
    });

    write({ type: "user", message: { role: "user", content } });
    let sent = { model: this.model, effort: this.reasoningEffort, fastMode: this.fastMode };
    const live = () => {
      const want = { model: this.model, effort: this.reasoningEffort, fastMode: this.fastMode };
      const requests = claudeSwitchRequests(sent, want);
      if (!requests.length || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      for (const request of requests) write({ type: "control_request", request_id: `wright-switch-${randomUUID()}`, request });
      if (sent.model !== want.model || sent.effort !== want.effort) this.emitSwitch();
      sent = want;
    };
    this.live = live;
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
    lines.on("line", (line) => {
      if (!line.trim()) return;
      for (const event of translateClaudeLine(line)) {
        if (yielded) {
          if (event.type === "session" && event.sessionId) progress.sessionId = event.sessionId;
          else if (event.type === "result") child.stdin?.end();
          continue;
        }
        if (event.type === "message_start") {
          if (progress.turn >= 1 && this.activeRun?.yieldRequested) {
            triggerYield();
            continue;
          }
          inModelTurn = true;
          turnFinished = false;
          turnToolCalls = 0;
          completedTurnTools = 0;
        } else if (event.type === "block_stop") {
          turnToolCalls++;
        } else if (event.type === "message_end") {
          inModelTurn = false;
          turnFinished = true;
        }
        try { handle(event); } catch { /* one bad event must not end the run */ }
        if (event.type === "message_end") maybeScheduleYield();
      }
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    }).finally(() => {
      if (this.live === live) this.live = null;
      if (this.activeRun?.onYield === maybeScheduleYield) this.activeRun.onYield = undefined;
      state.setOnToolSettled(null);
      if (yieldTimer) clearTimeout(yieldTimer);
      if (killTimer) clearTimeout(killTimer);
      controller.signal.removeEventListener("abort", onAbort);
      lines.close();
    });
    return { turn: progress.turn, sessionId: progress.sessionId, result: progress.result, exitCode, stderr, refused: progress.refused, yielded };
  }

  /**
   * One prompt through `agy acp`: open or resume the chat's session with
   * Wright's tool server and instructions, pick the model and thinking level,
   * send the request and turn the session's updates into run events.
   */
  private async driveAcp(
    content: Array<Record<string, unknown>>,
    controller: AbortController,
    state: DriveState,
    session: { resume?: string; instructions: string; url: string; token: string },
  ): Promise<{ turn: number; sessionId: string | null; ok: boolean; text: string; error: unknown; modelError: string | null; stopReason: string | null; stderr: string; refused: string | null; lost: boolean; yielded: boolean }> {
    const { options } = this;
    const progress = newProgress(state.startTurn);
    const paths = antigravityPaths(options.dataDir);
    const translator = new AcpTranslator(paths);
    let connection: AcpConnection | null = null;
    let sessionId: string | null = null;
    let stopReason: string | null = null;
    let error: unknown = null;
    let lost = false;
    let killTimer: NodeJS.Timeout | null = null;
    let yieldTimer: NodeJS.Timeout | null = null;
    let yielded = false;
    let turnToolsCompleted = false;

    const stop = () => {
      if (yieldTimer) { clearTimeout(yieldTimer); yieldTimer = null; }
      if (sessionId) connection?.notify("session/cancel", { sessionId });
      killTimer ??= setTimeout(() => connection?.child.kill(), 3_000);
    };
    const triggerYield = () => {
      if (yielded || controller.signal.aborted) return;
      yielded = true;
      stop();
    };
    const maybeScheduleYield = () => {
      if (yielded || controller.signal.aborted || !this.activeRun?.yieldRequested) return;
      if (!turnToolsCompleted || state.inFlightTools() > 0) return;
      yieldTimer ??= setTimeout(triggerYield, 250);
    };
    const handle = this.eventHandler(state, progress, controller, { stop, endInput: () => undefined, source: "Antigravity", maxOutputTokens: 65_536 });
    const feed = (events: CliEvent[]) => {
      for (const event of events) {
        if (yielded) break;
        if (event.type === "message_start") {
          if (progress.turn >= 1 && this.activeRun?.yieldRequested) {
            triggerYield();
            break;
          }
          turnToolsCompleted = false;
        }
        try { handle(event); } catch { /* one bad event must not end the run */ }
      }
    };

    connection = startAntigravity(options.command, paths, {
      env: options.env ?? cliEnvironment(),
      handlers: {
        onUpdate: (update) => {
          feed(translator.update(update));
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
            if (update.status === "completed" || update.status === "failed") {
              turnToolsCompleted = true;
              maybeScheduleYield();
            }
          }
          const risky = translator.foreign.find((tool) => tool.risky);
          if (risky && !progress.refused) {
            process.stderr.write(`[antigravity] refused run=${state.runId} tool=${risky.name}${risky.detail ? ` reason=${risky.detail}` : ""}\n`);
            const detail = risky.detail ? SESSION_FILE_REASON_TEXT[risky.detail] : undefined;
            progress.refused = risky.name === AGY_VIEW_TOOL
              ? `Antigravity tried to open a file that is not a picture from one of Wright's tools, so the run was stopped${detail ? ` (${detail})` : ""}.`
              : `Antigravity started a tool Wright did not give it (${risky.name}), so the run was stopped. Update the Antigravity CLI, then try again.`;
            stop();
          }
        },
        // Wright's own tools are allowed here and meet Wright's approval rules when the call arrives, and the file viewer
        // may open what agy saved for the session (a tool's picture); anything else is refused.
        onPermission: (params) => {
          const call = (params.toolCall ?? {}) as Record<string, unknown>;
          const name = typeof call.name === "string" ? call.name : typeof call.title === "string" ? call.title : "";
          const choices = Array.isArray(params.options) ? params.options as Array<Record<string, unknown>> : [];
          const pick = (kind: string) => {
            const id = choices.find((choice) => choice.kind === kind)?.optionId;
            return typeof id === "string" ? id : null;
          };
          const allowed = name.startsWith(AGY_TOOL_PREFIX) || isSessionFile(paths, { ...call, name });
          return allowed && !controller.signal.aborted && !yielded && !progress.refused ? pick("allow_once") : pick("reject_once");
        },
      },
    });
    const onAbort = () => stop();
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });

    try {
      await connection.request("initialize", acpInitializeParams(), 60_000);
      const opening = { cwd: paths.work, mcpServers: [acpToolServer(session.url, session.token)], _meta: acpSessionMeta(session.instructions) };
      let opened: Record<string, unknown> | null = null;
      if (session.resume) {
        opened = await connection.request("session/resume", { ...opening, sessionId: session.resume }, 60_000).catch((failure: unknown) => {
          // A session Antigravity no longer has: the run starts a fresh one from the saved history.
          if (isAuthError(failure) || controller.signal.aborted) throw failure;
          lost = true;
          return null;
        });
        if (opened) sessionId = session.resume;
      } else {
        const created = await connection.request("session/new", opening, 60_000);
        opened = created;
        sessionId = typeof created.sessionId === "string" ? created.sessionId : null;
        if (!sessionId) throw new AcpError(-32603, "Antigravity did not open a session.");
      }
      progress.sessionId = sessionId;
      if (opened && sessionId && !controller.signal.aborted) {
        let applied: { model: string; reasoningEffort?: ReasoningEffort } = { model: this.model, reasoningEffort: this.reasoningEffort };
        const chosen = await connection.request("session/set_config_option", { sessionId, configId: "model", value: applied.model }, 30_000);
        let levels = thoughtLevels(chosen);
        if (applied.reasoningEffort && levels.includes(applied.reasoningEffort)) {
          await connection.request("session/set_config_option", { sessionId, configId: "thought_level", value: applied.reasoningEffort }, 30_000);
        }
        const open = { connection, sessionId };
        let queue = Promise.resolve();
        const live = () => {
          queue = queue.then(async () => {
            const want = { model: this.model, reasoningEffort: this.reasoningEffort, label: this.label };
            if (controller.signal.aborted || (want.model === applied.model && want.reasoningEffort === applied.reasoningEffort)) return;
            try {
              if (want.model !== applied.model) {
                levels = thoughtLevels(await open.connection.request("session/set_config_option", { sessionId: open.sessionId, configId: "model", value: want.model }, 30_000));
                applied = { model: want.model };
              }
              if (want.reasoningEffort && levels.includes(want.reasoningEffort)) {
                await open.connection.request("session/set_config_option", { sessionId: open.sessionId, configId: "thought_level", value: want.reasoningEffort }, 30_000);
              }
              applied = want;
              this.emitSwitch(want);
            } catch {
              if (this.live === live) {
                this.emit({ type: "provider_notice", code: "model_switch_deferred",
                  message: "Antigravity kept its model for the rest of this message. Your new choice applies from the next one." });
              }
            }
          });
        };
        this.live = live;
        if (this.activeRun) this.activeRun.onYield = maybeScheduleYield;
        state.setOnToolSettled(maybeScheduleYield);
        live();
        if (!controller.signal.aborted && !this.activeRun?.yieldRequested) {
          const answer = await connection.request("session/prompt", { sessionId, prompt: acpPrompt(content) });
          stopReason = typeof answer.stopReason === "string" ? answer.stopReason : null;
          // Feed any pending closing events from the finished iteration (even if we yielded after it).
          for (const event of translator.finish(stopReason, acpUsage(answer.usage))) {
            try { handle(event); } catch { /* one bad event must not end the run */ }
          }
        } else if (this.activeRun?.yieldRequested && !controller.signal.aborted) {
          yielded = true;
        }
      }
    } catch (failure) {
      error = failure;
      for (const event of translator.finish(null, acpUsage(undefined))) {
        try { handle(event); } catch { /* one bad event must not end the run */ }
      }
    } finally {
      this.live = null;
      if (this.activeRun?.onYield === maybeScheduleYield) this.activeRun.onYield = undefined;
      state.setOnToolSettled(null);
      if (yieldTimer) clearTimeout(yieldTimer);
      controller.signal.removeEventListener("abort", onAbort);
      await connection.close(3_000);
      if (killTimer) clearTimeout(killTimer);
    }
    return {
      turn: progress.turn, sessionId, ok: !error && !progress.refused && !translator.modelError && stopReason === "end_turn", text: translator.finalText,
      error, modelError: translator.modelError, stopReason, stderr: connection.stderr, refused: progress.refused, lost, yielded,
    };
  }
}

interface DriveState {
  contextWindow: number | null;
  startTurn: number;
  announced: Map<string, { turn: number; ordinal: number }>;
  unclaimed: Array<{ id: string; name: string; json: string }>;
  added: Message[];
  usage: UsageTotals;
  runId: string;
  inFlightTools: () => number;
  setOnToolSettled: (handler: (() => void) | null) => void;
}

/** What one program's run has produced so far. */
interface DriveProgress {
  turn: number;
  attemptId: string;
  turnStartedAt: number;
  sessionId: string | null;
  result: Extract<CliEvent, { type: "result" }> | null;
  refused: string | null;
  assistant: Message | null;
  ordinal: number;
  pending: Map<number, { id: string; name: string; json: string }>;
  beforeReads: Set<string>;
}

function newProgress(turn: number): DriveProgress {
  return { turn, attemptId: "", turnStartedAt: Date.now(), sessionId: null, result: null, refused: null, assistant: null, ordinal: 0, pending: new Map(), beforeReads: new Set() };
}

/** The thinking levels the session's current model offers, from a `configOptions` answer. */
function thoughtLevels(answer: Record<string, unknown>): string[] {
  const options = Array.isArray(answer.configOptions) ? answer.configOptions as Array<Record<string, unknown>> : [];
  const thought = options.find((option) => option.id === "thought_level");
  return Array.isArray(thought?.options) ? (thought.options as Array<{ value?: unknown }>).flatMap((option) => typeof option.value === "string" ? [option.value] : []) : [];
}

/** The request's blocks in ACP's shape: text, and pictures as base64 with their type. */
function acpPrompt(content: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return content.flatMap((block): Array<Record<string, unknown>> => {
    if (block.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
    const source = block.source as { media_type?: unknown; data?: unknown } | undefined;
    if (block.type === "image" && typeof source?.media_type === "string" && typeof source.data === "string") return [{ type: "image", mimeType: source.media_type, data: source.data }];
    return [];
  });
}

/**
 * Put each tool result directly after the assistant message that asked for
 * it. Results are recorded as calls finish, which can be after the model's
 * next message has already begun to arrive.
 */
function orderToolResults(added: Message[]): Message[] {
  const results = new Map<string, Message>();
  for (const message of added) if (message.role === "tool" && message.tool_call_id) results.set(message.tool_call_id, message);
  const ordered: Message[] = [];
  const placed = new Set<Message>();
  for (const message of added) {
    if (message.role === "tool") continue;
    ordered.push(message);
    for (const call of message.tool_calls ?? []) {
      const result = results.get(call.id);
      if (result && !placed.has(result)) {
        ordered.push(result);
        placed.add(result);
      }
    }
  }
  // A result whose call never appeared in a model message is left out: a provider
  // rejects a result that answers nothing, and that would break the chat for good.
  return ordered;
}

/** JSON with sorted keys, so the same arguments compare equal whatever order they were written in. */
function canonicalJson(value: unknown): string {
  const sort = (input: unknown): unknown => Array.isArray(input) ? input.map(sort)
    : input && typeof input === "object" ? Object.fromEntries(Object.keys(input as Record<string, unknown>).sort().map((key) => [key, sort((input as Record<string, unknown>)[key])]))
    : input;
  return JSON.stringify(sort(value));
}
