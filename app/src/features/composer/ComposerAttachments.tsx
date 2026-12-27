/**
 * The composer's + menu (attach files, mention a Studio instance, start a command) and the
 * tray of attached files above the text.
 */
import { useRef, useState } from "react";
import { AtSign, FileText, LoaderCircle, Paperclip, Plus, SquareSlash, TriangleAlert, X } from "lucide-react";
import { useComposerStore, type ComposerAttachment } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { Menu, useContextMenu } from "@/ui/Menu";
import { Modal } from "@/ui/Modal";
import { ATTACH_ACCEPT, addAttachments, formatBytes, removeAttachment } from "./attachments";
import "./attachments.css";

const NO_ATTACHMENTS: ComposerAttachment[] = [];

export function useComposerAttachments(chatKey: string): ComposerAttachment[] {
  return useComposerStore((state) => state.attachments[chatKey] ?? NO_ATTACHMENTS);
}

export function ComposerAddMenu({
  chatKey,
  canMention,
  onBeforeOpen,
  onMention,
  canCommand,
  onCommands,
}: {
  chatKey: string;
  canMention: boolean;
  onBeforeOpen: () => void;
  onMention: () => void;
  /** A command starts the message, so it is offered only while the message is empty. */
  canCommand: boolean;
  onCommands: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [fromKeyboard, setFromKeyboard] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const input = useRef<HTMLInputElement>(null);

  return <>
    <button ref={anchor} type="button" aria-label="Add files or mentions" aria-haspopup="menu" aria-expanded={open}
      data-tooltip="Attach or mention"
      className={`composer-add-trigger ${open ? "is-open" : ""}`}
      onPointerDown={onBeforeOpen}
      onClick={(event) => { setFromKeyboard(event.detail === 0); setOpen(!open); }}>
      <Plus size={17} strokeWidth={1.9} aria-hidden="true" />
    </button>
    <input ref={input} type="file" multiple accept={ATTACH_ACCEPT} hidden tabIndex={-1}
      onChange={(event) => {
        if (event.target.files) addAttachments(chatKey, event.target.files);
        // Choosing the same file again must still fire a change.
        event.target.value = "";
      }} />
    <Menu open={open} onClose={() => setOpen(false)} anchor={anchor.current} label="Add to message" minWidth={216} focusFirst={fromKeyboard}
      items={[
        { key: "attach", icon: Paperclip, label: "Attach files", tooltip: "Images and text files, or paste and drop them",
          onSelect: (close) => { close(); input.current?.click(); } },
        { key: "separator", separator: true },
        { key: "mention", icon: AtSign, label: "Mention instance or plan", hint: "@", disabled: !canMention,
          tooltip: canMention ? undefined : "Choose a place to see its instances and plan",
          onSelect: (close) => { close(); onMention(); } },
        { key: "commands", icon: SquareSlash, label: "Commands", hint: "/", disabled: !canCommand,
          tooltip: canCommand ? undefined : "A command starts a message: clear this one first",
          onSelect: (close) => { close(); onCommands(); } },
      ]} />
  </>;
}

function AttachmentChip({ chatKey, item }: { chatKey: string; item: ComposerAttachment }) {
  const context = useContextMenu();
  const [preview, setPreview] = useState(false);
  const excerpt = item.mentionText?.trim().slice(0, 100);
  const failed = item.status === "error";
  const uploading = item.status === "uploading";
  const meta = failed ? item.error : uploading ? "Attaching…"
    : item.kind === "text" && item.attachment?.lines ? `${item.attachment.lines.toLocaleString()} lines · ${formatBytes(item.bytes)}`
    : item.attachment?.width ? `${item.attachment.width}×${item.attachment.height}` : formatBytes(item.bytes);
  return (
    <li onContextMenu={context.onContextMenu} className={`attachment-chip ${failed ? "is-error" : ""} ${uploading ? "is-uploading" : ""}`} title={failed ? `${item.name}: ${item.error}` : excerpt ?? item.name}>
      <span className="attachment-chip-thumb" aria-hidden="true">
        {item.previewUrl ? <img src={item.previewUrl} alt="" draggable={false} />
          : failed ? <TriangleAlert size={15} strokeWidth={1.8} />
          : excerpt ? <AtSign size={15} strokeWidth={1.7} />
          : <FileText size={15} strokeWidth={1.7} />}
        {uploading && <span className="attachment-chip-spinner"><LoaderCircle size={14} className="animate-spin" /></span>}
      </span>
      <span className="attachment-chip-copy">
        {excerpt ? <button type="button" className="attachment-chip-name text-left" aria-label={`Preview mention: ${excerpt}`}
          onClick={() => setPreview(true)}>{excerpt}</button> : <span className="attachment-chip-name">{item.name}</span>}
        <span className="attachment-chip-meta" role={failed ? "alert" : undefined}>{excerpt && !failed && !uploading ? `Mention · ${formatBytes(item.bytes)}` : meta}</span>
      </span>
      {preview && <Modal open onClose={() => setPreview(false)} title="Chat excerpt" width={660}>
        <pre className="message-file-preview selectable">{item.mentionText}</pre>
      </Modal>}
      {context.open && <Menu open anchor={context.point} onClose={context.close} label="Attachment" minWidth={164}
        items={[
          ...(excerpt ? [{ key: "preview", label: "Preview mention", onSelect: (close: () => void) => { close(); setPreview(true); } }] : []),
          { key: "copy", label: excerpt ? "Copy text" : "Copy file name", onSelect: (close) => {
            void navigator.clipboard.writeText(item.mentionText ?? item.name).then(close, close);
          } },
          { key: "sep", separator: true },
          { key: "remove", label: "Remove attachment", onSelect: (close) => { close(); removeAttachment(chatKey, item.localId); } },
        ]} />}
      <button type="button" className="attachment-chip-remove" aria-label={`Remove ${excerpt ?? item.name}`}
        onClick={() => removeAttachment(chatKey, item.localId)}>
        <X size={12} strokeWidth={2.2} />
      </button>
    </li>
  );
}

export function AttachmentTray({ chatKey }: { chatKey: string }) {
  const items = useComposerAttachments(chatKey);
  const modelSeesImages = useConnectionStore((state) => {
    const info = state.models.find((model) => model.id === state.model);
    // Unknown models get the benefit of the doubt; the host still checks.
    return !info || info.inputModalities.includes("image");
  });
  if (items.length === 0) return null;
  const hasImage = items.some((item) => item.kind === "image" && item.status !== "error");
  return (
    <div className="attachment-tray">
      <ul aria-label="Attached files">
        {items.map((item) => <AttachmentChip key={item.localId} chatKey={chatKey} item={item} />)}
      </ul>
      {hasImage && !modelSeesImages && (
        <p className="attachment-tray-note">The selected model can't view images. Pick one that can, or Wright will only pass along the file names.</p>
      )}
    </div>
  );
}

/** Shown over the composer while files are dragged onto it. */
export function DropOverlay() {
  return (
    <div className="composer-drop-overlay" aria-hidden="true">
      <Paperclip size={16} strokeWidth={1.8} />
      <span>Drop to attach</span>
    </div>
  );
}
