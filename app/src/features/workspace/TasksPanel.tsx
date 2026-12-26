/** The task list of one chat as a docked panel: every step of the work in hand and where it stands. */
import { ListTodo } from "lucide-react";
import { useThreadsStore } from "@/state/threadsStore";
import { TodoMark } from "@/features/chat/cards/TodoCard";

export function TasksPanel({ threadId }: { threadId: string | null }) {
  // The newest turn that has a task list; an older list stays visible as history.
  const turn = useThreadsStore((state) => {
    const turns = threadId ? state.turnsByThread[threadId] : undefined;
    if (!turns) return undefined;
    for (let index = turns.length - 1; index >= 0; index -= 1) if (turns[index]!.todos?.length) return turns[index];
    return undefined;
  });
  const todos = turn?.todos ?? [];
  const running = turn?.status === "running";
  const done = todos.filter((todo) => todo.status === "completed").length;

  if (todos.length === 0) {
    return (
      <div className="plan-panel">
        <div className="changes-pane-empty">
          <ListTodo size={20} strokeWidth={1.5} aria-hidden="true" />
          <p>No tasks yet</p>
          <span>{threadId ? "Wright lists its steps here when a request has several." : "Open a chat to see its tasks."}</span>
        </div>
      </div>
    );
  }

  return (
    <div className="plan-panel" aria-label={`Tasks, ${done} of ${todos.length} done`}>
      <p className="plan-panel-meta">{done} of {todos.length} done{running ? "" : " · task ended"}</p>
      <ol className="plan-panel-list">
        {todos.map((todo, index) => (
          <li key={index} className={`plan-panel-item is-${todo.status}`}>
            <TodoMark status={todo.status} live={running} />
            <span className="selectable">{todo.status === "in_progress" && running ? todo.activeForm : todo.content}</span>
          </li>
        ))}
      </ol>
    </div>
  );
}
