import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Square } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useThreadsStore } from "@/state/threadsStore";

/**
 * Stop is an acknowledgement-driven action, not a cosmetic stream toggle.
 * The host may still need to stop a dispatched Studio command, so this keeps
 * the control in a truthful "Stopping…" state until the active run ends.
 */
export function StopTaskButton({
  threadId,
  className,
  iconSize = 12,
  iconOnly = false,
}: {
  threadId: string;
  className: string;
  iconSize?: number;
  iconOnly?: boolean;
}) {
  const runId = useThreadsStore((state) => state.runs[threadId] ? state.runs[threadId]!.runId ?? "preparing" : null);
  const running = runId !== null;
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestVersion = useRef(0);

  useEffect(() => {
    // Ignore a late acknowledgement from a run that has already finished.
    requestVersion.current += 1;
    setStopping(false);
    setError(null);
  }, [runId, threadId]);

  const stop = () => {
    if (stopping || !running) return;
    const version = requestVersion.current + 1;
    requestVersion.current = version;
    setStopping(true);
    setError(null);
    void hostClient
      .request({ type: "stop", threadId })
      .then((ack) => {
        if (version !== requestVersion.current) return;
        if (!ack.ok) {
          setStopping(false);
          setError(ack.error ?? "Wright could not stop this task.");
        }
      })
      .catch((reason) => {
        if (version !== requestVersion.current) return;
        setStopping(false);
        setError(reason instanceof Error ? reason.message : "Wright could not stop this task.");
      });
  };

  return (
    <span className={iconOnly ? "composer-stop-slot" : "flex min-w-0 flex-col items-end gap-1"}>
      <button
        type="button"
        disabled={!running || stopping}
        onClick={stop}
        aria-label={stopping ? "Stopping the current task" : "Stop the current task"}
        aria-busy={stopping}
        className={className}
      >
        {stopping ? <LoaderCircle size={iconSize} className="animate-spin" /> : <Square size={iconSize} strokeWidth={1.75} fill={iconOnly ? "currentColor" : "none"} />}
        {!iconOnly && (stopping ? "Stopping…" : "Stop")}
      </button>
      {error && (
        <span role="alert" className={iconOnly ? "composer-stop-error" : "max-w-64 text-right text-[11px] leading-4 text-fail"}>
          {error}
        </span>
      )}
    </span>
  );
}
