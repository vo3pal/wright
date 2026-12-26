/**
 * Files sent with a user message: pictures as thumbnails (click to enlarge),
 * text files as chips that open their contents.
 */
import { useState } from "react";
import { BookmarkPlus, Check, FileText, LoaderCircle } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import type { MessageAttachment } from "@/protocol/messages";
import { Modal } from "@/ui/Modal";
import { formatBytes } from "@/features/composer/attachments";
import { PlanReferences } from "@/features/plan/PlanReferences";
import { planKeyOf } from "@/features/plan/planModel";
import { useThreadsStore } from "@/state/threadsStore";
import { IconButton } from "@/ui/IconButton";
import { useChatProjectId, useChatThreadId } from "../ChatContext";
import { MediaImage } from "./ToolMedia";
import "@/features/composer/attachments.css";

export function TextAttachment({ threadId, attachment }: { threadId: string; attachment: MessageAttachment }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState<string | null | undefined>(undefined);
  const show = () => {
    setOpen(true);
    if (text !== undefined) return;
    void hostClient.request({ type: "get_media", threadId, mediaId: attachment.id }, 30_000)
      .then((ack) => {
        const data = ack.data as { text?: unknown } | undefined;
        setText(ack.ok && typeof data?.text === "string" ? data.text : null);
      })
      .catch(() => setText(null));
  };
  const meta = attachment.lines ? `${attachment.lines.toLocaleString()} lines · ${formatBytes(attachment.bytes)}` : formatBytes(attachment.bytes);
  return <>
    <button type="button" className="message-file-chip" onClick={show} aria-label={`Open ${attachment.name}`}>
      <FileText size={15} strokeWidth={1.7} aria-hidden="true" />
      <span className="message-file-chip-copy">
        <span className="message-file-chip-name">{attachment.name}</span>
        <span className="message-file-chip-meta">{meta}</span>
      </span>
    </button>
    <Modal open={open} onClose={() => setOpen(false)} title={attachment.name} width={860}>
      {text === undefined ? <div className="flex items-center gap-2 p-4 text-[12.5px] text-muted"><LoaderCircle size={14} className="animate-spin" /> Loading…</div>
        : text === null ? <p className="p-4 text-[12.5px] text-muted">This file is no longer saved.</p>
        : <pre className="message-file-preview selectable">{text}</pre>}
    </Modal>
  </>;
}

export function MessageAttachments({ attachments }: { attachments: readonly MessageAttachment[] }) {
  const threadId = useChatThreadId();
  const projectId = useChatProjectId();
  const project = useThreadsStore((s) => s.projects.find((item) => item.id === projectId));
  const [selected, setSelected] = useState<ToolMediaRef | null>(null);
  const [saved, setSaved] = useState<Record<string, string>>({});
  if (!threadId || attachments.length === 0) return null;
  return (
    <div className="message-attachments" aria-label="Attached files">
      {attachments.map((attachment) => attachment.kind === "image"
        ? <div key={attachment.id} className="inline-flex items-end">
            <MediaImage threadId={threadId} media={{ ...attachment, mediaType: attachment.mediaType as ToolMediaRef["mediaType"], label: attachment.name }} />
            {project && <IconButton type="button" size="sm" label={saved[attachment.id] === project.id ? "Saved to Sources" : "Use as plan reference"}
              disabled={saved[attachment.id] === project.id}
              onClick={() => setSelected({ ...attachment, mediaType: attachment.mediaType as ToolMediaRef["mediaType"], label: attachment.name })}>
              {saved[attachment.id] === project.id ? <Check size={14} /> : <BookmarkPlus size={14} />}
            </IconButton>}
          </div>
        : <TextAttachment key={attachment.id} threadId={threadId} attachment={attachment} />)}
      {selected && project && <PlanReferences projectId={project.id} planKey={planKeyOf(project)} chat={{ threadId, media: selected }}
        onClose={() => setSelected(null)} onUse={() => { setSaved({ ...saved, [selected.id]: project.id }); setSelected(null); }} />}
    </div>
  );
}
