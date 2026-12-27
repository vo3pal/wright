/**
 * Per-turn action row: copy the reply, and on the newest turn the "…" menu
 * (resend, verification details, delete). It shares the footer line with the
 * turn's change summary and appears only once a turn has
 * settled — a running turn is owned by Stop, not by editing controls.
 *
 * Delete is a real backend edit, not a view filter: the host drops the turn's
 * persisted events AND the provider-history messages it produced, so the model
 * stops answering from a message the user removed. It is
 * refused while that chat has a live run, because the run rewrites the same
 * history when it finishes.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Copy, MoreHorizontal, NotebookPen } from "lucide-react";
import { saveReplyToPlan } from "@/features/plan/planLinks";
import { hostClient } from "@/bridge/client";
import { useThreadsStore } from "@/state/threadsStore";
import type { Turn } from "@/state/turnReducer";
import { ActionMenu } from "@/ui/ActionMenu";
import { useContextMenu } from "@/ui/Menu";
import { IconButton } from "@/ui/IconButton";
import { Modal } from "@/ui/Modal";
import { turnErrorText, turnReplyText } from "./turnActionText";
import { resendRequest } from "./turnCommand";
import { RunChecksPanel, reportTitle, reportTone } from "./cards/RunChecks";

type CopyTarget = "reply" | "error";
type CopyState = { target: CopyTarget; status: "copied" | "failed" } | null;

export function TurnActions({ turn, threadId, recovery, isLatest = true }: {
  turn: Turn; threadId: string; recovery?: ReactNode;
  /** Only the newest turn carries the "…" menu; older ones keep Copy. */
  isLatest?: boolean;
}) {
  const runningHere = useThreadsStore((state) => threadId in state.runs);
  const queuedHere = useThreadsStore((state) =>
    state.queue.some((entry) => entry.threadId === threadId),
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const context = useContextMenu();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showChecks, setShowChecks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copyState, setCopyState] = useState<CopyState>(null);
  const [saved, setSaved] = useState<"saving" | "saved" | "failed" | null>(null);
  const copyResetTimer = useRef<number | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(
    () => () => {
      if (copyResetTimer.current !== null) window.clearTimeout(copyResetTimer.current);
    },
    [],
  );

  const reply = turnReplyText(turn);
  // A turn that handed off mid-generation to a Ctrl+Enter message never emitted
  // a final reply, so omit Copy and Save-to-plan actions between it and the next message.
  const showReplyActions = !!reply && !(turn.status === "completed" && !turn.hasFinal);
  const report = turn.status === "completed" ? turn.report : undefined;
  const copyableError = turnErrorText(turn);

  const copy = async (text: string, target: CopyTarget) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopyState({ target, status: "copied" });
    } catch {
      setCopyState({ target, status: "failed" });
    }
    if (copyResetTimer.current !== null) window.clearTimeout(copyResetTimer.current);
    copyResetTimer.current = window.setTimeout(() => setCopyState(null), 1_800);
  };

  const resend = (close: () => void) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void hostClient
      .request(resendRequest(turn, threadId))
      .then((ack) => {
        if (ack.ok) close();
        else setError(ack.error ?? "Wright could not resend that message.");
      })
      .catch((reason) => {
        setError(
          reason instanceof Error ? reason.message : "Wright could not resend that message.",
        );
      })
      .finally(() => setBusy(false));
  };

  const remove = () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void hostClient
      .request({ type: "delete_turn", threadId, runId: turn.runId })
      // A successful delete unmounts this row: the host echoes turn_removed
      // and the store drops the turn from the transcript.
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not delete that message.");
      })
      .catch((reason) => {
        setError(
          reason instanceof Error ? reason.message : "Wright could not delete that message.",
        );
      })
      .finally(() => setBusy(false));
  };

  // Unavailable-action rule: explain the constraint instead of
  // silently doing nothing.
  const blocked = runningHere
    ? "Stop the task in this chat first."
    : queuedHere
      ? "Cancel the queued message first."
      : null;

  const replyCopyState = copyState?.target === "reply" ? copyState.status : null;
  const copyLabel =
    replyCopyState === "copied"
      ? "Reply copied"
      : replyCopyState === "failed"
        ? "Copy failed"
        : "Copy reply";

  if (!showReplyActions && !recovery && !isLatest) return null;

  return (
    <div className="flex items-center gap-0.5" onContextMenu={isLatest ? context.onContextMenu : undefined}>
      {showReplyActions && (
        <IconButton
          label={copyLabel}
          size="sm"
          onClick={() => void copy(reply, "reply")}
        >
          {replyCopyState === "copied" ? (
            <Check size={13} strokeWidth={1.75} className="text-pass" />
          ) : (
            <Copy size={13} strokeWidth={1.5} />
          )}
        </IconButton>
      )}

      {showReplyActions && turn.status !== "running" && (
        <IconButton
          label={saved === "saved" ? "Saved to the plan" : saved === "failed" ? "Could not save to the plan" : "Save to the plan"}
          tip={saved ? undefined : "Save this reply as a note in the game's plan"}
          size="sm"
          disabled={saved === "saving"}
          onClick={() => {
            setSaved("saving");
            saveReplyToPlan(threadId, reply).then(() => setSaved("saved"), () => setSaved("failed"));
          }}
        >
          {saved === "saved" ? <Check size={13} strokeWidth={1.75} className="text-pass" /> : <NotebookPen size={13} strokeWidth={1.5} />}
        </IconButton>
      )}

      {recovery}
      {isLatest && <ActionMenu context={context}
        label={report && report.verdict !== "verified" ? `More options. ${reportTitle(report)}` : "More options"}
        menuLabel="Message options"
        emphasized
        icon={<span className="turn-menu-icon">
          <MoreHorizontal size={15} strokeWidth={1.75} />
          {report && report.verdict !== "verified" && <span className={`turn-menu-dot is-${reportTone(report)}`} aria-hidden="true" />}
        </span>}
        width={196}
        triggerRef={triggerRef}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        note={blocked}
        error={error}
        items={[
          {
            key: "resend",
            label: busy ? "Resending…" : "Resend message",
            disabled: busy || runningHere || queuedHere,
            // Stays open while the request runs so a failure surfaces in place.
            onSelect: (close) => resend(close),
          },
          ...(report
            ? [{
                key: "verification",
                label: "Verification details",
                hint: reportTitle(report),
                onSelect: (close: () => void) => {
                  close();
                  setShowChecks(true);
                },
              }]
            : []),
          ...(copyableError
            ? [{
                key: "copy-error",
                label:
                  copyState?.target === "error" && copyState.status === "copied"
                    ? "Error copied"
                    : copyState?.target === "error" && copyState.status === "failed"
                      ? "Copy failed"
                      : "Copy error",
                onSelect: (close: () => void) => {
                  close();
                  void copy(copyableError, "error");
                },
              }]
            : []),
          { key: "separator", separator: true },
          {
            key: "delete",
            label: "Delete message",
            tone: "danger",
            disabled: busy || runningHere,
            onSelect: (close) => {
              close();
              setError(null);
              setConfirmDelete(true);
            },
          },
        ]}
      />}

      {report && (
        <Modal open={showChecks} onClose={() => setShowChecks(false)} title="Verification details" width={380} returnFocus={triggerRef.current}>
          <RunChecksPanel report={report} />
        </Modal>
      )}

      <Modal
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this message?"
        width={430}
        returnFocus={triggerRef.current}
      >
        <div className="space-y-4 p-4">
          <p className="text-sm text-secondary">
            This removes your prompt and Wright's reply from this chat and from the
            model's memory of it. It cannot be undone.
          </p>
          <p className="text-xs text-muted">
            Changes this turn made in Studio stay. To undo them as well, use Rewind on your message instead.
          </p>
          {error && (
            <p role="alert" className="text-xs text-fail">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirmDelete(false)}
              className="h-10 cursor-pointer rounded-lg border border-surface-hover px-3 text-sm text-secondary hover:bg-hover-wash hover:text-primary disabled:opacity-45"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={remove}
              className="h-10 cursor-pointer rounded-lg bg-accent px-3 text-sm font-medium text-on-accent disabled:opacity-45"
            >
              {busy ? "Deleting…" : "Delete message"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
