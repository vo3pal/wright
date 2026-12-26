/**
 * Pictures a tool returned (a screenshot, a generated image). Events carry
 * only a reference; the bytes are fetched once from the host and kept for the
 * session. Click a picture to see it at full size.
 */
import { useContext, useEffect, useState, type CSSProperties } from "react";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import type { ToolCallState } from "@/state/turnReducer";
import { Modal } from "@/ui/Modal";
import { ChatThreadContext } from "../ChatContext";
import { loadMedia } from "../media";
import "../approvals/approvals.css";

export function MediaImage({ threadId, media, linkLabel }: { threadId: string; media: ToolMediaRef; linkLabel?: string }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    let live = true;
    setUrl(undefined);
    if (!linkLabel || open) void loadMedia(threadId, media).then((loaded) => { if (live) setUrl(loaded); });
    return () => { live = false; };
  }, [threadId, media.id, linkLabel, linkLabel ? open : false]);
  const label = media.label?.trim() || "Picture from Studio";
  // With known dimensions the frame takes the picture's shape, so there is no empty band beside it.
  const shape = media.width && media.height
    ? { "--media-ratio": media.width / media.height, aspectRatio: `${media.width} / ${media.height}` } as CSSProperties
    : undefined;
  if (url === undefined && !linkLabel) return <span className="tool-media-thumb tool-media-pending" role="status">Loading picture…</span>;
  if (url === null && !linkLabel) return <span className="tool-media-thumb tool-media-pending">This picture is no longer saved.</span>;
  return <>
    {linkLabel ? <button type="button" className="plan-chip" onClick={() => setOpen(true)}>{linkLabel}</button> :
      <button type="button" className={`tool-media-thumb ${shape ? "is-sized" : ""}`} style={shape} aria-label={`Enlarge: ${label}`} onClick={() => setOpen(true)}>
        <img src={url!} alt={label} width={media.width} height={media.height} loading="lazy" draggable={false} />
      </button>}
    <Modal open={open} onClose={() => setOpen(false)} title={label} width={Math.min(1200, Math.max(480, media.width ?? 900))}>
      <div className="p-3">{url ? <img className="tool-media-full" src={url} alt={label} /> : url === null ? "This picture is no longer saved." : "Loading picture…"}</div>
    </Modal>
  </>;
}

export function toolMedia(call: ToolCallState): ToolMediaRef[] {
  return call.result?.ok && call.result.media?.length ? call.result.media : [];
}

export function ToolMedia({ call }: { call: ToolCallState }) {
  const threadId = useContext(ChatThreadContext);
  const media = toolMedia(call);
  if (!threadId || media.length === 0) return null;
  return <div className="tool-media">{media.map((item) => <MediaImage key={item.id} threadId={threadId} media={item} />)}</div>;
}
