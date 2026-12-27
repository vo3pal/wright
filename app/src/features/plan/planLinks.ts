/**
 * Ways into the plan from the rest of the app: a `plan:` link in one of
 * Wright's replies, and "Save to plan" on a reply. Kept apart from the panel
 * so the chat can use them without loading the editor.
 */
import { hostClient } from "@/bridge/client";
import type { AccessMode } from "@/protocol/messages";
import { useComposerStore } from "@/state/composerStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import { focusPaneComposer, useLayoutStore } from "@/features/workspace/layoutStore";
import { findChatPanel } from "@/features/workspace/layoutModel";
import { createNote } from "./planActions";
import { freeNoteName, planKeyOf } from "./planModel";
import { flushPlan, usePlanStore } from "./planStore";

/** The note and heading a `plan:` address names, or null when it is not one. */
export function planLinkTarget(href: string): { target: string; heading: string } | null {
  if (!href.startsWith("plan:")) return null;
  let address = href.slice(5);
  try { address = decodeURIComponent(address); } catch { /* used as written */ }
  const hash = address.indexOf("#");
  const target = (hash < 0 ? address : address.slice(0, hash)).trim();
  return target ? { target, heading: hash < 0 ? "" : address.slice(hash + 1).trim() } : null;
}

/** Show the Plan panel and take it to the note a link names. */
export function openPlanLink(href: string): void {
  const link = planLinkTarget(href);
  if (!link) return;
  useLayoutStore.getState().showSidePanel("plan");
  usePlanStore.getState().follow(link.target, link.heading);
}

export function openPlanReference(path: string): void {
  useLayoutStore.getState().showSidePanel("plan");
  if (path) usePlanStore.getState().follow(path, "");
}

const noteName = (text: string): string => {
  const line = text.split("\n").map((entry) => entry.replace(/^[#>\s*-]+/, "").replace(/[*_`[\]]/g, "").trim()).find(Boolean) ?? "";
  // eslint-disable-next-line no-control-regex
  const name = line.replace(/[\/:*?"<>|#^\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 60).trim();
  return name || "Saved reply";
};

/** Keep one of Wright's replies as a new note of the chat's game, and show it. */
export async function saveReplyToPlan(threadId: string, text: string): Promise<string> {
  const threads = useThreadsStore.getState();
  const projectId = threads.threads.find((thread) => thread.id === threadId)?.projectId;
  const project = threads.projects.find((candidate) => candidate.id === projectId);
  if (!project) throw new Error("Wright could not tell which game this chat belongs to.");
  const key = planKeyOf(project);
  const plans = usePlanStore.getState();
  await flushPlan(key);
  if (!plans.indexes[key]) await plans.load(project.id, key);
  const path = await createNote(project.id, freeNoteName(usePlanStore.getState().indexes[key]?.notes ?? [], noteName(text)), `${text.trimEnd()}\n`);
  useLayoutStore.getState().showSidePanel("plan");
  usePlanStore.getState().show(key, path);
  return path;
}

const BUILD_ALL = "Build everything the game's plan lists, one checklist item at a time, until every item is ticked.";

/** Append after existing mentions so their stored character offsets don't change. Never send for the user. */
export function draftPlanMessage(projectId: string, threadId: string | null, quote: string): void {
  const threads = useThreadsStore.getState();
  const layout = useLayoutStore.getState();
  const thread = threads.threads.find((entry) => entry.id === threadId && entry.projectId === projectId && !entry.archived);
  const panel = thread && findChatPanel(layout.layout, thread.id);
  if (thread && (!panel || threads.runs[thread.id] || threads.queue.some((entry) => entry.threadId === thread.id))) {
    throw new Error("Finish the current turn before discussing this passage.");
  }
  const key = thread?.id ?? `new:${projectId}`;
  const composer = useComposerStore.getState();
  const prior = composer.drafts[key] ?? { text: "", references: [] };
  if (prior.text.trimStart().startsWith("/")) throw new Error("Finish the slash command in the message box first.");
  composer.setAccess(key, "plan");
  composer.setDraft(key, { ...prior, text: prior.text ? `${prior.text}\n\n${quote}` : quote });
  if (panel) layout.activate(panel.panel.id);
  else threads.startNewChat(projectId, true);
  focusPaneComposer();
}
export const PLAN_WITH_WRIGHT = "Help me plan this game. Look at the place and at the plan so far, then ask me what you need to know and write the plan as we decide things.";

/** The chat a plan action runs in: the focused one of this game, or a new one. */
async function chatFor(projectId: string, threadId: string | null, fresh: boolean): Promise<string> {
  const project = useThreadsStore.getState().projects.find((entry) => entry.id === projectId);
  if (!project) throw new Error("This place is no longer available.");
  await flushPlan(planKeyOf(project));
  const threads = useThreadsStore.getState();
  const current = threads.threads.find((thread) => thread.id === threadId);
  if (!fresh && current && current.projectId === projectId && !current.archived) return current.id;
  const made = await hostClient.request({ type: "new_thread", projectId });
  const id = (made.data as { thread?: { id: string } } | undefined)?.thread?.id;
  if (!made.ok || !id) throw new Error(made.error ?? "Wright could not create a chat.");
  useThreadsStore.getState().selectThread(id);
  return id;
}

/**
 * The mode a build runs in: the chat's own, unless that mode cannot change
 * Studio. A chat that was planning goes back to the user's usual mode (or
 * Auto), and its mode menu shows that.
 */
function buildAccess(threadId: string): AccessMode {
  const composer = useComposerStore.getState();
  const usual = usePreferencesStore.getState().accessMode;
  const chosen = composer.access[threadId] ?? usual;
  if (chosen !== "plan" && chosen !== "read_only") return chosen;
  const access = usual === "plan" || usual === "read_only" ? "auto" : usual;
  composer.setAccess(threadId, access);
  return access;
}

async function send(command: Parameters<typeof hostClient.request>[0], failure: string): Promise<void> {
  const ack = await hostClient.request(command);
  if (!ack.ok) throw new Error(ack.error ?? failure);
}

/** A build in a mode the user picked on the spot: the chat's mode menu follows it. */
function chosenAccess(threadId: string, access: AccessMode | undefined): AccessMode {
  if (!access) return buildAccess(threadId);
  useComposerStore.getState().setAccess(threadId, access);
  return access;
}

/** Send one checklist item (or, with no item, the next open one) to a chat to be built. */
export async function buildFromPlan(projectId: string, threadId: string | null, item: string, fresh = false, access?: AccessMode): Promise<void> {
  const chat = await chatFor(projectId, threadId, fresh);
  await send({ type: "run", threadId: chat, text: item, command: "build", mode: "queue", access: chosenAccess(chat, access) }, "Wright could not start that build.");
}

/** "Build all": a goal tied to the plan. Wright keeps starting runs until every item is ticked, or it needs the user. */
export async function buildWholePlan(projectId: string, threadId: string | null, access?: AccessMode): Promise<void> {
  const chat = await chatFor(projectId, threadId, false);
  await send({ type: "goal", threadId: chat, action: "set", objective: BUILD_ALL, plan: true, access: chosenAccess(chat, access) }, "Wright could not start building the plan.");
}

/** Start planning with Wright: a Plan mode message in the focused chat of this game, or a new one. */
export async function planWithWright(projectId: string, threadId: string | null): Promise<void> {
  const chat = await chatFor(projectId, threadId, false);
  useComposerStore.getState().setAccess(chat, "plan");
  await send({ type: "run", threadId: chat, text: PLAN_WITH_WRIGHT, mode: "queue", access: "plan" }, "Wright could not start planning.");
}
