import { useEffect, useRef, useState } from "react";
import { Check, ImagePlus, X } from "lucide-react";
import { loadMedia } from "@/features/chat/media";
import { isImage } from "@/features/composer/attachments";
import type { ToolMediaRef } from "@/protocol/agentEvents";
import type { PlanSourceInfo } from "@/protocol/messages";
import { IconButton } from "@/ui/IconButton";
import { Modal } from "@/ui/Modal";
import { addSource, copyChatImage, updateSource } from "./planActions";
import { usePlanStore } from "./planStore";
import { stage, Thumb } from "./SourcesView";
import "./plan.css";

type Choice = {
  key: string;
  title: string;
  note: string;
  source?: PlanSourceInfo;
  file?: File;
};

function FilePreview({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const preview = URL.createObjectURL(file);
    setUrl(preview);
    return () => URL.revokeObjectURL(preview);
  }, [file]);
  return <img src={url} alt="" />;
}

export function PlanReferences({ projectId, planKey, chat, onUse, onClose }: {
  projectId: string;
  planKey: string;
  chat?: { threadId: string; media: ToolMediaRef };
  onUse: (sources: PlanSourceInfo[]) => void;
  onClose: () => void;
}) {
  const index = usePlanStore((state) => state.indexes[planKey]);
  const picker = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<string>();
  const [choices, setChoices] = useState<Choice[]>(() => chat
    ? [{ key: chat.media.id, title: chat.media.label || "Chat picture", note: "" }] : []);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!chat) { void usePlanStore.getState().load(projectId, planKey); return; }
    void loadMedia(chat.threadId, chat.media).then((url) => setPreview(url ?? undefined));
  }, [projectId, planKey, chat?.media.id, chat?.threadId]);

  const addFiles = (files: FileList) => {
    if (busy || chat) return;
    const images = Array.from(files).filter(isImage);
    setError(images.length !== files.length ? "Choose pictures, not documents." : "");
    setChoices((old) => {
      const next = [...old];
      for (const file of images) {
        const key = `${file.name}:${file.size}:${file.lastModified}`;
        if (!next.some((item) => item.key === key)) next.push({ key, title: file.name.slice(0, 120) || "Picture", note: "", file });
      }
      return next;
    });
  };
  const selected = (source: PlanSourceInfo) => choices.some((item) => item.source?.id === source.id);
  const available = index?.sources.filter((source) => source.kind === "image" && source.enabled && !selected(source)) ?? [];
  const save = async () => {
    if (busy || !choices.length) return;
    setBusy(true);
    setError("");
    const saved: PlanSourceInfo[] = [];
    try {
      for (const choice of choices) {
        const note = choice.note.trim();
        let source = choice.source;
        if (source) {
          const live = usePlanStore.getState().indexes[planKey]?.sources.find((s) => s.id === source?.id);
          if (!live?.enabled) throw new Error(`${choice.title} is off or missing. Remove it to continue.`);
          if (note !== source.note) {
            if (live.note !== source.note) throw new Error(`${choice.title} changed. Select it again.`);
            await updateSource(projectId, source.id, { note });
          }
          source = { ...live, note: note === source.note ? live.note : note };
        } else if (choice.file) {
          const { attachment } = await stage(choice.file);
          source = await addSource(projectId, { kind: "image", title: choice.title, note, attachment });
        } else if (chat) {
          source = await copyChatImage(projectId, chat.threadId, chat.media.id, note);
        } else throw new Error("Choose this picture again.");
        saved.push(source);
        // A retry after a partial failure must not upload the earlier files again.
        const completed = { key: choice.key, title: source.title, note: source.note, source };
        setChoices((old) => old.map((entry) => entry.key === choice.key ? completed : entry));
      }
      onUse(saved);
    } catch (reason) {
      setError(`${saved.length ? `${saved.length} saved. ` : ""}${reason instanceof Error ? reason.message : "Could not save references."}`);
    } finally { setBusy(false); }
  };
  return (
    <Modal title={chat ? "Use as plan reference" : "Style references"} open onClose={() => { if (!busy) onClose(); }} width={530}>
      <div className="plan-dialog plan-refs" onPaste={(event) => {
        if (!chat && event.clipboardData.files.length) { event.preventDefault(); addFiles(event.clipboardData.files); }
      }} onDragOver={(event) => { event.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)} onDrop={(event) => { event.preventDefault(); setOver(false); addFiles(event.dataTransfer.files); }}>
        {!chat && <>
          <button type="button" className={`plan-refs-drop${over ? " is-over" : ""}`} disabled={busy} onClick={() => picker.current?.click()}>
            <ImagePlus size={17} /> Choose, paste or drop images
          </button>
          <input hidden multiple type="file" accept="image/*" ref={picker} onChange={(event) => {
            if (event.target.files) addFiles(event.target.files);
            event.target.value = "";
          }} />
          {!!available.length && <div className="plan-refs-saved" aria-label="Saved images">
            {available.map((source) => <button key={source.id} type="button" disabled={busy} aria-label={`Use ${source.title}`} data-tooltip={source.title}
              onClick={() => setChoices([...choices, { key: source.id, title: source.title, source, note: source.note }])}>
              <Thumb source={source} projectId={projectId} planKey={planKey} />
            </button>)}
          </div>}
        </>}
        <div className="plan-refs-items">
          {choices.map((item) => <div className="plan-refs-item" key={item.key}>
            <div className="plan-refs-picture">{item.source ? <Thumb projectId={projectId} planKey={planKey} source={item.source} />
              : item.file ? <FilePreview file={item.file} /> : <img src={preview} alt={item.title} />}</div>
            <label className="plan-dialog-field">
              <span>{item.source && <Check size={12} />} {item.title}</span>
              <input value={item.note} disabled={busy} aria-label={`Purpose of ${item.title}`} maxLength={300} placeholder="What to use or avoid"
                onChange={(event) => setChoices(choices.map((row) => row.key === item.key ? { ...row, note: event.target.value } : row))} />
            </label>
            {!chat && <IconButton size="sm" label={`Deselect ${item.title}`} disabled={busy} onClick={() => setChoices(choices.filter((row) => row !== item))}><X size={14} /></IconButton>}
          </div>)}
        </div>
        {error && <span className="plan-dialog-error" role="alert">{error}</span>}
        <div className="plan-dialog-buttons">
          <button type="button" className="plan-button" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="plan-button is-primary" disabled={busy || !choices.length} onClick={() => void save()}>
            {busy ? "Saving..." : chat ? "Save to Sources" : "Insert in note"}
          </button>
        </div>
      </div>
    </Modal>
  );
}
