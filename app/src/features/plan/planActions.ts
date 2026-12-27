/** What the panel asks the host to do to a plan. Each resolves with the answer or throws the host's reason. */
import { hostClient } from "@/bridge/client";
import type { HostCommand, PlanNoteState, PlanSourceInfo, PlanSourceInput } from "@/protocol/messages";

type PlanCommand = Extract<HostCommand, { type: "plan" }>;
/** One action, without the fields every plan command shares. */
type Action = PlanCommand extends infer Command ? Command extends PlanCommand ? Omit<Command, "id" | "type" | "projectId"> : never : never;

async function ask<T = unknown>(projectId: string, action: Action, failure: string, timeoutMs?: number): Promise<T> {
  const ack = await hostClient.request({ type: "plan", projectId, ...action } as Parameters<typeof hostClient.request>[0], timeoutMs);
  if (!ack.ok) throw new Error(ack.error ?? failure);
  return ack.data as T;
}

export const createNote = (projectId: string, note: string, text = "") =>
  ask<{ path: string }>(projectId, { action: "note_op", op: "create", note, text }, "Wright could not create that note.").then((data) => data.path);

export const renameNote = (projectId: string, note: string, to: string) =>
  ask<{ from: string; to: string }>(projectId, { action: "note_op", op: "rename", note, to }, "Wright could not rename that note.").then((data) => data.to);

export const moveFolder = (projectId: string, note: string, to: string) =>
  ask(projectId, { action: "note_op", op: "move_folder", note, to }, "Wright could not move that folder.", 60_000);

export const deleteNote = (projectId: string, note: string) =>
  ask(projectId, { action: "note_op", op: "delete", note }, "Wright could not delete that note.");

export const clearPlan = (projectId: string) =>
  ask<{ notes: number; sources: number }>(projectId, { action: "clear" }, "Wright could not clear this plan.", 60_000);

export const pinNote = (projectId: string, note: string, pinned: boolean) =>
  ask(projectId, { action: "note_op", op: pinned ? "pin" : "unpin", note }, "Wright could not change that note.");

export const importDocument = (projectId: string, title: string, text: string, split: boolean) =>
  ask<{ notes: string[] }>(projectId, { action: "import", title, text, split }, "Wright could not import that document.", 60_000).then((data) => data.notes);

export const revealPlanFolder = (projectId: string) =>
  ask<{ dir: string }>(projectId, { action: "reveal" }, "Wright could not open the plan's folder.").then((data) => data.dir);

export const exportPlanFolder = (projectId: string) =>
  ask<{ dir?: string; notes: number; pictures: number; missing: string[] }>(projectId, { action: "export" }, "Could not export the plan.", 90_000);

export async function exportMarkdown(projectId: string, note: string): Promise<void> {
  const { state } = await ask<{ state: PlanNoteState }>(projectId, { action: "note", note }, "Could not read this note.");
  if (state.path !== note) throw new Error("The note changed. Try exporting again.");
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([state.text], { type: "text/markdown;charset=utf-8" }));
  link.download = `${state.path.split("/").pop()}.md`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
}

export const adoptPlan = (projectId: string, from: string) =>
  ask(projectId, { action: "adopt", from }, "Wright could not copy that plan.", 60_000);

export const searchPlan = (projectId: string, query: string) =>
  ask<{ hits: Array<{ note: string; line: number; text: string }> }>(projectId, { action: "search", query }, "Wright could not search the plan.").then((data) => data.hits);

export const revertEdit = (projectId: string, note: string, edit: string) =>
  ask(projectId, { action: "revert_edit", note, edit }, "Wright could not undo that edit.");

export const addSource = (projectId: string, source: PlanSourceInput) =>
  ask<{ source: PlanSourceInfo }>(projectId, { action: "source_op", op: "add", source }, "Wright could not add that source.").then((data) => data.source);

export const copyChatImage = (projectId: string, threadId: string, mediaId: string, note: string) =>
  ask<{ source: PlanSourceInfo }>(projectId, { action: "source_op", op: "copy_chat", threadId, mediaId, note }, "Could not save this reference.", 60_000).then((data) => data.source);

export const updateSource = (projectId: string, sourceId: string, change: { title?: string; note?: string; enabled?: boolean }) =>
  ask(projectId, { action: "source_op", op: "update", sourceId, ...change }, "Wright could not change that source.");

export const removeSource = (projectId: string, sourceId: string) =>
  ask(projectId, { action: "source_op", op: "remove", sourceId }, "Wright could not remove that source.");

export const readSource = (projectId: string, sourceId: string) =>
  ask<{ info: PlanSourceInfo; text?: string; mediaType?: string; data?: string }>(projectId, { action: "asset", source: sourceId }, "That source is no longer in the plan.");
