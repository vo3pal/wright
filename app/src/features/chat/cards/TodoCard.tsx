/**
 * Inline plan: a quiet bordered card with one row per step.
 * Outline marks: a dashed ring for pending steps, a ring with a slowly
 * turning arc for the current step, and a green outlined check when done.
 */
import { forwardRef, useId } from "react";
import { ChevronDown } from "lucide-react";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import type { TodoCardState } from "@/state/turnReducer";
import { AnimatedCollapse } from "../components/AnimatedCollapse";

function taskKey(content: string, activeForm: string, occurrence: number): string {
  let hash = 2166136261;
  for (const char of `${content}\u0000${activeForm}\u0000${occurrence}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return `task-${(hash >>> 0).toString(36)}`;
}

/** Status mark shared by the plan card and the tracker above the composer. */
export function TodoMark({ status, live }: { status: string; live: boolean }) {
  if (status === "completed") {
    return (
      <svg className="todo-mark is-done" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <path d="M5.3 8.2 7.1 10l3.6-3.8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (status === "in_progress") {
    return (
      <svg className={`todo-mark is-current ${live ? "is-live" : ""}`} width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
        <circle className="todo-mark-track" cx="8" cy="8" r="6.25" fill="none" strokeWidth="1.5" />
        <circle className="todo-mark-arc" cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5"
          strokeLinecap="round" strokeDasharray="10 40" />
      </svg>
    );
  }
  return (
    <svg className="todo-mark is-pending" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2.2 2.2" />
    </svg>
  );
}

export const TodoCard = forwardRef<HTMLDivElement, { card: TodoCardState; running: boolean }>(
  function TodoCard({ card, running }, ref) {
    const defaultView = usePreferencesStore((state) => state.todoCardDefault);
    const saved = useChatUiStore((state) => state.activities[card.toolCallId]);
    const updateActivity = useChatUiStore((state) => state.updateActivity);
    const bodyId = useId();
    const todos = card.todos;
    const done = todos.filter((todo) => todo.status === "completed").length;
    const total = todos.length;
    const allDone = total > 0 && done === total;
    const isCreation = card.ordinal === 0;
    const open = saved?.open ?? (
      defaultView === "expanded" ||
      (defaultView === "smart" && (isCreation || allDone || card.showToUser || running))
    );
    const title = isCreation ? "Tasks" : "Tasks updated";
    const meta = total > 0 ? `${done}/${total}` : card.status === "failed" ? "Update rejected" : "Empty";

    const occurrences = new Map<string, number>();
    return (
      <section ref={ref} className="todo-plan min-w-0" aria-label={`${title}, ${done} of ${total} done`}>
        <button type="button" className="todo-plan-head" aria-expanded={open} aria-controls={bodyId}
          onClick={() => updateActivity(card.toolCallId, { open: !open })}>
          <span className={running && card.status === "running" ? "shimmer-text" : ""}>{title}</span>
          <span className="todo-plan-meta">{meta}</span>
          <ChevronDown size={12} strokeWidth={1.75} className={`todo-plan-chevron ${open ? "" : "is-closed"}`} aria-hidden="true" />
        </button>
        <AnimatedCollapse id={bodyId} open={open} className="inspection-group-collapse" innerClassName="inspection-group-collapse-inner">
          {() => <ol className="todo-plan-list">
            {todos.length === 0 && (
              <li className="todo-plan-empty">
                {card.status === "failed" ? "This update to the task list was not accepted." : "The task list has no remaining items."}
              </li>
            )}
            {todos.map((todo) => {
              const base = `${todo.content}\u0000${todo.activeForm}`;
              const occurrence = occurrences.get(base) ?? 0;
              occurrences.set(base, occurrence + 1);
              return (
                <li key={taskKey(todo.content, todo.activeForm, occurrence)} className={`todo-plan-item is-${todo.status}`}>
                  <TodoMark status={todo.status} live={running} />
                  <span className="todo-plan-text selectable">{todo.status === "in_progress" && running ? todo.activeForm : todo.content}</span>
                </li>
              );
            })}
          </ol>}
        </AnimatedCollapse>
      </section>
    );
  },
);
