/**
 * The pill above the composer stack. It has up to two parts: the chat's goal
 * (a dartboard and how long it has run; a click opens the Goal panel), and while a task runs, what it
 * changed ("2 files changed +12 −6", numbers rolling digit by digit; a click
 * opens the Changes pane). Hidden when there is neither.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { collectChatChanges } from "@/features/chat/ChangesPanel";
import { buildScriptDiff } from "@/features/chat/cards/scriptDiff";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { useIsRunning, useThreadsStore } from "@/state/threadsStore";
import { GoalSegment } from "./GoalBar";

/** The turn the chat's current task is writing into. */
function useRunningTurn(threadId: string | null) {
  return useThreadsStore((state) => {
    if (!threadId) return undefined;
    const run = state.runs[threadId];
    if (!run) return undefined;
    const turns = state.turnsByThread[threadId];
    if (!turns?.length) return undefined;
    return (run.runId && turns.find((turn) => turn.runId === run.runId)) || turns[turns.length - 1];
  });
}

interface Slot { digit: string; previous: string | null; dir: "up" | "down"; nonce: number; animate: boolean }

/**
 * One digit position; a change slides the old digit out and the new one in.
 * A position added to a number already on screen (9 → 10) rolls in too.
 */
function DigitSlot({ digit, dir, enter }: { digit: string; dir: "up" | "down"; enter: boolean }) {
  const [slot, setSlot] = useState<Slot>(() => ({ digit, previous: null, dir, nonce: 0, animate: enter }));
  if (slot.digit !== digit) setSlot({ digit, previous: slot.digit, dir, nonce: slot.nonce + 1, animate: true });
  return <span className="roll-digit">
    {slot.previous !== null && <span key={`out-${slot.nonce}`} className={`roll-digit-face is-out is-${slot.dir}`}>{slot.previous}</span>}
    <span key={`in-${slot.nonce}`} className={`roll-digit-face ${slot.animate ? `is-in is-${slot.dir}` : ""}`}>{slot.digit}</span>
  </span>;
}

/** A number whose digits roll in the direction the value moved. */
export function RollingNumber({ value }: { value: number }) {
  const last = useRef(value);
  const dir = useRef<"up" | "down">("up");
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; }, []);
  if (value !== last.current) { dir.current = value > last.current ? "up" : "down"; last.current = value; }
  const digits = String(value).split("");
  // Keyed from the right so the ones digit stays the ones digit as the number grows.
  return <span className="roll-number" aria-hidden="true">
    {digits.map((digit, index) => <DigitSlot key={digits.length - index} digit={digit} dir={dir.current} enter={mounted.current} />)}
  </span>;
}

/** Sits above everything stacked on the composer (plan tracker, queue, notices). */
export function RunChangesPill({ threadId }: { threadId: string | null }) {
  const running = useIsRunning(threadId);
  const turn = useRunningTurn(running ? threadId : null);
  const goal = useThreadsStore((state) => threadId ? state.threads.find((thread) => thread.id === threadId)?.goal : undefined);
  const stats = useMemo(() => {
    if (!turn) return null;
    const { changes, uiTrees } = collectChatChanges([turn]);
    let add = 0;
    let del = 0;
    for (const change of changes) {
      const totals = change.scriptCard ? buildScriptDiff(change.scriptCard).totals : undefined;
      add += totals?.add ?? 0;
      del += totals?.del ?? 0;
    }
    return { count: changes.length + uiTrees.length, add, del };
  }, [turn?.cards, turn?.bulkCards]);

  const changed = running && stats && stats.count > 0 ? stats : null;
  if (!threadId || (!goal && !changed)) return null;
  return <div className="run-changes-pill" role="group" aria-label="This chat's goal and changes">
    {goal && <GoalSegment goal={goal} />}
    {goal && changed && <span className="run-pill-divider" aria-hidden="true" />}
    {changed && <button type="button" className="run-pill-segment"
      data-tooltip="Open changes"
      aria-label={`${changed.count} ${changed.count === 1 ? "file" : "files"} changed, ${changed.add} lines added, ${changed.del} removed. Open changes`}
      onClick={() => useLayoutStore.getState().showSidePanel("changes")}>
      <span className="run-changes-count"><RollingNumber value={changed.count} /><span>{changed.count === 1 ? "file" : "files"} changed</span></span>
      {/* Instance-only edits have no lines to count; the stats join once a script changes. */}
      {(changed.add > 0 || changed.del > 0) && <>
        <span className="run-changes-add text-pass">+<RollingNumber value={changed.add} /></span>
        <span className="run-changes-del text-fail">−<RollingNumber value={changed.del} /></span>
      </>}
    </button>}
  </div>;
}
