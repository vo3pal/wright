/**
 * Each turn starts with the user's message, followed by prose and actions
 * in arrival order. Quiet disclosures close when the transcript moves on.
 */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type Ref } from "react";
import { useOverflowBelow } from "@/lib/useOverflowBelow";
import { Brain, ChevronDown, Goal, ListCollapse, ShieldQuestion } from "lucide-react";
import { createSmoothScroller } from "@/lib/smoothScroll";
import { formatReasoningDuration } from "@/lib/format";
import { Markdown } from "@/lib/markdown";
import { snapshots } from "@/lib/richReply";
import { CloudNotice } from "@/features/onboarding/CloudStep";
import type { MessageReference } from "@/protocol/messages";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import {
  inspectLabel,
  terminalMessage,
  waitingQuestion,
  type ProseItem,
  type ReasoningItem,
  type ToolCallState,
  type Turn,
  type TurnItem,
} from "@/state/turnReducer";
import { BulkCardView } from "./cards/BulkCard";
import { ChangeCardView } from "./cards/ChangeCard";
import { InspectGroup } from "./cards/InspectGroup";
import { MultiGroup } from "./cards/MultiGroup";
import { GeneratedImageView } from "./cards/GeneratedImage";
import { GeneratorSetupNotice } from "./cards/GeneratorSetupNotice";
import { showsGeneratorSetupNotice } from "./presentation/generatorSetup";
import { InspectLine } from "./cards/InspectLine";
import { PlaytestCardView } from "./cards/PlaytestCard";
import { PlanReadyCard } from "./cards/PlanReadyCard";
import { QuestionRecord } from "./cards/QuestionRecord";
import { TodoCard } from "./cards/TodoCard";
import { TurnSummaryBar } from "./cards/TurnSummaryBar";
import { TurnActions } from "./TurnActions";
import { UserMessage } from "./UserMessage";
import { RunFailureNotice } from "./RunFailureNotice";
import { LuauLine } from "./cards/LuauRunGroup";
import { LiveProgressLine } from "./components/LiveProgressLine";
import { ChatThreadContext } from "./ChatContext";
import { OverlapNotices, WaitingForChat } from "./SharingNotices";
import { ActivityRow } from "./components/ActivityRow";
import { ToolMedia } from "./components/ToolMedia";
import { AnimatedCollapse } from "./components/AnimatedCollapse";
import { compactionLabel, groupTranscriptItems, hasExplanatoryActivity, pendingToolLabel, shouldAutoOpenInspectGroup, shouldAutoOpenMultiGroup, shouldPublishActivity } from "./presentation/activityModel";

function PendingToolLine({ call }: { call: ToolCallState }) {
  const active = call.phase === "collecting" || call.phase === "queued" || call.phase === "running";
  return <ActivityRow label={pendingToolLabel(call)} active={active} failed={call.phase === "failed" || call.phase === "unconfirmed"} />;
}

/** Limit Markdown parsing to a steady visual cadence. Increasing the interval
 * with document length made long answers visibly stutter. The host already
 * batches incoming fragments before they reach this hook. */
function useStreamedText(target: string, active: boolean, baseIntervalMs: number): string {
  const [shown, setShown] = useState(target);
  const shownRef = useRef(target);
  const targetRef = useRef(target);
  const timerRef = useRef<number | null>(null);
  const lastCommitRef = useRef(performance.now());
  targetRef.current = target;

  const clearTimer = () => {
    if (timerRef.current === null) return;
    window.clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  const commit = (value: string) => {
    if (shownRef.current === value) return;
    shownRef.current = value;
    setShown(value);
  };

  useEffect(() => {
    if (!active) {
      clearTimer();
      lastCommitRef.current = performance.now();
      commit(target);
      return;
    }
    if (target.length < shownRef.current.length) {
      clearTimer();
      lastCommitRef.current = performance.now();
      commit(target);
      return;
    }

    const remaining = baseIntervalMs - (performance.now() - lastCommitRef.current);
    if (remaining <= 0) {
      lastCommitRef.current = performance.now();
      commit(target);
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      lastCommitRef.current = performance.now();
      commit(targetRef.current);
    }, remaining);
  }, [active, baseIntervalMs, target]);

  useEffect(() => () => clearTimer(), []);

  return active ? shown : target;
}

const ReasoningBlock = memo(function ReasoningBlock({ item, initiallyPresent }: { item: ReasoningItem; initiallyPresent: boolean }) {
  const reasoningDisplay = usePreferencesStore((state) => state.reasoningDisplay);
  const saved = useChatUiStore((state) => state.activities[item.id]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const expanded = saved?.open ?? (
    reasoningDisplay === "expanded" || (reasoningDisplay === "auto" && item.streaming)
  );
  // Freeze the body while closed, including its closing animation. Incoming
  // thoughts still update the header without parsing hidden Markdown.
  const visibleTarget = useRef(item.text);
  if (expanded) visibleTarget.current = item.text;
  const displayText = useStreamedText(visibleTarget.current, item.streaming && expanded, 24);
  const previousDisplayLength = useRef(initiallyPresent ? displayText.length : 0);
  const wordFadeFrom = previousDisplayLength.current;
  useLayoutEffect(() => { previousDisplayLength.current = displayText.length; }, [displayText]);
  const hasText = displayText.trim().length > 0;
  const bodyRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const reasoningScroller = useRef(createSmoothScroller());
  const hasOverflowBelow = useOverflowBelow(bodyRef, [expanded, displayText, hasText]);
  const bodyId = useId();

  const followReasoning = useCallback(() => {
    const body = bodyRef.current;
    if (!item.streaming || !expanded || !followRef.current || !body) return;
    reasoningScroller.current.scrollTo(body, body.scrollHeight);
  }, [expanded, item.streaming]);
  useEffect(() => () => reasoningScroller.current.cancel(), []);

  const onBodyScroll = () => {
    const body = bodyRef.current;
    if (!body) return;
    if (reasoningScroller.current.running) return;
    followRef.current = body.scrollHeight - body.scrollTop - body.clientHeight < 32;
  };

  const statusLabel = item.streaming
    ? "Thinking…"
    : formatReasoningDuration(item.durationMs);

  return (
    <section className="selectable min-w-0 text-muted" aria-label="Model thoughts">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={bodyId}
        onClick={() => updateActivity(item.id, { open: !expanded })}
        className="chat-activity-row group rounded-md pr-2 text-left outline-none transition-colors hover:text-secondary focus-visible:ring-1 focus-visible:ring-accent/60"
      >
        <span className="chat-icon-slot relative" aria-hidden="true">
          <Brain
            size={14}
            strokeWidth={1.65}
            className="absolute text-secondary/90 transition-opacity group-hover:opacity-0 group-focus-visible:opacity-0"
          />
          <ChevronDown
            size={11}
            strokeWidth={1.75}
            className={`absolute opacity-0 transition-[opacity,transform] group-hover:opacity-65 group-focus-visible:opacity-65 ${expanded ? "" : "-rotate-90"}`}
          />
        </span>
        <span className={item.streaming ? "shimmer-text font-medium" : "font-medium text-secondary"}>
          {statusLabel}
        </span>
      </button>

      <AnimatedCollapse id={bodyId} open={expanded} className="reasoning-collapse" innerClassName="reasoning-collapse-inner">{() => <>
          {/* While streaming with no text yet, the shimmering status word in
              the header carries the loading state on its own. */}
          {(hasText || !item.streaming) && (
            <div className="relative ml-[9px] max-w-full">
            <div
              ref={bodyRef}
              onScroll={onBodyScroll}
              onWheel={(event) => { if (event.deltaY < 0) { followRef.current = false; reasoningScroller.current.cancel(); } }}
              onTouchMove={() => { followRef.current = false; reasoningScroller.current.cancel(); }}
              onPointerDown={() => { followRef.current = false; reasoningScroller.current.cancel(); }}
              className="relative max-h-[min(28rem,60vh)] max-w-full overflow-x-clip overflow-y-auto overscroll-contain border-l border-border-strong/55 pb-1 pl-[18px] pt-1"
            >
              {hasText ? (
                <Markdown
                  reasoning
                  onRendered={followReasoning}
                  text={displayText}
                  streaming={item.streaming}
                  wordFadeFrom={item.streaming ? wordFadeFrom : undefined}
                  className="reasoning-markdown"
                />
              ) : (
                <div className="text-[12px] text-muted">The provider kept the reasoning trace private.</div>
              )}
              {!followRef.current && item.streaming && (
                <button type="button" className="sticky bottom-1 float-right rounded bg-surface px-2 py-1 text-[11px] text-secondary" onClick={() => {
                  const body = bodyRef.current;
                  if (!body) return;
                  followRef.current = true;
                  reasoningScroller.current.scrollTo(body, body.scrollHeight);
                }}>Latest</button>
              )}
            </div>
            {hasOverflowBelow && <div className="reasoning-stream-fade" aria-hidden="true" />}
            </div>
          )}
      </>}</AnimatedCollapse>
    </section>
  );
});

interface ToolElementProps {
  turn: Turn;
  call: ToolCallState;
  todoCardRef?: Ref<HTMLDivElement>;
  referenceClasses: ReadonlyMap<string, string>;
  autoOpen?: boolean;
}

/** A tool's own row or card, followed by any pictures it returned. */
function ToolElement(props: ToolElementProps) {
  // A generated image draws its own picture, in the tile that showed it being made.
  return <>
    <ToolElementBody {...props} />
    {props.call.name !== "generate_image" && <ToolMedia call={props.call} />}
    {/* A generator that could not reach Studio says why in the open, not only inside its failed row. */}
    {showsGeneratorSetupNotice(props.turn, props.call) && <GeneratorSetupNotice call={props.call} />}
    {props.call.result?.ok === false && props.call.result.code === "cloud_access" && <CloudNotice message={props.call.result.error} />}
  </>;
}

function ToolElementBody({
  turn,
  call,
  todoCardRef,
  referenceClasses,
  autoOpen,
}: ToolElementProps) {
  if (call.folded) return null;
  if (!shouldPublishActivity(turn, call)) return null;

  if (call.category === "multi") {
    const children = Object.values(turn.toolCalls).filter((child) => child.parentToolCallId === call.toolCallId)
      .sort((a, b) => a.ordinal - b.ordinal);
    return <MultiGroup call={call} children={children} referenceClasses={referenceClasses} autoOpen={autoOpen}
      renderDetails={(child) => child.category === "unknown" || (child.category === "runtime" && child.name !== "start_playtest")
        ? <pre className="inspection-reference-content selectable">{child.result?.ok ? child.result.display : child.result?.error ?? "Waiting for the result…"}</pre>
        : <ToolElement turn={turn} call={child} referenceClasses={referenceClasses} />} />;
  }

  // Each update_todos call owns an inline card at its own position;
  // the newest one is the tracker's scroll anchor.
  if (call.category === "plan") {
    const card = turn.todoCards[call.toolCallId];
    if (!card) {
      return (
        <ActivityRow glyph="plan" label="Tasks" detail="Preparing…" active />
      );
    }
    const live = turn.status === "running" && turn.todoItemId === call.toolCallId;
    return <TodoCard ref={todoCardRef} card={card} running={live} />;
  }

  if (call.category === "luau") return <LuauLine call={call} />;

  if (call.name === "generate_image") return <GeneratedImageView call={call} />;
  if (call.name === "finish_plan" && call.result?.ok) return <PlanReadyCard call={call} />;

  // A question Wright asked: what it asked and what the user said. The live question is above the message box.
  if (call.category === "ask") {
    const question = turn.questions?.[call.toolCallId];
    return question ? <QuestionRecord question={question} /> : <ActivityRow label={inspectLabel(call.name, call.params, call.status)} failed={call.status === "failed"} />;
  }

  if (call.category === "inspect" || call.category === "verify") {
    // Keep a quiet, expandable row for a single inspection or verification.
    // Adjacent inspections are grouped one level above this component.
    // Verification issues also receive a separate notice at tool_end.
    return <InspectLine call={call} referenceClasses={referenceClasses} />;
  }

  if (call.category === "runtime") {
    const playtest = turn.playtests[call.activityId];
    if (call.name === "start_playtest" && playtest) {
      return <PlaytestCardView card={playtest} />;
    }
    return null;
  }

  if (call.category === "bulk") {
    const bulk = turn.bulkCards[call.toolCallId];
    return bulk ? <BulkCardView card={bulk} /> : <PendingToolLine call={call} />;
  }

  if (call.category === "change") {
    // The card anchors at its FIRST call; later calls folded.
    const card = turn.cards[call.activityId] ?? Object.values(turn.cards).find((c) =>
      c.toolCallIds.includes(call.toolCallId),
    );
    if (!card) {
      // Announced/ready placeholder before params arrive.
      return call.status === "failed" ? <PendingToolLine call={call} /> : null;
    }
    return <ChangeCardView card={card} referenceClasses={referenceClasses} />;
  }

  // unknown tool — honest quiet fallback
  return (
    <PendingToolLine call={call} />
  );
}

function ProseLine({
  turn,
  item,
  referenceClasses,
  references,
  initiallyPresent,
}: {
  turn: Turn;
  item: ProseItem;
  referenceClasses: ReadonlyMap<string, string>;
  references: readonly MessageReference[];
  initiallyPresent: boolean;
}) {
  const text = useStreamedText(item.text, item.streaming, 24);
  const instances = useMemo(() => references.filter((ref) => ref.kind !== "plan"), [references]);
  const hasVisual = item.text.includes("wright-v1");
  const reports = useMemo(() => hasVisual ? snapshots(turn) : undefined, [hasVisual, turn.toolCalls, turn.runId]);
  const previousLength = useRef(initiallyPresent ? text.length : 0);
  const wordFadeFrom = previousLength.current;
  useLayoutEffect(() => { previousLength.current = text.length; }, [text]);
  if (!item.text.trim()) return null;
  return (
    <div data-chat-reply>
      <Markdown text={text} reports={reports} streaming={item.streaming} wordFadeFrom={item.streaming ? wordFadeFrom : undefined} studioReferenceClasses={referenceClasses} studioReferences={instances} />
    </div>
  );
}

interface ItemProps {
  turn: Turn;
  item: TurnItem;
  referenceClasses: ReadonlyMap<string, string>;
  initiallyPresent: boolean;
  todoCardRef?: Ref<HTMLDivElement>;
  autoOpen?: boolean;
}

const Item = memo(function Item({
  turn,
  item,
  referenceClasses,
  initiallyPresent,
  todoCardRef,
  autoOpen,
}: ItemProps) {
  const reasoningDisplay = usePreferencesStore((state) => state.reasoningDisplay);
  if (item.kind === "compaction") {
    return <div className="transcript-activity-item">
      <ActivityRow leadingIcon={<ListCollapse size={14} strokeWidth={1.65} aria-hidden="true" />}
        label={compactionLabel(item.status, turn.command === "compact")} active={item.status === "running"} failed={item.status === "failed"} />
    </div>;
  }
  if (item.kind === "reasoning") {
    if (reasoningDisplay === "hidden") return null;
    return (
      <div className="transcript-activity-item">
        <ReasoningBlock item={item} initiallyPresent={initiallyPresent} />
      </div>
    );
  }
  if (item.kind === "prose") {
    return <ProseLine turn={turn} item={item} referenceClasses={referenceClasses} references={turn.references} initiallyPresent={initiallyPresent} />;
  }
  if (item.kind === "notice") {
    return (
      <div
        className={
          "text-[13px] " +
          (item.tone === "error" ? "text-fail" : "transcript-notice text-muted")
        }
        role={item.tone === "error" ? "alert" : undefined}
      >
        {item.text}
      </div>
    );
  }
  const call = turn.toolCalls[item.toolCallId];
  if (!call) return null;
  // Avoid an invisible flex child between visible entries while the playtest
  // card has not arrived yet.
  if (call.category === "runtime" && !turn.playtests[call.activityId]) return null;
  return (
    <div className={call.category === "inspect" || call.category === "verify" ? "transcript-activity-item" : undefined}>
      <ToolElement turn={turn} call={call} todoCardRef={todoCardRef} referenceClasses={referenceClasses} autoOpen={autoOpen} />
    </div>
  );
}, (previous, next) => {
  if (
    previous.item !== next.item ||
    previous.referenceClasses !== next.referenceClasses ||
    previous.initiallyPresent !== next.initiallyPresent ||
    previous.todoCardRef !== next.todoCardRef ||
    previous.autoOpen !== next.autoOpen
  ) return false;
  if (previous.item.kind !== "tool" || next.item.kind !== "tool") return true;

  const toolCallId = previous.item.toolCallId;
  if (next.turn.toolCalls[toolCallId]?.category === "multi" && previous.turn.toolCalls !== next.turn.toolCalls) return false;
  return previous.turn.toolCalls[toolCallId] === next.turn.toolCalls[toolCallId] &&
    previous.turn.todoCards === next.turn.todoCards &&
    previous.turn.todoItemId === next.turn.todoItemId &&
    previous.turn.acceptedTodoItemId === next.turn.acceptedTodoItemId &&
    previous.turn.playtests === next.turn.playtests &&
    previous.turn.bulkCards === next.turn.bulkCards &&
    previous.turn.cards === next.turn.cards &&
    previous.turn.questions === next.turn.questions &&
    previous.turn.status === next.turn.status;
});

export const TurnView = memo(function TurnView({
  turn,
  threadId,
  referenceClasses,
  initialTextItems,
  todoCardRef,
  isLatest,
  waitingForPrevious = false,
  repeatedRateLimit,
}: {
  turn: Turn;
  threadId: string;
  referenceClasses: ReadonlyMap<string, string>;
  /** Text already on screen when this chat was opened appears immediately. */
  initialTextItems: ReadonlySet<string>;
  /** Anchor for the persistent live-task tracker. */
  todoCardRef?: Ref<HTMLDivElement>;
  isLatest: boolean;
  /** True while an earlier turn in this chat is finishing its current inner iteration. */
  waitingForPrevious?: boolean;
  /** The previous run in this chat also ended on a rate limit. */
  repeatedRateLimit?: boolean;
}) {
  const density = usePreferencesStore((state) => state.density);
  const reasoningDisplay = usePreferencesStore((state) => state.reasoningDisplay);
  const terminal = terminalMessage(turn);
  // Nothing live on screen says what the run is doing, so the progress line names the step.
  const stepUnshown = turn.status === "running" && !hasExplanatoryActivity(turn, reasoningDisplay !== "hidden");
  const transcriptEntries = useMemo(
    () => groupTranscriptItems(turn, reasoningDisplay !== "hidden"),
    [turn.items, turn.toolCalls, reasoningDisplay],
  );
  const renderGroupedReasoning = useCallback(
    (item: ReasoningItem) => <ReasoningBlock item={item} initiallyPresent={initialTextItems.has(`${turn.runId}:${item.id}`)} />,
    [initialTextItems, turn.runId],
  );
  const renderGroupedTool = useCallback(
    (call: ToolCallState, autoOpen: boolean) => <ToolElement turn={turn} call={call} referenceClasses={referenceClasses} autoOpen={autoOpen} />,
    [turn, referenceClasses],
  );
  const childrenByParent = useMemo(() => {
    const children = new Map<string, ToolCallState[]>();
    for (const call of Object.values(turn.toolCalls)) {
      if (!call.parentToolCallId) continue;
      const siblings = children.get(call.parentToolCallId) ?? [];
      siblings.push(call);
      children.set(call.parentToolCallId, siblings);
    }
    return children;
  }, [turn.toolCalls]);
  const waitingApprovals = useMemo(
    () => turn.status === "running" ? Object.values(turn.approvals ?? {}).filter((approval) => approval.status === "waiting") : [],
    [turn.approvals, turn.status],
  );
  // Only the newest todo card is worth scrolling to from the tracker.
  const todoAnchorId = turn.acceptedTodoItemId ?? turn.todoItemId;
  const todoAnchorItemId = todoAnchorId
    ? turn.items.find(
        (item) => item.kind === "tool" && item.toolCallId === todoAnchorId,
      )?.id
    : undefined;
  return (
    <ChatThreadContext.Provider value={threadId}>
    <div className="chat-turn flex min-w-0 flex-col" data-density={density}>
        {/* User message: quiet tinted block, not an SMS bubble */}
        {turn.origin === "goal" ? (
          // Wright started this run itself, so there is no message of the user's to show.
          <div className="turn-goal-continuation"><Goal size={13} strokeWidth={1.7} aria-hidden="true" />Continuing toward the goal</div>
        ) : (
          <UserMessage turn={turn} threadId={threadId} />
        )}

        {/* The narrated transcript */}
        <div className="transcript-items flex min-w-0 flex-col px-3.5">
          {transcriptEntries.map((entry, index) => entry.kind !== "item" ? (
            <InspectGroup
              key={`inspect-group:${entry.items.find((item) => item.kind === "tool")?.id}`}
              items={entry.items}
              calls={entry.items.filter((item) => item.kind === "tool").map((item) => turn.toolCalls[item.toolCallId]).filter((call): call is ToolCallState => !!call)}
              referenceClasses={referenceClasses}
              autoOpen={shouldAutoOpenInspectGroup(turn, transcriptEntries, index)}
              renderReasoning={renderGroupedReasoning}
              renderTool={entry.kind === "work-group" ? renderGroupedTool : undefined}
              detailCalls={entry.kind === "work-group" ? entry.items.flatMap((item) => {
                if (item.kind !== "tool") return [];
                const call = turn.toolCalls[item.toolCallId];
                return call?.category === "multi" ? childrenByParent.get(call.toolCallId) ?? [] : call ? [call] : [];
              }) : undefined}
            />
          ) : (
            <Item
              key={entry.item.id}
              turn={turn}
              item={entry.item}
              referenceClasses={referenceClasses}
              initiallyPresent={initialTextItems.has(`${turn.runId}:${entry.item.id}`)}
              todoCardRef={entry.item.id === todoAnchorItemId ? todoCardRef : undefined}
              autoOpen={shouldAutoOpenMultiGroup(turn, transcriptEntries, index)}
            />
          ))}
          {/* The approval itself is above the message box; here it is one quiet line, in order. */}
          {waitingApprovals.map((approval) => (
            <div key={approval.approvalId} className="transcript-activity-item">
              <ActivityRow leadingIcon={<ShieldQuestion size={14} strokeWidth={1.65} aria-hidden="true" />} label={`${approval.connect ? "Waiting for you" : "Waiting for your approval"}: ${approval.summary.title}`} active />
            </div>
          ))}
          {/* While Wright waits for an answer, that line is the status line. */}
          {turn.status === "running" && !waitingForPrevious && waitingApprovals.length === 0 && !waitingQuestion(turn) && <LiveProgressLine turn={turn} specific={stepUnshown} />}
          <WaitingForChat turn={turn} />
          <OverlapNotices turn={turn} />
        </div>

        {(turn.status === "failed" || turn.status === "indeterminate" || turn.status === "interrupted") ? (
          <div className="px-3.5">
            <RunFailureNotice turn={turn} threadId={threadId} isLatest={isLatest} repeatedRateLimit={repeatedRateLimit} />
          </div>
        ) : terminal && turn.status !== "completed" && (
          <div className="px-3.5 text-[13px] text-muted">{terminal}</div>
        )}

        {/* Footer: the turn's own controls beside what it changed.
            A running turn is owned by Stop, and a turn that yielded mid-generation
            without edits leaves no empty action row before the next message. */}
        {turn.status !== "running" && (
          !(turn.status === "completed" && !turn.hasFinal && !isLatest && turn.stats.instances === 0 && turn.stats.additions === 0 && turn.stats.deletions === 0)
        ) && (
          <div className="turn-footer px-3.5">
            <div className="turn-footer-content flex flex-wrap items-center gap-x-1 gap-y-1">
              <TurnActions turn={turn} threadId={threadId} isLatest={isLatest} />
              <TurnSummaryBar turn={turn} />
            </div>
          </div>
        )}
    </div>
    </ChatThreadContext.Provider>
  );
});
