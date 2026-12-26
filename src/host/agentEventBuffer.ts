import type { AgentEvent } from "../agent/agent.js";

type Sink = (event: AgentEvent) => void;

/**
 * Provider SDKs commonly emit one event per token. Forwarding each token
 * separately makes persistence, IPC, React, and Markdown repeat the same
 * work. This buffer preserves ordering and exact text while limiting
 * incremental traffic. Lifecycle events always flush pending output first.
 */
export class AgentEventBuffer {
  private pending: AgentEvent | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly sink: Sink,
    private readonly delayMs = 30,
  ) {}

  push(event: AgentEvent): void {
    if (!isIncremental(event)) {
      this.flush();
      this.sink(event);
      return;
    }

    if (this.pending) {
      const merged = mergeIncremental(this.pending, event);
      if (merged) {
        this.pending = merged;
        return;
      }
      this.flush();
    }

    this.pending = event;
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.pending) return;
    const event = this.pending;
    this.pending = null;
    this.sink(event);
  }
}

function isIncremental(event: AgentEvent): boolean {
  return event.type === "assistant_delta" ||
    event.type === "reasoning_delta" ||
    event.type === "tool_call_delta";
}

function mergeIncremental(previous: AgentEvent, next: AgentEvent): AgentEvent | null {
  if (
    (next.type === "assistant_delta" || next.type === "reasoning_delta") &&
    previous.type === next.type &&
    previous.runId === next.runId &&
    previous.attemptId === next.attemptId
  ) {
    return { ...next, text: previous.text + next.text };
  }

  // Tool-call progress is cumulative, so only the newest preview is useful.
  if (
    next.type === "tool_call_delta" &&
    previous.type === "tool_call_delta" &&
    previous.runId === next.runId &&
    previous.queueId === next.queueId
  ) {
    return next;
  }

  return null;
}
