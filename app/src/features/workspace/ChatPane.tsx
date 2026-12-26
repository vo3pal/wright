/**
 * One chat in a pane: the transcript with its docked composer, or the centered
 * composer for a chat that has not started. Every pane loads and
 * follows its own chat, so several can be on screen and running at once.
 */
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import type { Turn } from "@/state/turnReducer";
import { Transcript } from "@/features/chat/Transcript";
import { Composer } from "@/features/composer/Composer";
import { RunChangesPill } from "@/features/composer/RunChangesPill";
import { EmptyState } from "@/features/onboarding/EmptyState";
import { scratchDaysLeft } from "@/features/shell/sidebarModel";
import { AsciiField } from "./AsciiField";
import {
  fieldSignal, isFieldVariant, pickNextVariant, rememberThreadVariant, resolveThreadVariant,
  type FieldVariant,
} from "./asciiFieldModel";
import { playChatIn } from "./homeMorph";
import type { Panel } from "./layoutModel";

// Zustand selectors must return the same reference when a thread has no turns.
const EMPTY_TURNS: Turn[] = [];

function forcedFieldVariant(): FieldVariant | null {
  if (typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("field");
  return isFieldVariant(value) ? value : null;
}

function ArchivedThreadNotice({ threadId }: { threadId: string }) {
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const restore = () => {
    if (restoring) return;
    setRestoring(true);
    setError(null);
    void hostClient
      .request({ type: "archive_thread", threadId, archived: false })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not restore this chat.");
      })
      .catch((reason) => {
        setError(reason instanceof Error ? reason.message : "Wright could not restore this chat.");
      })
      .finally(() => setRestoring(false));
  };

  return (
    <div className="mx-auto w-full max-w-[var(--chat-content-width)] shrink-0 px-6 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-surface-hover/60 bg-sidebar px-3.5 py-3">
        <div>
          <p className="text-[13px] text-secondary">This chat is archived.</p>
          <p className="pt-0.5 text-[12px] text-muted">Restore it to continue working here.</p>
        </div>
        <button
          type="button"
          disabled={restoring}
          onClick={restore}
          className="h-10 rounded-lg border border-surface-hover px-3 text-sm text-secondary transition-colors hover:bg-surface hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
        >
          {restoring ? "Restoring…" : "Restore chat"}
        </button>
      </div>
      {error && <p role="alert" className="pt-2 text-center text-[12px] text-fail">{error}</p>}
    </div>
  );
}

/** Scratch chats near their deadline get a visible warning and a one-click keep. */
function TemporaryThreadNotice({ threadId, daysLeft }: { threadId: string; daysLeft: number }) {
  const [keeping, setKeeping] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const keep = () => {
    if (keeping) return;
    setKeeping(true);
    setError(null);
    void hostClient
      .request({ type: "keep_thread", threadId })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not keep this chat.");
      })
      .catch((reason) => {
        setError(reason instanceof Error ? reason.message : "Wright could not keep this chat.");
      })
      .finally(() => setKeeping(false));
  };

  return (
    <div className="mx-auto w-full max-w-[var(--chat-content-width)] shrink-0 px-6 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-surface-hover/60 bg-sidebar px-3.5 py-3">
        <div>
          <p className="text-[13px] text-secondary">This is a temporary chat.</p>
          <p className="pt-0.5 text-[12px] text-muted">It’s deleted {daysLeft === 0 ? "today" : `in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`} unless you keep it or its project.</p>
        </div>
        <button
          type="button"
          disabled={keeping}
          onClick={keep}
          className="h-10 rounded-lg border border-surface-hover px-3 text-sm text-secondary transition-colors hover:bg-surface hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
        >
          {keeping ? "Keeping…" : "Keep chat"}
        </button>
      </div>
      {error && <p role="alert" className="pt-2 text-center text-[12px] text-fail">{error}</p>}
    </div>
  );
}

/** `panel` is null for an empty pane, which offers a new chat. */
export function ChatPane({ panel }: { panel: Extract<Panel, { kind: "chat" | "newChat" }> | null }) {
  const threadId = panel?.kind === "chat" ? panel.threadId : null;
  const ready = useThreadsStore((s) => (threadId ? !!s.replayedThreads[threadId] : true));
  // Keep the previous conversation on screen until the chosen chat's saved
  // events have been reduced. A new chat switches immediately.
  const [displayedThreadId, setDisplayedThreadId] = useState<string | null>(ready ? threadId : null);
  useLayoutEffect(() => {
    if (threadId === null || ready) setDisplayedThreadId(threadId);
  }, [threadId, ready]);
  const waitingForReplay = !!threadId && !ready;
  const viewedThreadId = threadId === null ? null : ready ? threadId : displayedThreadId;

  // Load persisted events the first time a thread is opened.
  useLayoutEffect(() => {
    if (threadId && waitingForReplay) hostClient.send({ type: "replay_thread", threadId });
  }, [threadId, waitingForReplay]);

  const thread = useThreadsStore((s) => s.threads.find((t) => t.id === viewedThreadId));
  const firstProjectId = useThreadsStore((s) => s.projects[0]?.id);
  const turns = useThreadsStore((s) => (viewedThreadId ? (s.turnsByThread[viewedThreadId] ?? EMPTY_TURNS) : EMPTY_TURNS));
  const connection = useConnectionStore((s) => s.connection);
  const todoAnchor = useRef<HTMLElement | null>(null);
  const registerTodoCard = useCallback((element: HTMLElement | null) => {
    todoAnchor.current = element;
  }, []);
  const jumpToTodoCard = useCallback(() => {
    todoAnchor.current?.scrollIntoView({ block: "center" });
  }, []);

  const hasStarted = turns.length > 0;
  const activeTurn = turns[turns.length - 1];
  const onHome = !hasStarted && !waitingForReplay;
  const [homeVariant, setHomeVariant] = useState<FieldVariant>(() => pickNextVariant());
  const wasHome = useRef(onHome);
  const justStartedFromHome = wasHome.current && hasStarted && !!viewedThreadId;
  useLayoutEffect(() => {
    if (onHome && !wasHome.current) {
      setHomeVariant((previous) => pickNextVariant(previous));
    } else if (wasHome.current && hasStarted && viewedThreadId) {
      rememberThreadVariant(viewedThreadId, homeVariant);
    }
    wasHome.current = onHome;
  }, [onHome, hasStarted, viewedThreadId, homeVariant]);

  // The first message turns the home screen into this chat: play that as one move.
  const pane = useRef<HTMLDivElement>(null);
  const firstStartedAt = turns.length === 1 && thread && !thread.archived ? turns[0]?.startedAt ?? null : null;
  useLayoutEffect(() => {
    if (firstStartedAt !== null && pane.current && Date.now() - firstStartedAt < 5000) playChatIn(pane.current);
  }, [firstStartedAt]);
  // The transcript ends its content this far above the pane's bottom, so its newest line sits just above the composer
  // however tall the composer grows (a long draft, a question, the shelf).
  const dock = useRef<HTMLDivElement>(null);
  const docked = !!thread && !thread.archived && hasStarted;
  useLayoutEffect(() => {
    const node = dock.current;
    const host = pane.current;
    if (!docked || !node || !host) return;
    const sync = () => host.style.setProperty("--pane-dock-height", `${Math.ceil(node.getBoundingClientRect().height)}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(node);
    return () => {
      observer.disconnect();
      host.style.removeProperty("--pane-dock-height");
    };
  }, [docked]);
  // The backdrop is the first child of every branch below, so it stays mounted
  // and eases from the home screen into a chat instead of starting over.
  const signal = hasStarted
    ? fieldSignal(activeTurn)
    : fieldSignal(undefined, waitingForReplay ? "idle" : "home");
  const variant =
    forcedFieldVariant() ??
    (onHome || justStartedFromHome || !viewedThreadId ? homeVariant : resolveThreadVariant(viewedThreadId));
  const field = <AsciiField signal={signal} variant={variant} />;

  // A brand-new chat needs a place to belong to: the one this pane was opened
  // for, else the connected place, else the first known one.
  const newChatProjectId =
    (panel?.kind === "newChat" ? panel.projectId : undefined) ??
    (connection.status === "connected" ? connection.info?.projectKey : undefined) ??
    firstProjectId;

  // No chat yet: show the composer. The chat itself is created by the first
  // prompt, so the sidebar never shows an untitled empty row.
  if (!thread) {
    if (waitingForReplay) {
      return <div ref={pane} data-chat-pane className="relative isolate flex min-h-0 flex-1 bg-canvas" role="status" aria-label="Loading chat">{field}</div>;
    }
    return (
      <div ref={pane} data-chat-pane className="relative isolate flex h-full min-h-0 flex-1 flex-col bg-canvas">
        {field}
        <EmptyState threadId={null} projectId={newChatProjectId} />
      </div>
    );
  }

  if (thread.archived) {
    return (
      <div ref={pane} data-chat-pane className="relative isolate flex h-full min-h-0 flex-1 flex-col bg-canvas" inert={waitingForReplay} aria-busy={waitingForReplay}>
        {field}
        {hasStarted ? <Transcript threadId={thread.id} turns={turns} /> : <div className="min-h-0 flex-1" />}
        <ArchivedThreadNotice threadId={thread.id} />
      </div>
    );
  }

  return (
    <div ref={pane} data-chat-pane className="relative isolate flex h-full min-h-0 flex-1 flex-col bg-canvas" inert={waitingForReplay} aria-busy={waitingForReplay}>
      {field}
      {hasStarted ? (
        <>
          <Transcript threadId={thread.id} turns={turns} registerTodoCard={registerTodoCard} />
          {/* The composer floats over the transcript's bottom, so the transcript and its scrollbar run the pane's full height. */}
          <div ref={dock} className="pane-dock">
            {thread.expiresAt !== undefined && scratchDaysLeft(thread) <= 3 && <TemporaryThreadNotice threadId={thread.id} daysLeft={scratchDaysLeft(thread)} />}
            <div className="pane-composer relative px-6 pb-4" data-ascii-clear>
              <RunChangesPill threadId={thread.id} />
              <Composer threadId={thread.id} centered={false} onJumpToTasks={jumpToTodoCard} />
            </div>
          </div>
        </>
      ) : (
        <EmptyState threadId={thread.id} projectId={thread.projectId} />
      )}
    </div>
  );
}
