/** The user's full-width message block: copy, inline editing, and rewind. */
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Check, Copy, FileText, Image as ImageIcon, LoaderCircle, NotebookText, Pencil, Undo2, X } from "lucide-react";
import { openPlanReference } from "@/features/plan/planLinks";
import { planKeyOf } from "@/features/plan/planModel";
import { hostClient } from "@/bridge/client";
import { ClassIcon } from "@/lib/classIcon";
import type { MessageAttachment, MessageReference, RewindPreview } from "@/protocol/messages";
import { useComposerStore, type ComposerDraft } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useIsRunning, useThreadsStore } from "@/state/threadsStore";
import type { Turn } from "@/state/turnReducer";
import { IconButton } from "@/ui/IconButton";
import { ReferenceEditor, type ReferenceEditorHandle } from "@/features/composer/ReferenceEditor";
import { localSlashCommands, type SlashContext } from "@/features/composer/slashCommands";
import type { SlashCommandInfo } from "@/features/composer/slashModel";
import { usePromptCommands } from "@/features/composer/promptCommands";
import { MessageAttachments } from "./components/MessageAttachments";
import { RewindDialog } from "./RewindDialog";
import { applyRewind, editDraftOf, editRequest, previewRewind, refillComposer, sendAfterRewind, type Request } from "./rewind";
import { turnLabel } from "./turnCommand";

export function UserPrompt({ text, references }: { text: string; references: MessageReference[] }) {
  const valid = [...references]
    .filter((reference) =>
      reference.start >= 0 &&
      reference.end <= text.length &&
      reference.start < reference.end &&
      text.slice(reference.start, reference.end) === `@${reference.name}`,
    )
    .sort((a, b) => a.start - b.start);
  if (valid.length === 0) return <>{text}</>;

  const parts: ReactNode[] = [];
  let offset = 0;
  for (const reference of valid) {
    if (reference.start < offset) continue;
    if (reference.start > offset) parts.push(text.slice(offset, reference.start));
    parts.push(
      <button
        key={`${reference.id}:${reference.start}`}
        type="button"
        aria-label={reference.kind === "plan" ? `Open ${reference.path || "game plan"}` : `Select ${reference.name} in Studio`}
        title={reference.kind === "plan" ? reference.path || "Game plan" : reference.path}
        data-studio-path={reference.kind === "plan" ? undefined : reference.path}
        onClick={() => reference.kind === "plan" ? openPlanReference(reference.path) : void hostClient.request({
          type: "select_instance",
          path: reference.path,
          dataModelId: reference.dataModelId,
          debugId: reference.debugId,
        })}
        className="reference-pill cursor-pointer transition-colors hover:border-accent/50 hover:bg-accent-tint-strong"
      >
        {reference.kind === "plan" ? <NotebookText size={13} /> : <ClassIcon className={reference.className} size={13} />}
        <span className="truncate">@{reference.name}</span>
      </button>,
    );
    offset = reference.end;
  }
  if (offset < text.length) parts.push(text.slice(offset));
  return <>{parts.map((part, index) => <Fragment key={index}>{part}</Fragment>)}</>;
}

function useEditEnvironment(threadId: string) {
  const connection = useConnectionStore((state) => state.connection);
  const providerKind = useConnectionStore((state) => state.providerKind);
  const thread = useThreadsStore((state) => state.threads.find((item) => item.id === threadId));
  const project = useThreadsStore((state) => state.projects.find((item) => item.id === thread?.projectId));
  const queuedHere = useThreadsStore((state) => state.queue.some((entry) => entry.threadId === threadId));
  const runningHere = useIsRunning(threadId);
  const defaultAccess = usePreferencesStore((state) => state.accessMode);
  const access = useComposerStore((state) => state.access[threadId]) ?? defaultAccess;
  const promptCommands = usePromptCommands((state) => state.commands);
  const projectId = thread?.projectId;
  const projectIsConnected = connection.status === "connected" && !!projectId && projectId === connection.info?.projectKey;
  const commands = useMemo<SlashCommandInfo[]>(() => {
    const context: SlashContext = {
      threadId,
      projectId,
      running: runningHere,
      queued: queuedHere,
      providerKind,
      goal: thread?.goal,
      access,
      inline: true,
      openThread: async () => ({ threadId, created: false }),
    };
    return [...localSlashCommands(context), ...promptCommands];
  }, [threadId, projectId, runningHere, queuedHere, providerKind, thread?.goal, access, promptCommands]);
  return {
    commands,
    projectId,
    project,
    projectIsConnected,
    currentDataModelId: projectIsConnected ? connection.info?.dataModelId ?? null : null,
  };
}

type DialogState = {
  mode: "rewind" | "edit";
  preview: RewindPreview | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  pending?: { request: Request; draft: ComposerDraft; attachments: MessageAttachment[] };
};

export function UserMessage({ turn, threadId }: { turn: Turn; threadId: string }) {
  const [copyState, setCopyState] = useState<"copied" | "failed" | null>(null);
  const copyTimer = useRef<number | null>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);
  const rewindButtonRef = useRef<HTMLButtonElement>(null);
  const editorRef = useRef<ReferenceEditorHandle>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ComposerDraft>({ text: "", references: [] });
  const [attachments, setAttachments] = useState<MessageAttachment[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const environment = useEditEnvironment(threadId);
  const sendKey = usePreferencesStore((state) => state.sendKey);
  const runningHere = useIsRunning(threadId);
  const queued = useThreadsStore((state) => state.queue.find((entry) => entry.threadId === threadId));

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(turnLabel(turn));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState(null), 1_800);
  };

  const blockedReason = turn.status === "running" ? null
    : runningHere ? "Stop the task in this chat first."
    : queued?.origin === "goal" ? "Pause this chat's goal first."
    : queued ? "Cancel the queued message first."
    : null;
  const actionBlocked = (event?: React.MouseEvent) => {
    if (!blockedReason) return false;
    event?.preventDefault();
    return true;
  };

  const openEdit = () => {
    if (blockedReason) return;
    setDraft(editDraftOf(turn));
    setAttachments([...turn.attachments]);
    setEditError(null);
    setEditing(true);
    window.requestAnimationFrame(() => editorRef.current?.focusEnd());
  };
  const cancelEdit = () => {
    setEditing(false);
    setEditError(null);
    setPreviewing(false);
    window.requestAnimationFrame(() => editButtonRef.current?.focus());
  };

  const loadPreview = async (mode: "rewind" | "edit") => {
    try {
      const preview = await previewRewind(threadId, turn.runId, "onward");
      setDialog((current) => current?.mode === mode ? { ...current, preview, loading: false, error: null } : current);
      return preview;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDialog((current) => current?.mode === mode ? { ...current, loading: false, error: message } : current);
      return null;
    }
  };

  const openRewind = () => {
    if (actionBlocked()) return;
    setDialog({ mode: "rewind", preview: null, loading: true, error: null, busy: false });
    void loadPreview("rewind");
  };

  const confirmDialog = (choice: { studio: boolean; removeChat: boolean }) => {
    const current = dialog;
    if (!current?.preview || current.busy) return;
    const preview = current.preview;
    const pending = current.pending;
    const mode = current.mode;
    setDialog((state) => state ? { ...state, busy: true, error: null } : state);
    void (async () => {
      const result = await applyRewind(preview, choice);
      if (!result.ok) {
        setDialog((state) => state ? {
          ...state,
          busy: false,
          error: result.error,
          preview: result.preview ?? state.preview,
          loading: false,
        } : state);
        return;
      }
      if (mode === "edit" && pending) await sendAfterRewind(threadId, pending.request, pending.draft, pending.attachments);
      else if (choice.removeChat) refillComposer(threadId, turn);
      setDialog(null);
    })();
  };

  const sendEdit = (typed?: ComposerDraft) => {
    const currentDraft = typed ?? draft;
    const request = editRequest(turn, threadId, currentDraft, attachments, environment.commands);
    if ("error" in request) {
      setEditError(request.error);
      return;
    }
    setEditError(null);
    setPreviewing(true);
    const sentAttachments = [...attachments];
    void (async () => {
      try {
        const preview = await previewRewind(threadId, turn.runId, "onward");
        if (preview.runIds.length === 1 && preview.items.length === 0) {
          const result = await applyRewind(preview, { studio: false, removeChat: true });
          if (result.ok) await sendAfterRewind(threadId, request, currentDraft, sentAttachments);
          else setDialog({ mode: "edit", preview: result.preview ?? preview, loading: false, error: result.error, busy: false,
            pending: { request, draft: currentDraft, attachments: sentAttachments } });
        } else {
          setDialog({ mode: "edit", preview, loading: false, error: null, busy: false,
            pending: { request, draft: currentDraft, attachments: sentAttachments } });
        }
      } catch (error) {
        setEditError(error instanceof Error ? error.message : String(error));
      } finally {
        setPreviewing(false);
      }
    })();
  };

  const canEdit = turn.command !== "compact";
  const empty = draft.text.trim() === "" && attachments.length === 0;
  const copyLabel = copyState === "copied" ? "Message copied" : copyState === "failed" ? "Copy failed" : "Copy message";

  return (
    <div className="user-message-block selectable relative rounded-lg bg-surface px-3.5 py-2.5 text-[15px] leading-[23px] whitespace-pre-wrap text-primary">
      {!editing && (
        <div className={`user-message-toolbar ${copyState ? "is-copy-showing" : ""}`}>
          <IconButton label={copyLabel} size="sm" onClick={() => void copy()}>
            {copyState === "copied" ? <Check size={13} strokeWidth={1.75} className="text-pass" /> : <Copy size={13} strokeWidth={1.5} />}
          </IconButton>
          {turn.status !== "running" && canEdit && (
            <IconButton ref={editButtonRef} label="Edit message" tip={blockedReason ?? "Edit message"} size="sm"
              aria-disabled={blockedReason ? "true" : undefined} onClick={(event) => { if (!actionBlocked(event)) openEdit(); }}>
              <Pencil size={13} strokeWidth={1.5} />
            </IconButton>
          )}
          {turn.status !== "running" && (
            <IconButton ref={rewindButtonRef} label="Rewind to here" tip={blockedReason ?? "Rewind to here"} size="sm"
              aria-disabled={blockedReason ? "true" : undefined} onClick={(event) => { if (!actionBlocked(event)) openRewind(); }}>
              <Undo2 size={13} strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
      )}

      {editing ? (
        <div onKeyDownCapture={(event) => {
          if (event.key !== "Escape") return;
          const box = event.currentTarget.querySelector(".reference-editor");
          if (box?.getAttribute("aria-expanded") === "true") return;
          event.preventDefault();
          event.stopPropagation();
          cancelEdit();
        }}>
          <ReferenceEditor
            ref={editorRef}
            draft={draft}
            draftKey={`edit:${turn.runId}`}
            projectId={environment.projectId}
            planKey={environment.project && planKeyOf(environment.project)}
            currentDataModelId={environment.currentDataModelId}
            connected={environment.projectIsConnected}
            placeholder="Edit message…"
            centered={false}
            autoFocus
            ariaLabel="Edit message"
            readOnly={previewing}
            sendKey={sendKey}
            onChange={setDraft}
            onSubmit={(next) => { if (!previewing) sendEdit(next); }}
            slashCommands={environment.commands}
            onSlashOpen={() => void usePromptCommands.getState().refresh()}
          />
          {attachments.length > 0 && (
            <div className="user-edit-attachments" aria-label="Attached files">
              {attachments.map((attachment) => (
                <span key={attachment.id} className="user-edit-attachment">
                  {attachment.kind === "image" ? <ImageIcon size={13} strokeWidth={1.7} aria-hidden="true" /> : <FileText size={13} strokeWidth={1.7} aria-hidden="true" />}
                  <span>{attachment.name}</span>
                  <button type="button" aria-label={`Remove ${attachment.name}`}
                    onClick={() => setAttachments((current) => current.filter((item) => item.id !== attachment.id))}>
                    <X size={12} strokeWidth={2.1} />
                  </button>
                </span>
              ))}
            </div>
          )}
          {editError && <div role="alert" className="mt-2 text-xs text-fail">{editError}</div>}
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="text-xs text-muted">Esc to cancel</span>
            <span className="flex items-center gap-2">
              <button type="button" className="h-8 cursor-pointer rounded-lg px-2.5 text-sm text-secondary hover:bg-hover-wash hover:text-primary" onClick={cancelEdit}>Cancel</button>
              <button type="button" disabled={empty || previewing} onClick={() => sendEdit()}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-accent px-3 text-sm font-medium text-on-accent disabled:opacity-45">
                {previewing && <LoaderCircle size={13} className="animate-spin" />} Send
              </button>
            </span>
          </div>
        </div>
      ) : (
        <>
          <span data-chat-prompt>
            {turn.command && <><span className="turn-command">/{turn.command}</span>{turn.userText ? " " : ""}</>}
            {turn.userText && <UserPrompt text={turn.userText} references={turn.references} />}
          </span>
          <MessageAttachments attachments={turn.attachments} />
        </>
      )}

      {dialog && (
        <RewindDialog
          open
          onClose={() => setDialog(null)}
          mode={dialog.mode}
          preview={dialog.preview}
          loading={dialog.loading}
          error={dialog.error}
          busy={dialog.busy}
          onConfirm={confirmDialog}
          onCheckAgain={() => {
            setDialog((state) => state ? { ...state, loading: true, error: null } : state);
            void loadPreview(dialog.mode);
          }}
          returnFocus={dialog.mode === "edit" ? editButtonRef.current : rewindButtonRef.current}
        />
      )}
    </div>
  );
}
