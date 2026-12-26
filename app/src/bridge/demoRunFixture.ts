/** Opt-in local fixture for exercising streaming, queueing, cancellation and
 * failures in the browser without a provider or Studio account. */
import type { AgentEvent, AgentEventPayload, ToolResult } from "@/protocol/agentEvents";
import type { HostCommand, HostEvent, PersistedThreadEvent, QueueEntry } from "@/protocol/messages";
import { demoDevForumEvidence } from "./demoDevForumFixture";

interface ActiveRun { threadId: string; runId: string; sequence: number; timer: number | null; stopping: boolean }

export class DemoRunFixture {
  /** One stream per chat: chats run side by side, like the real host. */
  private readonly actives = new Map<string, ActiveRun>();
  private queue: QueueEntry[] = [];
  private next = 0;
  constructor(private emit: (event: HostEvent) => void,
    private persist: (threadId: string, record: PersistedThreadEvent) => void,
    private projectId: string, private getModel: () => string,
    /** Another chat to name in the sharing notices, if there is one. */
    private otherThread: (threadId: string) => string | undefined = () => undefined) {}

  handle(command: HostCommand): boolean {
    if (command.type === "run") {
      if (this.actives.has(command.threadId) && command.mode === "queue") {
        this.queue.push({ queueId: `demo-queue-${++this.next}`, threadId: command.threadId, projectId: this.projectId,
          text: command.text, references: command.references, status: "queued", enqueuedAt: Date.now() });
        this.emitQueue(); this.ack(command.id);
      } else if (this.actives.has(command.threadId)) {
        // A plain send to a busy chat redirects it: ahead of its own queue.
        const first = this.queue.findIndex((entry) => entry.threadId === command.threadId);
        const entry: QueueEntry = { queueId: `demo-queue-${++this.next}`, threadId: command.threadId, projectId: this.projectId,
          text: command.text, references: command.references, status: "queued", enqueuedAt: Date.now() };
        if (first >= 0) this.queue.splice(first, 0, entry); else this.queue.push(entry);
        this.emitQueue(); this.ack(command.id); this.stop(command.threadId);
      } else { this.ack(command.id); this.start(command.threadId, command.text, command.references); }
      return true;
    }
    if (command.type === "stop") { this.ack(command.id); this.stop(command.threadId); return true; }
    if (command.type === "cancel_queued" || command.type === "send_queued_now") {
      const index = this.queue.findIndex((entry) => entry.queueId === command.queueId);
      if (index < 0) { this.emit({ type: "ack", id: command.id, ok: false, error: "Message already started." }); return true; }
      const [entry] = this.queue.splice(index, 1);
      if (command.type === "send_queued_now") {
        const first = this.queue.findIndex((queued) => queued.threadId === entry!.threadId);
        if (first >= 0) this.queue.splice(first, 0, entry!); else this.queue.push(entry!);
        if (this.actives.has(entry!.threadId)) this.stop(entry!.threadId); else this.startNext(entry!.threadId);
      }
      this.emitQueue(); this.ack(command.id); return true;
    }
    return false;
  }
  private ack(id: string) { this.emit({ type: "ack", id, ok: true, data: { demo: true, readOnly: true } }); }
  private emitQueue() { this.emit({ type: "queue", entries: [...this.queue] }); }
  private emitRuns() {
    this.emit({ type: "run_state", runs: [...this.actives.values()].map((run) => ({ threadId: run.threadId, runId: run.runId, status: "running" as const })) });
  }
  private startNext(threadId: string) {
    const index = this.queue.findIndex((entry) => entry.threadId === threadId);
    if (index < 0) return;
    const [next] = this.queue.splice(index, 1);
    this.emitQueue();
    this.start(next!.threadId, next!.text, next!.references);
  }
  switchModel(threadId: string | undefined, payload: Extract<AgentEventPayload, { type: "model_switch" }>) {
    const active = threadId ? this.actives.get(threadId) : undefined;
    if (active) this.agentFor(active, payload);
  }
  private agentFor(active: ActiveRun, payload: AgentEventPayload) {
    if (this.actives.get(active.threadId) !== active) return;
    const event: AgentEvent = { sessionId: "demo-stream", runId: active.runId, sequence: ++active.sequence, timestamp: Date.now(), ...payload };
    this.persist(active.threadId, { kind: "agent", event });
    this.emit({ type: "agent", threadId: active.threadId, event });
  }
  private start(threadId: string, text: string, references?: QueueEntry["references"]) {
    const runId = `demo-stream-${++this.next}`;
    const record = { kind: "user" as const, runId, text, references, timestamp: Date.now() };
    this.persist(threadId, record);
    this.emit({ type: "user_message", threadId, ...record });
    const active: ActiveRun = { threadId, runId, sequence: 0, timer: null, stopping: false };
    this.actives.set(threadId, active);
    this.emitRuns();
    const run = {
      agent: (payload: AgentEventPayload) => this.agentFor(active, payload),
      finish: (reason: "stopped" | "provider_incomplete" | "completed") => this.finish(active, reason),
    };
    run.agent({ type: "run_start", model: this.getModel(), reasoningEffort: "high" });
    run.agent({ type: "turn_start", turn: 1, maxTurns: 8 });
    const attempt = { turn: 1, attempt: 1, attemptId: `${runId}-attempt` };
    run.agent({ type: "model_attempt_start", ...attempt });
    if (/devforum/i.test(text)) {
      const name = "search_devforum", params = {query: "raycast filtering", solvedOnly: true};
      run.agent({type: "tool_call_announced", ...attempt, queueId: "forum-search-queue", index: 0});
      run.agent({type: "tool_call_delta", ...attempt, queueId: "forum-search-queue", index: 0, name, argumentChars: 55});
      run.agent({type: "tool_call_ready", ...attempt, queueId: "forum-search-queue", index: 0, toolCallId: "forum-search", name});
      run.agent({type: "tool_start", turn: 1, toolCallId: "forum-search", ordinal: 1, name, params});
      active.timer = window.setTimeout(() => {
        const result: ToolResult = /unavailable/i.test(text) ? {ok: false, code: "devforum_access_denied", error: "DevForum denied anonymous access. Try again later or open a public source."}
          : {ok: true, display: "Local DevForum preview fixture.", data: demoDevForumEvidence("search", /empty/i.test(text))};
        run.agent({type: "tool_end", turn: 1, toolCallId: "forum-search", ordinal: 1, name, params, ok: result.ok, durationMs: 3500, preview: "Local DevForum preview", result});
        if (!result.ok || /empty/i.test(text)) {run.agent({type: "final", turn: 1, text: "Local preview completed."}); run.finish("completed"); return;}
        const topicParams = {topicId: 2006620};
        run.agent({type: "tool_call_announced", ...attempt, queueId: "forum-topic-queue", index: 1});
        run.agent({type: "tool_call_delta", ...attempt, queueId: "forum-topic-queue", index: 1, name: "read_devforum_topic", argumentChars: 20});
        run.agent({type: "tool_call_ready", ...attempt, queueId: "forum-topic-queue", index: 1, toolCallId: "forum-topic", name: "read_devforum_topic"});
        run.agent({type: "tool_start", turn: 1, toolCallId: "forum-topic", ordinal: 2, name: "read_devforum_topic", params: topicParams});
        active.timer = window.setTimeout(() => {
          run.agent({type: "tool_end", turn: 1, toolCallId: "forum-topic", ordinal: 2, name: "read_devforum_topic", params: topicParams, ok: true, durationMs: 3500, preview: "Local topic preview", result: {ok: true, display: "Local DevForum topic preview.", data: demoDevForumEvidence("topic")}});
          run.agent({type: "final", turn: 1, text: "Local UI preview completed. These fixture excerpts demonstrate public source links, solution labels and incomplete-read notices."}); run.finish("completed");
        }, 3500);
      }, 3500);
    } else if (/\bwait\b/i.test(text)) {
      const name = "wait", params = { seconds: 8, reason: "for the map to load" };
      run.agent({ type: "assistant_delta", ...attempt, text: "Letting the map load before reading it." });
      run.agent({ type: "tool_call_announced", ...attempt, queueId: "wait-queue", index: 0 });
      run.agent({ type: "tool_call_delta", ...attempt, queueId: "wait-queue", index: 0, name, argumentChars: 48 });
      run.agent({ type: "tool_call_ready", ...attempt, queueId: "wait-queue", index: 0, toolCallId: "demo-wait", name });
      run.agent({ type: "tool_start", turn: 1, toolCallId: "demo-wait", ordinal: 1, name, params });
      active.timer = window.setTimeout(() => {
        const result: ToolResult = { ok: true, display: "Waited 8 s for the map to load.\nWhile waiting the playtest printed 1 warning:\n  [6.2s][WRN] Infinite yield possible on 'Workspace:WaitForChild(\"Lobby\")'",
          data: { requestedSeconds: 8, waitedSeconds: 8, endedBecause: "time", budgetLeftSeconds: 292, errors: 0, warnings: 1 } };
        run.agent({ type: "tool_end", turn: 1, toolCallId: "demo-wait", ordinal: 1, name, params, ok: true, durationMs: 8_000, preview: result.ok ? result.display : "", result });
        run.agent({ type: "final", turn: 1, text: "The map loaded; one warning came up while it did." });
        run.finish("completed");
      }, 8_000);
    } else if (/overlap|waiting/i.test(text)) {
      const other = this.otherThread(threadId);
      const operationId = `demo:${runId}:edit`;
      run.agent({ type: "assistant_delta", ...attempt, text: "Updating the door in this local preview." });
      if (/waiting/i.test(text)) {
        this.emit({ type: "studio", threadId, runId, event: { type: "waiting_for_turn", operationId, command: "set_property",
          reason: /playtest/i.test(text) ? "playtest" : "edit", heldByRun: null, heldByThreadId: other } });
      }
      active.timer = window.setTimeout(() => {
        this.emit({ type: "studio", threadId, runId, event: { type: "sent", commandId: "demo", operationId, command: "set_property" } });
        if (/overlap/i.test(text)) {
          const event = { type: "edit_overlap" as const, operationId, command: "set_property", paths: ["Workspace.Door"], otherRuns: [], otherThreadIds: other ? [other] : [] };
          this.persist(threadId, { kind: "studio", runId, toolCallId: "", event });
          this.emit({ type: "studio", threadId, runId, event });
        }
        run.agent({ type: "final", turn: 1, text: "Updated the door." });
        run.finish("completed");
      }, /waiting/i.test(text) ? 6_000 : 1_200);
    } else if (/compact/i.test(text)) {
      const budget = {type: "context_budget" as const, maxInputTokens: 982_000, maxOutputTokens: 16_000,
        contextLength: 1_000_000, compactAtTokens: 800_000, source: "Local preview fixture", estimated: true, model: this.getModel(), turn: 1,
        // "compact expired" shows the meter once the provider's cache has lapsed.
        cacheTtlMs: /expired/i.test(text) ? 1 : 300_000};
      run.agent({...budget, inputTokens: 800_000, compacted: false});
      run.agent({type: "context_compaction", phase: "start"});
      active.timer = window.setTimeout(() => {
        run.agent({type: "context_compaction", phase: "end", outcome: "completed", strategy: "summary"});
        run.agent({...budget, inputTokens: 520_000, compacted: true});
        run.agent({type: "assistant_delta", ...attempt, text: "Older context was condensed. Continuing with the current task."});
        run.agent({type: "model_stream_end", ...attempt, durationMs: 900, finishReason: "stop", usage: {promptTokens: 520_000, cachedTokens: 468_000,
          cacheWriteTokens: 31_000, completionTokens: 1_840, reasoningTokens: 0, totalTokens: 521_840, costUsd: 0.2731}});
        run.agent({type: "final", turn: 1, text: "Older context was condensed. Continuing with the current task."});
        run.finish("completed");
      }, 10_000);
    } else if (/multi/i.test(text)) {
      run.agent({ type: "assistant_delta", ...attempt, text: "Creating the platforms." });
      run.agent({ type: "tool_call_announced", ...attempt, queueId: runId, index: 0 });
      run.agent({ type: "tool_call_delta", ...attempt, queueId: runId, index: 0, name: "multi", argumentChars: 320 });
      run.agent({ type: "tool_call_ready", ...attempt, queueId: runId, index: 0, toolCallId: "multi", name: "multi" });
      const params = { label: "Build platforms", code: "[redacted]" };
      run.agent({ type: "tool_start", turn: 1, toolCallId: "multi", ordinal: 1, name: "multi", params });
      const calls = [
        { name: "get_studio_mode", params: {}, result: { ok: true, display: "Studio is connected in edit mode.", data: { mode: "edit" } } },
        { name: "create_instance", params: { className: "Folder", parentPath: "Workspace", properties: { Name: "Platforms" } }, result: { ok: true, display: "Created Workspace.Platforms", data: { path: "Workspace.Platforms", className: "Folder" } } },
        ...Array.from({ length: 5 }, (_, i) => ({ name: "create_instance", params: { className: "Part", parentPath: "Workspace.Platforms", properties: { Name: `Platform${i + 1}`, Anchored: true, Size: [8, 1, 8], Position: [i * 10, 5, 0] } }, result: { ok: true, display: `Created Platform${i + 1}`, data: { path: `Workspace.Platforms.Platform${i + 1}`, className: "Part" } } })),
      ];
      let step = 0;
      active.timer = window.setInterval(() => {
        const index = Math.floor(step / 2);
        const child = calls[index];
        if (!child) return;
        const childContext = { turn: 1, parentToolCallId: "multi", toolCallId: `multi-child-${index}`, ordinal: index + 1, name: child.name, params: child.params };
        if (step++ % 2 === 0) {
          run.agent({ type: "tool_start", ...childContext });
          return;
        }
        const fail = /fail/i.test(text) && index === 3;
        const errorMessage = /path/i.test(text)
          ? "Instance not found: /Workspace/2:Platforms\nOperation ID: demo-run:demo-operation\nCommand ID: demo-command\nUndo: single/cancelled"
          : "Position could not be verified.";
        const result: ToolResult = fail ? { ok: false, error: errorMessage } : child.result as ToolResult;
        run.agent({ type: "tool_end", ...childContext, ok: result.ok, durationMs: 250, preview: result.ok ? result.display : result.error, result });
        if (fail || index === calls.length - 1) {
          const groupResult: ToolResult = fail ? { ok: false, error: `${errorMessage}\n3 calls completed; earlier changes remain applied.` }
            : { ok: true, display: "Created five platforms.", data: { successCount: calls.length, value: { path: "Workspace.Platforms" } } };
          run.agent({ type: "tool_end", turn: 1, toolCallId: "multi", ordinal: 1, name: "multi", params, ok: groupResult.ok, durationMs: 3500, preview: groupResult.ok ? groupResult.display : groupResult.error, result: groupResult });
          const answer = fail ? "Created the folder and one platform." : "Created five platforms in [@Platforms](studio:Workspace.Platforms).";
          run.agent({ type: "final", turn: 1, text: answer });
          run.finish("completed");
        }
      }, 250);
    } else if (/tool|fail/i.test(text)) {
      run.agent({ type: "assistant_delta", ...attempt, text: "Preparing a UI tree in this local preview." });
      run.agent({ type: "tool_call_announced", ...attempt, queueId: runId, index: 0 });
      let chars = 1;
      active.timer = window.setInterval(() => {
        run.agent({ type: "tool_call_delta", ...attempt, queueId: runId, index: 0, name: "create_ui_tree", argumentChars: chars += 100 });
        if (/fail/i.test(text) && chars > 400) run.finish("provider_incomplete");
      }, 90);
    } else {
      const initial = Array.from({ length: 180 }, (_, i) => `**Step ${i + 1}:**\nReviewing the existing interface. ${"Keep references, Markdown, disclosures, and scrolling responsive. ".repeat(9)}`).join("\n\n");
      run.agent({ type: "reasoning_delta", ...attempt, text: `${initial}\n\nContinuing the live reasoning trace: ` });
      active.timer = window.setInterval(() => run.agent({ type: "reasoning_delta", ...attempt, text: "more reasoning " }), 60);
    }
  }
  private stop(threadId: string) {
    const active = this.actives.get(threadId);
    if (!active || active.stopping) return;
    active.stopping = true;
    if (active.timer !== null) window.clearInterval(active.timer);
    active.timer = window.setTimeout(() => this.finish(active, "stopped"), 700);
  }
  private finish(active: ActiveRun, reason: "stopped" | "provider_incomplete" | "completed") {
    if (this.actives.get(active.threadId) !== active) return;
    if (active.timer !== null) window.clearInterval(active.timer);
    if (reason === "provider_incomplete") this.agentFor(active, { type: "run_failure", turn: 1, message: "The demo provider ended while preparing tool arguments. No Studio operation was dispatched." });
    this.agentFor(active, { type: "run_end", completed: reason === "completed", reason });
    this.actives.delete(active.threadId);
    this.emitRuns();
    this.startNext(active.threadId);
  }
}
