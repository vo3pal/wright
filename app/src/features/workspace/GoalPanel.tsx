/**
 * The goal of one chat as a docked panel: its objective, which can be reworded
 * and saved, where it stands, and the controls that belong to the user (pause
 * or resume, cancel). Only the agent reports a goal reached or blocked.
 */
import { useState } from "react";
import { LoaderCircle, Pause, Play, Target, X } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { formatTokens } from "@/lib/format";
import { MAX_GOAL_CHARS, type ThreadGoal } from "@/protocol/messages";
import { useComposerStore } from "@/state/composerStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import { elapsedText, goalPillText, goalStatusLine, useNow } from "@/features/composer/GoalBar";

type Action = "set" | "edit" | "pause" | "resume" | "clear";

const STATUS_LABEL: Record<ThreadGoal["status"], string> = { active: "Running", paused: "Paused", blocked: "Blocked", complete: "Reached" };

export function GoalPanel({ threadId }: { threadId: string | null }) {
  const goal = useThreadsStore((state) => threadId ? state.threads.find((thread) => thread.id === threadId)?.goal : undefined);
  if (!threadId) {
    return (
      <div className="goal-side">
        <div className="changes-pane-empty">
          <Target size={20} strokeWidth={1.5} aria-hidden="true" />
          <p>No chat open</p>
          <span>Open a chat to see its goal.</span>
        </div>
      </div>
    );
  }
  // A new chat starts with a fresh draft.
  return <GoalEditor key={threadId} threadId={threadId} goal={goal} />;
}

function GoalEditor({ threadId, goal }: { threadId: string; goal: ThreadGoal | undefined }) {
  const fallback = usePreferencesStore((state) => state.accessMode);
  const access = useComposerStore((state) => state.access[threadId]) ?? fallback;
  const now = useNow(goal?.status === "active");
  // Null while the field shows the saved objective, so a change made elsewhere shows through.
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState<Action | null>(null);
  const [error, setError] = useState<string | null>(null);

  const saved = goal?.objective ?? "";
  const text = draft ?? saved;
  const trimmed = text.trim();
  const locked = goal?.status === "complete";
  const dirty = !locked && trimmed !== saved.trim();
  const tooLong = text.length > MAX_GOAL_CHARS;
  const canSave = dirty && trimmed.length > 0 && !tooLong && !busy;

  const act = (action: Action) => {
    if (busy) return;
    setBusy(action);
    setError(null);
    const objective = action === "set" || action === "edit" ? trimmed : undefined;
    void hostClient.request({ type: "goal", threadId, action, access, ...(objective ? { objective } : {}) })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not change the goal.");
        else if (objective || action === "clear") setDraft(null);
      })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not change the goal."))
      .finally(() => setBusy(null));
  };
  const save = () => { if (canSave) act(goal ? "edit" : "set"); };
  const spinner = <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />;
  // What the agent or Wright said about it; the state itself is already in the top row.
  const note = !goal || goal.status === "active" ? null
    : goal.status === "blocked" ? goal.note ?? "It needs you."
    : goal.status === "complete" && goal.unverified ? goalStatusLine(goal)
    : goal.note ?? null;

  return (
    <div className="goal-side" aria-label="Goal for this chat">
      <div className={`goal-side-status is-${goal?.status ?? "none"}`}>
        <span className="goal-side-dot" aria-hidden="true" />
        <span>{goal ? STATUS_LABEL[goal.status] : "No goal"}</span>
        {goal && <span className="goal-side-clock">{goal.status === "active" ? goalPillText(goal, now) : `set ${elapsedText(now - goal.setAt)} ago`}</span>}
        {goal && <span className="goal-side-controls">
          {goal.status === "active" && <button type="button" className="goal-side-icon-action" aria-label="Pause goal" disabled={!!busy} onClick={() => act("pause")}>
            {busy === "pause" ? spinner : <Pause size={14} aria-hidden="true" />}
          </button>}
          {(goal.status === "paused" || goal.status === "blocked") && <button type="button" className="goal-side-icon-action" aria-label="Resume goal" disabled={!!busy} onClick={() => act("resume")}>
            {busy === "resume" ? spinner : <Play size={14} aria-hidden="true" />}
          </button>}
          <button type="button" className="goal-side-icon-action" aria-label={locked ? "Dismiss goal" : "Cancel goal"} disabled={!!busy} onClick={() => act("clear")}>
            {busy === "clear" ? spinner : <X size={14} aria-hidden="true" />}
          </button>
        </span>}
      </div>

      <textarea id={`goal-objective-${threadId}`} aria-label="Objective" className="goal-side-input selectable" value={text} readOnly={locked}
        rows={4} spellCheck
        placeholder={"What should be true when this chat is done?\nStarting it sends it as the chat's next message."}
        onChange={(event) => { setDraft(event.target.value); setError(null); }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(); }
          else if (event.key === "Escape" && dirty) { event.preventDefault(); setDraft(null); }
        }} />
      {tooLong && <p className="goal-side-hint is-error">Keep the goal under {MAX_GOAL_CHARS.toLocaleString()} characters.</p>}
      {dirty && (
        <div className="goal-side-row">
          <span className="goal-side-hint">{goal ? "ctrl+enter to save" : "ctrl+enter to start"}</span>
          {goal && <button type="button" className="goal-side-action" disabled={!!busy} onClick={() => setDraft(null)}>Discard</button>}
          <button type="button" className="goal-side-action is-primary" disabled={!canSave} onClick={save}>
            {(busy === "edit" || busy === "set") && spinner}{goal ? "Save" : "Start"}
          </button>
        </div>
      )}

      {note && <p className={`goal-side-note is-${goal!.status}`}>{note}</p>}
      {goal && goal.runs + goal.tokens > 0 && <p className="goal-side-hint">{goal.runs} {goal.runs === 1 ? "run" : "runs"}{goal.tokens > 0 ? ` · ${formatTokens(goal.tokens)} tokens` : ""}</p>}
      {error && <p role="alert" className="goal-side-hint is-error">{error}</p>}
    </div>
  );
}
