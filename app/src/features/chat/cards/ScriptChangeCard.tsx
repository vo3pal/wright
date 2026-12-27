import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, LoaderCircle, Undo2 } from "lucide-react";
import { revertChange, revertChangeFor } from "../revert";
import { useChatProjectId, useChatThreadId } from "../ChatContext";
import { hostClient } from "@/bridge/client";
import { ClassIcon } from "@/lib/classIcon";
import type { ChangeCard } from "@/state/turnReducer";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import { buildScriptDiff, diffSections, estimateScriptTokens } from "./scriptDiff";
import { DiffGap, DiffRowView, diffGutterStyle } from "./DiffLines";
import { ToolErrorNotice } from "../components/ToolErrorNotice";

const CodeRow = DiffRowView;

export function ScriptChangeCard({ card, referenceClasses }: { card: ChangeCard; referenceClasses?: ReadonlyMap<string, string> }) {
  const projectId = useChatProjectId();
  const bodyId = useId();
  const defaultView = usePreferencesStore((state) => state.changeCardDefault);
  const saved = useChatUiStore((state) => state.activities[card.activityId]);
  const update = useChatUiStore((state) => state.updateActivity);
  const open = saved?.open ?? (card.status !== "failed" && (card.status === "drafting" || defaultView !== "collapsed"));
  const expanded = saved?.expanded ?? false;
  const live = card.status === "drafting" || card.status === "active";
  const path = card.displayPath ?? card.path;
  const name = path.split(".").at(-1) ?? path;
  const canSelect = !card.deleted && (!card.isNew || card.status === "done");
  const diff = useMemo(() => buildScriptDiff(card), [card]);
  const sections = useMemo(() => diffSections(diff.rows), [diff.rows]);
  const tokens = useMemo(() => estimateScriptTokens(card), [card.draftSource, card.patches]);
  const [revealed, setRevealed] = useState<string[]>([]);
  const [actionError, setActionError] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const [reverting, setReverting] = useState(false);
  const revertable = revertChangeFor(card);
  const chatThreadId = useChatThreadId() ?? undefined;
  const reverted = saved?.reverted === true;
  const revert = async () => {
    if (!revertable || reverting) return;
    setReverting(true);
    setActionError(undefined);
    try {
      await revertChange(revertable, chatThreadId);
      update(card.activityId, { reverted: true });
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Studio refused the revert.");
    } finally {
      setReverting(false);
    }
  };
  const [overflows, setOverflows] = useState(false);
  const viewportRef = useRef<HTMLDivElement>(null);
  const codeRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const wasLiveRef = useRef(live);
  const positionRef = useRef(0);
  const anchorRef = useRef<{ key: string; offset: number } | undefined>(undefined);
  const gutterStyle = diffGutterStyle(diff.rows);

  useLayoutEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    if ((live || wasLiveRef.current) && followRef.current && !window.getSelection()?.toString()) el.scrollTop = el.scrollHeight;
    else {
      el.scrollTop = positionRef.current;
      const anchor = anchorRef.current;
      const row = anchor && Array.from(el.querySelectorAll<HTMLElement>("[data-line-key]")).find((item) => item.dataset.lineKey === anchor.key);
      if (row) el.scrollTop += row.getBoundingClientRect().top - el.getBoundingClientRect().top - anchor!.offset;
    }
    wasLiveRef.current = live;
  }, [diff, live, open, expanded]);

  useLayoutEffect(() => {
    const code = codeRef.current;
    if (!code) return;
    const viewport = viewportRef.current;
    const measure = () => setOverflows(code.offsetHeight > 193);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(code);
    if (viewport) observer.observe(viewport);
    return () => observer.disconnect();
  }, [open, diff.rows.length]);

  const select = async () => {
    if (selecting || !canSelect) return;
    setSelecting(true);
    setActionError(undefined);
    try {
      const ack = await hostClient.request({ type: "select_instance", path: card.path, ...(projectId ? { projectId } : {}) });
      if (!ack.ok) setActionError(ack.error ?? "Studio could not select this script.");
    } catch (error) { setActionError(error instanceof Error ? error.message : "Studio could not select this script."); }
    finally { setSelecting(false); }
  };
  const messages = [...new Set([...card.patchNotes, ...card.warnings])].filter((message) => message !== card.error);
  const toggle = () => {
    // Reopening always starts at the compact preview, including after a full diff.
    positionRef.current = 0;
    anchorRef.current = undefined;
    followRef.current = live;
    setRevealed([]);
    update(card.activityId, { open: !open, expanded: false });
  };

  return <section className="script-edit group" aria-label={`Script change: ${path}`} aria-busy={live}>
    <header className="script-edit-header">
      <button type="button" className="script-edit-toggle" aria-label={`${open ? "Collapse" : "Expand"} ${name}`} aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
          <span className="chat-icon-slot disclosure-icon-swap" aria-hidden="true">
            <span className="disclosure-icon-primary"><ClassIcon className={card.className && card.className !== "Instance" ? card.className : referenceClasses?.get(card.path) ?? "Script"} size={13} /></span>
            <ChevronDown size={13} className={`disclosure-icon-chevron${open ? "" : " is-closed"}`} />
          </span>
      </button>
      <span className="inline-flex script-edit-name">
        <button type="button" className="script-edit-title" aria-label={`Select ${name} in Studio`} aria-description={path} aria-busy={selecting} disabled={!canSelect || selecting} onClick={() => void select()}>
          <span>{name}</span>
        </button>
      </span>
      {live ? <span className="script-edit-totals script-edit-token-count" aria-label={`Estimated ${tokens.toLocaleString()} tokens produced`}>
          {tokens.toLocaleString()} tokens
        </span> : diff.totals && <span className="script-edit-totals" aria-label={`${diff.totals.add} lines added, ${diff.totals.del} removed`}>
          {diff.totals.add > 0 && <span className="text-pass">+{diff.totals.add}</span>}
          {diff.totals.del > 0 && <span className="text-fail">−{diff.totals.del}</span>}
        </span>}
      {reverted ? <span className="script-edit-reverted">Reverted</span> : revertable && !live && (
        <span className="inline-flex script-edit-revert-wrap">
          <button type="button" className="script-edit-revert" aria-label={`Revert ${name}`} aria-busy={reverting} disabled={reverting} onClick={() => void revert()}>
            {reverting ? <LoaderCircle size={12} className="animate-spin" /> : <Undo2 size={12} strokeWidth={1.75} />}
            <span>Revert</span>
          </button>
        </span>
      )}
    </header>
    {live && <span className="sr-only" role="status">{card.status === "active" ? "Applying edit" : "Writing code"}</span>}
    {open && <div id={bodyId}>
      {card.status === "failed" && card.error && <ToolErrorNotice error={card.error} />}
      {diff.notice && <p className="script-edit-message">{diff.notice}</p>}
      {messages.map((message) => <p key={message} className="script-edit-message text-warn">{message}</p>)}
      {diff.rows.length > 0 && <div className="script-edit-diff">
      <div ref={viewportRef} className={`script-edit-viewport${expanded ? " is-expanded" : ""}`} tabIndex={0} aria-label="Code diff"
        onWheel={(event) => { if (event.deltaY < 0) followRef.current = false; }}
        onPointerDown={() => { followRef.current = false; }}
        onTouchStart={() => { followRef.current = false; }}
        onKeyDown={(event) => { if (["ArrowUp", "PageUp", "Home"].includes(event.key)) followRef.current = false; }}
        onScroll={(event) => {
          const el = event.currentTarget;
          positionRef.current = el.scrollTop;
          followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 12;
          const bounds = el.getBoundingClientRect();
          const first = Array.from(el.querySelectorAll<HTMLElement>("[data-line-key]")).find((row) => row.getBoundingClientRect().bottom > bounds.top);
          anchorRef.current = first ? { key: first.dataset.lineKey!, offset: first.getBoundingClientRect().top - bounds.top } : undefined;
        }}>
        <div ref={codeRef} className="diff-lines script-edit-lines selectable" style={gutterStyle}>
          {sections.map((section) => <Fragment key={section.id}>
            {section.omitted > 0 && (revealed.includes(section.id)
              ? diff.rows.slice(section.start - section.omitted, section.start).map((row) => <CodeRow key={row.id} row={row} />)
              : <DiffGap count={section.omitted} onReveal={() => setRevealed((current) => [...current, section.id])} />)}
            {section.rows.map((row) => <CodeRow key={row.id} row={row} />)}
          </Fragment>)}
        </div>
      </div>
      {overflows && <div className="script-edit-reveal">
        <button type="button" className="script-edit-expand" aria-label={expanded ? "Compact view" : "Expand diff"} aria-expanded={expanded} aria-controls={bodyId} onClick={() => update(card.activityId, { expanded: !expanded })}><ChevronDown size={13} className={expanded ? "rotate-180" : ""} /></button>
      </div>}
      </div>}
      {!diff.rows.length && !diff.notice && live && <div className="script-edit-preparing" aria-hidden="true"><span /><span /><span /></div>}
    </div>}
    {actionError && <p className="script-edit-message text-fail" role="alert">{actionError}</p>}
  </section>;
}
