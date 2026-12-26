import { parseTodos, TODO_GUIDANCE } from "./todos.js";

let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) console.log(`  ok   - ${name}`);
  else { failed++; console.error(`  FAIL - ${name}`); }
}

const full = parseTodos([{ content: "Build grid", activeForm: "Building grid", status: "completed" }]);
check("a complete item passes unchanged", full.ok && full.todos[0]!.activeForm === "Building grid");

// Captured from openrouter/free: the last item had no content.
const missingContent = parseTodos([{ activeForm: "testing", status: "in_progress" }]);
check("missing content falls back to activeForm", missingContent.ok && missingContent.todos[0]!.content === "testing");

const missingActive = parseTodos([{ content: "Add effects", status: "pending" }]);
check("missing activeForm falls back to content", missingActive.ok && missingActive.todos[0]!.activeForm === "Add effects");

const loose = parseTodos([
  { content: "a", status: "done" },
  { content: "b", status: "In Progress" },
  { content: "c" },
  "d",
]);
check(
  "loose statuses, missing status and bare strings normalise",
  loose.ok && loose.todos.map((todo) => todo.status).join() === "completed,in_progress,pending,pending",
);

const empty = parseTodos([{ status: "pending" }]);
check("an item with no text is still rejected", !empty.ok && empty.error.includes("Todo 1"));

const unknown = parseTodos([{ content: "a", status: "blocked" }]);
check("an unknown status is rejected by name", !unknown.ok && unknown.error.includes("blocked"));

const twoActive = parseTodos([{ content: "a", status: "in_progress" }, { content: "b", status: "active" }]);
check("only one item may be in progress", !twoActive.ok);

check("guidance asks for a plan on multi-part work", /three or more distinct deliverables/.test(TODO_GUIDANCE) && !/Default to NO todo list/.test(TODO_GUIDANCE));
check("guidance still skips plans for single edits", /Skip it for questions, a single edit/.test(TODO_GUIDANCE));

process.exit(failed === 0 ? 0 : 1);
