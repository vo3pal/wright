/**
 * What hangs from the microphone when dictation cannot simply start: the
 * speech model's one-time download, or a problem and the way out of it.
 */
import { CircleAlert, Mic } from "lucide-react";
import { Popover } from "@/ui/Popover";
import { formatMegabytes, problemCopy, type VoiceAction, type VoiceProblem } from "./voiceModel";
import { useVoiceStore, voice, type VoiceTarget } from "./voiceStore";
import "./voice.css";

function Actions({ children }: { children: React.ReactNode }) {
  return <div className="voice-pop-actions">{children}</div>;
}

function PopButton({ primary, onClick, children }: { primary?: boolean; onClick: () => void; children: React.ReactNode }) {
  return <button type="button" className={`voice-pop-button ${primary ? "is-primary" : "is-quiet"}`} onClick={onClick}>{children}</button>;
}

function Heading({ problem, children }: { problem?: boolean; children: React.ReactNode }) {
  return <h2 className="voice-pop-title">
    {problem ? <CircleAlert size={15} strokeWidth={1.9} aria-hidden="true" /> : <Mic size={15} strokeWidth={1.9} aria-hidden="true" />}
    <span>{children}</span>
  </h2>;
}

function Problem({ problem, target }: { problem: VoiceProblem; target: VoiceTarget }) {
  const copy = problemCopy(problem);
  const act = (action: VoiceAction) => {
    if (action === "retry") { voice.dismiss(); void voice.start(target); }
    else if (action === "download") { voice.showSetup(target.composerId); void voice.download(); }
    else void voice.openSettings(action === "microphone-settings" ? "microphone" : "sound");
  };
  return <div role={problem.kind === "silent" || problem.kind === "nothing" ? "status" : "alert"}>
    <Heading problem>{copy.title}</Heading>
    <p className="voice-pop-body">{copy.body}</p>
    <Actions>
      {copy.alternative && <PopButton onClick={() => act(copy.alternative!)}>{copy.alternativeLabel}</PopButton>}
      {copy.action ? <PopButton primary onClick={() => act(copy.action!)}>{copy.actionLabel}</PopButton>
        : <PopButton primary onClick={voice.dismiss}>Close</PopButton>}
    </Actions>
  </div>;
}

/** The speech model: not here yet, on its way, stuck, or just arrived. */
function Setup({ target }: { target: VoiceTarget }) {
  const model = useVoiceStore((state) => state.model);
  const size = formatMegabytes(model.totalBytes);
  if (model.downloading) {
    const fraction = model.totalBytes > 0 ? model.receivedBytes / model.totalBytes : 0;
    return <div>
      <Heading>Downloading the speech model</Heading>
      <div className="voice-progress" role="progressbar" aria-label="Speech model download" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.floor(fraction * 100)}>
        <span style={{ width: `${fraction * 100}%` }} />
      </div>
      <p className="voice-progress-label"><span>{formatMegabytes(model.receivedBytes).replace(" MB", "")} of {size}</span><span>{Math.floor(fraction * 100)}%</span></p>
      <p className="voice-pop-body">You can keep working. The microphone shows how far it is.</p>
      <Actions>
        <PopButton onClick={() => void voice.cancelDownload()}>Stop download</PopButton>
        <PopButton primary onClick={voice.dismiss}>Hide</PopButton>
      </Actions>
    </div>;
  }
  if (model.problem) return <Problem problem={model.problem} target={target} />;
  if (model.ready) {
    return <div role="status">
      <Heading>The speech model is ready</Heading>
      <p className="voice-pop-body">Click the microphone or press Ctrl Shift M, then talk. Your words go into the message, and nothing is sent until you send it.</p>
      <Actions>
        <PopButton onClick={voice.dismiss}>Close</PopButton>
        <PopButton primary onClick={() => { voice.dismiss(); void voice.start(target); }}>Start dictating</PopButton>
      </Actions>
    </div>;
  }
  const resumes = model.receivedBytes > 0;
  return <div>
    <Heading>Dictate your messages</Heading>
    <p className="voice-pop-body">Wright turns speech into text on this PC with a small speech model, so nothing you say leaves your computer. It understands English.</p>
    <p className="voice-pop-fact">{resumes ? `${formatMegabytes(model.receivedBytes)} of ${size} already downloaded.` : `One download of ${size}.`}</p>
    <Actions>
      <PopButton onClick={voice.dismiss}>Not now</PopButton>
      <PopButton primary onClick={() => void voice.download()}>{resumes ? "Resume download" : "Download"}</PopButton>
    </Actions>
  </div>;
}

export function VoicePopover({ composerId, draftKey, anchor }: VoiceTarget & { anchor: HTMLElement | null }) {
  const notice = useVoiceStore((state) => state.notice?.composerId === composerId ? state.notice : null);
  const target = { composerId, draftKey };
  return (
    <Popover open={notice !== null} onClose={voice.dismiss} anchor={anchor} width={312} align="end" label="Dictation" className="composer-popover voice-popover">
      {notice?.problem ? <Problem problem={notice.problem} target={target} /> : <Setup target={target} />}
    </Popover>
  );
}
