/** Pure rewind preview/apply decisions and the composer refill used after one. */
import { hostClient } from "@/bridge/client";
import type { MessageAttachment, RewindItem, RewindPreview, RewindScope } from "@/protocol/messages";
import { useCommandLog } from "@/state/commandLogStore";
import { useComposerStore, type ComposerAttachment, type ComposerDraft } from "@/state/composerStore";
import { useThreadsStore } from "@/state/threadsStore";
import type { Turn } from "@/state/turnReducer";
import { isLocalCommand, parseSubmission, type SlashCommandInfo } from "@/features/composer/slashModel";
import { leafName } from "@/lib/studioReference";
import { resendRequest, type Request } from "./turnCommand";
import { loadMedia } from "./media";

export type { Request } from "./turnCommand";

/** The edited message as a composer draft, with mention positions moved behind the command prefix. */
export function editDraftOf(turn: Turn): ComposerDraft {
  const prefix = turn.command ? `/${turn.command}${turn.userText ? " " : ""}` : "";
  return {
    text: `${prefix}${turn.userText}`,
    references: turn.references.map((reference) => ({ ...reference, start: reference.start + prefix.length, end: reference.end + prefix.length })),
  };
}

/** Build the host request an edited message becomes, or why it cannot be sent. */
export function editRequest(
  turn: Turn,
  threadId: string,
  draft: ComposerDraft,
  attachments: MessageAttachment[],
  commands: readonly SlashCommandInfo[],
): Request | { error: string } {
  const submission = parseSubmission(draft.text, commands);
  let command: string | undefined;
  let text = draft.text;
  let references = draft.references;
  if (submission) {
    const name = submission.command.name;
    if (isLocalCommand(name) && name !== "goal") return { error: "That command only runs from the message box." };
    command = name;
    text = submission.argument;
    const shift = draft.text.indexOf(submission.argument, submission.argumentStart);
    references = draft.references
      .filter((reference) => reference.start >= shift)
      .map((reference) => ({ ...reference, start: reference.start - shift, end: reference.end - shift }));
  }
  if (!text.trim() && attachments.length === 0) return { error: "Type a message first." };
  return resendRequest({ ...turn, command, userText: text, references, attachments }, threadId);
}

export function rewindSections(preview: RewindPreview): { unchecked: RewindItem[]; undo: RewindItem[]; done: number; stays: RewindItem[] } {
  return {
    unchecked: preview.items.filter((item) => item.state === "unknown"),
    undo: preview.items.filter((item) => item.state === "undo"),
    done: preview.items.filter((item) => item.state === "done").reduce((sum, item) => sum + (item.count ?? 1), 0),
    stays: preview.items.filter((item) => item.state === "changed" || item.state === "gone" || item.state === "unsupported"),
  };
}

/** What an unchecked row did, in the past tense; the heading already says it was not checked. */
export function uncheckedNote(item: RewindItem): string {
  const count = item.count ?? 1;
  return item.action === "created" ? "Created"
    : item.action === "edited" ? count > 1 ? `Text edited (${count} edits)` : "Text edited"
    : item.action === "deleted" ? "Deleted"
    : item.action === "moved" ? "Moved"
    : item.action === "renamed" ? "Renamed"
    : item.action === "changed" ? item.detail ? `${item.detail} changed` : count > 1 ? `${count} properties changed` : "Changed"
    : "Changed";
}

const OTHER_LABELS: Record<string, string> = {
  generate_mesh: "Generated mesh",
  generate_material: "Generated material",
  generate_animation: "Generated animation",
  batch_ops: "Batch of changes",
  set_property: "Property change",
  install_module: "Module update",
  insert_asset: "Inserted model",
  create_ui_tree: "UI tree",
};

function otherName(tool: string | undefined, count: number | undefined): string {
  const name = tool ?? "other";
  if (name === "run_luau") return count && count > 1 ? `${count} Luau snippets` : "Luau snippet";
  const label = OTHER_LABELS[name] ?? `${name.replaceAll("_", " ").replace(/^./, (letter) => letter.toUpperCase())}`;
  return count && count > 1 ? `${count} × ${label}` : label;
}

export function itemText(item: RewindItem): { name: string; note: string; title?: string } {
  if (item.action === "other") return { name: otherName(item.detail, item.count), note: item.reason ?? "Stays as it is" };
  const name = item.path ? leafName(item.path) : item.detail ?? item.className ?? "Studio change";
  const title = item.path;
  if (item.state !== "undo") return { name, note: item.reason ?? "Stays as it is", ...(title ? { title } : {}) };
  const count = item.count ?? 1;
  const note = item.action === "created" ? "Remove"
    : item.action === "edited" ? count > 1 ? `Restore text (${count} edits)` : "Restore text"
    : item.action === "deleted" ? "Put back"
    : item.action === "moved" ? "Move back"
    : item.action === "renamed" ? "Rename back"
    : item.detail ? `Set ${item.detail} back`
    : count > 1 ? `Set ${count} properties back`
    : "Set back";
  return { name, note, ...(title ? { title } : {}) };
}

export function rewindChoice(preview: RewindPreview, mode: "rewind" | "edit" | "studio"): {
  primary: { label: string; studio: boolean; removeChat: boolean } | null;
  checkAgain: boolean;
} {
  const hasUndo = preview.items.some((item) => item.state === "undo");
  const hasUnknown = preview.items.some((item) => item.state === "unknown");
  if (preview.studio !== "ready" && hasUnknown) {
    return {
      primary: mode === "studio" ? null : { label: mode === "edit" ? "Rewind chat and send" : "Rewind chat only", studio: false, removeChat: true },
      checkAgain: true,
    };
  }
  const studioAllowed = preview.studio === "ready";
  if (mode === "studio") return { primary: hasUndo ? { label: "Undo in Studio", studio: studioAllowed, removeChat: false } : null, checkAgain: false };
  return {
    primary: { label: mode === "edit" ? "Rewind and send" : "Rewind", studio: studioAllowed && hasUndo, removeChat: true },
    checkAgain: false,
  };
}

export async function previewRewind(threadId: string, runId: string, scope: RewindScope): Promise<RewindPreview> {
  const ack = await hostClient.request({ type: "rewind_preview", threadId, runId, scope }, 30_000);
  if (!ack.ok) throw new Error(ack.error ?? "Wright could not check that rewind.");
  return ack.data as RewindPreview;
}

export async function applyRewind(preview: RewindPreview, choice: { studio: boolean; removeChat: boolean }): Promise<
  { ok: true; undone: number; removed: string[] } | { ok: false; error: string; preview?: RewindPreview }
> {
  try {
    const ack = await hostClient.request({
      type: "rewind", threadId: preview.threadId, runId: preview.runId, scope: preview.scope,
      token: preview.token, studio: choice.studio, removeChat: choice.removeChat,
    }, 120_000);
    const data = ack.data as { undone?: unknown; removed?: unknown; preview?: RewindPreview } | undefined;
    if (!ack.ok) return { ok: false, error: ack.error ?? "Wright could not rewind.", ...(data?.preview ? { preview: data.preview } : {}) };
    return {
      ok: true,
      undone: typeof data?.undone === "number" ? data.undone : 0,
      removed: Array.isArray(data?.removed) ? data.removed.filter((runId): runId is string => typeof runId === "string") : [],
    };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function readyEntries(threadId: string, attachments: MessageAttachment[]): Promise<ComposerAttachment[]> {
  return Promise.all(attachments.map(async (attachment) => ({
    localId: crypto.randomUUID(),
    name: attachment.name,
    kind: attachment.kind,
    bytes: attachment.bytes,
    ...(attachment.kind === "image" ? { previewUrl: await loadMedia(threadId, { ...attachment, mediaType: attachment.mediaType as never, label: attachment.name }) ?? undefined } : {}),
    status: "ready" as const,
    attachment,
  })));
}

/** Send the edited message after its rewind; when that fails, put the edit back where the user can send it again. */
export async function sendAfterRewind(threadId: string, request: Request, draft: ComposerDraft, attachments: MessageAttachment[]): Promise<void> {
  try {
    const ack = await hostClient.request(request, 30_000);
    if (!ack.ok) throw new Error(ack.error ?? "Wright could not send that message.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    useComposerStore.getState().setDraft(threadId, draft);
    const restored = await readyEntries(threadId, attachments);
    useComposerStore.getState().updateAttachments(threadId, (current) => [
      ...current,
      ...restored.filter((item) => !current.some((existing) => existing.attachment?.id === item.attachment?.id)),
    ]);
    const afterRunId = useThreadsStore.getState().turnsByThread[threadId]?.at(-1)?.runId ?? null;
    useCommandLog.getState().add(threadId, {
      text: draft.text,
      result: { kind: "text", failed: true, text: `Not sent: ${message} Your edit is back in the message box.` },
      afterRunId,
    });
  }
}

/** After removing a message onward, offer its text in an untouched composer. */
export async function refillComposer(threadId: string, turn: Turn): Promise<void> {
  const state = useComposerStore.getState();
  const draft = state.drafts[threadId];
  if ((draft?.text ?? "") !== "" || (state.attachments[threadId]?.length ?? 0) > 0) return;
  state.setDraft(threadId, editDraftOf(turn));
  const restored = await readyEntries(threadId, turn.attachments);
  if (restored.length) state.updateAttachments(threadId, () => restored);
}
