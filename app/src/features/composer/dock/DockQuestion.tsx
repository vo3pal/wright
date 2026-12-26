/**
 * A question Wright asked (ask_user), in the backing around the composer: the
 * question and its options by letter. Picking an option answers it; so do
 * words typed in the message box below, which is why there is no "Other" row.
 * Several questions are paged through, one on screen at a time, and sent
 * together once each has been dealt with. The pager's forward arrow moves on
 * without answering, which leaves that choice to Wright.
 */
import { useId, useLayoutEffect, useRef } from "react";
import { Check, ChevronLeft, ChevronRight, ChevronUp, Minus } from "lucide-react";
import { optionKey } from "./questionModel";
import { questionActions, useQuestionUi, type Asking } from "./questionStore";

export function DockQuestion({ asking }: { asking: Asking }) {
  const ui = useQuestionUi(asking);
  const { draft } = ui;
  const root = useRef<HTMLElement>(null);
  const titleId = useId();
  const many = asking.questions.length > 1;
  const question = asking.questions[draft.step] ?? asking.questions[0]!;
  const picked = draft.picks[draft.step] ?? [];
  const typedAnswer = draft.texts[draft.step] ?? "";
  // Dealing with this question completes the answer when every other one is already dealt with.
  const completes = draft.done.every((done, index) => done || index === draft.step);
  const hasAnswer = picked.length > 0 || typedAnswer.length > 0;
  const forwardLabel = draft.done[draft.step] ? "Next question"
    : hasAnswer ? (completes ? "Send answers" : "Next question")
    : completes ? (many ? "Send, leaving this one to Wright" : "Let Wright decide")
    : "Skip, and let Wright decide this one";

  // When the question leaves, the keyboard goes back to the message box it sat on, and its draft is dropped.
  useLayoutEffect(() => {
    const node = root.current;
    return () => {
      questionActions.forget(asking);
      if (!node?.contains(document.activeElement)) return;
      const editor = node.closest(".composer-frame")?.querySelector<HTMLElement>('[aria-label="Message Wright"]');
      requestAnimationFrame(() => editor?.focus());
    };
  }, [asking]);

  return (
    <section ref={root} className={`dock-prompt dock-question ${ui.collapsed ? "is-collapsed" : ""} ${ui.sending ? "is-sending" : ""}`}
      role="group" aria-labelledby={titleId} aria-busy={ui.sending}>
      <header className="dock-question-head">
        <h3 id={titleId} className="dock-question-text selectable">{question.question}</h3>
        <div className="dock-question-tools">
          <div className="dock-question-pager" role="group" aria-label="Questions">
            {many && (
              <>
                <button type="button" className="dock-icon-button is-small" disabled={ui.sending || draft.step === 0}
                  aria-label="Previous question" data-tooltip="Previous question" onClick={() => questionActions.goTo(asking, draft.step - 1)}>
                  <ChevronLeft size={15} strokeWidth={1.9} />
                </button>
                <span className="dock-question-count" aria-live="polite">{draft.step + 1} of {asking.questions.length}</span>
              </>
            )}
            <button type="button" className="dock-icon-button is-small" disabled={ui.sending}
              aria-label={forwardLabel} data-tooltip={forwardLabel} onClick={() => questionActions.next(asking)}>
              <ChevronRight size={15} strokeWidth={1.9} />
            </button>
          </div>
          <button type="button" className="dock-icon-button" aria-expanded={!ui.collapsed}
            aria-label={ui.collapsed ? "Show the options" : "Hide the options"} data-tooltip={ui.collapsed ? "Show the options" : "Hide the options"}
            onClick={() => questionActions.toggleCollapsed(asking)}>
            {ui.collapsed ? <ChevronUp size={15} strokeWidth={1.9} /> : <Minus size={15} strokeWidth={1.9} />}
          </button>
        </div>
      </header>
      {!ui.collapsed && (
        <>
          <div className="dock-options" role={question.multiSelect ? "group" : "radiogroup"} aria-labelledby={titleId}>
            {question.options.map((option, index) => {
              const chosen = picked.includes(index);
              return (
                <button key={index} type="button" role={question.multiSelect ? "checkbox" : "radio"} aria-checked={chosen} disabled={ui.sending}
                  className={`dock-option ${draft.highlight === index ? "is-highlighted" : ""} ${chosen ? "is-picked" : ""}`}
                  onClick={() => questionActions.pick(asking, index)}>
                  <span className="dock-option-key" aria-hidden="true">{optionKey(index)}</span>
                  <span className="dock-option-copy">
                    <span className="dock-option-label">{option.label}</span>
                    {option.description && <span className="dock-option-detail">{option.description}</span>}
                  </span>
                  {chosen && <span className="dock-option-mark" aria-hidden="true"><Check size={15} strokeWidth={2.1} /></span>}
                </button>
              );
            })}
          </div>
          {typedAnswer && <p className="dock-question-typed selectable"><span>Your answer: </span>{typedAnswer}</p>}
          {question.multiSelect && (
            <footer className="dock-question-foot">
              <span className="dock-question-hint">Pick any that apply</span>
              <button type="button" className="dock-primary-button" disabled={ui.sending} onClick={() => questionActions.confirm(asking)}>
                {completes ? "Send" : "Next"}
              </button>
            </footer>
          )}
          {ui.error && <p role="alert" className="dock-prompt-error">{ui.error}</p>}
        </>
      )}
    </section>
  );
}
