import { useEffect, useState } from "react";
import { Play, Square } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";

/**
 * Studio is in a playtest, including one started with Studio's own Play
 * button. Edits are paused until it ends, so the way out sits right above the
 * composer instead of only inside a playtest card the agent may never create.
 */
export function StudioPlaytestNotice({ projectId }: { projectId: string | undefined }) {
  // Only the chat's own place: a playtest in another place does not pause this chat.
  const connection = useConnectionStore((s) => s.connection);
  const mode = connection.status === "connected" && connection.info?.projectKey === projectId ? connection.info?.mode : undefined;
  const playing = mode === "play" || mode === "run";
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!playing) {
      setStopping(false);
      setError(null);
    }
  }, [playing]);

  if (!playing) return null;

  const stop = () => {
    if (stopping) return;
    setStopping(true);
    setError(null);
    void hostClient.request({ type: "stop_playtest" })
      .then((ack) => {
        if (!ack.ok) {
          setStopping(false);
          setError(ack.error ?? "Studio could not stop this playtest.");
        }
      })
      .catch((reason) => {
        setStopping(false);
        setError(reason instanceof Error ? reason.message : "Studio could not stop this playtest.");
      });
  };

  return (
    <div role="status" aria-label="Studio playtest">
      <div className="shelf-row">
        <span className="shelf-icon" aria-hidden="true"><Play size={12} /></span>
        <span className="shelf-text">
          Studio is playtesting ({mode === "play" ? "Play" : "Run"}). Edits are paused until it stops.
        </span>
        <button type="button" className="shelf-action" disabled={stopping} onClick={stop}>
          <Square size={10} aria-hidden="true" /><span>{stopping ? "Stopping…" : "Stop playtest"}</span>
        </button>
      </div>
      {error && <div role="alert" className="shelf-note text-fail">{error}</div>}
    </div>
  );
}
