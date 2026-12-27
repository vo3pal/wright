/**
 * The right of the composer's toolbar while dictation runs: cancel, a
 * scrolling waveform with the time, and done. It takes the place of the
 * model, the context ring, the microphone and Send.
 */
import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle, X } from "lucide-react";
import { CHUNK_S, MAX_RECORDING_S, formatElapsed } from "./voiceModel";
import { voice, voiceMeter, type VoicePhase } from "./voiceStore";

const BAR = 2;
const PITCH = 3;
/** The time turns to a warning this long before the recording stops itself. */
const ENDING_S = 20;

function Waveform({ frozen }: { frozen: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    const still = frozen || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let frame = 0;
    const colour = getComputedStyle(canvas).color;
    const draw = () => {
      const ratio = window.devicePixelRatio || 1;
      const { clientWidth: width, clientHeight: height } = canvas;
      if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
        canvas.width = Math.round(width * ratio);
        canvas.height = Math.round(height * ratio);
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);
      context.fillStyle = colour;
      const { levels, count, at } = voiceMeter;
      // Between chunks the bars glide left, so a new one slides in instead of popping up.
      const glide = still || count === 0 ? 1 : Math.min(1, (performance.now() - at) / (CHUNK_S * 1000));
      for (let i = 0; i * PITCH < width + PITCH; i += 1) {
        const index = count - 1 - i;
        const level = index >= 0 && i < levels.length ? levels[index % levels.length]! : 0;
        const barHeight = Math.max(2, Math.round(level * height));
        context.globalAlpha = level < 0.03 ? 0.4 : 1;
        context.beginPath();
        context.roundRect(width - (i + glide) * PITCH, (height - barHeight) / 2, BAR, barHeight, 1);
        context.fill();
      }
      if (!frozen) frame = window.requestAnimationFrame(draw);
    };
    draw();
    return () => window.cancelAnimationFrame(frame);
  }, [frozen]);
  return <canvas ref={ref} className="voice-wave" aria-hidden="true" />;
}

export function VoiceRecorder({ phase, startedAt, doneKey }: {
  phase: VoicePhase;
  startedAt: number;
  /** The key that finishes: the one that would otherwise send. */
  doneKey: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (phase !== "recording") return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [phase]);
  const elapsed = startedAt ? (now - startedAt) / 1000 : 0;
  const transcribing = phase === "transcribing";

  return (
    <div className={`voice-recorder is-${phase}`} role="group" aria-label="Dictation">
      <button type="button" className="voice-cancel" aria-label="Cancel dictation" data-tooltip="Cancel (Esc)" onClick={() => voice.cancel()}>
        <X size={15} strokeWidth={1.9} aria-hidden="true" />
      </button>
      <Waveform frozen={transcribing} />
      {transcribing
        ? <span className="voice-status shimmer-text">Transcribing…</span>
        : <span className={`voice-time ${elapsed >= MAX_RECORDING_S - ENDING_S ? "is-ending" : ""}`}
            data-tooltip={elapsed >= MAX_RECORDING_S - ENDING_S ? `Stops at ${formatElapsed(MAX_RECORDING_S)}` : undefined}>
            {phase === "recording" ? formatElapsed(elapsed) : ""}
          </span>}
      <button type="button" className="composer-send voice-done" aria-label="Finish dictation" data-tooltip={`Done (${doneKey})`}
        disabled={phase !== "recording"} onClick={() => void voice.finish()}>
        {transcribing ? <LoaderCircle size={15} className="animate-spin" /> : <Check size={16} strokeWidth={2.2} />}
      </button>
      <span className="sr-only" role="status">
        {phase === "recording" ? `Recording. Press ${doneKey} to finish, or Escape to cancel.`
          : transcribing ? "Turning speech into text." : "Opening the microphone."}
      </span>
    </div>
  );
}
