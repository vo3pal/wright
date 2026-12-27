/**
 * Turn-level change summary: "3 instances changed · +19 −2".
 * Its Revert action is the Studio-only form of rewind for this one turn.
 */
import { useRef, useState } from "react";
import { FileDiff, Undo2 } from "lucide-react";
import type { RewindPreview } from "@/protocol/messages";
import type { Turn } from "@/state/turnReducer";
import { useChatUiStore } from "@/state/chatUiStore";
import { useChatThreadId } from "../ChatContext";
import { RewindDialog } from "../RewindDialog";
import { applyRewind, previewRewind } from "../rewind";
import { useLayoutStore } from "@/features/workspace/layoutStore";

export function TurnSummaryBar({ turn }: { turn: Turn }) {
  const { instances, additions, deletions } = turn.stats;
  const [dialog, setDialog] = useState<{ preview: RewindPreview | null; loading: boolean; error: string | null; busy: boolean } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const reverted = useChatUiStore((state) => state.activities[`turn-revert:${turn.runId}`]?.reverted === true);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const openPane = (open: boolean) => { if (open) useLayoutStore.getState().showSidePanel("changes"); };
  const threadId = useChatThreadId() ?? undefined;
  if (turn.status === "running") return null;
  if (instances === 0 && additions === 0 && deletions === 0) return null;

  const label = [
    instances > 0 ? `${instances} change${instances === 1 ? "" : "s"}` : null,
    additions > 0 ? `${additions} lines added` : null,
    deletions > 0 ? `${deletions} removed` : null,
  ].filter(Boolean).join(", ");

  const loadPreview = async () => {
    if (!threadId) return;
    try {
      const preview = await previewRewind(threadId, turn.runId, "turn");
      setDialog((current) => current ? { ...current, preview, loading: false, error: null } : current);
    } catch (error) {
      setDialog((current) => current ? { ...current, loading: false, error: error instanceof Error ? error.message : String(error) } : current);
    }
  };

  const open = () => {
    if (!threadId) return;
    setDialog({ preview: null, loading: true, error: null, busy: false });
    void loadPreview();
  };

  const confirm = (choice: { studio: boolean; removeChat: boolean }) => {
    if (!dialog?.preview || dialog.busy) return;
    const preview = dialog.preview;
    setDialog((current) => current ? { ...current, busy: true, error: null } : current);
    void (async () => {
      const result = await applyRewind(preview, choice);
      if (!result.ok) {
        setDialog((current) => current ? { ...current, busy: false, error: result.error, preview: result.preview ?? current.preview } : current);
        return;
      }
      if (result.undone > 0) updateActivity(`turn-revert:${turn.runId}`, { reverted: true });
      setDialog(null);
    })();
  };

  return (
    <span className="turn-summary">
      <button type="button" className="turn-summary-chip" aria-label={`${label}. Show changes`} onClick={() => openPane(true)}>
        <FileDiff size={12} strokeWidth={1.75} aria-hidden="true" />
        {instances > 0 && <span>{instances}</span>}
        {additions > 0 && <span className="text-pass">+{additions}</span>}
        {deletions > 0 && <span className="text-fail">−{deletions}</span>}
      </button>
      {reverted ? (
        <span className="turn-summary-note">Reverted</span>
      ) : (
        <button ref={triggerRef} type="button" className="turn-summary-action" onClick={open}>
          <Undo2 size={12} strokeWidth={1.75} aria-hidden="true" />
          Revert
        </button>
      )}
      {dialog && (
        <RewindDialog
          open
          onClose={() => setDialog(null)}
          mode="studio"
          preview={dialog.preview}
          loading={dialog.loading}
          error={dialog.error}
          busy={dialog.busy}
          onConfirm={confirm}
          onCheckAgain={() => {
            setDialog((current) => current ? { ...current, loading: true, error: null } : current);
            void loadPreview();
          }}
          returnFocus={triggerRef.current}
        />
      )}
    </span>
  );
}
