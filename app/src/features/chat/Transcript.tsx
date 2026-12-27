/**
 * Transcript — the scrollable chat thread: auto-follows the
 * bottom while streaming, disengages the instant the user scrolls up, and
 * offers a quiet "jump to latest" pill. Turns are spaced ~32px apart.
 */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useCommandLog, type CommandEntry } from "@/state/commandLogStore";
import { createSmoothScroller } from "@/lib/smoothScroll";
import { inspectLabel, terminalMessage, type Turn } from "@/state/turnReducer";
import { isDevForumTool } from "@/protocol/devforum";
import { updateReferenceClassSnapshot, type ReferenceClassSnapshot } from "@/lib/studioReferenceClasses";
import { VisuallyHidden } from "@/ui/VisuallyHidden";
import { CommandExchange } from "./CommandExchange";
import { PlaceNote } from "./PlaceNote";
import type { PlaceChange } from "@/protocol/messages";
import { TurnView } from "./TurnView";
import { useTranscriptMenu } from "./TranscriptMenu";
import { turnLabel } from "./turnCommand";

function compactPreview(text: string, limit: number): string {
  // A live answer can be very long. Only its beginning is needed for a
  // one-line preview; running every regex over the entire answer per token
  // made the minimap increasingly expensive as a response grew.
  const sample = text.slice(0, Math.max(512, limit * 8));
  const plain = sample
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s*/gm, "")
    .replace(/^\s{0,3}[-*+]\s+/gm, "• ")
    .replace(/^\s{0,3}\d+[.)]\s+/gm, "")
    .replace(/[*_~`>|]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return "";
  return plain.length > limit || sample.length < text.length
    ? `${plain.slice(0, limit - 1).trimEnd()}…`
    : plain;
}

function responsePreview(turn: Turn): string {
  const prose = [...turn.items]
    .reverse()
    .find((item) => item.kind === "prose" && item.text.trim());
  if (prose?.kind === "prose") return compactPreview(prose.text, 156);

  const terminal = terminalMessage(turn);
  if (terminal) return compactPreview(terminal, 156);
  if (turn.status === "running") return "Working…";

  const toolCount = Object.keys(turn.toolCalls).length;
  return toolCount > 0
    ? `${toolCount} ${toolCount === 1 ? "action" : "actions"} in this turn.`
    : "No response preview available.";
}

const MinimapMarker = memo(function MinimapMarker({
  turn,
  index,
  lastIndex,
  active,
  reactionClass,
  onJump,
  onHover,
}: {
  turn: Turn;
  index: number;
  lastIndex: number;
  active: boolean;
  reactionClass: string;
  onJump: (runId: string) => void;
  onHover: (runId: string | null) => void;
}) {
  const title = compactPreview(turnLabel(turn), 76) || `Message ${index + 1}`;
  const edge = index === 0 ? "start" : index === lastIndex ? "end" : "middle";
  return (
    <button
      type="button"
      className={`conversation-minimap-marker is-${edge}${reactionClass ? ` ${reactionClass}` : ""}${active ? " is-active" : ""}`}
      onClick={() => onJump(turn.runId)}
      onMouseEnter={() => onHover(turn.runId)}
      onMouseLeave={() => onHover(null)}
      onFocus={() => onHover(turn.runId)}
      onBlur={() => onHover(null)}
      aria-label={`Jump to message ${index + 1}: ${title}`}
      aria-current={active ? "location" : undefined}
    >
      <span className="conversation-minimap-tick" aria-hidden="true" />
      <span className="conversation-minimap-preview" aria-hidden="true">
        <strong>{title}</strong>
        <span>{responsePreview(turn)}</span>
      </span>
    </button>
  );
});

function ConversationMinimap({
  turns,
  activeRunId,
  onJump,
}: {
  turns: Turn[];
  activeRunId: string | null;
  onJump: (runId: string) => void;
}) {
  const [hoveredRunId, setHoveredRunId] = useState<string | null>(null);
  const onJumpRef = useRef(onJump);
  onJumpRef.current = onJump;
  const jump = useCallback((runId: string) => onJumpRef.current(runId), []);
  const hover = useCallback((runId: string | null) => setHoveredRunId(runId), []);
  if (turns.length < 2) return null;

  const reactionIndex = hoveredRunId
    ? turns.findIndex((turn) => turn.runId === hoveredRunId)
    : -1;

  return (
    <nav className="conversation-minimap" aria-label="Conversation messages">
      <div
        className="conversation-minimap-track"
        style={{
          height: `${Math.min(turns.length * 12, 260)}px`,
          gridTemplateRows: `repeat(${turns.length}, minmax(0, 1fr))`,
        }}
      >
        {turns.map((turn, index) => {
          const active = turn.runId === activeRunId;
          const distance = Math.abs(index - reactionIndex);
          const reactionClass = reactionIndex < 0
            ? ""
            : distance === 0
              ? "is-reaction-center"
              : distance === 1
                ? "is-reaction-neighbor"
                : distance === 2
                  ? "is-reaction-nearby"
                  : "is-reaction-away";

          return <MinimapMarker
            key={turn.runId}
            turn={turn}
            index={index}
            lastIndex={turns.length - 1}
            active={active}
            reactionClass={reactionClass}
            onJump={jump}
            onHover={hover}
          />;
        })}
      </div>
    </nav>
  );
}

const NO_COMMANDS: CommandEntry[] = [];
const NO_PLACES: PlaceChange[] = [];

/**
 * Command answers and place notes by the turn they follow. One whose turn is gone (a chat compacted since) goes
 * after the newest.
 */
function commandsByTurn<T extends { afterRunId: string | null }>(turns: Turn[], entries: readonly T[]): Map<string | null, T[]> {
  const known = new Set(turns.map((turn) => turn.runId));
  const last = turns.at(-1)?.runId ?? null;
  const placed = new Map<string | null, T[]>();
  for (const entry of entries) {
    const after = entry.afterRunId && known.has(entry.afterRunId) ? entry.afterRunId : last;
    placed.set(after, [...(placed.get(after) ?? []), entry]);
  }
  return placed;
}

function lastCompletedSentence(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const sentences = trimmed.match(/[^.!?]+[.!?]+(?=\s|$)|[^.!?]+$/g);
  const last = sentences?.at(-1)?.trim() ?? trimmed;
  return last.length > 240 ? `${last.slice(0, 237)}…` : last;
}

/**
 * Announce only settled prose and state changes. The visual transcript must
 * never be one giant live region because token-by-token updates overwhelm
 * screen readers.
 */
function liveAnnouncement(turns: Turn[]): string {
  const turn = turns.at(-1);
  if (!turn) return "";
  if (turn.status === "completed") return "Task completed.";
  const terminal = terminalMessage(turn);
  if (terminal) return terminal;

  const latestItem = [...turn.items].reverse().find((item) => item.kind === "tool");
  if (latestItem?.kind === "tool") {
    const call = turn.toolCalls[latestItem.toolCallId];
    if (call) {
      // A question is read out as asked; its options are in the group above the message box.
      if (call.name === "ask_user") {
        const asked = turn.questions?.[call.toolCallId];
        return asked?.status === "waiting" ? `Wright asks: ${asked.questions.map((entry) => entry.question).join(" ")}` : `${inspectLabel(call.name, call.params, call.status)}.`;
      }
      if (isDevForumTool(call.name)) return `${inspectLabel(call.name, call.params, call.status)}${call.status === "failed" ? " failed" : ""}.`;
      const name = call.name || "action";
      if (call.status === "running") return `Running ${name}.`;
      if (call.status === "done") return `${name} completed.`;
      if (call.status === "failed") return `${name} failed.`;
    }
  }

  const prose = [...turn.items]
    .reverse()
    .find((item) => item.kind === "prose" && !item.streaming);
  return prose?.kind === "prose" ? lastCompletedSentence(prose.text) ?? "" : "";
}

export function Transcript({
  threadId,
  turns,
  registerTodoCard,
}: {
  /** The owning thread is required for an inline failed-turn retry. */
  threadId: string;
  turns: Turn[];
  /** Registers the live todo card position for tracker click-to-scroll. */
  registerTodoCard?: (el: HTMLElement | null) => void;
}) {
  const autoFollow = usePreferencesStore((state) => state.autoFollow);
  const density = usePreferencesStore((state) => state.density);
  const scrollRef = useRef<HTMLDivElement>(null);
  const workspaceRef = useRef<HTMLElement | null>(null);
  const scrollSyncFrameRef = useRef<number | null>(null);
  const followScroller = useRef(createSmoothScroller());
  const contentRef = useRef<HTMLDivElement>(null);
  const spacerRef = useRef<HTMLDivElement>(null);
  const anchoredRunIdRef = useRef<string | null>(null);
  const anchorPositionedRef = useRef(false);
  // While the scroll to a just-sent prompt is in flight, content above it can
  // still move (the previous turn's footer appears, groups collapse). Until
  // this time the target is re-measured on every resize so the prompt lands
  // at the top instead of wherever it was when the scroll started.
  const anchorSettleUntilRef = useRef(0);
  const anchorAckTimerRef = useRef<number | null>(null);
  const releasingSpacerRef = useRef(false);
  const userScrollIntentRef = useRef(false);
  const userScrollTimerRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const lastMeasuredHeightRef = useRef(0);
  const measuredThreadRef = useRef(threadId);
  const followRef = useRef(autoFollow);
  const autoFollowRef = useRef(autoFollow);
  const followTimerRef = useRef<number | null>(null);
  const disclosurePauseUntilRef = useRef(0);
  const disclosureTimerRef = useRef<number | null>(null);
  const jumpTimerRef = useRef<number | null>(null);
  const lastFollowRef = useRef(0);
  const turnNodesRef = useRef(new Map<string, HTMLDivElement>());
  const turnsRef = useRef(turns);
  const initialTextItemsRef = useRef<{ threadId: string; ids: ReadonlySet<string> } | null>(null);
  if (initialTextItemsRef.current?.threadId !== threadId) {
    initialTextItemsRef.current = {
      threadId,
      ids: new Set(turns.flatMap((turn) => turn.items
        .filter((item) => item.kind === "prose" || item.kind === "reasoning")
        .map((item) => `${turn.runId}:${item.id}`))),
    };
  }
  const initialTextItems = initialTextItemsRef.current.ids;
  autoFollowRef.current = autoFollow;
  turnsRef.current = turns;
  // True while an explicit jump is being applied. It prevents the resulting
  // scroll event from disengaging follow in the same frame.
  const jumpingRef = useRef(false);
  const [showJump, setShowJump] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(
    turns.at(-1)?.runId ?? null,
  );
  const announcement = useMemo(() => liveAnnouncement(turns), [turns]);
  const commandEntries = useCommandLog((state) => state.byThread[threadId] ?? NO_COMMANDS);
  const commandsAfter = useMemo(() => commandsByTurn(turns, commandEntries), [turns, commandEntries]);
  const placeEntries = useThreadsStore((state) => state.placeNotes[threadId] ?? NO_PLACES);
  const placesAfter = useMemo(() => commandsByTurn(turns, placeEntries), [turns, placeEntries]);
  const referenceClassSnapshot = useRef<ReferenceClassSnapshot | undefined>(undefined);
  referenceClassSnapshot.current = updateReferenceClassSnapshot(turns, referenceClassSnapshot.current);
  const referenceClasses = referenceClassSnapshot.current.classes;

  const endDisclosurePause = () => {
    if (disclosureTimerRef.current !== null) window.clearTimeout(disclosureTimerRef.current);
    disclosureTimerRef.current = null;
    scrollRef.current?.classList.remove("is-disclosing");
  };

  const setFollowing = (following: boolean) => {
    followRef.current = following;
    // Native scroll anchoring and our bottom-following fight when a panel
    // above the viewport shrinks. Keep anchoring for a person reading history.
    scrollRef.current?.classList.toggle("is-following", following);
  };

  const spacerHeight = () => spacerRef.current?.getBoundingClientRect().height ?? 0;

  const clearTurnSpacer = () => {
    anchoredRunIdRef.current = null;
    anchorPositionedRef.current = false;
    anchorSettleUntilRef.current = 0;
    releasingSpacerRef.current = false;
    if (spacerRef.current) spacerRef.current.style.height = "0px";
  };

  const acknowledgeCurrentAnchor = () => {
    const runId = anchoredRunIdRef.current;
    if (runId) useThreadsStore.getState().acknowledgeTurnAnchor(threadId, runId);
  };

  const updateTurnSpacer = (el: HTMLDivElement) => {
    const runId = anchoredRunIdRef.current;
    const node = runId ? turnNodesRef.current.get(runId) : null;
    const content = contentRef.current;
    const spacer = spacerRef.current;
    if (!node || !content || !spacer) return;
    const styles = window.getComputedStyle(content);
    const topInset = Number.parseFloat(styles.paddingTop) || 0;
    const bottomInset = Number.parseFloat(styles.paddingBottom) || 0;
    if (el.clientHeight <= 0) return;
    const needed = Math.max(0, Math.ceil(el.clientHeight - topInset - node.getBoundingClientRect().height - bottomInset));
    const current = spacerHeight();
    const next = releasingSpacerRef.current ? Math.min(current, needed) : needed;
    if (Math.abs(current - next) > 0.5) spacer.style.height = `${next}px`;
    const settling = anchorPositionedRef.current && performance.now() < anchorSettleUntilRef.current;
    if (!anchorPositionedRef.current || settling) {
      const nodeTop = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      jumpingRef.current = true;
      followScroller.current.scrollTo(el, Math.max(0, nodeTop - topInset));
      lastScrollTopRef.current = el.scrollTop;
      if (!anchorPositionedRef.current) {
        anchorPositionedRef.current = true;
        anchorSettleUntilRef.current = performance.now() + 600;
        // When the prompt alone fills the viewport, let the person read from
        // its start instead of following the reply below it immediately.
        if (needed === 0) setFollowing(false);
      }
      if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
      jumpTimerRef.current = window.setTimeout(() => {
        jumpingRef.current = false;
        jumpTimerRef.current = null;
      }, 420);
    }
    if (releasingSpacerRef.current && next === 0) {
      acknowledgeCurrentAnchor();
      clearTurnSpacer();
    }
  };

  const hasUnseenContent = (el: HTMLDivElement) =>
    el.scrollHeight - spacerHeight() - el.scrollTop - el.clientHeight >= 48;

  const markUserScrollIntent = () => {
    // A real scroll gesture wins over re-aiming at the sent prompt.
    anchorSettleUntilRef.current = 0;
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = null;
    jumpingRef.current = false;
    userScrollIntentRef.current = true;
    if (userScrollTimerRef.current !== null) window.clearTimeout(userScrollTimerRef.current);
    userScrollTimerRef.current = window.setTimeout(() => {
      userScrollIntentRef.current = false;
      userScrollTimerRef.current = null;
    }, 300);
  };

  const releaseTurnSpacer = (el: HTMLDivElement) => {
    if (!anchoredRunIdRef.current) return;
    releasingSpacerRef.current = true;
    // Remove only the part that has left the viewport, so the visible
    // conversation never jumps when the blank area disappears.
    const current = spacerHeight();
    const naturalMax = el.scrollHeight - current - el.clientHeight;
    const next = Math.max(0, Math.min(current, el.scrollTop - naturalMax));
    if (spacerRef.current) spacerRef.current.style.height = `${next}px`;
    if (next === 0) {
      acknowledgeCurrentAnchor();
      clearTurnSpacer();
    }
  };

  const followContentSize = (el: HTMLDivElement) => {
    updateTurnSpacer(el);
    // The content's own height, not the scroller's: the blank space under a sent prompt shrinking is not new content.
    const height = contentRef.current?.offsetHeight ?? el.scrollHeight;
    const grew = height > lastMeasuredHeightRef.current + 1;
    lastMeasuredHeightRef.current = height;
    if (!followRef.current || jumpingRef.current) return;
    // While the blank space under a just-sent prompt is showing, the prompt
    // stays pinned to the top. Content above it can grow or shrink (footers
    // appear, groups collapse); bottom-following alone ignored shrinking and
    // left the prompt half off screen.
    const anchorNode = anchoredRunIdRef.current ? turnNodesRef.current.get(anchoredRunIdRef.current) : null;
    if (anchorNode && !releasingSpacerRef.current && spacerHeight() > 0.5 && contentRef.current) {
      const topInset = Number.parseFloat(window.getComputedStyle(contentRef.current).paddingTop) || 0;
      const nodeTop = anchorNode.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
      const target = Math.max(0, nodeTop - topInset);
      if (Math.abs(el.scrollTop - target) > 1) followScroller.current.scrollTo(el, target);
      return;
    }
    // A collapse clamps scrollTop by itself. Forcing another bottom scroll on
    // shrink made automatic disclosures and grouped reads visibly jump.
    if (!grew) return;
    // Keep a moving bottom target on the animation frame loop. Jumping by a
    // whole line every Markdown commit made streaming look like dropped frames.
    followScroller.current.scrollTo(el, Number.POSITIVE_INFINITY);
  };

  const syncHeaderEdge = () => {
    const el = scrollRef.current;
    const workspace = workspaceRef.current;
    if (!el || !workspace) return;
    // A positive scroll position already implies overflow. Only change the
    // shell attribute at the edge; avoid layout reads and descendant :has()
    // invalidation on every token or scroll event.
    const scrolled = el.scrollTop > 1;
    if (workspace.hasAttribute("data-chat-scrolled") !== scrolled) {
      workspace.toggleAttribute("data-chat-scrolled", scrolled);
    }
  };

  const syncActiveMarker = () => {
    const el = scrollRef.current;
    const currentTurns = turnsRef.current;
    if (!el || currentTurns.length === 0) return;

    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (atBottom) {
      const newestRunId = currentTurns.at(-1)!.runId;
      setActiveRunId((current) => current === newestRunId ? current : newestRunId);
      syncHeaderEdge();
      return;
    }

    // A point near the top of the viewport reads naturally as the turn the
    // person is currently viewing, including when a single turn is very tall.
    const viewportAnchor = el.scrollTop + Math.min(160, Math.max(56, el.clientHeight * 0.24));
    let nextRunId = currentTurns[0].runId;
    for (const turn of currentTurns) {
      const node = turnNodesRef.current.get(turn.runId);
      if (!node || node.offsetTop > viewportAnchor) break;
      nextRunId = turn.runId;
    }
    setActiveRunId((current) => current === nextRunId ? current : nextRunId);
    syncHeaderEdge();
  };

  const scheduleScrollSync = () => {
    if (scrollSyncFrameRef.current !== null) return;
    scrollSyncFrameRef.current = window.requestAnimationFrame(() => {
      scrollSyncFrameRef.current = null;
      syncActiveMarker();
    });
  };

  useLayoutEffect(() => {
    const workspace = scrollRef.current?.closest<HTMLElement>("[data-pane], .workspace-canvas") ?? null;
    workspaceRef.current = workspace;
    return () => {
      workspace?.removeAttribute("data-chat-scrolled");
      workspaceRef.current = null;
      if (scrollSyncFrameRef.current !== null) window.cancelAnimationFrame(scrollSyncFrameRef.current);
      scrollSyncFrameRef.current = null;
    };
  }, [threadId]);

  // Markdown commits on its own cadence after the store event has rendered.
  // Follow actual content growth too, or the newest text can end up below
  // the viewport even though following is still enabled.
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      const el = scrollRef.current;
      if (!el) return;
      followContentSize(el);
      if (!followRef.current) setShowJump(hasUnseenContent(el));
      scheduleScrollSync();
    });
    // The border box: the bottom padding follows the composer's height, and a taller composer must keep the newest line in view.
    observer.observe(content, { box: "border-box" });
    if (scrollRef.current) observer.observe(scrollRef.current);
    return () => observer.disconnect();
  }, [threadId]);

  // Reading scrollHeight forces layout. Provider deltas can arrive much
  // faster than a human can perceive, so coalesce follow work to a bounded
  // cadence while retaining a layout effect for flicker-free positioning.
  useLayoutEffect(() => {
    const sync = () => {
      followTimerRef.current = null;
      lastFollowRef.current = performance.now();
      if (jumpingRef.current) return;
      const el = scrollRef.current;
      if (!el) return;
      if (!autoFollowRef.current && !followRef.current) {
        const shouldShow = hasUnseenContent(el);
        setShowJump((current) => current === shouldShow ? current : shouldShow);
        return;
      }
      followContentSize(el);
    };

    const remaining = 72 - (performance.now() - lastFollowRef.current);
    if (remaining <= 0) {
      sync();
    } else if (followTimerRef.current === null) {
      followTimerRef.current = window.setTimeout(sync, remaining);
    }
  });

  useEffect(() => () => {
    followScroller.current.cancel();
    endDisclosurePause();
    if (followTimerRef.current !== null) window.clearTimeout(followTimerRef.current);
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    if (anchorAckTimerRef.current !== null) window.clearTimeout(anchorAckTimerRef.current);
    if (userScrollTimerRef.current !== null) window.clearTimeout(userScrollTimerRef.current);
  }, []);

  // Only a live user_message gets the top-aligned reading space. Replayed
  // conversations still open at their natural bottom with no blank padding,
  // unless a search hit asked to land on a specific turn.
  const pendingTurnJump = useThreadsStore((s) =>
    s.pendingTurnJump?.threadId === threadId ? s.pendingTurnJump : null,
  );
  const lastRunId = turns.at(-1)?.runId;
  useLayoutEffect(() => {
    followScroller.current.cancel();
    endDisclosurePause();
    clearTurnSpacer();
    setFollowing(autoFollow);
    disclosurePauseUntilRef.current = 0;
    jumpingRef.current = false;
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    if (anchorAckTimerRef.current !== null) window.clearTimeout(anchorAckTimerRef.current);
    const el = scrollRef.current;
    if (measuredThreadRef.current !== threadId) {
      measuredThreadRef.current = threadId;
      lastMeasuredHeightRef.current = contentRef.current?.offsetHeight ?? 0;
    }
    const jump = useThreadsStore.getState().pendingTurnJump;
    const jumpNode = jump?.threadId === threadId ? turnNodesRef.current.get(jump.runId) : undefined;
    const shouldAnchor = !jumpNode && !!lastRunId && useThreadsStore.getState().pendingTurnAnchors[threadId] === lastRunId;
    if (el && jump && jumpNode) {
      const targetTop = Math.max(0, jumpNode.offsetTop - 18);
      setFollowing(false);
      el.scrollTop = targetTop;
      setActiveRunId(jump.runId);
      setShowJump(el.scrollHeight - targetTop - el.clientHeight >= 48);
      useThreadsStore.getState().clearTurnJump(jump.nonce);
    } else if (el && shouldAnchor) {
      anchoredRunIdRef.current = lastRunId;
      updateTurnSpacer(el);
      setShowJump(false);
      // A new chat may remount its transcript as the centered composer docks.
      // Acknowledge only after that transition, so the final mount can anchor.
      anchorAckTimerRef.current = window.setTimeout(() => {
        anchorAckTimerRef.current = null;
        if (anchoredRunIdRef.current === lastRunId) {
          useThreadsStore.getState().acknowledgeTurnAnchor(threadId, lastRunId);
        }
      }, 200);
    } else if (el && autoFollow) {
      if (turns.length > 1 && turns.slice(0, -1).some((turn) => turn.status === "running")) {
        followScroller.current.scrollTo(el, Number.POSITIVE_INFINITY);
      } else {
        el.scrollTop = el.scrollHeight;
      }
    }
    lastScrollTopRef.current = el?.scrollTop ?? 0;
    syncHeaderEdge();
    if (!jumpNode) setActiveRunId(lastRunId ?? null);
    const frame = window.requestAnimationFrame(syncActiveMarker);
    return () => {
      window.cancelAnimationFrame(frame);
      if (anchorAckTimerRef.current !== null) window.clearTimeout(anchorAckTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoFollow, lastRunId, threadId]);

  // Opening a search hit inside the already-visible chat smoothly scrolls to that turn.
  useLayoutEffect(() => {
    if (!pendingTurnJump || pendingTurnJump.threadId !== threadId) return;
    if (useThreadsStore.getState().pendingTurnJump?.nonce !== pendingTurnJump.nonce) return;
    if (!turnNodesRef.current.has(pendingTurnJump.runId)) return;
    jumpToTurn(pendingTurnJump.runId);
    useThreadsStore.getState().clearTurnJump(pendingTurnJump.nonce);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingTurnJump, threadId, turns.length]);

  // A command just answered is brought into view, even under a prompt that is
  // being held at the top: the person asked for it. One taller than the view
  // shows from its start.
  const newestCommand = commandEntries.at(-1);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !newestCommand || Date.now() - newestCommand.at > 2_000) return;
    const node = contentRef.current?.querySelector<HTMLElement>(`[data-command-entry="${newestCommand.id}"]`);
    if (!node) return;
    endDisclosurePause();
    acknowledgeCurrentAnchor();
    clearTurnSpacer();
    const topInset = contentRef.current ? Number.parseFloat(window.getComputedStyle(contentRef.current).paddingTop) || 0 : 0;
    const top = node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - topInset;
    const fits = el.scrollHeight - el.clientHeight <= top;
    setFollowing(fits);
    setShowJump(!fits);
    jumpingRef.current = true;
    followScroller.current.scrollTo(el, fits ? Number.POSITIVE_INFINITY : top);
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = window.setTimeout(() => {
      jumpingRef.current = false;
      jumpTimerRef.current = null;
    }, 420);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [newestCommand?.id]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const movedUp = el.scrollTop < lastScrollTopRef.current - 0.5;
    lastScrollTopRef.current = el.scrollTop;
    scheduleScrollSync();
    // Ignore scroll events generated by the smooth jump animation so they
    // don't disengage follow mid-flight.
    if (jumpingRef.current || followScroller.current.running) return;
    if (userScrollIntentRef.current && movedUp && anchoredRunIdRef.current) {
      setFollowing(false);
      followScroller.current.cancel();
      releaseTurnSpacer(el);
      setShowJump(hasUnseenContent(el));
      return;
    }
    if (releasingSpacerRef.current) {
      setFollowing(false);
      setShowJump(hasUnseenContent(el));
      return;
    }
    if (performance.now() < disclosurePauseUntilRef.current) {
      setFollowing(false);
      return;
    }
    // ResizeObserver, CSS disclosure transitions, and browser scroll clamping
    // also fire scroll events. Only an actual input gesture may change whether
    // we follow; otherwise an auto-collapse can mistakenly disengage follow.
    if (!userScrollIntentRef.current) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    setFollowing(atBottom);
    const shouldShow = hasUnseenContent(el);
    setShowJump((current) => current === shouldShow ? current : shouldShow);
  };

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    endDisclosurePause();
    acknowledgeCurrentAnchor();
    clearTurnSpacer();
    setFollowing(true);
    setShowJump(false);
    jumpingRef.current = true;
    followScroller.current.scrollTo(el, el.scrollHeight);
    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    jumpTimerRef.current = window.setTimeout(() => {
      jumpingRef.current = false;
      jumpTimerRef.current = null;
    }, 420);
  };

  const jumpToTurn = (runId: string) => {
    followScroller.current.cancel();
    endDisclosurePause();
    const el = scrollRef.current;
    const node = turnNodesRef.current.get(runId);
    if (!el || !node) return;
    acknowledgeCurrentAnchor();
    clearTurnSpacer();

    if (jumpTimerRef.current !== null) window.clearTimeout(jumpTimerRef.current);
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const targetTop = Math.max(0, node.offsetTop - 18);
    setFollowing(false);
    jumpingRef.current = true;
    setActiveRunId(runId);
    setShowJump(el.scrollHeight - targetTop - el.clientHeight >= 48);
    el.scrollTo({ top: targetTop, behavior: reduceMotion ? "auto" : "smooth" });

    jumpTimerRef.current = window.setTimeout(() => {
      jumpingRef.current = false;
      jumpTimerRef.current = null;
      syncActiveMarker();
    }, reduceMotion ? 0 : 420);
  };

  const disengageFollow = () => {
    setFollowing(false);
    followScroller.current.cancel();
  };

  const pauseForDisclosure = () => {
    endDisclosurePause();
    scrollRef.current?.classList.add("is-disclosing");
    disclosureTimerRef.current = window.setTimeout(endDisclosurePause, 400);
  };

  const menu = useTranscriptMenu(threadId, turns, jumpToTurn, jumpToLatest);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <VisuallyHidden>
        <span role="status" aria-live="polite" aria-atomic="true">
          {announcement}
        </span>
      </VisuallyHidden>
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onContextMenu={menu.onContextMenu}
        onClickCapture={(event) => {
          // Preserve a manually chosen reading position during disclosure, but
          // keep following if the reader was already at the latest content.
          if (event.target instanceof Element && event.target.closest(".transcript-items button[aria-expanded]")) {
            if (!followRef.current) {
              pauseForDisclosure();
              disclosurePauseUntilRef.current = performance.now() + 400;
            }
          }
        }}
        onWheel={(event) => {
          endDisclosurePause();
          markUserScrollIntent();
          followScroller.current.cancel();
          if (event.deltaY < 0) disengageFollow();
        }}
        onTouchMove={() => { endDisclosurePause(); markUserScrollIntent(); disengageFollow(); }}
        onKeyDown={(event) => {
          if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) {
            endDisclosurePause();
            markUserScrollIntent();
            disengageFollow();
          }
        }}
        onPointerDown={(event) => {
          endDisclosurePause();
          if (event.target === scrollRef.current) markUserScrollIntent();
          if (!window.getSelection()?.isCollapsed) disengageFollow();
        }}
        tabIndex={0}
        className="chat-transcript min-h-0 flex-1 overflow-y-auto"
        aria-label="Chat transcript"
      >
        <div
          ref={contentRef}
          className={
            "chat-transcript-content mx-auto max-w-[var(--chat-content-width)] px-6 " +
            (density === "compact"
              ? "space-y-5 pt-4"
              : density === "comfortable"
                ? "space-y-10 pt-8"
                : "space-y-8 pt-6")
          }
          // The composer floats over the bottom of the transcript: end the content above it.
          style={{ paddingBottom: `calc(var(--pane-dock-height, 0px) + ${density === "compact" ? 24 : density === "comfortable" ? 40 : 32}px)` }}
        >
          {(() => {
            let sawRunning = false;
            return turns.map((turn, i) => {
              const waitingForPrevious = sawRunning && turn.status === "running" && turn.items.length === 0 && Object.keys(turn.toolCalls).length === 0;
              if (turn.status === "running") sawRunning = true;
              return [
                <div
                  key={turn.runId}
                  data-run-id={turn.runId}
                  className={i === turns.length - 1 || turn.status === "running" ? "transcript-turn" : "transcript-turn is-settled"}
                  ref={(node) => {
                    if (node) turnNodesRef.current.set(turn.runId, node);
                    else turnNodesRef.current.delete(turn.runId);
                  }}
                >
                  <TurnView
                    turn={turn}
                    threadId={threadId}
                    isLatest={i === turns.length - 1}
                    waitingForPrevious={waitingForPrevious}
                    repeatedRateLimit={i > 0 && turns[i - 1]!.errorCode === "rate_limit"}
                    referenceClasses={referenceClasses}
                    initialTextItems={initialTextItems}
                    todoCardRef={
                      registerTodoCard && i === turns.length - 1
                        ? registerTodoCard
                        : undefined
                    }
                  />
                </div>,
                ...(placesAfter.get(turn.runId) ?? []).map((change) => <PlaceNote key={`place:${change.timestamp}:${change.to}`} change={change} />),
                ...(commandsAfter.get(turn.runId) ?? []).map((entry) => <CommandExchange key={entry.id} entry={entry} />),
              ];
            });
          })()}
        </div>
        <div ref={spacerRef} className="chat-turn-bottom-spacer" aria-hidden="true" />
      </div>

      {menu.panel}
      <ConversationMinimap
        turns={turns}
        activeRunId={activeRunId}
        onJump={jumpToTurn}
      />

      {showJump && (
        <div className="transcript-jump">
          <button
            type="button"
            onClick={jumpToLatest}
            aria-label="Jump to latest"
            className="transcript-jump-button"
          >
            <ArrowDown size={16} strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}
