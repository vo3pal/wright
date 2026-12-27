/**
 * Quick switcher: Ctrl/Cmd-K overlay centered in the window.
 * Recent chats, then projects as the sidebar groups them; typing searches chat
 * titles, message content across every chat, and projects. Keyboard navigable,
 * quiet footer hints.
 */
import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Archive, Folder, MessageSquare, Search, Timer, X, type LucideIcon } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { ThreadSearchMatch } from "@/protocol/messages";
import { useConnectedProjectId } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { relativeTime } from "@/lib/format";
import { SearchKeyHints, useOpenCentred } from "@/ui/searchPanel";
import {
  computeRowLayout,
  findHighlightRanges,
  mergeSearchResults,
  SEARCH_ROW_HEIGHT,
  SEARCH_SNIPPET_ROW_HEIGHT,
  visibleRowIndices,
  type RowLayout,
} from "./searchModel";
import { isScratchThread, isUntitledPlace, projectName, type SidebarGroup } from "./sidebarModel";

const CONTENT_SEARCH_MIN_CHARS = 2;
const CONTENT_SEARCH_DEBOUNCE_MS = 90;
const CONTENT_SEARCH_LIMIT = 60;
const SECTION_HEADING_ALLOWANCE = 36;
const VIEWPORT_HEIGHT_ESTIMATE = 440;

interface Row {
  key: string;
  icon: LucideIcon;
  /** Spoken name for an icon that carries meaning (temporary, archived). */
  iconLabel?: string;
  label: string;
  /** Muted text beside the label: the place a chat belongs to. */
  context?: string;
  /** Matching message excerpt inside the chat, rendered on a second line. */
  snippet?: string;
  /** Character ranges inside `snippet` to highlight. */
  snippetHighlights?: Array<[number, number]>;
  meta: string;
  open: () => void;
}

function HighlightedRanges({ text, ranges }: { text: string; ranges: readonly [number, number][] }) {
  if (ranges.length === 0) return <>{text}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < ranges.length; i += 1) {
    const [start, end] = ranges[i]!;
    if (start > cursor) parts.push(<Fragment key={`t${i}`}>{text.slice(cursor, start)}</Fragment>);
    if (end > start) parts.push(<mark key={`m${i}`} className="qs-match">{text.slice(start, end)}</mark>);
    cursor = end;
  }
  if (cursor < text.length) parts.push(<Fragment key="tail">{text.slice(cursor)}</Fragment>);
  return <>{parts}</>;
}

function HighlightedQuery({ text, query }: { text: string; query: string }) {
  const ranges = useMemo(() => findHighlightRanges(text, query), [text, query]);
  return <HighlightedRanges text={text} ranges={ranges} />;
}

export function SearchOverlay() {
  const open = useUiStore((s) => s.searchOpen);
  return open ? <SearchPanel /> : null;
}

function SearchPanel() {
  const setOpen = useUiStore((s) => s.setSearchOpen);
  const setSurface = useUiStore((s) => s.setSurface);
  const projects = useThreadsStore((s) => s.projects);
  const threads = useThreadsStore((s) => s.threads);
  const runs = useThreadsStore((s) => s.runs);
  const selectThread = useThreadsStore((s) => s.selectThread);
  const requestTurnJump = useThreadsStore((s) => s.requestTurnJump);
  const startNewChat = useThreadsStore((s) => s.startNewChat);
  const connectedProjectId = useConnectedProjectId();

  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [scrollBucket, setScrollBucket] = useState(0);
  const [contentState, setContentState] = useState<{ query: string; matches: ThreadSearchMatch[] }>({
    query: "",
    matches: [],
  });
  const [searchingContent, setSearchingContent] = useState(false);

  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const followSelection = useRef(false);
  const resultsId = useId();

  useLayoutEffect(() => {
    const activeElement = document.activeElement;
    // Strict Mode can replay this effect with focus already inside the modal.
    if (
      activeElement instanceof HTMLElement &&
      activeElement !== document.body &&
      !dialogRef.current?.contains(activeElement)
    ) {
      openerRef.current = activeElement;
    } else if (!openerRef.current || openerRef.current === document.body) {
      // WebView2 can leave focus on the body after a pointer click.
      openerRef.current = document.querySelector<HTMLElement>('button[aria-label="Search"]');
    }
    inputRef.current?.focus();

    const focusable = () =>
      Array.from(
        dialogRef.current?.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [href], select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ) ?? [],
      );
    const onDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setOpen(false);
        return;
      }
      if (event.key !== "Tab") return;

      const targets = focusable();
      if (targets.length === 0) return;
      const first = targets[0]!;
      const last = targets[targets.length - 1]!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onDocumentKeyDown, true);
    return () => {
      document.removeEventListener("keydown", onDocumentKeyDown, true);
      const opener = openerRef.current;
      // Wait for the input's native blur without stealing focus from a newly opened chat.
      window.requestAnimationFrame(() => {
        if (!dialogRef.current && document.activeElement === document.body && opener?.isConnected) opener.focus();
      });
    };
  }, [setOpen]);

  const trimmedQuery = query.trim();

  // Ask the host to search inside every chat's messages (debounced).
  useEffect(() => {
    if (trimmedQuery.length < CONTENT_SEARCH_MIN_CHARS) {
      setContentState({ query: "", matches: [] });
      setSearchingContent(false);
      return;
    }
    let live = true;
    setSearchingContent(true);
    // Keep previous matches visible only while refining the same prefix to avoid flicker.
    setContentState((prev) =>
      prev.query && trimmedQuery.toLowerCase().startsWith(prev.query.toLowerCase())
        ? prev
        : { query: "", matches: [] },
    );
    const timer = window.setTimeout(() => {
      hostClient
        .request({ type: "search_threads", query: trimmedQuery, limit: CONTENT_SEARCH_LIMIT })
        .then(
          (ack) => {
            if (!live) return;
            const matches = ack.ok && Array.isArray(ack.data) ? (ack.data as ThreadSearchMatch[]) : [];
            setContentState({ query: trimmedQuery, matches });
            setSearchingContent(false);
          },
          () => {
            if (!live) return;
            setContentState({ query: trimmedQuery, matches: [] });
            setSearchingContent(false);
          },
        );
    }, CONTENT_SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [trimmedQuery]);

  const results = useMemo(
    () => mergeSearchResults(query, projects, threads, connectedProjectId, contentState.matches),
    [query, projects, threads, connectedProjectId, contentState.matches],
  );
  const placeById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);

  const openChat = (threadId: string, runId?: string) => {
    setOpen(false);
    selectThread(threadId);
    if (runId) requestTurnJump(threadId, runId);
    setSurface({ kind: "chat" });
  };
  const openProject = (group: SidebarGroup) => {
    const newestThread = group.threads[0];
    if (newestThread) return openChat(newestThread.id);
    // A project can be visible before it has a chat. Opening it lands on the
    // empty composer for that project; the chat is stored once a prompt is
    // actually sent, so browsing never creates clutter.
    const place = group.actionProject ?? group.members[0];
    if (!place) return;
    setOpen(false);
    startNewChat(place.id, true);
    setSurface({ kind: "chat" });
  };

  const searching = trimmedQuery !== "";
  useOpenCentred(dialogRef, !searching);
  const chatCount = results.chats.length;
  const projectCount = results.projects.length;
  const count = chatCount + projectCount;
  const active = Math.min(index, count - 1);

  const chatLayout = useMemo(
    () => computeRowLayout(results.chats.map((hit) => (hit.match ? SEARCH_SNIPPET_ROW_HEIGHT : SEARCH_ROW_HEIGHT))),
    [results.chats],
  );
  const projectLayout = useMemo(
    () => computeRowLayout(results.projects.map(() => SEARCH_ROW_HEIGHT)),
    [results.projects],
  );

  const scrollTop = scrollBucket * 120;
  const visibleChats = useMemo(
    () => visibleRowIndices(chatLayout, scrollTop, VIEWPORT_HEIGHT_ESTIMATE, active < chatCount ? active : -1),
    [chatLayout, scrollTop, active, chatCount],
  );
  const projectsOffset = chatCount > 0 ? chatLayout.totalHeight + SECTION_HEADING_ALLOWANCE : 0;
  const visibleProjects = useMemo(
    () =>
      visibleRowIndices(
        projectLayout,
        Math.max(0, scrollTop - projectsOffset),
        VIEWPORT_HEIGHT_ESTIMATE,
        active >= chatCount ? active - chatCount : -1,
      ),
    [projectLayout, scrollTop, projectsOffset, active, chatCount],
  );

  const rowAt = (position: number): Row => {
    const hit = results.chats[position];
    if (hit) {
      const { thread, match } = hit;
      const place = placeById.get(thread.projectId);
      const temporary = !thread.archived && isScratchThread(thread);
      return {
        key: `chat:${thread.id}`,
        icon: thread.archived ? Archive : temporary ? Timer : MessageSquare,
        iconLabel: thread.archived ? "Archived" : temporary ? "Temporary" : undefined,
        label: thread.title || "Untitled chat",
        context: place && !isUntitledPlace(place) ? projectName(place) : undefined,
        snippet: match?.snippet,
        snippetHighlights: match?.highlights,
        meta: thread.id in runs ? "Working" : relativeTime(thread.updatedAt),
        open: () => openChat(thread.id, match?.runId),
      };
    }
    const group = results.projects[position - chatCount]!;
    return {
      key: `project:${group.key}`,
      icon: Folder,
      label: group.suffix ? `${group.name} · ${group.suffix}` : group.name,
      meta: group.live ? "Connected" : relativeTime(group.updatedAt),
      open: () => openProject(group),
    };
  };

  // Arrow keys keep the highlighted row on screen; pointing at a row never scrolls.
  useLayoutEffect(() => {
    if (!followSelection.current) return;
    followSelection.current = false;
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const changeQuery = (value: string) => {
    setQuery(value);
    setIndex(0);
    setScrollBucket(0);
    listRef.current?.scrollTo({ top: 0 });
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, Math.min(active + (e.key === "ArrowDown" ? 1 : -1), count - 1));
      followSelection.current = next !== active && count > 0;
      setIndex(next);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (active >= 0) rowAt(active).open();
    }
  };

  const optionId = (position: number) => `${resultsId}-${position}`;
  const section = (
    label: string,
    start: number,
    size: number,
    layout: RowLayout,
    visibleLocal: number[],
  ) =>
    size > 0 && (
      <div role="group" aria-label={label}>
        <div className="qs-heading" aria-hidden>{label}</div>
        <div style={{ position: "relative", height: layout.totalHeight }}>
          {visibleLocal.map((local) => {
            const position = start + local;
            const row = rowAt(position);
            const hasSnippet = Boolean(row.snippet);
            return (
              <div
                key={row.key}
                id={optionId(position)}
                role="option"
                aria-selected={position === active}
                aria-posinset={local + 1}
                aria-setsize={size}
                style={{ position: "absolute", top: layout.tops[local], height: layout.heights[local] }}
                onMouseMove={() => setIndex(position)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={row.open}
                className={hasSnippet ? "qs-row is-snippet" : "qs-row"}
              >
                <row.icon
                  size={15}
                  strokeWidth={1.75}
                  aria-label={row.iconLabel}
                  aria-hidden={row.iconLabel ? undefined : true}
                />
                {hasSnippet ? (
                  <div className="qs-row-body">
                    <div className="qs-row-head">
                      <span className="qs-row-label">
                        {searching ? <HighlightedQuery text={row.label} query={trimmedQuery} /> : row.label}
                      </span>
                      {row.context && (
                        <span className="qs-row-project">
                          <Folder size={11.5} strokeWidth={1.75} aria-hidden />
                          <span className="qs-row-project-name">
                            {searching ? <HighlightedQuery text={row.context} query={trimmedQuery} /> : row.context}
                          </span>
                        </span>
                      )}
                    </div>
                    <div className="qs-row-excerpt">
                      <HighlightedRanges text={row.snippet!} ranges={row.snippetHighlights ?? []} />
                    </div>
                  </div>
                ) : (
                  <>
                    <span className="qs-row-label">
                      {searching ? <HighlightedQuery text={row.label} query={trimmedQuery} /> : row.label}
                    </span>
                    {row.context && (
                      <span className="qs-row-project">
                        <Folder size={11.5} strokeWidth={1.75} aria-hidden />
                        <span className="qs-row-project-name">
                          {searching ? <HighlightedQuery text={row.context} query={trimmedQuery} /> : row.context}
                        </span>
                      </span>
                    )}
                  </>
                )}
                <span className="qs-row-meta">{row.meta}</span>
              </div>
            );
          })}
        </div>
      </div>
    );

  return createPortal(
    <div
      className="qs-scrim"
      onMouseDown={(e) => {
        if (e.button === 0 && e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label="Search chats, messages, and projects" className="qs">
        <div className="qs-field">
          <Search size={15} strokeWidth={1.75} aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => changeQuery(e.target.value)}
            onKeyDown={onKey}
            placeholder="Search chats, messages, and projects…"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={count > 0}
            aria-controls={resultsId}
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            aria-label="Search chats, messages, and projects"
          />
          {query && (
            <button
              type="button"
              className="qs-clear"
              aria-label="Clear search"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                changeQuery("");
                inputRef.current?.focus();
              }}
            >
              <X size={14} strokeWidth={1.75} aria-hidden />
            </button>
          )}
        </div>

        <div
          id={resultsId}
          ref={listRef}
          className="qs-results"
          role="listbox"
          onScroll={(event) => {
            const bucket = Math.floor(event.currentTarget.scrollTop / 120);
            setScrollBucket((current) => (current === bucket ? current : bucket));
          }}
        >
          {section(searching ? "Chats" : "Recent", 0, chatCount, chatLayout, visibleChats)}
          {section("Projects", chatCount, projectCount, projectLayout, visibleProjects)}
          {count === 0 && (
            <p className="qs-empty">
              {searching
                ? searchingContent
                  ? "Searching chats…"
                  : `No chats or projects match “${trimmedQuery}”.`
                : "No chats yet."}
            </p>
          )}
        </div>

        <SearchKeyHints />
      </div>
    </div>,
    document.body,
  );
}
