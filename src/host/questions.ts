/**
 * ask_user: Wright asks the user a question and waits for the answer.
 *
 * The app shows the question above the message box with the options the agent
 * offered. The user picks one, types an answer of their own, or skips it. The
 * call ends only with one of those or with the run stopping; it never times
 * out into an answer, and nothing is spent while it waits.
 *
 * No event of its own: the app reads the call's `tool_start` (the questions)
 * and `tool_end` (the answers), so a run driven by Claude Code or Antigravity
 * asks the same way through the tool server.
 */
import type { Tool, ToolExecutionContext, ToolResult } from "../agent/types.js";
import type { QuestionAnswer } from "./protocol.js";

/** How readily the agent asks. Kept in the host store as integrations.questions.mode. */
export type QuestionMode = "off" | "needed" | "eager";
export function parseQuestionMode(value: unknown): QuestionMode {
  return value === "off" || value === "eager" ? value : "needed";
}

export const MAX_QUESTIONS = 4;
export const MIN_OPTIONS = 2;
export const MAX_OPTIONS = 4;
/** Calls to ask_user one run may make. */
export const MAX_ASKS_PER_RUN = 6;
export const MAX_QUESTION_CHARS = 300;
export const MAX_OPTION_CHARS = 80;
export const MAX_OPTION_DETAIL_CHARS = 200;
export const MAX_HEADER_CHARS = 24;
/** The longest answer the user may type. */
export const MAX_ANSWER_CHARS = 2_000;

export interface QuestionOption { label: string; description?: string }
export interface Question { question: string; header?: string; options: QuestionOption[]; multiSelect: boolean }
/** One question with what the user said, as the call's result records it. */
export interface AnsweredQuestion { question: string; picked: string[]; text?: string }

export type QuestionParse = { ok: true; questions: Question[] } | { ok: false; error: string };

const clean = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
const cut = (value: string, limit: number): string => value.length > limit ? `${value.slice(0, limit - 1).trimEnd()}…` : value;

/**
 * Read the `questions` argument. A single question object and a bare string
 * for an option are accepted, since rejecting them only costs a retry; an
 * unusable question fails with what to fix. The app reads the same argument
 * with the same rules (questionModel.ts), and a test checks the two agree.
 */
export function parseQuestions(raw: unknown): QuestionParse {
  let value = raw;
  if (typeof value === "string") {
    try { value = JSON.parse(value); } catch { return { ok: false, error: "questions must be a JSON array of question objects." }; }
  }
  const list = Array.isArray(value) ? value : value && typeof value === "object" ? [value] : [];
  if (list.length === 0) return { ok: false, error: "questions needs at least one question: { \"question\": string, \"options\": [{ \"label\": string }] }." };
  if (list.length > MAX_QUESTIONS) return { ok: false, error: `Ask at most ${MAX_QUESTIONS} questions in one call. Keep the ones whose answers change what you do.` };
  const questions: Question[] = [];
  for (const [index, item] of list.entries()) {
    const position = `Question ${index + 1}`;
    if (!item || typeof item !== "object" || Array.isArray(item)) return { ok: false, error: `${position} must be an object with "question" and "options".` };
    const entry = item as Record<string, unknown>;
    const question = clean(entry.question);
    if (!question) return { ok: false, error: `${position} needs "question": the question as the user will read it.` };
    if (question.length > MAX_QUESTION_CHARS) return { ok: false, error: `${position} is over ${MAX_QUESTION_CHARS} characters. Ask it in a sentence or two.` };
    if (!Array.isArray(entry.options)) return { ok: false, error: `${position} needs "options": ${MIN_OPTIONS} to ${MAX_OPTIONS} answers to choose from.` };
    const options: QuestionOption[] = [];
    for (const option of entry.options) {
      const record = option && typeof option === "object" && !Array.isArray(option) ? option as Record<string, unknown> : undefined;
      const label = clean(record ? record.label : option);
      if (!label) return { ok: false, error: `${position} has an option with no "label".` };
      if (label.length > MAX_OPTION_CHARS) return { ok: false, error: `${position} has an option over ${MAX_OPTION_CHARS} characters. Keep the label short and put the rest in "description".` };
      if (options.some((existing) => existing.label.toLowerCase() === label.toLowerCase())) return { ok: false, error: `${position} lists the option "${label}" twice.` };
      const description = record ? cut(clean(record.description), MAX_OPTION_DETAIL_CHARS) : "";
      options.push(description ? { label, description } : { label });
    }
    if (options.length < MIN_OPTIONS || options.length > MAX_OPTIONS) {
      return { ok: false, error: `${position} has ${options.length} option${options.length === 1 ? "" : "s"}. Give ${MIN_OPTIONS} to ${MAX_OPTIONS}; the user can always type an answer of their own.` };
    }
    const header = cut(clean(entry.header), MAX_HEADER_CHARS);
    questions.push({ question, ...(header ? { header } : {}), options, multiSelect: entry.multiSelect === true });
  }
  return { ok: true, questions };
}

export type AnswerCheck = { ok: true; answers: QuestionAnswer[]; answered: boolean } | { ok: false; error: string };

/** Check answers against the questions they are for. An entry with nothing in it leaves that choice to the agent. */
export function checkAnswers(questions: readonly Question[], raw: unknown): AnswerCheck {
  if (!Array.isArray(raw) || raw.length !== questions.length) return { ok: false, error: "The answer does not match the question on screen." };
  const answers: QuestionAnswer[] = [];
  for (const [index, question] of questions.entries()) {
    const entry = raw[index] as { picked?: unknown; text?: unknown } | null;
    if (!entry || typeof entry !== "object") return { ok: false, error: "The answer does not match the question on screen." };
    const picked = entry.picked === undefined ? [] : entry.picked;
    if (!Array.isArray(picked) || picked.some((choice) => !Number.isInteger(choice) || choice < 0 || choice >= question.options.length) || new Set(picked).size !== picked.length) {
      return { ok: false, error: "That option is not one of the answers offered." };
    }
    if (picked.length > 1 && !question.multiSelect) return { ok: false, error: "That question takes one answer." };
    if (entry.text !== undefined && typeof entry.text !== "string") return { ok: false, error: "The answer does not match the question on screen." };
    const text = (entry.text ?? "").trim();
    if (text.length > MAX_ANSWER_CHARS) return { ok: false, error: `Keep a typed answer within ${MAX_ANSWER_CHARS.toLocaleString("en-US")} characters.` };
    answers.push({ ...(picked.length ? { picked: [...picked as number[]].sort((a, b) => a - b) } : {}), ...(text ? { text } : {}) });
  }
  return { ok: true, answers, answered: answers.some((answer) => answer.picked?.length || answer.text) };
}

export type QuestionOutcome = { kind: "answered"; answers: QuestionAnswer[] } | { kind: "skipped" };

export interface QuestionRequest { runId: string; toolCallId: string; questions: Question[] }

interface Pending { request: QuestionRequest; settle: (outcome: QuestionOutcome) => void }

function abortError(reason: unknown): Error {
  const error = new Error(typeof reason === "string" && reason ? reason : "Operation cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * Holds the questions that wait for the user. One settles exactly once: by an
 * answer, by being skipped, or by its run stopping.
 */
export class QuestionBroker {
  private readonly pending = new Map<string, Pending>();

  private static key(runId: string, toolCallId: string): string {
    return `${runId}\u0000${toolCallId}`;
  }

  ask(request: QuestionRequest, signal: AbortSignal): Promise<QuestionOutcome> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(abortError(signal.reason)); return; }
      const key = QuestionBroker.key(request.runId, request.toolCallId);
      const onAbort = () => {
        this.pending.delete(key);
        reject(abortError(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(key, {
        request,
        settle: (outcome) => {
          signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        },
      });
    });
  }

  /** Null when the answer was taken; otherwise why it was not (unknown, already answered, another run's, or not an answer to it). */
  answer(runId: string, toolCallId: string, reply: { answers?: unknown; skip?: boolean }): string | null {
    const key = QuestionBroker.key(runId, toolCallId);
    const entry = this.pending.get(key);
    if (!entry) return "That question is no longer waiting for an answer.";
    let outcome: QuestionOutcome = { kind: "skipped" };
    if (reply.skip !== true) {
      const checked = checkAnswers(entry.request.questions, reply.answers);
      if (!checked.ok) return checked.error;
      // Every question left blank is the same as skipping.
      if (checked.answered) outcome = { kind: "answered", answers: checked.answers };
    }
    this.pending.delete(key);
    entry.settle(outcome);
    return null;
  }

  pendingFor(runId: string): QuestionRequest[] {
    return [...this.pending.values()].filter((entry) => entry.request.runId === runId).map((entry) => entry.request);
  }
}

/** What the agent reads once the user has answered. */
export function describeAnswers(questions: readonly Question[], answers: readonly QuestionAnswer[]): { display: string; answered: AnsweredQuestion[] } {
  const answered: AnsweredQuestion[] = [];
  const lines: string[] = [];
  for (const [index, question] of questions.entries()) {
    const answer = answers[index] ?? {};
    const picked = (answer.picked ?? []).flatMap((choice) => question.options[choice] ? [question.options[choice].label] : []);
    answered.push({ question: question.question, picked, ...(answer.text ? { text: answer.text } : {}) });
    const said = [picked.join(", "), answer.text ? `in their own words: ${JSON.stringify(answer.text)}` : ""].filter(Boolean).join("; ");
    lines.push(`${questions.length > 1 ? `${index + 1}. ` : ""}${JSON.stringify(question.question)} -> ${said || "no answer: choose yourself and say what you chose"}`);
  }
  return { display: `The user answered:\n${lines.join("\n")}\nCarry on with ${questions.length > 1 ? "these answers" : "this answer"}. Do not ask the same thing again.`, answered };
}

export interface AskUserHost {
  /** Show the questions and wait. Rejects with an AbortError when the run stops. */
  ask: (request: QuestionRequest, signal: AbortSignal) => Promise<QuestionOutcome>;
}

/** Runs whose calls are being counted; a run only needs its entry while it lasts. */
const REMEMBERED_RUNS = 64;

export function createAskUserTool(host: AskUserHost): Tool {
  const asked = new Map<string, number>();
  return {
    name: "ask_user",
    // Nothing in Studio changes, so it exists in Read only and Plan mode. Not `readOnly`: a read is cut off after a minute and runs beside others; this waits, alone.
    risk: "read",
    description:
      "Ask the user a question and wait for the answer. The app shows it above the message box with your options; they pick one, type an answer of their own, or skip it. " +
      "Use it only for a choice that is theirs to make and that no tool can find: a direction, a preference, a number only they know. " +
      "Never use it to ask permission (the app asks for approval itself) or for anything you can read from the place. " +
      `Put related questions in one call (1 to ${MAX_QUESTIONS}), each with ${MIN_OPTIONS} to ${MAX_OPTIONS} short options, the one you would choose first. Do not add an "Other" option: the user can always type their own.`,
    parameters: [{
      name: "questions",
      type: "json",
      required: true,
      description:
        `1 to ${MAX_QUESTIONS} questions. Each: "question" (as the user will read it), "options" (${MIN_OPTIONS} to ${MAX_OPTIONS}, each with a short "label" and an optional one-line "description"), ` +
        "an optional \"header\" (one or two words naming the topic), and \"multiSelect\": true when several options may be picked.",
      schema: { type: "array", minItems: 1, maxItems: MAX_QUESTIONS, items: { type: "object", properties: {
        question: { type: "string" },
        header: { type: "string" },
        options: { type: "array", minItems: MIN_OPTIONS, maxItems: MAX_OPTIONS, items: { type: "object", properties: {
          label: { type: "string" }, description: { type: "string" },
        }, required: ["label"] } },
        multiSelect: { type: "boolean" },
      }, required: ["question", "options"] } },
    }],
    example: '{ "questions": [{ "question": "Which art style should the shop use?", "header": "Style", "options": [{ "label": "Low-poly", "description": "Flat colours and chunky shapes, like the rest of the map" }, { "label": "Cartoony" }, { "label": "Realistic" }] }] }',
    validate: (params) => {
      const parsed = parseQuestions(params.questions);
      return parsed.ok ? null : parsed.error;
    },
    execute: async (params, context?: ToolExecutionContext): Promise<ToolResult> => {
      const parsed = parseQuestions(params.questions);
      if (!parsed.ok) return { ok: false, code: "invalid_tool_arguments", error: parsed.error };
      if (!context?.runId || !context.toolCallId) {
        return { ok: false, code: "ask_unavailable", error: "Questions cannot be shown in this session. Choose yourself and say what you chose." };
      }
      const { runId, toolCallId, signal } = context;
      const count = (asked.get(runId) ?? 0) + 1;
      if (count > MAX_ASKS_PER_RUN) {
        return { ok: false, code: "ask_limit", error: `This run has already asked the user ${MAX_ASKS_PER_RUN} times, the most one run may. Decide the rest yourself and say what you chose.` };
      }
      asked.set(runId, count);
      if (asked.size > REMEMBERED_RUNS) asked.delete(asked.keys().next().value!);
      let outcome: QuestionOutcome;
      try {
        outcome = await host.ask({ runId, toolCallId, questions: parsed.questions }, signal);
      } catch (error) {
        if ((error as { name?: string } | null)?.name !== "AbortError" && !signal.aborted) throw error;
        // A definite outcome: nothing was answered, so the stop is not "unconfirmed".
        return { ok: false, code: "tool_skipped", error: "Stopped while waiting for the user's answer. Nothing was answered." };
      }
      if (outcome.kind === "skipped") {
        return {
          ok: true,
          display: "The user skipped this without answering. Choose what you think is best, say what you chose in your reply, and do not ask it again.",
          data: { skipped: true, answers: [] },
        };
      }
      const { display, answered } = describeAnswers(parsed.questions, outcome.answers);
      return { ok: true, display, data: { skipped: false, answers: answered } };
    },
  };
}

/** Appended to the system prompt while ask_user is offered: when to ask, and when not to. */
export function askGuidance(mode: QuestionMode): string {
  return `
## Asking the user
- ask_user shows the user a question with options above the message box and waits for their answer. When you must ask, ask with it instead of ending your turn on a question.
- Ask only when the choice is the user's to make, no tool can find the answer, and a wrong guess would waste real work: which of two directions a feature takes, a style, a number only they know. For details (sizes, colours, names, placement) choose something reasonable and say what you chose.
- Never ask permission or confirmation for what was requested. The app pauses risky calls for the user's approval itself.
- One call holds 1 to 4 related questions, each with 2 to 4 short options, the one you would choose first. The user can always type their own answer, so never add "Other".
- If they skip, decide yourself, say what you chose, and do not ask it again. Most runs need no question; one call is usually the most a run needs.
- In Plan mode reserve ask_user for meaningful choices. Invite optional screenshots or a description in ordinary chat: files cannot answer a waiting question. Never ask whether to continue via ask_user.
- In a run Wright started by itself for a goal, nobody may be watching: ask only where you would otherwise report the goal blocked.${mode === "eager" ? `
- The user wants to be consulted before big builds. Before starting a large or loosely described request (a whole game, a system with several screens, "make it better"), ask one round of 1 to 3 questions about what most changes the result: scope, style, the key numbers. Then build without asking again.` : ""}`;
}
