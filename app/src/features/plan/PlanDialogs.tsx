/** The plan's small dialogs: confirm a delete, name a folder, import a document, copy a plan, find a note, look at a picture. */
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FileText, Pin, Search, X } from "lucide-react";
import { MAX_PLAN_PATH, type PlanNoteInfo, type ProjectMeta } from "@/protocol/messages";
import { Modal } from "@/ui/Modal";
import { SearchKeyHints, useOpenCentred } from "@/ui/searchPanel";
import { searchPlan } from "./planActions";
import { planAssetUrl } from "./planAssets";
import { cleanNotePath, noteFolder, noteLabel, noteTitle, planKeyOf, planTitle } from "./planModel";

function Buttons({ busy, confirm, danger, onCancel, onConfirm, disabled }: {
  busy: boolean; confirm: string; danger?: boolean; disabled?: boolean; onCancel: () => void; onConfirm: () => void;
}) {
  return (
    <div className="plan-dialog-buttons">
      <button type="button" className="plan-button" disabled={busy} onClick={onCancel}>Cancel</button>
      <button type="button" className={`plan-button is-primary ${danger ? "is-danger" : ""}`} disabled={busy || disabled} onClick={onConfirm}>{confirm}</button>
    </div>
  );
}

/** Run something the host may refuse, keeping the dialog open with the reason when it does. */
function useTask(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (task: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    task().then(onDone, (reason: unknown) => setError(reason instanceof Error ? reason.message : "That did not work.")).finally(() => setBusy(false));
  };
  return { busy, error, run, setError };
}

export function DeleteNoteDialog({ note, onClose, onDelete }: { note: string | null; onClose: () => void; onDelete: (note: string) => Promise<unknown> }) {
  const task = useTask(onClose);
  return (
    <Modal open={note !== null} onClose={onClose} title="Delete this note?" width={420}>
      <div className="plan-dialog">
        <p>Delete <strong>{note}</strong>?</p>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <Buttons busy={task.busy} confirm={task.busy ? "Deleting…" : "Delete note"} danger onCancel={onClose} onConfirm={() => { if (note) task.run(() => onDelete(note)); }} />
      </div>
    </Modal>
  );
}

export function ClearPlanDialog({ notes, sources, onClose, onClear }: {
  notes: number; sources: number; onClose: () => void; onClear: () => Promise<unknown>;
}) {
  const task = useTask(onClose);
  const noteText = `${notes} ${notes === 1 ? "note" : "notes"}`;
  const sourceText = `${sources} ${sources === 1 ? "source" : "sources"}`;
  return (
    <Modal open onClose={() => { if (!task.busy) onClose(); }} title="Clear this plan?" width={420}>
      <div className="plan-dialog">
        <p>
          {notes > 0 && sources > 0
            ? <>Delete <strong>{noteText}</strong> and <strong>{sourceText}</strong>?</>
            : notes > 0
              ? <>Delete {notes === 1 ? <strong>{noteText}</strong> : <>all <strong>{noteText}</strong></>}?</>
              : sources > 0
                ? <>Delete {sources === 1 ? <strong>{sourceText}</strong> : <>all <strong>{sourceText}</strong></>}?</>
                : "Delete the unsaved draft?"}
        </p>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <Buttons busy={task.busy} confirm={task.busy ? "Clearing…" : "Clear plan"} danger onCancel={onClose} onConfirm={() => task.run(onClear)} />
      </div>
    </Modal>
  );
}

export function FolderDialog({ path, branch, onClose, onMove }: {
  path: string; branch: boolean; onClose: () => void; onMove: (path: string, folder: string) => Promise<unknown>;
}) {
  const [name, setName] = useState(branch ? path : "");
  const task = useTask(onClose);
  const submit = () => {
    const checked = cleanNotePath(`${name}/${branch ? "x" : noteTitle(path)}`);
    if (!checked.ok) task.setError(checked.error);
    else task.run(() => onMove(path, noteFolder(checked.path)));
  };
  return (
    <Modal open onClose={() => { if (!task.busy) onClose(); }} title={branch ? "Move or rename folder" : "New folder"} width={440}>
      <form className="plan-dialog" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <label className="plan-dialog-field">
          <span>{branch ? "New path, including all subfolders" : "Folder path"}</span>
          <input autoFocus value={name} maxLength={MAX_PLAN_PATH} placeholder="Systems/Diving/Oxygen" onChange={(event) => { setName(event.target.value); task.setError(null); }} />
        </label>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <Buttons busy={task.busy} confirm="Move" disabled={!name.trim() || (branch && name === path)} onCancel={onClose} onConfirm={submit} />
      </form>
    </Modal>
  );
}

export function SystemDialog({ parent, extract, onClose, onCreate }: {
  parent: string; extract: boolean; onClose: () => void; onCreate: (path: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const task = useTask(onClose);
  const system = parent.toLowerCase() === "systems";
  const submit = () => {
    const checked = cleanNotePath(`${parent}/${name}/Overview`);
    if (!checked.ok) task.setError(checked.error);
    else task.run(() => onCreate(checked.path));
  };
  return (
    <Modal open onClose={() => { if (!task.busy) onClose(); }} title={extract ? "Extract to subsystem" : system ? "New system" : "New subsystem"} width={440}>
      <form className="plan-dialog" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <label className="plan-dialog-field">
          <span>{parent} /</span>
          <input autoFocus aria-label="System name" value={name} maxLength={MAX_PLAN_PATH} disabled={task.busy}
            placeholder={system ? "Diving" : "Oxygen"} onChange={(event) => { setName(event.target.value); task.setError(null); }} />
        </label>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <Buttons busy={task.busy} confirm={extract ? "Extract" : "Create"} disabled={!name.trim()} onCancel={onClose} onConfirm={submit} />
      </form>
    </Modal>
  );
}

/** Level-2 headings outside code: the places a long document can be cut into notes. */
export function countSections(text: string): number {
  let fenced = false;
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^ {0,3}(`{3,}|~{3,})/.test(line)) fenced = !fenced;
    else if (!fenced && /^ {0,3}##[ \t]+\S/.test(line)) count += 1;
  }
  return count;
}

export function ImportDialog({ file, onClose, onImport }: {
  file: { name: string; text: string; sections: number } | null;
  onClose: () => void;
  onImport: (split: boolean) => Promise<unknown>;
}) {
  const task = useTask(onClose);
  return (
    <Modal open={file !== null} onClose={onClose} title="Import a document" width={440}>
      <div className="plan-dialog">
        <p><strong>{file?.name}</strong> has {file?.sections} sections.</p>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <div className="plan-dialog-buttons">
          <button type="button" className="plan-button" disabled={task.busy} onClick={onClose}>Cancel</button>
          <button type="button" className="plan-button" disabled={task.busy} onClick={() => task.run(() => onImport(false))}>One note</button>
          <button type="button" className="plan-button is-primary" disabled={task.busy} onClick={() => task.run(() => onImport(true))}>{task.busy ? "Importing…" : `${file?.sections ?? 0} notes`}</button>
        </div>
      </div>
    </Modal>
  );
}

export function AdoptDialog({ open, projects, planKey, onClose, onAdopt }: {
  open: boolean; projects: readonly ProjectMeta[]; planKey: string; onClose: () => void; onAdopt: (fromProjectId: string) => Promise<unknown>;
}) {
  const task = useTask(onClose);
  // One row per other plan, named as the sidebar names its game.
  const others = useMemo(() => {
    const seen = new Set<string>([planKey]);
    return projects.flatMap((project) => {
      const key = planKeyOf(project);
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ projectId: project.id, title: planTitle(projects, key), detail: project.placeId > 0 ? `Place ${project.placeId}` : "Not published" }];
    });
  }, [projects, planKey]);
  return (
    <Modal open={open} onClose={onClose} title="Use a plan from another place" width={460}>
      <div className="plan-dialog">
        {others.length === 0 && <p className="plan-dialog-hint">Wright knows no other place yet.</p>}
        <div className="plan-dialog-list">
          {others.map((other) => (
            <button key={other.projectId} type="button" disabled={task.busy} onClick={() => task.run(() => onAdopt(other.projectId))}>
              <span>{other.title}</span><small>{other.detail}</small>
            </button>
          ))}
        </div>
        {task.error && <p role="alert" className="plan-dialog-error">{task.error}</p>}
        <div className="plan-dialog-buttons"><button type="button" className="plan-button" disabled={task.busy} onClick={onClose}>Close</button></div>
      </div>
    </Modal>
  );
}

export function ImageLightbox({ image, projectId, planKey, onClose }: { image: { path: string; alt: string } | null; projectId: string; planKey: string; onClose: () => void }) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    setUrl(null);
    if (!image) return;
    let live = true;
    planAssetUrl(projectId, planKey, image.path).then((next) => { if (live) setUrl(next); }, () => { if (live) onClose(); });
    return () => { live = false; };
  }, [image?.path, projectId, planKey]);
  return (
    <Modal open={image !== null} onClose={onClose} title={image?.alt || "Picture"} width={900}>
      <div className="plan-lightbox">{url && <img src={url} alt={image?.alt ?? ""} draggable={false} />}</div>
    </Modal>
  );
}

type Hit =
  | { kind: "note"; note: PlanNoteInfo }
  | { kind: "line"; path: string; line: number; text: string };

/** Ctrl+O: jump to a note by name, or to a line that holds the words typed. */
export function QuickSwitcher({ open, notes, projectId, onClose, onOpen }: {
  open: boolean; notes: readonly PlanNoteInfo[]; projectId: string; onClose: () => void; onOpen: (path: string, line?: number) => void;
}) {
  const [query, setQuery] = useState("");
  const [lines, setLines] = useState<Array<{ note: string; line: number; text: string }>>([]);
  const [selected, setSelected] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const followSelection = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const resultsId = useId();

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setLines([]);
    setSelected(0);
    const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null;
    inputRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key === "Tab" && dialogRef.current) {
        const focusable = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'));
        if (!focusable.length) return;
        const first = focusable[0]!;
        const last = focusable[focusable.length - 1]!;
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      window.requestAnimationFrame(() => { if (!dialogRef.current && opener && document.contains(opener)) opener.focus(); });
    };
  }, [open]);

  const words = query.trim().toLowerCase();
  useOpenCentred(dialogRef, open && words === "");
  useEffect(() => {
    if (!open || words.length < 2) { setLines([]); return; }
    let live = true;
    const timer = window.setTimeout(() => {
      searchPlan(projectId, words).then((hits) => { if (live) setLines(hits.slice(0, 20)); }, () => { if (live) setLines([]); });
    }, 140);
    return () => { live = false; window.clearTimeout(timer); };
  }, [open, words, projectId]);

  const named = useMemo(() => {
    const terms = words.split(/[\s/\\]+/).filter(Boolean);
    const matching = notes.filter((note) => terms.every((word) => note.path.toLowerCase().includes(word)));
    const idleRank = (note: PlanNoteInfo) => note.pinned ? 0 : noteTitle(note.path).toLowerCase() === "overview" && !noteFolder(note.path) ? 1 : 2;
    return matching.sort((a, b) => {
      if (words) {
        const aStarts = Number(noteLabel(a.path).toLowerCase().startsWith(words));
        const bStarts = Number(noteLabel(b.path).toLowerCase().startsWith(words));
        if (aStarts !== bStarts) return bStarts - aStarts;
      } else {
        const rankDiff = idleRank(a) - idleRank(b);
        if (rankDiff !== 0) return rankDiff;
      }
      return noteLabel(a.path).localeCompare(noteLabel(b.path), undefined, { numeric: true, sensitivity: "base" });
    }).slice(0, 14);
  }, [notes, words]);

  const noteHits: Hit[] = named.map((note): Hit => ({ kind: "note", note }));
  const lineHits: Hit[] = lines.map((hit): Hit => ({ kind: "line", path: hit.note, line: hit.line, text: hit.text }));
  const hits: Hit[] = [...noteHits, ...lineHits];
  const index = Math.min(selected, Math.max(0, hits.length - 1));

  const choose = (hit: Hit | undefined) => {
    if (!hit) return;
    onClose();
    if (hit.kind === "note") onOpen(hit.note.path);
    else onOpen(hit.path, hit.line);
  };

  useEffect(() => {
    if (!followSelection.current) return;
    followSelection.current = false;
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [index]);

  if (!open) return null;

  const move = (next: number) => {
    followSelection.current = true;
    setSelected(Math.max(0, Math.min(next, hits.length - 1)));
  };
  const hitKey = (hit: Hit) => hit.kind === "note" ? `note:${hit.note.path}` : `line:${hit.path}:${hit.line}`;
  const optionId = (hit: Hit) => `${resultsId}-${hitKey(hit)}`;
  const active = hits[index];
  const folderOf = (path: string) => {
    const folder = noteFolder(path);
    return /\/overview$/i.test(path) ? noteFolder(folder) : folder;
  };

  return createPortal(
    <div className="qs-scrim" onMouseDown={(event) => { if (event.button === 0 && event.target === event.currentTarget) onClose(); }}>
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Find in this plan" className="qs">
        <div className="qs-field">
          <Search size={15} strokeWidth={1.75} aria-hidden="true" />
          <input
            ref={inputRef}
            autoFocus
            value={query}
            placeholder="Find a note, or words in any note…"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={hits.length > 0}
            aria-controls={resultsId}
            aria-activedescendant={active ? optionId(active) : undefined}
            aria-label="Find in this plan"
            onChange={(event) => { setQuery(event.target.value); setSelected(0); list.current?.scrollTo({ top: 0 }); }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") { event.preventDefault(); move(index + 1); }
              else if (event.key === "ArrowUp") { event.preventDefault(); move(index - 1); }
              else if (event.key === "Enter") { event.preventDefault(); choose(active); }
            }}
          />
          {query && (
            <button
              type="button"
              className="qs-clear"
              aria-label="Clear search"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => { setQuery(""); setSelected(0); inputRef.current?.focus(); }}
            >
              <X size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        </div>

        <div id={resultsId} className="qs-results" ref={list} role="listbox" aria-label="Matches">
          {noteHits.length > 0 && (
            <div role="group" aria-label="Notes">
              <div className="qs-heading" aria-hidden="true">Notes</div>
              {noteHits.map((hit, position) => {
                if (hit.kind !== "note") return null;
                const folder = folderOf(hit.note.path);
                return (
                  <div
                    key={hitKey(hit)}
                    id={optionId(hit)}
                    role="option"
                    aria-selected={position === index}
                    className="qs-row"
                    data-tooltip={hit.note.path}
                    onMouseMove={() => setSelected(position)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(hit)}
                  >
                    {hit.note.pinned
                      ? <Pin size={14} strokeWidth={1.75} aria-label="Given to every chat" />
                      : <FileText size={14} strokeWidth={1.75} aria-hidden="true" />}
                    <span className="qs-row-label">{noteLabel(hit.note.path)}</span>
                    {folder && <span className="qs-row-context">{folder}</span>}
                    {hit.note.total > 0 && <span className="qs-row-meta">{hit.note.done}/{hit.note.total}</span>}
                  </div>
                );
              })}
            </div>
          )}
          {lineHits.length > 0 && (
            <div role="group" aria-label="In notes">
              <div className="qs-heading" aria-hidden="true">In notes</div>
              {lineHits.map((hit, offset) => {
                if (hit.kind !== "line") return null;
                const position = noteHits.length + offset;
                return (
                  <div
                    key={hitKey(hit)}
                    id={optionId(hit)}
                    role="option"
                    aria-selected={position === index}
                    className="qs-row"
                    data-tooltip={hit.path}
                    onMouseMove={() => setSelected(position)}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => choose(hit)}
                  >
                    <FileText size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span className="qs-row-label">{noteLabel(hit.path)}</span>
                    <span className="qs-row-snippet">{hit.text}</span>
                    <span className="qs-row-meta">:{hit.line}</span>
                  </div>
                );
              })}
            </div>
          )}
          {hits.length === 0 && (
            <p className="qs-empty">{words ? `Nothing in this plan matches “${query.trim()}”.` : "This plan has no notes yet."}</p>
          )}
        </div>

        <SearchKeyHints />
      </div>
    </div>,
    document.body,
  );
}
