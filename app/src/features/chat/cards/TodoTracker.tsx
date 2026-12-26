/**
 * The tasks line on the composer's shelf: the step in hand and
 * the progress count, visible only while a turn with an unfinished task list
 * is running. Clicking scrolls the transcript to the live inline card. The
 * composer owns the Stop control.
 */
import { memo } from "react";
import { useThreadsStore } from "@/state/threadsStore";
import { TodoMark } from "./TodoCard";

export const TodoTracker = memo(function TodoTracker({
  threadId,
  onJumpToCard,
}: {
  threadId: string;
  onJumpToCard?: () => void;
}) {
  // The running turn's list keeps its identity between updates, so a streaming reply does not redraw the line.
  const todos = useThreadsStore((state) => {
    const turn = state.turnsByThread[threadId]?.at(-1);
    return turn?.status === "running" ? turn.todos : null;
  });
  if (!todos) return null;
  const done = todos.filter((t) => t.status === "completed").length;
  if (done === todos.length) return null;
  const current = todos.find((t) => t.status === "in_progress");

  return (
    <button type="button" onClick={onJumpToCard} className="shelf-row" aria-label={`Tasks, ${done} of ${todos.length} done. Jump to the list`}>
      <span className="shelf-icon" aria-hidden="true"><TodoMark status="in_progress" live /></span>
      <span className="shelf-text">{current ? current.activeForm : "Working through the tasks"}</span>
      <span className="shelf-meta">{done}/{todos.length}</span>
    </button>
  );
});
