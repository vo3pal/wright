/**
 * threadsStore — projects, threads, and the event-sourced turn state.
 *
 * Every host frame funnels through `applyHostEvent`. Turns are built purely
 * by reducing ordered events (live or replayed — same code path, identical
 * results). Navigating away never pauses work; events keep
 * reducing in the background and set the quiet activity dot.
 */

import { create } from "zustand";
import { produce } from "immer";
import type {
  HostEvent,
  PersistedThreadEvent,
  PlaceChange,
  ProjectMeta,
  QueueEntry,
  ThreadMeta,
} from "@/protocol/messages";
import type { AgentEvent } from "@/protocol/agentEvents";
import {
  applyAgentEvent,
  applyProgress,
  applyPlaytestReconciliation,
  applySharingEvent,
  appendPlaytestLogs,
  cancelWaitingQuestions,
  createTurn,
  settleCompaction,
  type Turn,
} from "./turnReducer";
import { useUiStore } from "./uiStore";

const UNREAD_STORAGE_KEY = "wright.unreadChats";

function storedUnread(): Record<string, boolean> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(UNREAD_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(ids)) return {};
    return Object.fromEntries(ids.filter((id): id is string => typeof id === "string" && id.length > 0).map((id) => [id, true]));
  } catch {
    return {};
  }
}

function chatIsBeingViewed(threadId: string, viewed: readonly (string | null)[]): boolean {
  return viewed.includes(threadId) &&
    useUiStore.getState().surface.kind === "chat" &&
    (typeof document === "undefined" || (document.visibilityState === "visible" && document.hasFocus()));
}

export interface ThreadsState {
  projects: ProjectMeta[];
  threads: ThreadMeta[];
  /** threadId -> ordered turns (completed + active). */
  turnsByThread: Record<string, Turn[]>;
  /** threadId -> unread activity dot. */
  activity: Record<string, boolean>;
  queue: QueueEntry[];
  /**
   * Every chat with a task running, by thread id. `runId` is null in the
   * moment between bootstrap and the host's first run report.
   */
  runs: Record<string, { runId: string | null }>;
  /** The focused chat (local UI selection); the workspace layout keeps it current. */
  selectedThreadId: string | null;
  /** Every chat on screen right now, across all panes. */
  visibleThreadIds: string[];
  /**
   * "New chat" is a local intent, not a stored chat: the empty state is shown
   * for this project and the thread is created by the first prompt, so the
   * sidebar never fills with untitled empty chats.
   */
  pendingNewChat: { projectId: string; pinned?: boolean } | null;
  /** Threads whose persisted events have been replayed into memory. */
  replayedThreads: Record<string, true>;
  /** threadId -> the just-sent run its transcript should place near the top. */
  pendingTurnAnchors: Record<string, string>;
  /** One-shot scroll target when opening a chat from a search hit. */
  pendingTurnJump: { threadId: string; runId: string; nonce: number } | null;
  /** Exact runtime owner; never infer a session's turn from thread recency. */
  playtestRouting: Record<string, { threadId: string; runId: string; toolCallId: string }>;
  /** threadId -> the times the chat changed place (published, or moved), oldest first. */
  placeNotes: Record<string, PlaceChange[]>;

  applyHostEvent: (event: HostEvent) => void;
  selectThread: (threadId: string | null) => void;
  /** The workspace layout reporting which chats are focused and on screen. */
  setViewed: (view: { selectedThreadId: string | null; pendingNewChat: { projectId: string; pinned?: boolean } | null; visibleThreadIds: string[] }) => void;
  /** `pinned` keeps the chat in that place; otherwise it follows the place open in Studio. */
  startNewChat: (projectId: string, pinned?: boolean) => void;
  markRead: (threadId: string) => void;
  acknowledgeTurnAnchor: (threadId: string, runId: string) => void;
  requestTurnJump: (threadId: string, runId: string) => void;
  clearTurnJump: (nonce: number) => void;
  reset: () => void;
}

/** Whether a chat has a task running. */
export function useIsRunning(threadId: string | null | undefined): boolean {
  return useThreadsStore((state) => !!threadId && threadId in state.runs);
}

/** Whether any chat has a task running; for actions that need an idle host. */
export function useAnyRunning(): boolean {
  return useThreadsStore((state) => Object.keys(state.runs).length > 0);
}

/**
 * How many recently viewed chats keep their reduced turns in memory. Older
 * ones are dropped and replayed from the host on the next visit; a long
 * session otherwise kept every chat ever opened (and its rendered history)
 * resident until the app closed.
 */
const RETAINED_THREADS = 4;
let viewedOrder: string[] = [];

function evictIdleThreads(state: ThreadsState, viewed: string | null): Partial<ThreadsState> {
  if (viewed) viewedOrder = [viewed, ...viewedOrder.filter((id) => id !== viewed)];
  const keep = new Set(viewedOrder.slice(0, RETAINED_THREADS));
  for (const id of Object.keys(state.runs)) keep.add(id);
  for (const id of state.visibleThreadIds) keep.add(id);
  for (const id of Object.keys(state.pendingTurnAnchors)) keep.add(id);
  for (const entry of state.queue) keep.add(entry.threadId);
  const evicted = Object.keys(state.turnsByThread).filter((id) => {
    if (keep.has(id)) return false;
    // Never drop a turn that is still producing events.
    return state.turnsByThread[id]!.at(-1)?.status !== "running";
  });
  const drop = new Set(evicted);
  viewedOrder = viewedOrder.filter((id) => !drop.has(id)).slice(0, 32);
  if (drop.size === 0) return {};
  const turnsByThread = { ...state.turnsByThread };
  const replayedThreads = { ...state.replayedThreads };
  for (const id of drop) { delete turnsByThread[id]; delete replayedThreads[id]; }
  // Replay restores routing for a thread it rebuilds.
  const playtestRouting = Object.fromEntries(
    Object.entries(state.playtestRouting).filter(([, route]) => !drop.has(route.threadId)),
  );
  return { turnsByThread, replayedThreads, playtestRouting };
}

function upsertMeta(list: ThreadMeta[], meta: ThreadMeta): ThreadMeta[] {
  const idx = list.findIndex((t) => t.id === meta.id);
  if (idx < 0) return [...list, meta];
  const next = [...list];
  next[idx] = meta;
  return next;
}

function touchThread(list: ThreadMeta[], threadId: string, updatedAt: number): ThreadMeta[] {
  const idx = list.findIndex((thread) => thread.id === threadId);
  if (idx < 0 || list[idx]!.updatedAt >= updatedAt) return list;
  const next = [...list];
  next[idx] = { ...next[idx]!, updatedAt };
  return next;
}

function upsertProject(list: ProjectMeta[], project: ProjectMeta): ProjectMeta[] {
  const idx = list.findIndex((p) => p.id === project.id);
  if (idx < 0) return [...list, project];
  const next = [...list];
  next[idx] = project;
  return next;
}

/**
 * Replay a persisted event log into turns (crash-safe rehydration).
 *
 * `activeRunId` is the runId the host reports as currently live for this
 * thread, or `null` when the host has not yet reported a runId (the brief
 * window between `bootstrap` and the first `run_state`). A non-null value
 * exempts exactly that turn from the interrupted flip below; a null value
 * means "the thread is active but we don't know which run yet", so the last
 * running turn is exempted as the best guess (a thread only runs one at a
 * time). Pass `undefined` when the thread is not active at all.
 */
function buildTurns(
  events: PersistedThreadEvent[],
  activeRunId: string | null | undefined,
): Turn[] {
  const turns: Turn[] = [];
  let byRun = new Map<string, Turn>();
  for (const record of events) {
    if (record.kind === "user") {
      const turn = createTurn(record.runId, record.text, record.timestamp, record.references, record.attachments, record);
      turns.push(turn);
      byRun.set(record.runId, turn);
      continue;
    }
    if (record.kind === "place") continue;
    if (record.kind === "studio") {
      const turn = byRun.get(record.runId);
      if (!turn) continue;
      if (record.event.type === "edit_overlap") {
        applySharingEvent(turn, record.event);
      } else if (record.event.type === "log_push") {
        appendPlaytestLogs(turn, record.event.sessionId, record.event.entries);
      } else if (
        record.event.type === "playtest_reconciling" ||
        record.event.type === "playtest_ready" ||
        record.event.type === "playtest_ended_externally" ||
        record.event.type === "playtest_reconciliation_unconfirmed" ||
        record.event.type === "playtest_stopped_by_user"
      ) {
        applyPlaytestReconciliation(turn, record.event);
      }
      continue;
    }
    const turn = byRun.get(record.event.runId);
    if (!turn) continue;
    if (turn.eventSessionId === record.event.sessionId && (turn.lastSequence ?? -1) >= record.event.sequence) continue;
    applyAgentEvent(turn, record.event);
  }
  // A persisted turn with no terminal event was interrupted — never
  // silently shown as complete. The exception is the run currently live on
  // the host: it has no terminal event persisted yet simply because it has
  // not finished, so flipping it to "interrupted" would falsely announce a
  // running task as interrupted (and the banner would stick even as live
  // events keep streaming in, since no new run_start arrives to flip it
  // back).
  let lastRunningIdx = -1;
  if (activeRunId === null) {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      if (turns[i]!.status === "running") {
        lastRunningIdx = i;
        break;
      }
    }
  }
  const activeIdx = activeRunId ? turns.findIndex((turn) => turn.runId === activeRunId) : lastRunningIdx;
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.status !== "running") continue;
    if (turn.runId === activeRunId) continue;
    if (i === lastRunningIdx) continue;
    // A mid-generation message already shown below the active turn is waiting
    // for the active turn's current iteration to finish, not interrupted.
    if (activeIdx >= 0 && i > activeIdx && turn.items.length === 0 && Object.keys(turn.toolCalls).length === 0) continue;
    turn.status = "interrupted";
    settleCompaction(turn, "cancelled");
    // A request that was waiting when the host stopped can no longer be answered.
    for (const approval of Object.values(turn.approvals ?? {})) {
      if (approval.status === "waiting") approval.status = "cancelled";
    }
    cancelWaitingQuestions(turn);
    for (const item of turn.items) {
      if (item.kind === "prose" || item.kind === "reasoning") item.streaming = false;
    }
  }
  return turns;
}

export const useThreadsStore = create<ThreadsState>()((set, get) => ({
  projects: [],
  threads: [],
  turnsByThread: {},
  activity: storedUnread(),
  queue: [],
  runs: {},
  selectedThreadId: null,
  visibleThreadIds: [],
  pendingNewChat: null,
  replayedThreads: {},
  pendingTurnAnchors: {},
  pendingTurnJump: null,
  playtestRouting: {},
  placeNotes: {},

  setViewed: (view) => {
    set((state) => {
      const activity = { ...state.activity };
      let read = false;
      for (const id of view.visibleThreadIds) {
        if (activity[id] && chatIsBeingViewed(id, view.visibleThreadIds)) { activity[id] = false; read = true; }
      }
      return {
        ...evictIdleThreads({ ...state, visibleThreadIds: view.visibleThreadIds }, view.selectedThreadId),
        ...view,
        activity: read ? activity : state.activity,
      };
    });
  },

  selectThread: (threadId) => {
    set((state) => ({
      ...evictIdleThreads(state, threadId),
      selectedThreadId: threadId,
      pendingNewChat: null,
      activity: threadId && chatIsBeingViewed(threadId, [threadId])
        ? { ...state.activity, [threadId]: false }
        : state.activity,
    }));
  },

  startNewChat: (projectId, pinned) => {
    set({ selectedThreadId: null, pendingNewChat: { projectId, ...(pinned ? { pinned: true } : {}) } });
  },

  markRead: (threadId) => {
    set((state) =>
      state.activity[threadId]
        ? { activity: { ...state.activity, [threadId]: false } }
        : state,
    );
  },

  acknowledgeTurnAnchor: (threadId, runId) => {
    set((state) => {
      if (state.pendingTurnAnchors[threadId] !== runId) return state;
      const pendingTurnAnchors = { ...state.pendingTurnAnchors };
      delete pendingTurnAnchors[threadId];
      return { pendingTurnAnchors };
    });
  },

  requestTurnJump: (threadId, runId) => {
    set((state) => ({
      pendingTurnJump: { threadId, runId, nonce: (state.pendingTurnJump?.nonce ?? 0) + 1 },
    }));
  },

  clearTurnJump: (nonce) => {
    set((state) => (state.pendingTurnJump?.nonce === nonce ? { pendingTurnJump: null } : state));
  },

  reset: () => {
    viewedOrder = [];
    set({
      projects: [],
      threads: [],
      turnsByThread: {},
      activity: {},
      queue: [],
      runs: {},
      selectedThreadId: null,
      visibleThreadIds: [],
      pendingNewChat: null,
      replayedThreads: {},
      pendingTurnAnchors: {},
      pendingTurnJump: null,
      playtestRouting: {},
      placeNotes: {},
    });
  },

  applyHostEvent: (event) => {
    switch (event.type) {
      case "bootstrap":
        set((state) => {
          const validIds = new Set(event.state.threads.map((thread) => thread.id));
          return {
            projects: event.state.projects,
            threads: event.state.threads,
            activity: Object.fromEntries(Object.entries(state.activity).filter(([threadId, unread]) => unread && validIds.has(threadId))),
            queue: event.state.queue,
            runs: Object.fromEntries((event.state.activeThreadIds ?? []).map((threadId) => [threadId, state.runs[threadId] ?? { runId: null }])),
          };
        });
        return;

      case "project":
        set((state) => ({ projects: upsertProject(state.projects, event.project) }));
        return;

      case "project_removed":
        set((state) => {
          const gone = new Set(state.threads.filter((t) => t.projectId === event.projectId).map((t) => t.id));
          return {
            projects: state.projects.filter((p) => p.id !== event.projectId),
            threads: state.threads.filter((t) => !gone.has(t.id)),
            turnsByThread: Object.fromEntries(Object.entries(state.turnsByThread).filter(([id]) => !gone.has(id))),
            activity: Object.fromEntries(Object.entries(state.activity).filter(([id]) => !gone.has(id))),
            selectedThreadId: state.selectedThreadId && gone.has(state.selectedThreadId) ? null : state.selectedThreadId,
            pendingNewChat: state.pendingNewChat?.projectId === event.projectId ? null : state.pendingNewChat,
            pendingTurnAnchors: Object.fromEntries(Object.entries(state.pendingTurnAnchors).filter(([id]) => !gone.has(id))),
          };
        });
        return;

      case "thread":
        set((state) => ({ threads: upsertMeta(state.threads, event.thread) }));
        return;

      case "thread_removed":
        set((state) => {
          const turnsByThread = { ...state.turnsByThread };
          delete turnsByThread[event.threadId];
          const activity = { ...state.activity };
          delete activity[event.threadId];
          const pendingTurnAnchors = { ...state.pendingTurnAnchors };
          delete pendingTurnAnchors[event.threadId];
          return {
            threads: state.threads.filter((t) => t.id !== event.threadId),
            turnsByThread,
            activity,
            selectedThreadId:
              state.selectedThreadId === event.threadId ? null : state.selectedThreadId,
            pendingTurnAnchors,
          };
        });
        return;

      case "turn_removed":
        set((state) => {
          const turns = state.turnsByThread[event.threadId];
          if (!turns) return state;
          const remaining = turns.filter((turn) => turn.runId !== event.runId);
          if (remaining.length === turns.length) return state;
          // A deleted turn must not keep routing Studio log pushes; without
          // this the plugin's next log_push would land on an unrelated turn.
          const playtestRouting = { ...state.playtestRouting };
          for (const turn of turns) {
            if (turn.runId !== event.runId) continue;
            for (const playtest of Object.values(turn.playtests)) {
              if (playtest.sessionId) delete playtestRouting[playtest.sessionId];
            }
          }
          return {
            turnsByThread: { ...state.turnsByThread, [event.threadId]: remaining },
            playtestRouting,
          };
        });
        return;

      case "queue":
        set({ queue: event.entries });
        return;

      case "run_state":
        set({ runs: Object.fromEntries(event.runs.map((run) => [run.threadId, { runId: run.runId }])) });
        return;

      case "replay":
        set((state) => {
          // Only the run live on the host for THIS thread is exempt from the
          // interrupted flip below; an active run on a different thread is
          // irrelevant to this replay. `undefined` signals "not active".
          const activeRunId = state.runs[event.threadId] ? state.runs[event.threadId]!.runId : undefined;
          const turns = buildTurns(event.events, activeRunId);
          // A delayed replay must not rewind a newer live turn. The host's
          // persisted and live streams share sequence numbers, including
          // compacted deltas, so compare only within the same session.
          const liveTurns = state.turnsByThread[event.threadId] ?? [];
          for (const live of liveTurns) {
            const index = turns.findIndex((turn) => turn.runId === live.runId);
            const replayed = turns[index];
            if (!replayed) turns.push(live);
            else if (live.eventSessionId === replayed.eventSessionId && (live.lastSequence ?? -1) > (replayed.lastSequence ?? -1)) turns[index] = live;
          }
          // Restore playtest routing with the turn so post-restart log_push
          // frames still land on the replayed runtime card.
          const playtestRouting = { ...state.playtestRouting };
          for (const turn of turns) {
            for (const playtest of Object.values(turn.playtests)) {
              if (playtest.sessionId) {
                playtestRouting[playtest.sessionId] = {
                  threadId: event.threadId,
                  runId: turn.runId,
                  toolCallId: playtest.toolCallId,
                };
              }
            }
          }
          return {
            turnsByThread: {
              ...state.turnsByThread,
              [event.threadId]: turns,
            },
            replayedThreads: { ...state.replayedThreads, [event.threadId]: true },
            playtestRouting,
            placeNotes: { ...state.placeNotes, [event.threadId]: event.events.filter((record): record is PlaceChange => record.kind === "place") },
          };
        });
        return;

      case "place_note":
        set((state) => ({ placeNotes: { ...state.placeNotes, [event.threadId]: [...(state.placeNotes[event.threadId] ?? []), event.change] } }));
        return;

      case "user_message": {
        set((state) => {
          const turns = state.turnsByThread[event.threadId] ?? [];
          if (turns.some((turn) => turn.runId === event.runId)) return state;
          const hasRunningEarlier = turns.some((existing) => existing.status === "running");
          const turn = createTurn(event.runId, event.text, event.timestamp, event.references, event.attachments, event);
          return {
            threads: touchThread(state.threads, event.threadId, event.timestamp),
            turnsByThread: { ...state.turnsByThread, [event.threadId]: [...turns, turn] },
            // When an earlier turn is still finishing its current step, keep it
            // visible above the new message instead of pushing it off-screen.
            ...(!hasRunningEarlier ? { pendingTurnAnchors: { ...state.pendingTurnAnchors, [event.threadId]: event.runId } } : {}),
          };
        });
        return;
      }

      case "agent": {
        const { threadId, event: agentEvent } = event;
        set((state) => {
          const turns = state.turnsByThread[threadId];
          if (!turns || turns.length === 0) return state;
          // Route to the turn owning this runId (normally the last).
          const idx = turns.findIndex((t) => t.runId === agentEvent.runId);
          if (idx < 0) return state;
          const previous = turns[idx]!;
          if (previous.eventSessionId === agentEvent.sessionId && (previous.lastSequence ?? -1) >= agentEvent.sequence) return state;
          const nextTurns = [...turns];
          nextTurns[idx] = produce(turns[idx]!, (draft) => {
            applyAgentEvent(draft, agentEvent as AgentEvent);
          });
          const next: Partial<ThreadsState> = {
            turnsByThread: { ...state.turnsByThread, [threadId]: nextTurns },
          };
          if (agentEvent.type === "run_end") next.threads = touchThread(state.threads, threadId, agentEvent.timestamp);
          // Track playtest session routing as soon as it is known.
          if (agentEvent.type === "playtest_session_bound") {
            next.playtestRouting = {
              ...state.playtestRouting,
              [agentEvent.sessionId]: {
                threadId,
                runId: agentEvent.runId,
                toolCallId: agentEvent.toolCallId,
              },
            };
          }
          const updatedTurn = nextTurns[idx]!;
          for (const playtest of Object.values(updatedTurn.playtests)) {
            if (!playtest.sessionId) continue;
            next.playtestRouting = {
              ...(next.playtestRouting ?? state.playtestRouting),
              [playtest.sessionId]: {
                threadId,
                runId: updatedTurn.runId,
                toolCallId: playtest.toolCallId,
              },
            };
          }
          // A finished run and a question for the user both earn the unread dot.
          if ((agentEvent.type === "run_end" || agentEvent.type === "approval_requested" || (agentEvent.type === "tool_start" && agentEvent.name === "ask_user")) && !chatIsBeingViewed(threadId, [state.selectedThreadId, ...state.visibleThreadIds])) {
            next.activity = { ...state.activity, [threadId]: true };
          }
          return next;
        });
        return;
      }

      case "studio": {
        const studioEvent = event.event;
        // Notices about sharing Studio with another chat belong to the turn
        // that issued the edit.
        if (event.threadId && event.runId && (studioEvent.type === "waiting_for_turn" ||
            studioEvent.type === "edit_overlap" || studioEvent.type === "sent" || studioEvent.type === "result")) {
          const { threadId, runId } = event;
          set((state) => {
            const turns = state.turnsByThread[threadId];
            const index = turns?.findIndex((turn) => turn.runId === runId) ?? -1;
            const turn = index >= 0 ? turns![index]! : undefined;
            if (!turns || !turn) return state;
            // The common case: an edit went straight through with nothing waiting.
            if ((studioEvent.type === "sent" || studioEvent.type === "result") && !turn.waitingFor) return state;
            let changed = false;
            const next = produce(turn, (draft) => { changed = applySharingEvent(draft, studioEvent); });
            if (!changed) return state;
            const nextTurns = [...turns];
            nextTurns[index] = next;
            return { turnsByThread: { ...state.turnsByThread, [threadId]: nextTurns } };
          });
          return;
        }
        if (studioEvent.type === "log_push") {
          const route = event.threadId && event.runId && event.toolCallId
            ? { threadId: event.threadId, runId: event.runId, toolCallId: event.toolCallId }
            : get().playtestRouting[studioEvent.sessionId];
          if (!route) return;
          set((state) => {
            const turns = state.turnsByThread[route.threadId];
            const index = turns?.findIndex((turn) => turn.runId === route.runId) ?? -1;
            const active = index >= 0 ? turns?.[index] : undefined;
            if (!turns || !active || index < 0) return state;
            const next = produce(active, (draft) => {
              appendPlaytestLogs(draft, studioEvent.sessionId, studioEvent.entries);
            });
            if (next === active) return state;
            const nextTurns = [...turns];
            nextTurns[index] = next;
            return { turnsByThread: { ...state.turnsByThread, [route.threadId]: nextTurns } };
          });
          return;
        }
        if (studioEvent.type === "progress") {
          set((state) => {
            // progress operationIds end with the toolCallId; find the turn
            // holding the matching bulk card (may precede a waiting steered turn).
            const toolCallId = studioEvent.operationId.split(":").pop() ?? "";
            for (const [threadId, turns] of Object.entries(state.turnsByThread)) {
              for (let index = turns.length - 1; index >= 0; index -= 1) {
                const active = turns[index];
                if (!active || active.status !== "running") continue;
                if (!active.bulkCards[toolCallId]) continue;
                const nextTurns = [...turns];
                nextTurns[index] = produce(active, (draft) => {
                  applyProgress(
                    draft,
                    studioEvent.operationId,
                    studioEvent.completed,
                    studioEvent.total,
                    studioEvent.message,
                  );
                });
                return { turnsByThread: { ...state.turnsByThread, [threadId]: nextTurns } };
              }
            }
            return state;
          });
          return;
        }
        if (
          studioEvent.type === "playtest_reconciling" ||
          studioEvent.type === "playtest_loading" ||
          studioEvent.type === "playtest_ready" ||
          studioEvent.type === "playtest_ended_externally" ||
          studioEvent.type === "playtest_reconciliation_unconfirmed" ||
          studioEvent.type === "playtest_stopped_by_user"
        ) {
          set((state) => {
            // The bridge owns one Studio runtime at a time. Prefer the
            // session routing index, then fall back to the most recent
            // matching playtest for older/partial handshakes without an ID.
            const routed = event.threadId && event.runId
              ? { threadId: event.threadId, runId: event.runId, toolCallId: event.toolCallId ?? "" }
              : studioEvent.sessionId
                ? state.playtestRouting[studioEvent.sessionId]
              : undefined;
            const threadEntries = routed
              ? [[routed.threadId, state.turnsByThread[routed.threadId] ?? []] as const]
              : Object.entries(state.turnsByThread);

            for (const [threadId, turns] of threadEntries) {
              for (let index = turns.length - 1; index >= 0; index -= 1) {
                const turn = turns[index];
                if (!turn || (routed && turn.runId !== routed.runId)) continue;
                const activityId = studioEvent.sessionId
                  ? turn.playtestBySession[studioEvent.sessionId]
                  : turn.activePlaytestId;
                if (!activityId || !turn.playtests[activityId]) continue;
                const nextTurns = [...turns];
                nextTurns[index] = produce(turn, (draft) => {
                  applyPlaytestReconciliation(draft, studioEvent);
                });
                const next: Partial<ThreadsState> = {
                  turnsByThread: { ...state.turnsByThread, [threadId]: nextTurns },
                };
                return next;
              }
            }
            return state;
          });
          return;
        }
        return;
      }

      case "run_summary": {
        set((state) => {
          const turns = state.turnsByThread[event.threadId];
          if (!turns) return state;
          const idx = turns.findIndex((t) => t.runId === event.runId);
          if (idx < 0) return state;
          const nextTurns = [...turns];
          nextTurns[idx] = produce(turns[idx]!, (draft) => {
            draft.terminationHealth = event.terminationHealth;
          });
          return { turnsByThread: { ...state.turnsByThread, [event.threadId]: nextTurns } };
        });
        return;
      }

      case "error": {
        if (!event.threadId) return;
        set((state) => {
          const turns = state.turnsByThread[event.threadId!];
          if (!turns || turns.length === 0) return state;
          const liveRunId = state.runs[event.threadId!]?.runId;
          const idx = liveRunId ? turns.findIndex((turn) => turn.runId === liveRunId) : -1;
          const targetIdx = idx >= 0 ? idx : turns.length - 1;
          const active = turns[targetIdx]!;
          const nextTurns = [...turns];
          nextTurns[targetIdx] = produce(active, (draft) => {
            draft.status = "failed";
            draft.error = event.message;
          });
          return { turnsByThread: { ...state.turnsByThread, [event.threadId!]: nextTurns } };
        });
        return;
      }

      default:
        return;
    }
  },
}));
