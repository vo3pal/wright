/**
 * The answer being put together for each waiting question, and sending it.
 * Interaction state for the session only: nothing reaches the host until an
 * answer is complete. The message box and the question above it both act
 * through here, so a click, an arrow key and typed words agree.
 */
import { useMemo } from "react";
import { create } from "zustand";
import { hostClient } from "@/bridge/client";
import type { AskQuestion } from "@/protocol/questions";
import { useThreadsStore } from "@/state/threadsStore";
import { confirm, emptyDraft, enter, goTo, moveHighlight, next, pick, typed, type AnswerDraft, type Reply, type Step } from "./questionModel";

/** A question that is waiting, and where its answer goes. */
export interface Asking { threadId: string; questionId: string; questions: AskQuestion[] }

export interface QuestionUi { draft: AnswerDraft; collapsed: boolean; sending: boolean; error: string | null }

interface QuestionStore { byKey: Record<string, QuestionUi> }

const keyOf = (asking: Asking): string => `${asking.threadId}\u0000${asking.questionId}`;
const fresh = (asking: Asking): QuestionUi => ({ draft: emptyDraft(asking.questions), collapsed: false, sending: false, error: null });

export const useQuestionStore = create<QuestionStore>()(() => ({ byKey: {} }));

function write(asking: Asking, next: QuestionUi): void {
  useQuestionStore.setState((state) => ({ byKey: { ...state.byKey, [keyOf(asking)]: next } }));
}

async function deliver(asking: Asking, reply: Reply): Promise<void> {
  let problem: string | null = null;
  try {
    const ack = await hostClient.request({ type: "answer_question", threadId: asking.threadId, questionId: asking.questionId, ...reply });
    if (!ack.ok) problem = ack.error ?? "Wright could not record that answer.";
  } catch (reason) {
    problem = reason instanceof Error ? reason.message : "Wright could not record that answer.";
  }
  if (problem === null) return;
  // The question is still on screen: say why, and let the same step be answered again.
  const current = useQuestionStore.getState().byKey[keyOf(asking)];
  if (!current) return;
  const done = current.draft.done.map((value, index) => index === current.draft.step ? false : value);
  write(asking, { ...current, draft: { ...current.draft, done }, sending: false, error: problem });
}

/** Apply one change. False when it changed nothing, so the caller's key or click can mean something else. */
function act(asking: Asking, change: (draft: AnswerDraft) => Step | AnswerDraft | null): boolean {
  const current = useQuestionStore.getState().byKey[keyOf(asking)] ?? fresh(asking);
  // An answer on its way out is not edited underneath.
  if (current.sending) return true;
  const result = change(current.draft);
  if (!result) return false;
  const step: Step = "draft" in result ? result : { draft: result };
  if (step.draft === current.draft && !step.send) return false;
  write(asking, { ...current, draft: step.draft, sending: !!step.send, error: null, collapsed: step.send ? current.collapsed : false });
  if (step.send) void deliver(asking, step.send);
  return true;
}

export const questionActions = {
  pick: (asking: Asking, option: number) => act(asking, (draft) => pick(draft, asking.questions, option)),
  /** The user's own words for the question on screen. False when there were none. */
  typed: (asking: Asking, text: string) => act(asking, (draft) => typed(draft, asking.questions, text)),
  confirm: (asking: Asking) => act(asking, (draft) => confirm(draft)),
  next: (asking: Asking) => act(asking, (draft) => next(draft)),
  goTo: (asking: Asking, step: number) => act(asking, (draft) => goTo(draft, step)),
  moveHighlight: (asking: Asking, direction: 1 | -1) => act(asking, (draft) => moveHighlight(draft, asking.questions, direction)),
  /** Enter in an empty message box. False when it meant nothing to the question. */
  enter: (asking: Asking) => act(asking, (draft) => enter(draft, asking.questions)),
  clearHighlight: (asking: Asking) => act(asking, (draft) => draft.highlight === null ? null : { ...draft, highlight: null }),
  toggleCollapsed: (asking: Asking) => {
    const current = useQuestionStore.getState().byKey[keyOf(asking)] ?? fresh(asking);
    write(asking, { ...current, collapsed: !current.collapsed });
  },
  /** The question left the screen: its draft goes with it. */
  forget: (asking: Asking) => {
    useQuestionStore.setState((state) => {
      const key = keyOf(asking);
      if (!(key in state.byKey)) return state;
      const byKey = { ...state.byKey };
      delete byKey[key];
      return { byKey };
    });
  },
};

export function useQuestionUi(asking: Asking): QuestionUi {
  const saved = useQuestionStore((state) => state.byKey[keyOf(asking)]);
  return useMemo(() => saved ?? fresh(asking), [saved, asking]);
}

/** The question a chat's running task is waiting on, if any. */
export function useWaitingQuestion(threadId: string | null): Asking | null {
  // The record keeps its identity until a question changes, so a streaming reply does not re-render the caller.
  const questions = useThreadsStore((state) => {
    if (!threadId) return undefined;
    const turn = state.turnsByThread[threadId]?.at(-1);
    return turn?.status === "running" ? turn.questions : undefined;
  });
  return useMemo(() => {
    if (!threadId || !questions) return null;
    const waiting = Object.values(questions).find((question) => question.status === "waiting");
    return waiting ? { threadId, questionId: waiting.questionId, questions: waiting.questions } : null;
  }, [threadId, questions]);
}
