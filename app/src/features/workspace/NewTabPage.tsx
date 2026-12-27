/**
 * A New tab: what the tab strip's "+" (and Ctrl T) opens. A search field over
 * a short list of what a tab can show; typing also finds chats. Whatever is
 * picked takes this tab's place, and something already open is brought forward.
 */
import { useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { MessageSquare, Search, SquarePen, type LucideIcon } from "lucide-react";
import { relativeTime } from "@/lib/format";
import { useConnectedProjectId } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { PaneFocusContext } from "@/features/chat/ChatContext";
import { searchResults } from "@/features/shell/searchModel";
import { projectName } from "@/features/shell/sidebarModel";
import { SIDE_PANEL_KINDS, SIDE_PANEL_TITLES, listPanels } from "./layoutModel";
import { useLayoutStore, type NewTabChoice } from "./layoutStore";
import { SIDE_PANEL_ICONS, SIDE_PANEL_SHORTCUTS } from "./panelIcons";

/** Chats listed under the panels once something is typed. */
const CHAT_LIMIT = 8;

interface Row {
  key: string;
  icon: LucideIcon;
  label: string;
  /** Muted text beside the label: the place a chat belongs to. */
  context?: string;
  /** Already open in this window: picking it brings it forward. */
  open?: boolean;
  meta?: string;
  keys?: string[];
  choice: NewTabChoice;
}

function Keys({ keys }: { keys: string[] }) {
  return <span className="new-tab-keys" aria-hidden="true">{keys.map((key) => <kbd key={key}>{key}</kbd>)}</span>;
}

export function NewTabPage({ panelId }: { panelId: string }) {
  const focused = useContext(PaneFocusContext);
  const projects = useThreadsStore((state) => state.projects);
  const threads = useThreadsStore((state) => state.threads);
  const connectedProjectId = useConnectedProjectId();
  // A string, so the page only re-renders when what is open changes.
  const openKeys = useLayoutStore((state) => listPanels(state.layout)
    .map((panel) => (panel.kind === "chat" ? `chat:${panel.threadId}` : panel.kind)).join(" "));
  const [query, setQuery] = useState("");
  // Nothing is picked until the keyboard or the pointer picks it, so the list rests unhighlighted.
  const [index, setIndex] = useState(-1);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const needle = query.trim().toLowerCase();
  const open = useMemo(() => new Set(openKeys.split(" ")), [openKeys]);
  const panels: Row[] = [
    ...(projects.length > 0 ? [{ key: "newChat", icon: SquarePen, label: "New chat", choice: { kind: "newChat" } } satisfies Row] : []),
    ...SIDE_PANEL_KINDS.map((kind): Row => ({
      key: kind,
      icon: SIDE_PANEL_ICONS[kind],
      label: SIDE_PANEL_TITLES[kind],
      open: open.has(kind),
      keys: SIDE_PANEL_SHORTCUTS[kind]?.split(" "),
      choice: { kind },
    })),
  ].filter((row) => row.label.toLowerCase().includes(needle));
  const chats = useMemo((): Row[] => {
    if (!needle) return [];
    return searchResults(needle, projects, threads, connectedProjectId).chats.slice(0, CHAT_LIMIT).map((thread) => {
      const place = projects.find((project) => project.id === thread.projectId);
      return {
        key: `chat:${thread.id}`,
        icon: MessageSquare,
        label: thread.title.trim() || "Untitled chat",
        context: place ? projectName(place) : undefined,
        open: open.has(`chat:${thread.id}`),
        meta: relativeTime(thread.updatedAt),
        choice: { kind: "chat", threadId: thread.id },
      };
    });
  }, [needle, projects, threads, connectedProjectId, open]);
  const flat = [...panels, ...chats];
  const active = index >= 0 ? flat[index] : undefined;

  useEffect(() => {
    if (!active) return;
    listRef.current?.querySelector(`[data-row="${CSS.escape(active.key)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const choose = (row: Row) => useLayoutStore.getState().fillNewTab(panelId, row.choice);
  const move = (step: 1 | -1) => {
    if (flat.length === 0) return;
    setIndex((current) => (current < 0 ? (step > 0 ? 0 : flat.length - 1) : (current + step + flat.length) % flat.length));
  };
  const optionId = (row: Row) => `${listId}-${row.key}`;

  const list = (rows: Row[]) => rows.map((row) => (
    <div key={row.key} id={optionId(row)} data-row={row.key} role="option" aria-selected={row === active} className="new-tab-row"
      onMouseMove={() => { if (row !== active) setIndex(flat.indexOf(row)); }}
      onMouseDown={(event) => event.preventDefault()} onClick={() => choose(row)}>
      <row.icon size={14} strokeWidth={1.75} aria-hidden="true" />
      <span className="new-tab-row-label">{row.label}</span>
      {row.context && <span className="new-tab-row-context">{row.context}</span>}
      {(row.open || row.meta || row.keys) && (
        <span className="new-tab-row-end">
          {row.open && <span>Open</span>}
          {row.meta && <span>{row.meta}</span>}
          {row.keys && <Keys keys={row.keys} />}
        </span>
      )}
    </div>
  ));

  return (
    <div className="new-tab">
      <div className="new-tab-column">
        <label className="new-tab-field">
          <Search size={14} strokeWidth={1.75} aria-hidden="true" />
          <input
            autoFocus={focused}
            data-new-tab-search
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setIndex(event.target.value.trim() ? 0 : -1);
              listRef.current?.scrollTo({ top: 0 });
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                event.preventDefault();
                move(event.key === "ArrowDown" ? 1 : -1);
              } else if (event.key === "Enter" && active) {
                event.preventDefault();
                choose(active);
              } else if (event.key === "Escape" && (query || index >= 0)) {
                event.preventDefault();
                setQuery("");
                setIndex(-1);
              }
            }}
            placeholder="Search panels and chats"
            spellCheck={false}
            autoComplete="off"
            role="combobox"
            aria-label="Search panels and chats"
            aria-autocomplete="list"
            aria-expanded={flat.length > 0}
            aria-controls={listId}
            aria-activedescendant={active ? optionId(active) : undefined}
          />
          <Keys keys={["Ctrl", "T"]} />
        </label>

        <div ref={listRef} id={listId} className="new-tab-list" role="listbox" aria-label="Open in this tab">
          {panels.length > 0 && <div role="group" aria-label="Panels">{list(panels)}</div>}
          {chats.length > 0 && (
            <div role="group" aria-label="Chats">
              <div className="new-tab-heading" aria-hidden="true">Chats</div>
              {list(chats)}
            </div>
          )}
          {needle && flat.length === 0 && <p className="new-tab-empty">Nothing matches “{query.trim()}”.</p>}
        </div>
      </div>
    </div>
  );
}
