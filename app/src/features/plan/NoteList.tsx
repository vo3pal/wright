/** The plan's Overview leads the list. Folders precede other notes at each level. */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight, FileText, Pin } from "lucide-react";
import type { PlanNoteInfo } from "@/protocol/messages";
import { ActionMenu } from "@/ui/ActionMenu";
import { Menu, useContextMenu, type MenuEntry } from "@/ui/Menu";
import { folderPaths, isHub, noteFolder, noteLabel, noteList, noteRows, noteTitle, subsystemParent, type NoteBranch } from "./planModel";

export interface NoteListActions {
  onOpen: (path: string) => void;
  onNew: (folder: string) => void;
  onSystem: (folder: string) => void;
  onMoveFolder: (folder: string) => void;
  onRename: (path: string) => void;
  onPin: (path: string, pinned: boolean) => void;
  /** Move to a folder; "" is the top level, null asks for a new folder's name. */
  onMove: (path: string, folder: string | null) => void;
  onDelete: (path: string) => void;
}

function NoteRow({ note, active, folders, actions, disclosure }: {
  note: PlanNoteInfo;
  active: boolean;
  folders: readonly string[];
  actions: NoteListActions;
  disclosure?: { branch: NoteBranch; open: boolean; toggle: () => void };
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const context = useContextMenu();
  const title = noteLabel(note.path);
  const folder = noteFolder(note.path);
  const group = isHub(note.path);
  const { done, total } = disclosure && !disclosure.open ? disclosure.branch : note;
  const doing = note.doing;
  const complete = total > 0 && done === total;
  const items: MenuEntry[] = [
    ...(group ? [{ key: "new", label: "New note", onSelect: (close: () => void) => { close(); actions.onNew(folder); } }] : []),
    { key: "subsystem", label: subsystemParent(note.path) === "Systems" ? "New system..." : "New subsystem...",
      onSelect: (close) => { close(); actions.onSystem(subsystemParent(note.path)); } },
    ...(group ? [{ key: "branch", label: "Move or rename system...", onSelect: (close: () => void) => { close(); actions.onMoveFolder(folder); } }] : []),
    { key: "rename", label: group ? "Rename overview" : "Rename", hint: "R", onSelect: (close) => { close(); actions.onRename(note.path); } },
    {
      key: "pin", label: "Give to every chat", toggle: true, checked: note.pinned,
      onSelect: (close) => { close(); actions.onPin(note.path, !note.pinned); },
    },
    {
      key: "move", label: group ? "Move overview to" : "Move to",
      submenu: [
        ...(folder ? [{ key: "top", label: "Top of the plan", onSelect: (close: () => void) => { close(); actions.onMove(note.path, ""); } }] : []),
        ...folders.filter((name) => name.toLowerCase() !== folder.toLowerCase()).map((name) => ({ key: `folder:${name}`, label: name, onSelect: (close: () => void) => { close(); actions.onMove(note.path, name); } })),
        ...(folders.length > (folder ? 1 : 0) || folder ? [{ key: "sep-new", separator: true as const }] : []),
        { key: "new-folder", label: "New folder…", onSelect: (close: () => void) => { close(); actions.onMove(note.path, null); } },
      ],
    },
    { key: "sep", separator: true },
    { key: "delete", label: group ? "Delete overview" : "Delete", tone: "danger", onSelect: (close) => { close(); actions.onDelete(note.path); } },
  ];
  return (
    <div className={`plan-note-row ${active ? "is-active" : ""} ${menuOpen || context.open ? "is-menu-open" : ""}`} onContextMenu={context.onContextMenu}>
      {disclosure && <button type="button" className={`plan-folder-head plan-toggle ${disclosure.open ? "is-open" : ""}`}
        aria-label={`${disclosure.open ? "Collapse" : "Expand"} ${title}`} aria-expanded={disclosure.open} onClick={disclosure.toggle}>
        <ChevronRight size={12} strokeWidth={2} className="plan-folder-chevron" aria-hidden="true" />
      </button>}
      <button type="button" className="plan-note-open" data-tooltip={note.path} aria-current={active ? "page" : undefined} onClick={() => actions.onOpen(note.path)}>
        {note.pinned
          ? <Pin size={13} strokeWidth={1.75} className="plan-note-icon is-pinned" aria-label="Given to every chat" />
          : !disclosure && <FileText size={13} strokeWidth={1.75} className="plan-note-icon" aria-hidden="true" />}
        <span className="plan-note-title">{title}</span>
        {total > 0 && (
          <span className={`plan-note-progress ${complete ? "is-complete" : ""} ${doing > 0 ? "is-doing" : ""}`}
            aria-label={`${done} of ${total} done${doing ? `, ${doing} in progress` : ""}`}>
            {done}/{total}
          </span>
        )}
      </button>
      <ActionMenu label={`Actions for ${title}`} menuLabel="Note" triggerClassName="plan-note-menu" triggerRef={trigger} open={menuOpen} onOpenChange={setMenuOpen} items={items} width={220} />
      <Menu open={context.open} anchor={context.point} onClose={context.close} label={`Actions for ${title}`} items={items} minWidth={220} />
    </div>
  );
}

function FolderRow({ branch, open, toggle, actions }: {
  branch: NoteBranch; open: boolean; toggle: () => void; actions: NoteListActions;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const context = useContextMenu();
  const { path, done, total } = branch;
  const items: MenuEntry[] = [
    { key: "new", label: "New note", onSelect: (close) => { close(); actions.onNew(path); } },
    { key: "system", label: path.toLowerCase() === "systems" ? "New system..." : "New subsystem...",
      onSelect: (close) => { close(); actions.onSystem(path); } },
    { key: "branch", label: "Move or rename folder...", onSelect: (close) => { close(); actions.onMoveFolder(path); } },
  ];
  return <div className={`plan-note-row ${menuOpen || context.open ? "is-menu-open" : ""}`} onContextMenu={context.onContextMenu}>
    <button type="button" className={`plan-folder-head ${open ? "is-open" : ""}`} aria-expanded={open} data-tooltip={path} onClick={toggle}>
      <ChevronRight size={12} strokeWidth={2} className="plan-folder-chevron" aria-hidden="true" />
      <span className="plan-note-title">{noteTitle(path)}</span>
      {!open && total > 0 && <span className="plan-note-progress">{done}/{total}</span>}
    </button>
    <ActionMenu label={`Folder actions for ${path}`} menuLabel="Folder" triggerClassName="plan-note-menu" triggerRef={trigger}
      open={menuOpen} onOpenChange={setMenuOpen} items={items} />
    <Menu open={context.open} anchor={context.point} onClose={context.close} label={`Folder actions for ${path}`} items={items} />
  </div>;
}

export function NoteList({ notes, current, actions }: { notes: readonly PlanNoteInfo[]; current: string | null; actions: NoteListActions }) {
  const tree = useMemo(() => noteList(notes), [notes]);
  const folders = useMemo(() => folderPaths(tree), [tree]);
  const list = useRef<HTMLElement>(null);
  const [closed, setClosed] = useState(() => new Set(notes.length > 12 ? folders.filter((path) => path.includes("/")) : []));
  useEffect(() => {
    if (!current) return;
    setClosed((old) => new Set([...old].filter((path) => !current.toLowerCase().startsWith(`${path.toLowerCase()}/`))));
    const id = requestAnimationFrame(() => list.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" }));
    return () => cancelAnimationFrame(id);
  }, [current]);

  const render = (parent: NoteBranch, depth: number) => <>
    {noteRows(parent).map((row) => {
      if ("note" in row) return <NoteRow key={row.note.path} note={row.note} active={row.note.path === current} folders={folders} actions={actions} />;
      const { branch, hub } = row;
      const open = !closed.has(branch.path);
      const toggle = () => setClosed((old) => {
        const next = new Set(old);
        if (open) next.add(branch.path); else next.delete(branch.path);
        return next;
      });
      return <div key={`folder:${branch.path}`} className="plan-folder">
        {hub ? <NoteRow note={hub} active={hub.path === current} folders={folders} actions={actions} disclosure={{ branch, open, toggle }} />
          : <FolderRow branch={branch} open={open} actions={actions} toggle={toggle} />}
        {open && <div className={`plan-children${depth >= 6 ? " is-deep" : ""}`}>{render(branch, depth + 1)}</div>}
      </div>;
    })}
  </>;
  return <nav ref={list} className="plan-notes" aria-label="Notes in this plan">{render(tree, 0)}</nav>;
}
