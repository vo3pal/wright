import { useEffect, useRef, useState } from "react";
import { CornerDownRight, LoaderCircle, Trash2 } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { QueueEntry } from "@/protocol/messages";
import { IconButton } from "@/ui/IconButton";

export function QueuedMessage({ entry, canSendNow, waitingFor }: {
  entry: QueueEntry; canSendNow: boolean; waitingFor: string;
}) {
  const [busy, setBusy] = useState<"send" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const act = async (action: "send" | "remove") => {
    if (busy) return;
    setBusy(action); setError(null);
    let accepted = false;
    try {
      const ack = await hostClient.request({
        type: action === "send" ? "send_queued_now" : "cancel_queued", queueId: entry.queueId,
      });
      accepted = ack.ok;
      if (!ack.ok && mounted.current) setError(ack.error ?? "That queued message could not be updated.");
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : "That queued message could not be updated.");
    } finally { if (mounted.current && !accepted) setBusy(null); }
  };
  const waiting = entry.status === "waiting_for_project";
  return <div>
    <div className="shelf-row">
      <span className="shelf-icon" aria-hidden="true"><CornerDownRight size={13} /></span>
      <span className="shelf-text">{entry.origin === "goal" ? "Continue toward the goal" : [[entry.command ? `/${entry.command}` : "", entry.text].filter(Boolean).join(" "), entry.attachments?.length
        ? `${entry.attachments.length} attached file${entry.attachments.length === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ")}</span>
      <button type="button" className="shelf-action" disabled={!!busy || !canSendNow}
        aria-busy={busy === "send"} onClick={() => void act("send")}>
        {busy === "send" ? <LoaderCircle size={12} className="animate-spin" /> : <CornerDownRight size={12} />}
        <span>{busy === "send" ? "Sending…" : "Send now"}</span>
      </button>
      <IconButton size="sm" className="shelf-icon-action" label={entry.origin === "goal" ? "Remove this run and pause the goal" : "Remove queued message"}
        disabled={!!busy} aria-busy={busy === "remove"} onClick={() => void act("remove")}>
        {busy === "remove" ? <LoaderCircle size={12} className="animate-spin" /> : <Trash2 size={12} />}
      </IconButton>
    </div>
    {entry.cloud ? <p className="shelf-note">{waiting ? "Linked game unavailable. Remove and resend with the correct account." : "Cloud only - read only"}</p>
      : waiting && <p className="shelf-note">Waiting for {waitingFor} to connect in Studio</p>}
    {error && <p role="alert" className="shelf-note text-fail">{error}</p>}
  </div>;
}
