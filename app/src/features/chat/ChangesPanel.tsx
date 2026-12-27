/**
 * Changes pane: a docked, resizable pane beside the chat
 * listing every script and instance the chat touched, like the diff pane in
 * other agent harnesses. Rows open inline into a unified diff (scripts) or a
 * property list (instances). Click a name to select it in Studio; the row menu
 * copies its path or reverts.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, FileDiff, Maximize2, Minimize2, MoreHorizontal, Search, X } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { projectOfThread } from "./ChatContext";
import { ClassIcon } from "@/lib/classIcon";
import { useChatUiStore } from "@/state/chatUiStore";
import { useThreadsStore } from "@/state/threadsStore";
import { clampChangesPaneWidth, DEFAULT_CHANGES_PANE_WIDTH, MIN_CHANGES_PANE_WIDTH, useUiStore } from "@/state/uiStore";
import type { BulkCard, ChangeCard, Turn } from "@/state/turnReducer";
import { ActionMenu } from "@/ui/ActionMenu";
import { Menu, useContextMenu } from "@/ui/Menu";
import { IconButton } from "@/ui/IconButton";
import { StudioLink } from "./components/StudioLink";
import { buildScriptDiff, diffSections } from "./cards/scriptDiff";
import { DiffGap, DiffRowView, diffGutterStyle } from "./cards/DiffLines";
import { revertChange, revertChangeFor } from "./revert";

export interface ChatChange {
  path: string;
  className: string;
  kind: "created" | "edited" | "deleted" | "moved";
  /** Synthetic card with the net source diff across the scope, for scripts. */
  scriptCard?: ChangeCard;
  /** Latest value of every property set on the instance. */
  properties: Array<{ name: string; value: string }>;
  propertyCount: number;
  lastRunId: string;
}

/** Fold every turn's change cards into one entry per path. */
export function collectChatChanges(turns: Turn[]): { changes: ChatChange[]; uiTrees: BulkCard[] } {
  const byPath = new Map<string, { first: ChangeCard; last: ChangeCard; properties: Map<string, string>; runId: string; created: boolean; deleted: boolean; moved: boolean }>();
  const uiTrees: BulkCard[] = [];
  for (const turn of turns) {
    for (const card of Object.values(turn.cards)) {
      if (card.status !== "done" || card.skipped) continue;
      const entry = byPath.get(card.path);
      if (!entry) {
        byPath.set(card.path, {
          first: card, last: card, properties: new Map(card.properties.map((prop) => [prop.name, prop.value])),
          runId: turn.runId, created: card.isNew, deleted: card.deleted, moved: !!card.reparented,
        });
      } else {
        for (const prop of card.properties) entry.properties.set(prop.name, prop.value);
        byPath.set(card.path, { ...entry, last: card, runId: turn.runId, deleted: card.deleted, moved: entry.moved || !!card.reparented });
      }
    }
    for (const bulk of Object.values(turn.bulkCards)) {
      if (bulk.tool === "create_ui_tree" && bulk.status === "done" && !bulk.rolledBack) uiTrees.push(bulk);
    }
  }
  const changes = [...byPath.entries()].map(([path, entry]): ChatChange => {
    const isScript = entry.last.isScript || entry.first.isScript;
    const scriptCard: ChangeCard | undefined = isScript && !entry.deleted && entry.last.afterSource !== undefined ? {
      ...entry.last,
      key: `chat-net:${path}`,
      activityId: `chat-net:${path}`,
      isNew: entry.created,
      beforeSource: entry.created ? undefined : entry.first.beforeSource,
      afterSource: entry.last.afterSource,
      contentMode: "confirmed-diff",
      patches: [], patchNotes: [], warnings: [], draftSource: undefined, error: undefined,
    } : undefined;
    return {
      path,
      className: entry.last.className || entry.first.className || (isScript ? "Script" : "Instance"),
      kind: entry.deleted ? "deleted" : entry.created ? "created" : entry.moved ? "moved" : "edited",
      scriptCard,
      properties: [...entry.properties.entries()].map(([name, value]) => ({ name, value })),
      propertyCount: entry.properties.size,
      lastRunId: entry.runId,
    };
  }).sort((a, b) => a.path.localeCompare(b.path, undefined, { sensitivity: "base", numeric: true }));
  return { changes, uiTrees };
}

type Scope = "chat" | "turn";

function selectInStudio(path: string, threadId: string | null | undefined) {
  const projectId = projectOfThread(threadId);
  void hostClient.request({ type: "select_instance", path, ...(projectId ? { projectId } : {}) }).catch(() => {});
}

function splitPath(path: string): { leaf: string; parent: string } {
  const parts = path.split(".");
  return { leaf: parts.at(-1) ?? path, parent: parts.slice(0, -1).join(".") };
}

const MAX_DIFF_ROWS = 600;


function ScriptDiffBody({ card }: { card: ChangeCard }) {
  const diff = useMemo(() => buildScriptDiff(card), [card]);
  const sections = useMemo(() => diffSections(diff.rows, 3), [diff.rows]);
  const [all, setAll] = useState(false);
  const [revealed, setRevealed] = useState<string[]>([]);
  const gutter = useMemo(() => diffGutterStyle(diff.rows), [diff.rows]);
  if (diff.notice && diff.rows.length === 0) return <p className="changes-diff-notice">{diff.notice}</p>;
  let shown = 0;
  return <div className="changes-diff diff-lines selectable" role="region" aria-label={`Diff of ${card.path}`} style={gutter}>
    {sections.map((section) => {
      if (!all && shown >= MAX_DIFF_ROWS) return null;
      const rows = all ? section.rows : section.rows.slice(0, Math.max(0, MAX_DIFF_ROWS - shown));
      shown += rows.length;
      return <div key={section.id}>
        {section.omitted > 0 && (revealed.includes(section.id)
          ? diff.rows.slice(section.start - section.omitted, section.start).map((row) => <DiffRowView key={row.id} row={row} />)
          : <DiffGap count={section.omitted} onReveal={() => setRevealed((current) => [...current, section.id])} />)}
        {rows.map((row) => <DiffRowView key={row.id} row={row} />)}
      </div>;
    })}
    {!all && diff.rows.length > MAX_DIFF_ROWS && shown >= MAX_DIFF_ROWS && (
      <button type="button" className="changes-diff-more" onClick={() => setAll(true)}>Show the whole diff</button>
    )}
  </div>;
}

function InstanceBody({ change }: { change: ChatChange }) {
  if (change.kind === "deleted") return <p className="changes-diff-notice">Deleted in this chat. Use Studio's undo to bring it back.</p>;
  if (change.properties.length === 0) {
    return <p className="changes-diff-notice">{change.kind === "created" ? `Created ${change.className}.` : change.kind === "moved" ? "Moved or renamed." : "No property details recorded."}</p>;
  }
  return <dl className="changes-props">
    {change.properties.map((prop) => <div key={prop.name}><dt>{prop.name}</dt><dd className="selectable">{prop.value}</dd></div>)}
  </dl>;
}

function ChangeRow({ change, threadId, open, onToggle }: { change: ChatChange; threadId: string; open: boolean; onToggle: () => void }) {
  // Two chats can change the same path; each keeps its own reverted mark.
  const activityKey = `chat-net:${threadId}:${change.path}`;
  const context = useContextMenu();
  const [menuOpen, setMenuOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const reverted = useChatUiStore((state) => state.activities[activityKey]?.reverted === true);
  const update = useChatUiStore((state) => state.updateActivity);
  const totals = useMemo(() => change.scriptCard ? buildScriptDiff(change.scriptCard).totals : undefined, [change.scriptCard]);
  const revertable = change.scriptCard ? revertChangeFor(change.scriptCard) : change.kind === "created" ? { kind: "created_instance" as const, path: change.path } : null;
  const { leaf, parent } = splitPath(change.path);
  const stat = change.scriptCard
    ? null
    : change.kind === "edited" ? `${change.propertyCount} propert${change.propertyCount === 1 ? "y" : "ies"}` : change.kind;

  return <div className={`changes-file ${open ? "is-open" : ""}`}>
    <div className="changes-file-row" role="treeitem" aria-expanded={open} aria-level={1} tabIndex={0}
      onContextMenu={context.onContextMenu}
      onClick={onToggle}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key === "Enter" || event.key === " ") { event.preventDefault(); onToggle(); }
        if (event.key === "ArrowRight" && !open) onToggle();
        if (event.key === "ArrowLeft" && open) onToggle();
      }}>
      <ChevronRight size={13} className="changes-file-chevron" aria-hidden="true" />
      <ClassIcon className={change.className} size={14} />
      <span className={`changes-file-name is-${reverted ? "reverted" : change.kind}`} onClick={(event) => event.stopPropagation()}>
        <StudioLink path={change.path} disabled={change.kind === "deleted"}>{leaf}</StudioLink>
      </span>
      <span className="changes-file-dir">{parent}</span>
      <span className="changes-file-stat">
        {reverted ? <span className="changes-file-muted">reverted</span>
          : totals ? <>{totals.add > 0 && <span className="text-pass">+{totals.add}</span>}{totals.del > 0 && <span className="text-fail">−{totals.del}</span>}{!totals.add && !totals.del && <span className="changes-file-muted">no changes</span>}</>
          : <span className="changes-file-muted">{stat}</span>}
      </span>
      <span className="changes-file-actions" onClick={(event) => event.stopPropagation()}>
        <ActionMenu context={context} label={`More actions for ${leaf}`} menuLabel="More" triggerRef={trigger} open={menuOpen} onOpenChange={setMenuOpen}
          icon={<MoreHorizontal size={14} strokeWidth={1.75} />} width={200} error={error} emphasized
          items={[
            { key: "select", label: "Select in Studio", disabled: change.kind === "deleted",
              onSelect: (close) => { close(); selectInStudio(change.path, threadId); } },
            { key: "copy", label: "Copy path", onSelect: (close) => { close(); void navigator.clipboard.writeText(change.path).catch(() => {}); } },
            { key: "separator", separator: true },
            { key: "revert", label: change.kind === "created" ? "Revert (delete it)" : "Revert to before this chat", disabled: !revertable || reverted, tone: "danger",
              onSelect: (close) => {
                if (!revertable) return;
                setError(null);
                void revertChange(revertable, threadId)
                  .then(() => { update(activityKey, { reverted: true }); close(); })
                  .catch((reason) => setError(reason instanceof Error ? reason.message : "Studio refused the revert."));
              } },
          ]} />
      </span>
    </div>
    {open && <div className="changes-file-body">
      {change.scriptCard ? <ScriptDiffBody card={change.scriptCard} /> : <InstanceBody change={change} />}
    </div>}
  </div>;
}

function UiTreeMenu({ path, leaf, threadId }: { path?: string; leaf: string; threadId: string | null }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <ActionMenu label={`More actions for ${leaf}`} menuLabel="More" triggerRef={trigger} open={open} onOpenChange={setOpen}
    icon={<MoreHorizontal size={14} strokeWidth={1.75} />} width={200} emphasized
    items={[
      { key: "select", label: "Select in Studio", disabled: !path,
        onSelect: (close) => { close(); if (path) selectInStudio(path, threadId); } },
      { key: "copy", label: "Copy path", disabled: !path,
        onSelect: (close) => { close(); if (path) void navigator.clipboard.writeText(path).catch(() => {}); } },
    ]} />;
}

function ScopeMenu({ scope, onChange }: { scope: Scope; onChange: (scope: Scope) => void }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const label = scope === "chat" ? "This chat" : "Latest turn";
  return <>
    <button ref={anchor} type="button" className={`changes-scope ${open ? "is-open" : ""}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
      <FileDiff size={13} strokeWidth={1.75} aria-hidden="true" />
      <span>{label}</span>
      <ChevronDown size={12} aria-hidden="true" />
    </button>
    <Menu open={open} onClose={() => setOpen(false)} anchor={anchor.current} label="Change scope" minWidth={156}
      items={([["chat", "This chat"], ["turn", "Latest turn"]] as const).map(([value, title]) => ({
        key: value, label: title, checked: scope === value,
        onSelect: (close) => { close(); onChange(value); },
      }))} />
  </>;
}

function PaneResizer() {
  const width = useUiStore((state) => state.changesPaneWidth);
  const setWidth = useUiStore((state) => state.setChangesPaneWidth);
  const [resizing, setResizing] = useState(false);
  const liveWidth = useRef<number | null>(null);
  // Dragging writes the pane's width directly; the store (and storage) update once on release.
  const finish = () => {
    setResizing(false);
    if (liveWidth.current !== null && liveWidth.current !== width) setWidth(liveWidth.current);
    liveWidth.current = null;
  };
  return <div role="separator" aria-label="Resize changes pane" aria-orientation="vertical" aria-valuemin={MIN_CHANGES_PANE_WIDTH} aria-valuenow={width} tabIndex={0}
    className={`changes-pane-resizer ${resizing ? "is-resizing" : ""}`}
    onPointerDown={(event) => { if (event.button !== 0) return; event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); liveWidth.current = width; setResizing(true); }}
    onPointerMove={(event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      liveWidth.current = clampChangesPaneWidth(window.innerWidth - event.clientX);
      const pane = event.currentTarget.closest<HTMLElement>(".changes-pane");
      if (pane) pane.style.width = `${liveWidth.current}px`;
    }}
    onPointerUp={(event) => { if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId); finish(); }}
    onPointerCancel={finish}
    onLostPointerCapture={finish}
    onDoubleClick={() => setWidth(DEFAULT_CHANGES_PANE_WIDTH)}
    onKeyDown={(event) => {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") { event.preventDefault(); setWidth(width + (event.key === "ArrowLeft" ? 24 : -24)); }
    }} />;
}

/** `docked` fills a workspace pane, which supplies its own size, close and maximize. */
export function ChangesPane({ threadId, docked = false }: { threadId: string | null; docked?: boolean }) {
  const turns = useThreadsStore((state) => (threadId ? state.turnsByThread[threadId] : undefined));
  const width = useUiStore((state) => state.changesPaneWidth);
  const maximized = useUiStore((state) => state.changesPaneMaximized);
  const setMaximized = useUiStore((state) => state.setChangesPaneMaximized);
  const setOpen = useUiStore((state) => state.setChangesPaneOpen);
  const [scope, setScope] = useState<Scope>("chat");
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const searchInput = useRef<HTMLInputElement>(null);

  const scoped = useMemo(() => {
    const all = turns ?? [];
    if (scope === "chat") return all;
    const last = [...all].reverse().find((turn) => Object.keys(turn.cards).length || Object.keys(turn.bulkCards).length);
    return last ? [last] : [];
  }, [turns, scope]);
  const { changes, uiTrees } = useMemo(() => collectChatChanges(scoped), [scoped]);
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? changes.filter((change) => change.path.toLowerCase().includes(needle) || change.className.toLowerCase().includes(needle)) : changes;
  }, [changes, query]);
  const totals = useMemo(() => changes.reduce((sum, change) => {
    const diff = change.scriptCard ? buildScriptDiff(change.scriptCard).totals : undefined;
    return { add: sum.add + (diff?.add ?? 0), del: sum.del + (diff?.del ?? 0) };
  }, { add: 0, del: 0 }), [changes]);

  useEffect(() => { setExpanded(new Set()); setQuery(""); }, [threadId, scope]);
  useEffect(() => { if (searching) searchInput.current?.focus(); }, [searching]);

  const allOpen = visible.length > 0 && visible.every((change) => expanded.has(change.path));
  const count = changes.length + uiTrees.length;

  return <aside className={`changes-pane ${docked ? "is-docked" : maximized ? "is-maximized" : ""}`} style={docked || maximized ? undefined : { width }} aria-label="Changes">
    {!docked && !maximized && <PaneResizer />}
    <header className="changes-pane-bar">
      <ScopeMenu scope={scope} onChange={setScope} />
      {(totals.add > 0 || totals.del > 0) && <span className="changes-pane-summary" aria-label={`${totals.add} lines added, ${totals.del} removed`}>
        {totals.add > 0 && <span className="text-pass">+{totals.add}</span>}
        {totals.del > 0 && <span className="text-fail">−{totals.del}</span>}
      </span>}
      <span className="changes-pane-tools">
        <IconButton size="sm" label="Filter changes" aria-pressed={searching}
          className={searching ? "is-active" : ""} onClick={() => { setSearching(!searching); if (searching) setQuery(""); }}>
          <Search size={14} strokeWidth={1.75} />
        </IconButton>
        <IconButton size="sm" label={allOpen ? "Collapse all" : "Expand all"} disabled={visible.length === 0}
          onClick={() => setExpanded(allOpen ? new Set() : new Set(visible.map((change) => change.path)))}>
          {allOpen ? <ChevronsDownUp size={14} strokeWidth={1.75} /> : <ChevronsUpDown size={14} strokeWidth={1.75} />}
        </IconButton>
        {!docked && <IconButton size="sm" label={maximized ? "Restore pane" : "Maximize pane"} onClick={() => setMaximized(!maximized)}>
          {maximized ? <Minimize2 size={14} strokeWidth={1.75} /> : <Maximize2 size={14} strokeWidth={1.75} />}
        </IconButton>}
        {!docked && <IconButton size="sm" label="Close changes" onClick={() => setOpen(false)}>
          <X size={15} strokeWidth={1.75} />
        </IconButton>}
      </span>
    </header>
    {searching && <div className="changes-pane-search">
      <Search size={13} strokeWidth={1.75} aria-hidden="true" />
      <input ref={searchInput} value={query} placeholder="Filter by name, path or class" aria-label="Filter changes"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { setQuery(""); setSearching(false); } }} />
      {query && <span className="changes-file-muted">{visible.length} of {changes.length}</span>}
    </div>}
    <div className="changes-pane-list" role="tree" aria-label="Changed scripts and instances">
      {visible.map((change) => <ChangeRow key={change.path} change={change} threadId={threadId ?? ""} open={expanded.has(change.path)}
        onToggle={() => setExpanded((current) => {
          const next = new Set(current);
          if (next.has(change.path)) next.delete(change.path); else next.add(change.path);
          return next;
        })} />)}
      {!query && uiTrees.map((tree) => {
        const { leaf, parent } = splitPath(tree.path ?? tree.label);
        return <div key={tree.key} className="changes-file">
          <div className="changes-file-row is-static" role="treeitem" aria-level={1} tabIndex={0}
            onKeyDown={(event) => { if (event.key === "Enter" && tree.path) selectInStudio(tree.path, threadId); }}>
            <span className="changes-file-chevron-spacer" />
            <ClassIcon className={tree.tree?.className ?? "ScreenGui"} size={14} />
            <span className="changes-file-name is-created">
              <StudioLink path={tree.path ?? tree.label} disabled={!tree.path}>{leaf}</StudioLink>
            </span>
            <span className="changes-file-dir">{parent}</span>
            <span className="changes-file-stat"><span className="changes-file-muted">{tree.instanceCount ?? 0} instances</span></span>
            <span className="changes-file-actions">
              <UiTreeMenu path={tree.path} leaf={leaf} threadId={threadId} />
            </span>
          </div>
        </div>;
      })}
      {count === 0 && <div className="changes-pane-empty">
        <FileDiff size={20} strokeWidth={1.5} aria-hidden="true" />
        <p>No changes yet</p>
      </div>}
      {count > 0 && visible.length === 0 && query && <div className="changes-pane-empty"><p>No matches</p><span>Nothing matches “{query}”.</span></div>}
    </div>
  </aside>;
}

/** Title-bar toggle, with the number of changed things in the open chat. */
export function useChatChangeCount(threadId: string | null): number {
  return useThreadsStore((state) => {
    if (!threadId) return 0;
    const paths = new Set<string>();
    for (const turn of state.turnsByThread[threadId] ?? []) {
      for (const card of Object.values(turn.cards)) if (card.status === "done" && !card.skipped) paths.add(card.path);
      for (const bulk of Object.values(turn.bulkCards)) if (bulk.tool === "create_ui_tree" && bulk.status === "done" && !bulk.rolledBack) paths.add(`ui:${bulk.key}`);
    }
    return paths.size;
  });
}
