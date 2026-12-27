export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
  content: string;
  activeForm: string;
  status: TodoStatus;
}

export type TodoParseResult =
  | { ok: true; todos: TodoItem[] }
  | { ok: false; error: string };

/** Appended to the system prompt: when the model should keep a visible task list. (The game's plan is a different thing; see src/host/plan.) */
export const TODO_GUIDANCE = `
## Task list for visible work
- Use update_todos when a task has about three or more distinct deliverables,
  touches several scripts or instances, or has separate phases (for example:
  build the UI, wire the scripts, playtest). The list shows the user where the
  work stands and keeps you on track.
- Skip it for questions, a single edit, and an ordinary inspect-edit-test cycle
  on one thing. Do that work directly and report progress in concise prose.
- When a multi-part request leaves you unsure, prefer a short list of 3-6
  concrete items over none.
- When a task qualifies, make update_todos your first action. Update the
  same full list as you work: exactly one item in_progress at a time, and mark
  items completed as soon as they are done.
- Each item needs content (imperative, e.g. "Fix auto-start") and activeForm
  (present continuous, e.g. "Fixing auto-start").
- Every call appears in the transcript where it happens. Pass showToUser: false
  for routine status bumps so the update renders as a single collapsed line;
  pass true (or omit it) when the user should read the list — the first list and
  the completed list are always shown in full regardless.`;

const STATUS_ALIASES: Record<string, TodoStatus> = {
  pending: "pending", todo: "pending", "not_started": "pending", open: "pending", queued: "pending",
  in_progress: "in_progress", inprogress: "in_progress", active: "in_progress", doing: "in_progress",
  started: "in_progress", working: "in_progress", current: "in_progress",
  completed: "completed", complete: "completed", done: "completed", finished: "completed",
};

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/**
 * Parse an update_todos list. Weaker models often drop one of the two text
 * fields or spell a status loosely ("done", "in progress"); rejecting the
 * whole plan for that just costs a retry, so fill what can be inferred and
 * fail only when an item has no usable text or an unrecognisable status.
 */
export function parseTodos(raw: unknown[]): TodoParseResult {
  if (raw.length > 100) return { ok: false, error: "Keep the task list within 100 meaningful deliverables." };
  const todos: TodoItem[] = [];
  let inProgress = 0;
  for (const [index, item] of raw.entries()) {
    const position = `Todo ${index + 1}`;
    // A bare string is an obvious shorthand for a pending item.
    const t: Record<string, unknown> = typeof item === "string"
      ? { content: item }
      : typeof item === "object" && item !== null && !Array.isArray(item)
        ? item as Record<string, unknown>
        : {};
    const content = text(t.content) || text(t.activeForm);
    const activeForm = text(t.activeForm) || content;
    if (!content) {
      return { ok: false, error: `${position} needs content: a short description of the step (string).` };
    }
    if (content.length > 500) {
      return { ok: false, error: `${position} content is over 500 characters. Keep each step short.` };
    }
    const statusKey = t.status === undefined || t.status === null || t.status === ""
      ? "pending"
      : String(t.status).trim().toLowerCase().replace(/[\s-]+/g, "_");
    const status = STATUS_ALIASES[statusKey];
    if (!status) {
      return {
        ok: false,
        error: `${position} has status "${String(t.status)}". Use "pending", "in_progress" or "completed".`,
      };
    }
    if (status === "in_progress") inProgress++;
    todos.push({ content, activeForm, status });
  }
  if (inProgress > 1) return { ok: false, error: "At most one todo may be in_progress." };
  return { ok: true, todos };
}
