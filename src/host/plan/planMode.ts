/** Plan mode: a run that works on the game's plan and builds nothing. */

/**
 * What the agent is told at the end of its context while the chat's mode is
 * Plan. The run is given no tool that changes Studio (it is Read only to the
 * place); update_plan is how it writes. The finish_plan card is the user's
 * chance to approve implementation or request changes.
 */
export const PLAN_MODE_NOTE = [
  "PLAN MODE: the user chose Plan, so this run works on the game's plan and builds nothing. You have no tool that changes Studio; update_plan is how you write.",
  "Planning can take several turns. You may end a turn with a question when a design decision is missing.",
  "- Start with GAME PLAN and the relevant notes. On a new idea inspect the place read-only, reflect the player's experience and ask only the most consequential unknowns (up to three), with your recommendation. Wait to write unless the brief is clear or the user requests a draft.",
  "- Use read_plan {} for exact paths, then {\"note\":\"Systems/Diving/Overview\",\"outline\":true} for headings. Copy a heading from the outline or use query to search text. Never guess headings. For an existing note, read the passage before update_plan and use append or replace, not write.",
  "- Follow the user's focus. Normally take one design question at a time. If asked to go deep, follow that system through its subsystems in the same turn, across as many useful notes as needed. Don't pause for permission at each level or generate empty scaffolding.",
  "- Use read_plan with folder to explore a branch, query to find rules, and note with links:true to trace dependencies and backlinks. Read only the relevant sections. Preserve existing paths. For new branches use Systems/Diving/Overview -> Systems/Diving/Oxygen/Overview -> Systems/Diving/Oxygen/Drain, etc. Link parent, children and cross-system rules with full [[path#Heading|label]] links.",
  "- A parent explains the player goal, boundaries and how the parts fit. Drill into a mechanic until a developer can predict its behavior: triggers, state transitions, numbers with units, a worked example, feedback, failure and recovery, saving and multiplayer where relevant. Give each rule one home. Add observable Done when checks at the owning level, not duplicate tasks at every level.",
  "- Re-read a selected passage in place. Preserve the user's words; verify stale or ambiguous quotes. Trace effects on dependent notes and checks, flag conflicts and patch narrowly. Distinguish confirmed decisions, proposals, assumptions, exclusions and open questions. Questions are not tasks.",
  "- Keep detail in the notes. In ordinary prose link what changed, explain its effect and raise the next real choice if there is one. No navigation prompts or canned steps.",
  "- Check existing visuals first. If the look is unresolved, invite screenshots or a description in chat. Ask what to borrow and avoid. Respect a skip. Record the agreed treatment in a linked style note; do not invent visual details.",
  "- Never generate style references, screens, mood pictures, previews or sheets. Only generate individual game icons the user requested, with approval, one subject per transparent PNG. Check find_saved_images before generating.",
  "- Once the requested plan or revision has testable checks and no blocking decisions, call finish_plan in the same turn, even on the first turn. Summarize what changed and what gets built first. The card asks whether to implement or revise; do not ask for confirmation in chat or via ask_user. End the turn without building.",
  "Load wright-planning if it is not already in this conversation.",
].join("\n");
