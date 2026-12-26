/**
 * Answering an ask_user call, as plain state: which question is on screen,
 * what has been picked or typed for each, and when the whole answer is ready
 * to send. One question with one answer is sent by its first pick; several
 * questions are stepped through and sent once each has been dealt with.
 */
import type { QuestionAnswer } from "@/protocol/messages";
import type { AskQuestion } from "@/protocol/questions";

export interface AnswerDraft {
  /** The question on screen. */
  step: number;
  /** Picked options of each question, by position. */
  picks: number[][];
  /** What the user typed for each question. */
  texts: string[];
  /** Questions the user has dealt with: answered, or passed over. */
  done: boolean[];
  /** The option the arrow keys are on, in the question on screen. */
  highlight: number | null;
}

export type Reply = { skip: true } | { answers: QuestionAnswer[] };
/** A change to the draft, and the reply to send when that change completed it. */
export interface Step { draft: AnswerDraft; send?: Reply }

export function emptyDraft(questions: readonly AskQuestion[]): AnswerDraft {
  return { step: 0, picks: questions.map(() => []), texts: questions.map(() => ""), done: questions.map(() => false), highlight: null };
}

/** What goes to the host: every question's answer in order, or a skip when nothing was answered at all. */
export function replyOf(draft: AnswerDraft): Reply {
  const answers = draft.picks.map((picked, index): QuestionAnswer => {
    const text = (draft.texts[index] ?? "").trim();
    return { ...(picked.length ? { picked: [...picked].sort((a, b) => a - b) } : {}), ...(text ? { text } : {}) };
  });
  return answers.some((answer) => answer.picked?.length || answer.text) ? { answers } : { skip: true };
}

/** The current question is dealt with: send when all are, else show the next one that is not. */
function settle(draft: AnswerDraft): Step {
  const done = draft.done.map((value, index) => index === draft.step ? true : value);
  const next = { ...draft, done, highlight: null };
  if (done.every(Boolean)) return { draft: next, send: replyOf(next) };
  let step = draft.step;
  do { step = (step + 1) % done.length; } while (done[step]);
  return { draft: { ...next, step } };
}

const replaced = <T,>(list: readonly T[], index: number, value: T): T[] => list.map((item, position) => position === index ? value : item);

/** Click or Enter on an option. One-answer questions are settled by it; a multi-select question toggles the option. */
export function pick(draft: AnswerDraft, questions: readonly AskQuestion[], option: number): Step {
  const question = questions[draft.step];
  if (!question || option < 0 || option >= question.options.length) return { draft };
  const current = draft.picks[draft.step] ?? [];
  if (question.multiSelect) {
    const picked = current.includes(option) ? current.filter((value) => value !== option) : [...current, option];
    return { draft: { ...draft, picks: replaced(draft.picks, draft.step, picked), done: replaced(draft.done, draft.step, false) } };
  }
  // A pick replaces anything typed for a one-answer question.
  return settle({ ...draft, picks: replaced(draft.picks, draft.step, [option]), texts: replaced(draft.texts, draft.step, "") });
}

/** An answer in the user's own words. It stands alone for a one-answer question and beside the picks of a multi-select one. */
export function typed(draft: AnswerDraft, questions: readonly AskQuestion[], text: string): Step {
  const question = questions[draft.step];
  const words = text.trim();
  if (!question || !words) return { draft };
  return settle({
    ...draft,
    texts: replaced(draft.texts, draft.step, words),
    picks: question.multiSelect ? draft.picks : replaced(draft.picks, draft.step, []),
  });
}

/** Done choosing in a multi-select question. */
export function confirm(draft: AnswerDraft): Step {
  return settle(draft);
}

/**
 * The pager's forward arrow. A question not yet dealt with is settled with
 * whatever it has, so one with nothing picked is left to Wright; one already
 * dealt with just shows the next question.
 */
export function next(draft: AnswerDraft): Step {
  if (!draft.done[draft.step]) return settle(draft);
  const ahead = draft.step + 1 < draft.done.length ? draft.step + 1 : draft.done.findIndex((done) => !done);
  return { draft: ahead < 0 ? draft : goTo(draft, ahead) };
}

export function goTo(draft: AnswerDraft, step: number): AnswerDraft {
  return step >= 0 && step < draft.done.length && step !== draft.step ? { ...draft, step, highlight: null } : draft;
}

/** Arrow keys: down from nothing lands on the first option, up on the last, and both wrap. */
export function moveHighlight(draft: AnswerDraft, questions: readonly AskQuestion[], direction: 1 | -1): AnswerDraft {
  const count = questions[draft.step]?.options.length ?? 0;
  if (count === 0) return draft;
  const highlight = draft.highlight === null ? (direction > 0 ? 0 : count - 1) : (draft.highlight + direction + count) % count;
  return { ...draft, highlight };
}

/**
 * Enter in an empty message box. It takes the highlighted option; with none
 * highlighted it confirms a multi-select question that has picks, and
 * otherwise does nothing (an empty Enter must never answer by accident).
 */
export function enter(draft: AnswerDraft, questions: readonly AskQuestion[]): Step | null {
  if (draft.highlight !== null) return pick(draft, questions, draft.highlight);
  const question = questions[draft.step];
  return question?.multiSelect && (draft.picks[draft.step]?.length ?? 0) > 0 ? confirm(draft) : null;
}

/** "A", "B", "C", "D". */
export const optionKey = (index: number): string => String.fromCharCode(65 + index);

/** What a settled question shows as its answer. */
export function answerText(answer: { picked: string[]; text?: string } | undefined): string {
  if (!answer) return "";
  return [answer.picked.join(", "), answer.text ?? ""].filter(Boolean).join(" · ");
}
