import { LoaderCircle } from "lucide-react";
import type { RewindItem, RewindPreview } from "@/protocol/messages";
import { ClassIcon } from "@/lib/classIcon";
import { Modal } from "@/ui/Modal";
import { itemText, rewindChoice, rewindSections, uncheckedNote } from "./rewind";

function RewindRow({ item }: { item: RewindItem }) {
  const text = itemText(item);
  const note = item.state === "unknown" ? uncheckedNote(item) : text.note;
  return (
    <li title={text.title}>
      <span className="rewind-list-main">
        {item.action !== "other" && <ClassIcon className={item.className ?? "Folder"} size={14} />}
        <span className={`rewind-list-name ${item.action === "other" ? "is-other" : ""}`}>{text.name}</span>
      </span>
      <span className="rewind-list-note" title={note}>{note}</span>
    </li>
  );
}

export function RewindDialog({
  open,
  onClose,
  mode,
  preview,
  loading,
  error,
  busy,
  onConfirm,
  onCheckAgain,
  returnFocus,
}: {
  open: boolean;
  onClose: () => void;
  mode: "rewind" | "edit" | "studio";
  preview: RewindPreview | null;
  loading: boolean;
  error?: string | null;
  busy: boolean;
  onConfirm: (choice: { studio: boolean; removeChat: boolean }) => void;
  onCheckAgain: () => void;
  returnFocus?: HTMLElement | null;
}) {
  const sections = preview ? rewindSections(preview) : { unchecked: [], undo: [], done: 0, stays: [] };
  const choice = preview ? rewindChoice(preview, mode) : { primary: null, checkAgain: false };
  const close = () => { if (!busy) onClose(); };
  const title = mode === "studio" ? "Undo this turn's changes in Studio?" : "Rewind to here?";
  const lead = mode === "studio"
    ? "The chat stays as it is."
    : !preview
      ? "Removes this message and what followed it from the chat and from Wright's memory."
      : preview.runIds.length === 1
        ? "Removes this message and Wright's reply from the chat and from Wright's memory."
        : `Removes this message and the ${preview.runIds.length - 1} after it from the chat and from Wright's memory.`;
  return (
    <Modal open={open} onClose={close} title={title} width={460} returnFocus={returnFocus}>
      <div className="space-y-4 p-4">
        <p className="text-sm text-secondary">{lead}</p>
        {preview?.studio !== "ready" && preview?.studioNote && sections.unchecked.length > 0 && (
          <div className="rewind-studio-note">{preview.studioNote} Wright can't check or undo its Studio changes until then.</div>
        )}
        {loading && <div className="flex items-center gap-2 text-sm text-muted"><LoaderCircle size={14} className="animate-spin" /> Checking Studio…</div>}
        {!loading && preview && (
          <>
            {sections.unchecked.length === 0 && sections.undo.length === 0 && sections.stays.length === 0 && sections.done === 0 && <p className="text-sm text-muted">Nothing in Studio to undo.</p>}
            {sections.unchecked.length > 0 && (
              <section>
                <h3 className="rewind-list-heading">Not checked</h3>
                <ul className="rewind-list">{sections.unchecked.map((item) => <RewindRow key={item.id} item={item} />)}</ul>
              </section>
            )}
            {sections.undo.length > 0 && (
              <section>
                <h3 className="rewind-list-heading">Undone in Studio</h3>
                <ul className="rewind-list">{sections.undo.map((item) => <RewindRow key={item.id} item={item} />)}</ul>
              </section>
            )}
            {sections.done > 0 && <p className="text-xs text-muted">{sections.done} already back as {sections.done === 1 ? "it was" : "they were"}</p>}
            {sections.stays.length > 0 && (
              <section>
                <h3 className="rewind-list-heading">Stays in Studio</h3>
                <ul className="rewind-list">{sections.stays.map((item) => <RewindRow key={item.id} item={item} />)}</ul>
              </section>
            )}
          </>
        )}
        {mode !== "studio" && <p className="text-xs text-muted">Plan notes, saved project facts and uploads stay.</p>}
        {error && <div role="alert" className="text-xs text-fail">{error}</div>}
        <div className="flex justify-end gap-2">
          <button type="button" disabled={busy} onClick={close}
            className="h-10 cursor-pointer rounded-lg border border-surface-hover px-3 text-sm text-secondary hover:bg-hover-wash hover:text-primary disabled:opacity-45">
            Cancel
          </button>
          {choice.checkAgain && (
            <button type="button" disabled={busy || loading} onClick={onCheckAgain}
              className="h-10 cursor-pointer rounded-lg border border-surface-hover px-3 text-sm text-secondary hover:bg-hover-wash hover:text-primary disabled:opacity-45">
              Check again
            </button>
          )}
          {choice.primary && (
            <button type="button" disabled={busy || loading || !preview} onClick={() => choice.primary && onConfirm(choice.primary)}
              className="h-10 cursor-pointer rounded-lg bg-accent px-3 text-sm font-medium text-on-accent disabled:opacity-45">
              {busy ? "Rewinding…" : choice.primary.label}
            </button>
          )}
        </div>
      </div>
    </Modal>
  );
}
