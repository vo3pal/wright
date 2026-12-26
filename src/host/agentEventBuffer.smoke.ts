import type { AgentEvent } from "../agent/agent.js";
import { AgentEventBuffer } from "./agentEventBuffer.js";

let failed = false;
function check(label: string, condition: boolean): void {
  if (condition) {
    console.log(`  ok   - ${label}`);
  } else {
    failed = true;
    console.error(`  FAIL - ${label}`);
  }
}

function context(sequence: number) {
  return {
    sessionId: "session-performance",
    runId: "run-performance",
    sequence,
    timestamp: 1_000 + sequence,
  };
}

const received: AgentEvent[] = [];
const buffer = new AgentEventBuffer((event) => received.push(event), 10_000);

buffer.push({
  ...context(1),
  type: "assistant_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  text: "Hello",
});
buffer.push({
  ...context(2),
  type: "assistant_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  text: " world",
});
buffer.push({
  ...context(3),
  type: "assistant_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  text: ".",
});
buffer.flush();

check("text deltas are forwarded as one exact chunk", received.length === 1 && received[0]?.type === "assistant_delta" && received[0].text === "Hello world.");
check("a merged delta keeps the newest event metadata", received[0]?.sequence === 3 && received[0]?.timestamp === 1_003);

buffer.push({
  ...context(4),
  type: "tool_call_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  queueId: "attempt-1:0",
  index: 0,
  name: "create_script",
  argumentChars: 12,
  scriptDraft: { kind: "script", operation: "create", revision: 12, complete: false, name: "LiveScript", source: "local" },
});
buffer.push({
  ...context(5),
  type: "tool_call_delta",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  queueId: "attempt-1:0",
  index: 0,
  name: "create_script",
  argumentChars: 24,
  scriptDraft: { kind: "script", operation: "create", revision: 24, complete: false, name: "LiveScript", source: "local x" },
});
buffer.push({
  ...context(6),
  type: "tool_call_ready",
  turn: 1,
  attempt: 1,
  attemptId: "attempt-1",
  queueId: "attempt-1:0",
  index: 0,
  toolCallId: "call-1",
  name: "write_script",
});

check(
  "cumulative tool drafts keep only their newest frame",
  received[1]?.type === "tool_call_delta" &&
    received[1].argumentChars === 24 &&
    received[1].scriptDraft?.source === "local x",
);
check("lifecycle events flush progress first and preserve order", received[2]?.type === "tool_call_ready");

const burst: AgentEvent[] = [];
const burstBuffer = new AgentEventBuffer((event) => burst.push(event), 10_000);
const startedAt = performance.now();
for (let sequence = 1; sequence <= 10_000; sequence += 1) {
  burstBuffer.push({
    ...context(sequence),
    type: "reasoning_delta",
    turn: 1,
    attempt: 1,
    attemptId: "long-reasoning",
    text: "x",
  });
}
burstBuffer.flush();
const elapsedMs = performance.now() - startedAt;

check("a 10,000-delta reasoning burst becomes one exact event", burst.length === 1 && burst[0]?.type === "reasoning_delta" && burst[0].text.length === 10_000);
console.log(`  info - buffered 10,000 deltas in ${elapsedMs.toFixed(1)}ms (10,000 → ${burst.length} forwarded event)`);

if (failed) process.exitCode = 1;
