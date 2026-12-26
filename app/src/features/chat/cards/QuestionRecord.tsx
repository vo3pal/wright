/**
 * An ask_user call in the transcript. While it waits, the question itself is
 * above the message box, so here it is one quiet line. Once settled it reads
 * like a message from the user: each question, and what they said to it.
 */
import { MessageCircleQuestion } from "lucide-react";
import { answerText } from "@/features/composer/dock/questionModel";
import type { QuestionState } from "@/state/turnReducer";
import { ActivityRow } from "../components/ActivityRow";
import "@/features/composer/dock/dock.css";

export function QuestionRecord({ question }: { question: QuestionState }) {
  if (question.status === "waiting") {
    return <ActivityRow leadingIcon={<MessageCircleQuestion size={14} strokeWidth={1.65} aria-hidden="true" />} label="Waiting for your answer…" active />;
  }
  return (
    <dl className="question-record selectable">
      {question.questions.map((entry, index) => {
        const said = question.status === "answered" ? answerText(question.answers?.[index]) : "";
        return (
          <div key={index}>
            <dt>Q: {entry.question}</dt>
            <dd className={said ? undefined : "is-quiet"}>
              {said || (question.status === "cancelled" ? "Not answered" : "Skipped, so Wright chose")}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}
