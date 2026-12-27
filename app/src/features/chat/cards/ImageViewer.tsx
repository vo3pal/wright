/**
 * The viewer a generated image opens into: the picture large in the middle,
 * and down the left side every picture this chat has generated, so a set of
 * icons can be compared without scrolling the transcript. Arrow keys move
 * through them; Escape closes.
 */
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, FolderOpen, X } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import { loadMedia } from "../media";
import type { GeneratedPicture } from "./generatedImages";
import "./imageViewer.css";

/** A stored picture's data URL: undefined while loading, null when the host no longer has it. */
function useMediaUrl(threadId: string, media: ToolMediaRef): string | null | undefined {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setUrl(undefined);
    void loadMedia(threadId, media).then((loaded) => { if (live) setUrl(loaded); });
    return () => { live = false; };
  }, [threadId, media.id]);
  return url;
}

function Thumb({ threadId, picture, selected, onSelect }: { threadId: string; picture: GeneratedPicture; selected: boolean; onSelect: () => void }) {
  const url = useMediaUrl(threadId, picture.media);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (selected) ref.current?.scrollIntoView({ block: "nearest" }); }, [selected]);
  return (
    <button ref={ref} type="button" className="image-viewer-thumb" aria-label={picture.file} aria-current={selected ? "true" : undefined} title={picture.file} onClick={onSelect}>
      {url ? <img src={url} alt="" draggable={false} /> : null}
    </button>
  );
}

export function ImageViewer({ threadId, pictures, startKey, onClose }: { threadId: string; pictures: readonly GeneratedPicture[]; startKey: string; onClose: () => void }) {
  const [key, setKey] = useState(startKey);
  const found = pictures.findIndex((picture) => picture.key === key);
  const index = found >= 0 ? found : Math.max(0, pictures.length - 1);
  const current = pictures[index];
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [folderError, setFolderError] = useState<string | null>(null);
  const step = (by: number) => {
    const next = pictures[(index + by + pictures.length) % pictures.length];
    if (next) setKey(next.key);
  };
  const stepRef = useRef(step);
  stepRef.current = step;

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onCloseRef.current(); }
      else if (event.key === "ArrowRight" || event.key === "ArrowDown") { event.preventDefault(); stepRef.current(1); }
      else if (event.key === "ArrowLeft" || event.key === "ArrowUp") { event.preventDefault(); stepRef.current(-1); }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (opener && document.contains(opener)) opener.focus();
    };
  }, []);

  if (!current) return null;
  const several = pictures.length > 1;
  const openFolder = () => {
    setFolderError(null);
    void hostClient.request({ type: "open_uploads_folder" })
      .then((ack) => { if (!ack.ok) setFolderError(ack.error ?? "Wright could not open the uploads folder."); })
      .catch(() => setFolderError("Wright could not open the uploads folder."));
  };

  return createPortal(
    <div className="image-viewer" role="dialog" aria-modal="true" aria-label={`Generated image: ${current.file}`}
      onMouseDown={(event) => { if (event.button === 0 && event.target === event.currentTarget) onClose(); }}>
      {several && (
        <nav className="image-viewer-strip" aria-label="Images generated in this chat">
          {pictures.map((picture) => (
            <Thumb key={picture.key} threadId={threadId} picture={picture} selected={picture.key === current.key} onSelect={() => setKey(picture.key)} />
          ))}
        </nav>
      )}
      <div className="image-viewer-main" onMouseDown={(event) => { if (event.button === 0 && event.target === event.currentTarget) onClose(); }}>
        <header className="image-viewer-bar">
          <div className="image-viewer-title">
            <span className="image-viewer-file selectable">{current.file}</span>
            <span className="image-viewer-meta">
              {current.media.width && current.media.height ? `${current.media.width} × ${current.media.height}` : ""}
              {several ? `${current.media.width ? " · " : ""}${index + 1} of ${pictures.length}` : ""}
              {current.reused ? " · reused" : ""}
            </span>
          </div>
          <div className="image-viewer-actions">
            <button type="button" className="image-viewer-button" onClick={openFolder} title="The folder generated pictures are saved in">
              <FolderOpen size={14} strokeWidth={1.75} aria-hidden="true" /> Show in folder
            </button>
            <button ref={closeRef} type="button" className="image-viewer-button is-icon" aria-label="Close" onClick={onClose}>
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </header>
        <Stage key={current.key} threadId={threadId} picture={current} onBackdrop={onClose} />
        {several && (
          <>
            <button type="button" className="image-viewer-step is-previous" aria-label="Previous image" onClick={() => step(-1)}><ChevronLeft size={20} strokeWidth={1.75} aria-hidden="true" /></button>
            <button type="button" className="image-viewer-step is-next" aria-label="Next image" onClick={() => step(1)}><ChevronRight size={20} strokeWidth={1.75} aria-hidden="true" /></button>
          </>
        )}
        {(current.prompt || folderError) && (
          <footer className="image-viewer-caption">
            {folderError ? <span className="text-fail" role="alert">{folderError}</span> : <span className="selectable">{current.prompt}</span>}
          </footer>
        )}
      </div>
    </div>,
    document.body,
  );
}

function Stage({ threadId, picture, onBackdrop }: { threadId: string; picture: GeneratedPicture; onBackdrop: () => void }) {
  const url = useMediaUrl(threadId, picture.media);
  return (
    <div className="image-viewer-stage" onMouseDown={(event) => { if (event.button === 0 && event.target === event.currentTarget) onBackdrop(); }}>
      {url ? <img className="image-viewer-picture" src={url} alt={picture.file} draggable={false} />
        : url === null ? <p className="image-viewer-note">This picture is no longer saved.</p>
        : <p className="image-viewer-note" role="status">Loading…</p>}
    </div>
  );
}
