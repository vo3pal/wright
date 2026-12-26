// ask_user: reading the questions, holding them for the user, the tool in a run, and the host's command and setting.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Agent, type AgentEvent } from "../agent/agent.js";
import { offeredInPlanMode, offeredInReadOnly } from "../agent/policy.js";
import { redactToolParams } from "../agent/toolRunner.js";
import type { AccessMode, Message, Tool } from "../agent/types.js";
import type { ProviderAdapter, ProviderRequest, ProviderStreamEvent } from "../providers/index.js";
import { parseHostCommand, type HostEvent } from "./protocol.js";
import {
  MAX_ASKS_PER_RUN, QuestionBroker, askGuidance, checkAnswers, createAskUserTool, describeAnswers, parseQuestionMode, parseQuestions,
  type Question, type QuestionOutcome, type QuestionRequest,
} from "./questions.js";

let passed = 0;
function check(name: string, condition: boolean): void {
  assert.ok(condition, name);
  passed++;
  console.log(`  ok   - ${name}`);
}

const STYLE = { question: "Which art style should the shop use?", header: "Style", options: [{ label: "Low-poly", description: "Flat colours" }, { label: "Cartoony" }, { label: "Realistic" }] };
const EXTRAS = { question: "Which extras?", options: ["Sell button", "Daily deal", "Search"], multiSelect: true };

// ── Reading the argument ─────────────────────────────────────────────────────

check("the setting reads as When needed unless it says otherwise",
  parseQuestionMode(undefined) === "needed" && parseQuestionMode("off") === "off" && parseQuestionMode("eager") === "eager" && parseQuestionMode("always") === "needed");

const full = parseQuestions([STYLE, EXTRAS]);
check("a list of questions is read in order", full.ok && full.questions.length === 2 && full.questions[0]?.options[0]?.description === "Flat colours" &&
  full.questions[0].multiSelect === false && full.questions[1]?.multiSelect === true);
check("a bare string is an option's label", full.ok && full.questions[1]?.options.map((option) => option.label).join() === "Sell button,Daily deal,Search");
const single = parseQuestions(STYLE);
check("one question object stands for a list of one", single.ok && single.questions.length === 1);
const quoted = parseQuestions(JSON.stringify([STYLE]));
check("a quoted array is read as the array", quoted.ok && quoted.questions[0]?.question === STYLE.question);
const trimmed = parseQuestions([{ question: "  Which\n one? ", header: "A header that is far too long to fit", options: [" A ", "B"], multiSelect: "true" }]);
check("text is tidied, a long header is cut, and only a real true is multi-select",
  trimmed.ok && trimmed.questions[0]?.question === "Which one?" && trimmed.questions[0].options[0]?.label === "A" &&
  (trimmed.questions[0].header?.length ?? 0) <= 24 && trimmed.questions[0].multiSelect === false);

const refusals: Array<[string, unknown, RegExp]> = [
  ["no questions", [], /at least one question/],
  ["five questions", [STYLE, STYLE, STYLE, STYLE, STYLE], /at most 4/],
  ["no question text", [{ options: ["A", "B"] }], /needs "question"/],
  ["no options", [{ question: "Why?" }], /needs "options"/],
  ["one option", [{ question: "Why?", options: ["A"] }], /Give 2 to 4/],
  ["five options", [{ question: "Why?", options: ["A", "B", "C", "D", "E"] }], /Give 2 to 4/],
  ["the same option twice", [{ question: "Why?", options: ["A", "a"] }], /twice/],
  ["an option with no label", [{ question: "Why?", options: [{ description: "x" }, "B"] }], /no "label"/],
  ["a very long question", [{ question: "x".repeat(301), options: ["A", "B"] }], /over 300/],
  ["text that is not JSON", "which one?", /JSON array/],
];
for (const [name, value, pattern] of refusals) {
  const result = parseQuestions(value);
  check(`refused with what to fix: ${name}`, !result.ok && pattern.test(result.error));
}

// ── Answers ──────────────────────────────────────────────────────────────────

const questions: Question[] = full.ok ? full.questions : [];
const good = checkAnswers(questions, [{ picked: [0] }, { picked: [2, 0], text: " and a wishlist " }]);
check("answers are checked against their questions and tidied",
  good.ok && good.answered && good.answers[1]?.picked?.join() === "0,2" && good.answers[1]?.text === "and a wishlist");
const blank = checkAnswers(questions, [{}, { text: "   " }]);
check("answers with nothing in them are no answer", blank.ok && !blank.answered);
check("the wrong number of answers is refused", !checkAnswers(questions, [{ picked: [0] }]).ok);
check("an option that was not offered is refused", !checkAnswers(questions, [{ picked: [3] }, {}]).ok && !checkAnswers(questions, [{ picked: [-1] }, {}]).ok);
check("two picks on a one-answer question are refused", !checkAnswers(questions, [{ picked: [0, 1] }, {}]).ok);
check("the same pick twice is refused", !checkAnswers(questions, [{}, { picked: [1, 1] }]).ok);
check("a typed answer has a limit", !checkAnswers(questions, [{ text: "x".repeat(2_001) }, {}]).ok);

const told = describeAnswers(questions, good.ok ? good.answers : []);
check("the agent is told each answer beside its question",
  told.display.includes('1. "Which art style should the shop use?" -> Low-poly') &&
  told.display.includes('2. "Which extras?" -> Sell button, Search; in their own words: "and a wishlist"') &&
  told.answered[1]?.picked.join() === "Sell button,Search");
check("a question left blank is the agent's to decide", describeAnswers(questions, [{ picked: [1] }, {}]).display.includes("no answer: choose yourself"));

// ── The broker ───────────────────────────────────────────────────────────────

async function brokerChecks(): Promise<void> {
  const broker = new QuestionBroker();
  const request: QuestionRequest = { runId: "run-1", toolCallId: "call-1", questions };
  let waiting = broker.ask(request, new AbortController().signal);
  check("an answer for another run or another call is refused",
    broker.answer("run-2", "call-1", { answers: [{ picked: [0] }, {}] }) !== null && broker.answer("run-1", "call-9", { skip: true }) !== null);
  check("an answer that does not fit is refused and the question keeps waiting",
    broker.answer("run-1", "call-1", { answers: [{ picked: [7] }, {}] }) !== null && broker.pendingFor("run-1").length === 1);
  check("a fitting answer is taken", broker.answer("run-1", "call-1", { answers: [{ picked: [0] }, {}] }) === null);
  const outcome = await waiting;
  check("the waiting call receives it", outcome.kind === "answered" && outcome.answers[0]?.picked?.[0] === 0);
  check("a second answer is refused", broker.answer("run-1", "call-1", { skip: true }) !== null && broker.pendingFor("run-1").length === 0);

  waiting = broker.ask(request, new AbortController().signal);
  broker.answer("run-1", "call-1", { skip: true });
  check("skip settles it as skipped", (await waiting).kind === "skipped");
  waiting = broker.ask(request, new AbortController().signal);
  broker.answer("run-1", "call-1", { answers: [{}, {}] });
  check("every question left blank is a skip", (await waiting).kind === "skipped");

  const controller = new AbortController();
  const stopped = broker.ask(request, controller.signal).then(() => "answered", (error: Error) => error.name);
  controller.abort("Stopped by user.");
  check("the run stopping ends the wait and forgets the question", await stopped === "AbortError" && broker.pendingFor("run-1").length === 0);
  const before = await broker.ask(request, controller.signal).then(() => "answered", (error: Error) => error.name);
  check("a run that has already stopped cannot ask", before === "AbortError");
}

// ── The command and the tool's shape ─────────────────────────────────────────

const command = (body: Record<string, unknown>) => parseHostCommand(JSON.stringify({ id: "1", type: "answer_question", threadId: "t", questionId: "call_1", ...body }));
check("answer_question takes answers or a skip", command({ answers: [{ picked: [0] }, { text: "gems" }] })?.type === "answer_question" && command({ skip: true })?.type === "answer_question");
check("answer_question needs one of the two, well formed",
  command({}) === null && command({ skip: false }) === null && command({ answers: [] }) === null && command({ answers: [{ picked: ["0"] }] }) === null &&
  command({ answers: [{ picked: [9] }] }) === null && command({ answers: [{ text: 4 }] }) === null && command({ questionId: "", skip: true }) === null);

const tool = createAskUserTool({ ask: () => Promise.resolve<QuestionOutcome>({ kind: "skipped" }) });
check("ask_user changes nothing, so Read only and Plan mode offer it", tool.risk === "read" && offeredInReadOnly(tool) && offeredInPlanMode(tool));
check("ask_user is not a read: it waits, alone, with no deadline", tool.readOnly !== true);
check("the chat's events keep the questions readable",
  JSON.stringify(redactToolParams({ questions: [STYLE, EXTRAS] }, "ask_user")) === JSON.stringify({ questions: [STYLE, EXTRAS] }));
check("the guidance for Before big builds adds one round of questions",
  askGuidance("eager").includes("consulted before big builds") && !askGuidance("needed").includes("consulted before big builds"));

// ── In a run ─────────────────────────────────────────────────────────────────

type Step = { ask: unknown } | { text: string };

function scriptedAdapter(steps: Step[], seen: ProviderRequest[]): ProviderAdapter {
  return {
    id: "openrouter",
    displayName: "Scripted",
    listModels: async () => [],
    stream: async function* (request: ProviderRequest): AsyncIterable<ProviderStreamEvent> {
      seen.push(structuredClone(request));
      const step = steps.shift();
      if (!step) throw new Error("No scripted model step left.");
      if ("ask" in step) {
        yield { type: "tool_call_delta", index: 0, id: `call-${seen.length}`, name: "ask_user", arguments: JSON.stringify({ questions: step.ask }) };
        yield { type: "finish", reason: "tool_calls" };
      } else {
        yield { type: "text_delta", text: step.text };
        yield { type: "finish", reason: "stop" };
      }
    },
  };
}

async function runWith(steps: Step[], onAsk: (broker: QuestionBroker, request: QuestionRequest, agent: Agent) => void, mode?: AccessMode) {
  const events: AgentEvent[] = [];
  const requests: ProviderRequest[] = [];
  const broker = new QuestionBroker();
  let approvals = 0;
  const askUser = createAskUserTool({
    ask: (request, signal) => {
      const waiting = broker.ask(request, signal);
      setTimeout(() => onAsk(broker, request, agent), 2);
      return waiting;
    },
  });
  const tools: Tool[] = [askUser];
  const agent: Agent = new Agent({ adapter: scriptedAdapter(steps, requests), model: "m", tools, provider: "openrouter", verbose: false, onEvent: (event) => events.push(event) });
  const result = await agent.run("build the shop", { accessMode: mode, requestApproval: async () => { approvals++; return "approve"; } });
  return { result, events, requests, approvals };
}

const toolMessages = (messages: Message[]) => messages.filter((message) => message.role === "tool");

async function runChecks(): Promise<void> {
  // Answered.
  let run = await runWith([{ ask: [STYLE] }, { text: "Low-poly it is." }],
    (broker, request) => { assert.equal(broker.answer(request.runId, request.toolCallId, { answers: [{ picked: [0] }] }), null); }, "read_only");
  const start = run.events.find((event) => event.type === "tool_start");
  check("the question reaches the chat with the call's start", start?.type === "tool_start" && start.name === "ask_user" &&
    JSON.stringify(start.params.questions) === JSON.stringify([STYLE]));
  const end = run.events.find((event) => event.type === "tool_end");
  const data = end?.type === "tool_end" && end.result.ok ? end.result.data as { skipped: boolean; answers: Array<{ picked: string[] }> } : undefined;
  check("the answer is recorded with the call's end", end?.type === "tool_end" && end.ok && data?.skipped === false && data.answers[0]?.picked[0] === "Low-poly");
  check("the model is given the answer and carries on", run.result.completed && toolMessages(run.result.messages)[0]?.content.includes("-> Low-poly") === true &&
    run.requests.length === 2);
  check("a question needs no approval, even in Read only", run.approvals === 0);

  // In the user's own words.
  run = await runWith([{ ask: [STYLE] }, { text: "Voxel then." }],
    (broker, request) => { broker.answer(request.runId, request.toolCallId, { answers: [{ text: "voxel, like the lobby" }] }); });
  check("a typed answer reaches the model in the user's words", toolMessages(run.result.messages)[0]?.content.includes('in their own words: "voxel, like the lobby"') === true);

  // Skipped.
  run = await runWith([{ ask: [STYLE] }, { text: "I chose low-poly." }], (broker, request) => { broker.answer(request.runId, request.toolCallId, { skip: true }); });
  const skipped = run.events.find((event) => event.type === "tool_end");
  check("a skip tells the model to decide and not ask again", skipped?.type === "tool_end" && skipped.ok &&
    (skipped.result.ok ? (skipped.result.data as { skipped: boolean }).skipped : false) && /do not ask it again/.test(toolMessages(run.result.messages)[0]?.content ?? "") && run.result.completed);

  // Stopped while waiting.
  run = await runWith([{ ask: [STYLE] }, { text: "never" }], (_broker, _request, agent) => { agent.stop("Stopped by user."); });
  const cancelled = run.events.find((event) => event.type === "tool_end");
  check("stopping while a question waits ends the run as stopped, not unconfirmed",
    run.result.terminationReason === "stopped" && !run.result.completed && cancelled?.type === "tool_end" && !cancelled.ok &&
    !cancelled.result.ok && cancelled.result.code === "tool_skipped" && cancelled.result.indeterminate !== true && run.requests.length === 1);

  // An argument that cannot be shown never reaches the user.
  let asked = 0;
  run = await runWith([{ ask: [{ question: "Why?", options: ["Only one"] }] }, { text: "ok" }], () => { asked++; });
  const rejected = run.events.find((event) => event.type === "tool_end");
  check("a question that cannot be shown is sent back to the model", asked === 0 && rejected?.type === "tool_end" && !rejected.ok && /Give 2 to 4/.test(rejected.preview));

  // The per-run limit.
  const many: Step[] = [...Array.from({ length: MAX_ASKS_PER_RUN + 1 }, () => ({ ask: [STYLE] })), { text: "done asking" }];
  run = await runWith(many, (broker, request) => { broker.answer(request.runId, request.toolCallId, { skip: true }); });
  const ends = run.events.filter((event) => event.type === "tool_end");
  const last = ends.at(-1);
  check(`a run may ask ${MAX_ASKS_PER_RUN} times and no more`, ends.length === MAX_ASKS_PER_RUN + 1 && ends.slice(0, MAX_ASKS_PER_RUN).every((event) => event.type === "tool_end" && event.ok) &&
    last?.type === "tool_end" && !last.ok && !last.result.ok && last.result.code === "ask_limit" && run.result.completed);
}

// ── Through the host ─────────────────────────────────────────────────────────

interface Reply { text?: string; calls?: Array<{ name: string; args: Record<string, unknown> }> }
type Ack = Extract<HostEvent, { type: "ack" }>;
type AgentFrame = Extract<HostEvent, { type: "agent" }>;

async function hostChecks(): Promise<void> {
  const portProbe = createTcpServer();
  await new Promise<void>((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
  const bridgePort = (portProbe.address() as { port: number }).port;
  await new Promise<void>((resolve) => portProbe.close(() => resolve()));

  const requests: Array<{ messages: unknown[]; tools: Array<{ function: { name: string } }> }> = [];
  const replies: Reply[] = [];
  let callCounter = 0;
  const server = createServer((request, response) => {
    if (new URL(request.url ?? "/", "http://localhost").pathname.endsWith("/models")) {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ data: [{ id: "test-model", name: "test-model", context_length: 200_000,
        architecture: { input_modalities: ["text"], output_modalities: ["text"] }, supported_parameters: ["tools"] }] }));
      return;
    }
    let body = "";
    request.on("data", (chunk) => { body += String(chunk); });
    request.on("end", () => {
      const parsed = JSON.parse(body) as { messages: unknown[]; tools?: Array<{ function: { name: string } }> };
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        response.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: finish }] })}\n\n`);
      const end = (finish: string) => { chunk({}, finish); response.end("data: [DONE]\n\n"); };
      // The title request carries no tools.
      if (!parsed.tools?.length) { chunk({ content: "Test chat" }); return end("stop"); }
      requests.push(parsed as never);
      const reply = replies.shift() ?? { text: "Done." };
      if (reply.text) chunk({ content: reply.text });
      if (reply.calls?.length) {
        chunk({ tool_calls: reply.calls.map((call, index) => ({ index, id: `call_${++callCounter}`, type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) } })) });
        return end("tool_calls");
      }
      end("stop");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const providerPort = (server.address() as { port: number }).port;
  const dataDir = mkdtempSync(join(tmpdir(), "wright-questions-"));
  const child = spawn(process.execPath, ["--import", "tsx", "src/host/main.ts"], {
    env: { ...process.env, WRIGHT_DESKTOP: "1", WRIGHT_DATA_DIR: dataDir, NODE_OPTIONS: "", NODE_PATH: "",
      WRIGHT_BRIDGE_PORT: String(bridgePort), MOCK_STUDIO: "1", WRIGHT_REQUIRE_PAIRING: "false",
      DOTENV_CONFIG_PATH: join(dataDir, "fixture.env") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const events: HostEvent[] = [];
  const listeners = new Set<() => void>();
  const output = createInterface({ input: child.stdout });
  output.on("line", (line) => {
    events.push(JSON.parse(line) as HostEvent);
    for (const listener of listeners) listener();
  });
  const exit = new Promise<number | null>((resolve) => child.once("exit", resolve));
  const send = (body: Record<string, unknown>) => child.stdin.write(JSON.stringify(body) + "\n");
  function waitFor<T extends HostEvent = HostEvent>(predicate: (event: HostEvent) => boolean, label: string, from = 0, timeoutMs = 15_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        listeners.delete(look);
        reject(new Error(`Timed out: ${label}\n${stderr}`));
      }, timeoutMs);
      const look = () => {
        const event = events.slice(from).find(predicate);
        if (!event) return;
        clearTimeout(timer);
        listeners.delete(look);
        resolve(event as T);
      };
      listeners.add(look);
      look();
    });
  }
  let commandId = 0;
  async function request(body: Record<string, unknown>): Promise<Ack> {
    const id = `c${(commandId += 1)}`;
    send({ id, ...body });
    return waitFor<Ack>((candidate) => candidate.type === "ack" && candidate.id === id, `ack ${String(body.type)}`);
  }
  const asking = (threadId: string, from: number) => waitFor<AgentFrame>((event) =>
    event.type === "agent" && event.threadId === threadId && event.event.type === "tool_start" && event.event.name === "ask_user", "the question is asked", from);
  async function runEnd(threadId: string, from: number): Promise<AgentFrame> {
    const ended = await waitFor<AgentFrame>((event) => event.type === "agent" && event.threadId === threadId && event.event.type === "run_end", "the run ends", from);
    await waitFor((event) => event.type === "run_state" && !event.runs.some((run) => run.threadId === threadId), "the chat is free again", events.indexOf(ended));
    return ended;
  }
  const toolNames = (index: number) => (requests.at(index)?.tools ?? []).map((entry) => entry.function.name);
  const sent = (index: number) => JSON.stringify(requests.at(index)?.messages ?? []);

  try {
    send({ type: "provider_bootstrap", provider: { id: "openrouter", kind: "openrouter", name: "Local fake",
      baseUrl: `http://127.0.0.1:${providerPort}`, model: "test-model" }, apiKey: "fake-test-key" });
    await waitFor((event) => event.type === "models", "catalog");
    await waitFor((event) => event.type === "connection" && event.connection.status === "connected", "mock Studio connects");
    const made = await request({ type: "new_thread", projectId: "place:1001" });
    assert(made.ok);
    const threadId = (made.data as { thread: { id: string } }).thread.id;

    // Asked, answered, carried on.
    let from = events.length;
    replies.push({ text: "One thing first.", calls: [{ name: "ask_user", args: { questions: [STYLE] } }] }, { text: "Low-poly it is." });
    assert((await request({ type: "run", threadId, text: "Build a shop." })).ok);
    const asked = await asking(threadId, from);
    const questionId = asked.event.type === "tool_start" ? asked.event.toolCallId : "";
    check("the host offers ask_user and says when to use it", toolNames(0).includes("ask_user") && sent(0).includes("## Asking the user") && !sent(0).includes("consulted before big builds"));
    check("the run is still going while the question waits", !events.slice(from).some((event) => event.type === "agent" && event.event.type === "run_end"));
    const wrong = await request({ type: "answer_question", threadId, questionId: "not-the-call", answers: [{ picked: [0] }] });
    const unfit = await request({ type: "answer_question", threadId, questionId, answers: [{ picked: [3] }] });
    check("an answer for another call, or one that does not fit, is refused", !wrong.ok && !unfit.ok && /not one of the answers/.test(unfit.error ?? ""));
    const taken = await request({ type: "answer_question", threadId, questionId, answers: [{ picked: [0] }] });
    const ended = await runEnd(threadId, from);
    check("the answer is taken and the run finishes", taken.ok && ended.event.type === "run_end" && ended.event.completed && sent(1).includes("-> Low-poly"));
    const late = await request({ type: "answer_question", threadId, questionId, skip: true });
    check("an answer after the run is refused", !late.ok);

    // Stop while it waits.
    from = events.length;
    replies.push({ calls: [{ name: "ask_user", args: { questions: [STYLE] } }] });
    assert((await request({ type: "run", threadId, text: "And a second shop." })).ok);
    const second = await asking(threadId, from);
    assert((await request({ type: "stop", threadId })).ok);
    const stopped = await runEnd(threadId, from);
    const stoppedCall = events.slice(from).find((event): event is AgentFrame => event.type === "agent" && event.event.type === "tool_end");
    check("Stop ends a run that is waiting on a question", stopped.event.type === "run_end" && stopped.event.reason === "stopped" &&
      stoppedCall?.event.type === "tool_end" && !stoppedCall.event.result.ok && stoppedCall.event.result.code === "tool_skipped");
    const afterStop = await request({ type: "answer_question", threadId, questionId: second.event.type === "tool_start" ? second.event.toolCallId : "", skip: true });
    check("its question can no longer be answered", !afterStop.ok);

    // The setting.
    assert((await request({ type: "set_integration", name: "questions", settings: { mode: "off" } })).ok);
    from = events.length;
    assert((await request({ type: "run", threadId, text: "Keep going." })).ok);
    await runEnd(threadId, from);
    check("Off gives the run no ask_user and no guidance about it", !toolNames(-1).includes("ask_user") && !sent(-1).includes("## Asking the user") && toolNames(-1).includes("update_todos"));
    assert((await request({ type: "set_integration", name: "questions", settings: { mode: "eager" } })).ok);
    from = events.length;
    assert((await request({ type: "run", threadId, text: "And again." })).ok);
    await runEnd(threadId, from);
    check("Before big builds offers it again and says to consult first", toolNames(-1).includes("ask_user") && sent(-1).includes("consulted before big builds"));

    send({ id: "shutdown", type: "shutdown" });
    await waitFor((event) => event.type === "ack" && event.id === "shutdown", "shutdown");
    assert.equal(await exit, 0);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
    output.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await brokerChecks();
  await runChecks();
  await hostChecks();
  console.log(`\nask_user smoke: ${passed} checks passed.`);
}

void main().catch((error) => { console.error(error); process.exitCode = 1; });
