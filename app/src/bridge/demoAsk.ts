/**
 * Opt-in preview (`?demo=1&ask=1`) of Wright asking the user a question. A
 * sent message starts a pretend run that pauses on `ask_user` until it is
 * answered, skipped or stopped. Words in the message pick what is asked:
 * "several" asks three questions (one multi-select), "multi" one multi-select
 * question, "long" a long question with a description on every option, and
 * "busy" also shows a task list and two queued messages. Nothing reaches a
 * provider or Studio.
 */
import type { AgentEvent, AgentEventPayload } from "@/protocol/agentEvents";
import type { HostCommand, HostEvent, PersistedThreadEvent, QueueEntry } from "@/protocol/messages";
import { parseQuestions, type AskQuestion, type AskedAnswer } from "@/protocol/questions";

const USAGE = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 0, costUsd: 0 };

const STYLE = {
  question: "Which art style should the shop use?",
  header: "Style",
  options: [
    { label: "Low-poly", description: "Flat colours and chunky shapes, like the rest of the map" },
    { label: "Cartoony" },
    { label: "Realistic" },
    { label: "Match the lobby" },
  ],
};
const EXTRAS = {
  question: "Which extras should the first version have?",
  header: "Extras",
  multiSelect: true,
  options: [{ label: "Sell button" }, { label: "Daily deal", description: "One item at half price, changed every day" }, { label: "Search box" }],
};
const CURRENCY = { question: "What do players pay with?", header: "Currency", options: [{ label: "Coins", description: "The currency the game already has" }, { label: "Gems" }] };
const LONG = {
  question: "The shop can open from the HUD button, from a shopkeeper in the plaza, or from both. Opening it from both needs a proximity prompt and a second entry point to keep in step. Where should it open from?",
  header: "Entry",
  options: [
    { label: "HUD button only", description: "Fastest to build: one button on the right edge of the screen, always there" },
    { label: "Shopkeeper only", description: "Players walk to the plaza and talk to the shopkeeper; the HUD stays clean" },
    { label: "Both", description: "The HUD button and the shopkeeper open the same screen" },
    { label: "A keybind", description: "B on a keyboard and the left bumper on a controller, with a small hint on screen" },
  ],
};
const TODOS = [
  { content: "Read the existing HUD", activeForm: "Reading the existing HUD", status: "completed" },
  { content: "Build the shop frame", activeForm: "Building the shop frame", status: "completed" },
  { content: "Wire the shop buttons", activeForm: "Wiring the shop buttons", status: "in_progress" },
  { content: "Add the item grid", activeForm: "Adding the item grid", status: "pending" },
  { content: "Playtest buying an item", activeForm: "Playtesting a purchase", status: "pending" },
];

interface Waiting { threadId: string; runId: string; toolCallId: string; params: { questions: unknown[] }; questions: AskQuestion[]; turn: number }

export class DemoAsk {
  private waiting: Waiting | null = null;
  private queue: QueueEntry[] = [];
  private next = 0;
  private readonly sequences = new Map<string, number>();

  constructor(
    private readonly emit: (event: HostEvent) => void,
    private readonly persist: (threadId: string, record: PersistedThreadEvent) => void,
    private readonly projectId: string,
    private readonly getModel: () => string,
  ) {}

  /** True when the command belonged to this preview. */
  handle(command: HostCommand): boolean {
    if (command.type === "run") {
      this.ack(command.id);
      if (this.waiting?.threadId === command.threadId) {
        this.queue.push({ queueId: `demo-ask-queue-${++this.next}`, threadId: command.threadId, projectId: this.projectId,
          text: command.text, references: command.references, status: "queued", enqueuedAt: Date.now() });
        this.emitQueue();
      } else {
        this.start(command.threadId, command.text);
      }
      return true;
    }
    if (command.type === "answer_question") {
      const waiting = this.waiting;
      if (!waiting || waiting.threadId !== command.threadId || waiting.toolCallId !== command.questionId) {
        this.emit({ type: "ack", id: command.id, ok: false, error: "That question is no longer waiting for an answer." });
        return true;
      }
      this.ack(command.id);
      const answers = (command.skip ? [] : command.answers ?? []).map((answer, index): AskedAnswer => {
        const question = waiting.questions[index];
        const picked = (answer.picked ?? []).flatMap((choice) => question?.options[choice] ? [question.options[choice].label] : []);
        return { question: question?.question ?? "", picked, ...(answer.text ? { text: answer.text } : {}) };
      });
      this.finish(waiting, answers);
      return true;
    }
    if (command.type === "stop" && this.waiting?.threadId === command.threadId) {
      const waiting = this.waiting;
      this.ack(command.id);
      this.waiting = null;
      this.agent(waiting, [
        { type: "tool_end", turn: waiting.turn, toolCallId: waiting.toolCallId, ordinal: 1, name: "ask_user", params: waiting.params, ok: false, durationMs: 0,
          preview: "Stopped while waiting for the user's answer.", result: { ok: false, code: "tool_skipped", error: "Stopped while waiting for the user's answer. Nothing was answered." } },
        { type: "run_end", completed: false, reason: "stopped" },
      ]);
      this.emit({ type: "run_state", runs: [] });
      return true;
    }
    if (command.type === "cancel_queued" || command.type === "send_queued_now") {
      const index = this.queue.findIndex((entry) => entry.queueId === command.queueId);
      if (index < 0) return false;
      this.queue.splice(index, 1);
      this.emitQueue();
      this.ack(command.id);
      return true;
    }
    return false;
  }

  private ack(id: string): void {
    this.emit({ type: "ack", id, ok: true, data: { demo: true } });
  }

  private emitQueue(): void {
    this.emit({ type: "queue", entries: [...this.queue] });
  }

  private agent(run: { threadId: string; runId: string }, payloads: AgentEventPayload[]): void {
    for (const payload of payloads) {
      const sequence = (this.sequences.get(run.runId) ?? 0) + 1;
      this.sequences.set(run.runId, sequence);
      const event = { ...payload, sessionId: "demo-ask", runId: run.runId, sequence, timestamp: Date.now() } as AgentEvent;
      this.persist(run.threadId, { kind: "agent", event });
      this.emit({ type: "agent", threadId: run.threadId, event });
    }
  }

  private start(threadId: string, text: string): void {
    const runId = `demo-ask-run-${++this.next}`;
    const run = { threadId, runId };
    const record = { kind: "user" as const, runId, text, timestamp: Date.now() };
    this.persist(threadId, record);
    this.emit({ type: "user_message", threadId, ...record });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    const asked = /several/i.test(text) ? [STYLE, EXTRAS, CURRENCY] : /multi/i.test(text) ? [EXTRAS] : /long/i.test(text) ? [LONG] : [STYLE];
    const busy = /busy/i.test(text);
    let turn = 1;
    this.agent(run, [{ type: "run_start", model: this.getModel(), reasoningEffort: "medium" }]);
    if (busy) {
      const attemptId = `${runId}-attempt-${turn}`;
      const toolCallId = `${runId}-tasks`;
      const params = { todos: TODOS };
      this.agent(run, [
        { type: "turn_start", turn, maxTurns: 8 },
        { type: "model_attempt_start", turn, attempt: 1, attemptId },
        { type: "tool_call_announced", turn, attempt: 1, attemptId, queueId: toolCallId, index: 0 },
        { type: "tool_call_ready", turn, attempt: 1, attemptId, queueId: toolCallId, index: 0, toolCallId, name: "update_todos" },
        { type: "model_stream_end", turn, attempt: 1, attemptId, durationMs: 0, usage: USAGE, finishReason: "tool_calls" },
        { type: "tool_start", turn, toolCallId, ordinal: 1, name: "update_todos", params },
        { type: "tool_end", turn, toolCallId, ordinal: 1, name: "update_todos", params, ok: true, durationMs: 1, preview: "Todo list updated (5 items).",
          result: { ok: true, display: "Todo list updated (5 items).", data: { todos: TODOS, showToUser: true } } },
      ]);
      turn += 1;
      for (const queued of ["also add a sell button to the shop", "and make the coins label bigger"]) {
        this.queue.push({ queueId: `demo-ask-queue-${++this.next}`, threadId, projectId: this.projectId, text: queued, status: "queued", enqueuedAt: Date.now() });
      }
      this.emitQueue();
    }
    const attemptId = `${runId}-attempt-${turn}`;
    const toolCallId = `${runId}-ask`;
    const params = { questions: asked as unknown[] };
    this.agent(run, [
      { type: "turn_start", turn, maxTurns: 8 },
      { type: "model_attempt_start", turn, attempt: 1, attemptId },
      { type: "assistant_delta", turn, attempt: 1, attemptId, text: asked.length > 1
        ? "The shop frame is in place. Before I wire it up, a few things are yours to decide."
        : "The shop frame is in place. Before I style it, one thing is yours to decide." },
      { type: "tool_call_announced", turn, attempt: 1, attemptId, queueId: toolCallId, index: 0 },
      { type: "tool_call_ready", turn, attempt: 1, attemptId, queueId: toolCallId, index: 0, toolCallId, name: "ask_user" },
      { type: "model_stream_end", turn, attempt: 1, attemptId, durationMs: 0, usage: USAGE, finishReason: "tool_calls" },
      { type: "tool_start", turn, toolCallId, ordinal: 1, name: "ask_user", params },
    ]);
    this.waiting = { threadId, runId, toolCallId, params, questions: parseQuestions(asked) ?? [], turn };
  }

  private finish(waiting: Waiting, answers: AskedAnswer[]): void {
    this.waiting = null;
    const skipped = answers.every((answer) => answer.picked.length === 0 && !answer.text);
    const said = answers.map((answer) => [answer.picked.join(", "), answer.text ?? ""].filter(Boolean).join(", ")).filter(Boolean).join("; ");
    const reply = skipped
      ? "No preference, so I chose low-poly to match the rest of the map. Demo preview: nothing was sent to Studio."
      : `Got it: ${said}. Demo preview: nothing was sent to Studio.`;
    const turn = waiting.turn + 1;
    const attemptId = `${waiting.runId}-attempt-${turn}`;
    this.agent(waiting, [
      { type: "tool_end", turn: waiting.turn, toolCallId: waiting.toolCallId, ordinal: 1, name: "ask_user", params: waiting.params, ok: true, durationMs: 4_200,
        preview: skipped ? "The user skipped this without answering." : "The user answered.",
        result: { ok: true, display: skipped ? "The user skipped this without answering." : "The user answered.", data: { skipped, answers: skipped ? [] : answers } } },
      { type: "turn_start", turn, maxTurns: 8 },
      { type: "model_attempt_start", turn, attempt: 1, attemptId },
      { type: "assistant_delta", turn, attempt: 1, attemptId, text: reply },
      { type: "model_stream_end", turn, attempt: 1, attemptId, durationMs: 0, usage: USAGE, finishReason: "stop" },
      { type: "final", turn, text: reply },
      { type: "run_end", completed: true, reason: "completed" },
    ]);
    this.emit({ type: "run_state", runs: [] });
    const index = this.queue.findIndex((entry) => entry.threadId === waiting.threadId);
    if (index < 0) return;
    const [next] = this.queue.splice(index, 1);
    this.emitQueue();
    this.start(next!.threadId, next!.text);
  }
}
