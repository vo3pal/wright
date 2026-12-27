/**
 * Sources: the reference material kept beside the plan's notes, as a page of
 * its own. Pictures, pasted text, files and links, each a card with a switch
 * for whether Wright may use it. A source is something to plan from, never an
 * instruction to Wright.
 *
 * Files can be dropped anywhere on the page or pasted into it; a pasted web
 * address becomes a link.
 */
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Box, FileText, Image as ImageIcon, Link2, Plus, Upload } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isImage, prepareImage, prepareText } from "@/features/composer/attachments";
import { isTauriRuntime } from "@/lib/tauri";
import type { MessageAttachment, PlanSourceInfo } from "@/protocol/messages";
import { ActionMenu } from "@/ui/ActionMenu";
import { useContextMenu } from "@/ui/Menu";
import { Modal } from "@/ui/Modal";
import { addSource, readSource, removeSource, updateSource } from "./planActions";
import { planSourceUrl } from "./planAssets";

const ICONS = { image: ImageIcon, text: FileText, link: Link2, instance: Box } as const;
const KIND_NAMES = { image: "Picture", text: "Text", link: "Link", instance: "Studio instance" } as const;
const WEB_ADDRESS = /^https?:\/\/[^\s/]+\S*$/i;

/** Whether Wright can open a link itself: only Roblox's forum and docs, through its own readers. */
const readable = (url: string | undefined): boolean => /^https?:\/\/(devforum\.roblox\.com|create\.roblox\.com)\//i.test(url ?? "");
const host = (url: string | undefined): string => { try { return new URL(url ?? "").hostname.replace(/^www\./, ""); } catch { return url ?? ""; } };
const size = (bytes: number | undefined): string => !bytes ? "" : bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function detail(source: PlanSourceInfo): string {
  if (source.kind === "link") return host(source.url);
  if (source.kind === "instance") return source.path ?? "";
  if (source.kind === "image") return [source.width ? `${source.width}×${source.height}` : "", size(source.bytes)].filter(Boolean).join(" · ");
  return size(source.bytes) || "Text";
}

export async function stage(file: File): Promise<{ attachment: MessageAttachment; kind: "image" | "text" }> {
  const prepared = isImage(file) ? await prepareImage(file) : await prepareText(file);
  const ack = await hostClient.request({
    type: "stage_attachment", name: prepared.name, mediaType: prepared.mediaType, data: prepared.data,
    ...(prepared.width ? { width: prepared.width, height: prepared.height } : {}),
  }, 60_000);
  const attachment = ack.data as MessageAttachment | undefined;
  if (!ack.ok || !attachment?.id) throw new Error(ack.error ?? "Wright could not add that file.");
  return { attachment, kind: prepared.kind };
}

export function Thumb({ source, projectId, planKey }: { source: PlanSourceInfo; projectId: string; planKey: string }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (source.kind !== "image") return;
    let live = true;
    planSourceUrl(projectId, planKey, source.id).then((next) => { if (live) setUrl(next); }, () => {});
    return () => { live = false; };
  }, [source.kind, source.id, projectId, planKey]);
  if (source.kind === "image" && url) return <img src={url} alt="" draggable={false} />;
  const Icon = ICONS[source.kind];
  return (
    <span className="plan-source-tile">
      <Icon size={20} strokeWidth={1.5} aria-hidden="true" />
      <span>{source.kind === "link" ? host(source.url) : KIND_NAMES[source.kind]}</span>
    </span>
  );
}

function SourceCard({ source, projectId, planKey, onOpen, onEdit, onReport }: {
  source: PlanSourceInfo; projectId: string; planKey: string;
  onOpen: () => void; onEdit: () => void; onReport: (reason: unknown) => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const bookmark = source.kind === "link" && !readable(source.url);
  const context = useContextMenu();
  return (
    <article onContextMenu={context.onContextMenu} className={`plan-source-card ${source.enabled ? "" : "is-off"} ${menuOpen || context.open ? "is-menu-open" : ""}`}>
      <button type="button" className={`plan-source-thumb is-${source.kind}`} aria-label={`Open ${source.title}`} onClick={onOpen}
        {...(bookmark ? { "data-tooltip": "A bookmark: Wright cannot open this address" } : {})}>
        <Thumb source={source} projectId={projectId} planKey={planKey} />
      </button>
      <div className="plan-source-body">
        <span className="plan-source-title" title={source.title}>{source.title}</span>
        <small>{source.note || detail(source)}</small>
      </div>
      <div className="plan-source-foot">
        <label className="plan-switch" data-tooltip={source.enabled ? "Wright may plan from this source. Switch off to keep it out of its sight" : "Wright does not see this source. Switch on to let it plan from it"}>
          <input type="checkbox" role="switch" checked={source.enabled} aria-label={`Wright may use ${source.title}`}
            onChange={(event) => { updateSource(projectId, source.id, { enabled: event.target.checked }).catch(onReport); }} />
          <span>{source.enabled ? "In use" : "Off"}</span>
        </label>
        <ActionMenu context={context} label={`Actions for ${source.title}`} menuLabel="Source" triggerClassName="plan-source-menu" triggerRef={trigger} emphasized
          open={menuOpen} onOpenChange={setMenuOpen} width={190}
          items={[
            { key: "open", label: "Open source", onSelect: (close) => { close(); onOpen(); } },
            { key: "edit", label: "Rename or describe…", onSelect: (close) => { close(); onEdit(); } },
            { key: "sep", separator: true },
            { key: "remove", label: "Remove", tone: "danger", onSelect: (close) => { close(); removeSource(projectId, source.id).catch(onReport); } },
          ]} />
      </div>
    </article>
  );
}

type Draft = { mode: "link" | "text"; title: string; body: string; note: string } | { mode: "edit"; id: string; title: string; body: string; note: string };

export function SourcesView({ projectId, planKey, sources, onReport }: {
  projectId: string; planKey: string; sources: readonly PlanSourceInfo[]; onReport: (reason: unknown) => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [viewing, setViewing] = useState<{ source: PlanSourceInfo; url?: string; text?: string } | null>(null);

  const addFiles = async (files: readonly File[]) => {
    if (files.length === 0) return;
    setAdding((count) => count + files.length);
    for (const file of files) {
      try {
        const staged = await stage(file);
        await addSource(projectId, { kind: staged.kind, title: file.name.replace(/\.[a-z0-9]+$/i, "") || file.name, attachment: staged.attachment });
      } catch (error) {
        onReport(error);
      } finally {
        setAdding((count) => count - 1);
      }
    }
  };

  const submit = async () => {
    if (busy || !draft) return;
    const title = draft.title.trim();
    const note = draft.note.trim();
    setBusy(true);
    try {
      if (draft.mode === "edit") await updateSource(projectId, draft.id, { ...(title ? { title } : {}), note });
      else if (draft.mode === "link") await addSource(projectId, { kind: "link", title: title || host(draft.body.trim()) || "Link", url: draft.body.trim(), ...(note ? { note } : {}) });
      else {
        const staged = await stage(new File([draft.body], `${title || "Pasted text"}.txt`, { type: "text/plain" }));
        await addSource(projectId, { kind: "text", title: title || "Pasted text", attachment: staged.attachment, ...(note ? { note } : {}) });
      }
      setDraft(null);
    } catch (error) {
      onReport(error);
    } finally {
      setBusy(false);
    }
  };

  const open = (source: PlanSourceInfo) => {
    if (source.kind === "link" && source.url) {
      if (isTauriRuntime()) void invoke("open_external_link", { url: source.url }).catch(onReport);
      else window.open(source.url, "_blank", "noopener");
    } else if (source.kind === "image") {
      setViewing({ source });
      planSourceUrl(projectId, planKey, source.id).then((url) => setViewing((current) => current?.source.id === source.id ? { source, url } : current), onReport);
    } else if (source.kind === "text") {
      setViewing({ source });
      readSource(projectId, source.id).then((data) => setViewing((current) => current?.source.id === source.id ? { source, text: data.text ?? "" } : current), onReport);
    } else if (source.kind === "instance" && source.path) {
      hostClient.send({ type: "select_instance", path: source.path, projectId });
    }
  };

  const canSubmit = !!draft && (draft.mode === "edit" ? draft.title.trim().length > 0 : draft.mode === "link" ? WEB_ADDRESS.test(draft.body.trim()) : draft.body.trim().length > 0);

  return (
    <div className={`plan-sources-view ${dragging ? "is-dragging" : ""}`} tabIndex={-1}
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDragging(true); } }}
      onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
      onDrop={(event) => { event.preventDefault(); setDragging(false); void addFiles([...event.dataTransfer.files]); }}
      onPaste={(event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return;
        const files = [...event.clipboardData.files];
        const text = event.clipboardData.getData("text/plain").trim();
        if (files.length > 0) { event.preventDefault(); void addFiles(files); }
        else if (WEB_ADDRESS.test(text)) { event.preventDefault(); setDraft({ mode: "link", title: "", body: text, note: "" }); }
        else if (text) { event.preventDefault(); setDraft({ mode: "text", title: "", body: text, note: "" }); }
      }}>
      <header className="plan-sources-top">
        <div>
          <h2>Sources</h2>
        </div>
        <div className="plan-sources-add">
          <button type="button" className="plan-button" onClick={() => picker.current?.click()}><Upload size={13} strokeWidth={1.75} aria-hidden="true" />Picture or file</button>
          <button type="button" className="plan-button" onClick={() => setDraft({ mode: "link", title: "", body: "", note: "" })}><Link2 size={13} strokeWidth={1.75} aria-hidden="true" />Link</button>
          <button type="button" className="plan-button" onClick={() => setDraft({ mode: "text", title: "", body: "", note: "" })}><FileText size={13} strokeWidth={1.75} aria-hidden="true" />Text</button>
        </div>
      </header>
      <input ref={picker} type="file" hidden multiple accept="image/png,image/jpeg,image/webp,.txt,.md,.json,.csv,.lua,.luau"
        onChange={(event) => { const files = [...(event.target.files ?? [])]; event.target.value = ""; void addFiles(files); }} />

      {sources.length === 0 && adding === 0 ? (
        <button type="button" className="plan-sources-drop" onClick={() => picker.current?.click()}>
          <Plus size={20} strokeWidth={1.5} aria-hidden="true" />
          <strong>Drop pictures or files here</strong>
        </button>
      ) : (
        <div className="plan-sources-grid">
          {sources.map((source) => (
            <SourceCard key={source.id} source={source} projectId={projectId} planKey={planKey} onReport={onReport}
              onOpen={() => open(source)}
              onEdit={() => setDraft({ mode: "edit", id: source.id, title: source.title, body: "", note: source.note })} />
          ))}
          {adding > 0 && <div className="plan-source-card is-adding" role="status">Adding {adding === 1 ? "a source" : `${adding} sources`}…</div>}
        </div>
      )}
      {dragging && <div className="plan-sources-overlay" aria-hidden="true"><Upload size={22} strokeWidth={1.5} /><span>Drop to add as sources</span></div>}

      <Modal open={draft !== null} onClose={() => setDraft(null)} width={460}
        title={draft?.mode === "edit" ? "Rename or describe" : draft?.mode === "link" ? "Add a link" : "Add text"}>
        {draft && (
          <form className="plan-dialog" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
            {draft.mode === "link" && (
              <label className="plan-dialog-field"><span>Web address</span>
                <input autoFocus value={draft.body} maxLength={2_000} placeholder="https://…" onChange={(event) => setDraft({ ...draft, body: event.target.value })} />
              </label>
            )}
            {draft.mode === "text" && (
              <label className="plan-dialog-field"><span>Text</span>
                <textarea autoFocus value={draft.body} rows={7} placeholder="Paste the text here" onChange={(event) => setDraft({ ...draft, body: event.target.value })} />
              </label>
            )}
            <label className="plan-dialog-field"><span>Name{draft.mode === "edit" ? "" : " (optional)"}</span>
              <input autoFocus={draft.mode === "edit"} value={draft.title} maxLength={120} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
            </label>
            <label className="plan-dialog-field"><span>What is it for? (optional)</span>
              <input value={draft.note} maxLength={300} placeholder="The look we want for the shop" onChange={(event) => setDraft({ ...draft, note: event.target.value })} />
            </label>
            <div className="plan-dialog-buttons">
              <button type="button" className="plan-button" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
              <button type="submit" className="plan-button is-primary" disabled={busy || !canSubmit}>{busy ? "Saving…" : draft.mode === "edit" ? "Save" : "Add"}</button>
            </div>
          </form>
        )}
      </Modal>

      <Modal open={viewing !== null} onClose={() => setViewing(null)} title={viewing?.source.title ?? "Source"} width={viewing?.source.kind === "image" ? 900 : 640}>
        {viewing?.source.kind === "image"
          ? <div className="plan-lightbox">{viewing.url && <img src={viewing.url} alt={viewing.source.title} draggable={false} />}</div>
          : <pre className="plan-source-text selectable">{viewing?.text ?? "Opening…"}</pre>}
      </Modal>
    </div>
  );
}
