/**
 * The composer's microphone: starts dictation into this composer's message.
 * It is also where the speech model's download shows (a ring round the glyph)
 * and what the dictation popover hangs from.
 */
import { useEffect, useState } from "react";
import { Mic } from "lucide-react";
import { usePreferencesStore } from "@/state/preferencesStore";
import { VoicePopover } from "./VoicePopover";
import { useVoiceStore, voice } from "./voiceStore";

const RING_RADIUS = 12.5;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

export function VoiceButton({ composerId, draftKey, onBeforeStart }: {
  composerId: string;
  draftKey: string;
  /** The button is about to take focus from the message box: the moment to remember its caret. */
  onBeforeStart: () => void;
}) {
  const shown = usePreferencesStore((state) => state.showVoiceButton);
  const available = useVoiceStore((state) => state.available);
  const downloading = useVoiceStore((state) => state.model.downloading);
  const percent = useVoiceStore((state) => state.model.totalBytes > 0 ? Math.floor((state.model.receivedBytes / state.model.totalBytes) * 100) : 0);
  const elsewhere = useVoiceStore((state) => state.session !== null && state.session.composerId !== composerId);
  const open = useVoiceStore((state) => state.notice?.composerId === composerId);
  // State, not a ref: a problem can be waiting when the button first appears, and its popover needs the button.
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  useEffect(() => { void voice.init(); }, []);

  if (!shown || available === false) return null;
  const label = elsewhere ? "Dictation is running in another chat" : downloading ? `Downloading the speech model, ${percent}%` : "Dictate";
  return <>
    <button ref={setAnchor} type="button" aria-label={label} aria-haspopup="dialog" aria-expanded={open} aria-disabled={elsewhere || undefined}
      data-tooltip={elsewhere || downloading ? label : "Dictate (Ctrl Shift M)"}
      className={`voice-trigger ${open ? "is-open" : ""} ${downloading ? "is-downloading" : ""}`}
      onPointerDown={onBeforeStart}
      onClick={() => {
        if (elsewhere) return;
        if (open) voice.dismiss();
        else if (downloading) voice.showSetup(composerId);
        else void voice.start({ composerId, draftKey });
      }}>
      {downloading && <svg className="voice-trigger-ring" viewBox="0 0 28 28" aria-hidden="true">
        <circle className="voice-trigger-ring-track" cx="14" cy="14" r={RING_RADIUS} />
        <circle className="voice-trigger-ring-fill" cx="14" cy="14" r={RING_RADIUS} strokeDasharray={RING_LENGTH} strokeDashoffset={RING_LENGTH * (1 - percent / 100)} />
      </svg>}
      <Mic size={16} strokeWidth={1.8} aria-hidden="true" />
    </button>
    <VoicePopover composerId={composerId} draftKey={draftKey} anchor={anchor} />
  </>;
}
