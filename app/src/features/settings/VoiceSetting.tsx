import { useEffect, useState } from "react";
import { formatMegabytes, problemCopy } from "@/features/voice/voiceModel";
import { useVoiceStore, voice } from "@/features/voice/voiceStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { SettingsButton, SettingsRow, Toggle } from "./SettingsControls";

/** Dictation, as two rows of the Composer group: the microphone button, and the speech model's files. */
export function VoiceSetting() {
  const shown = usePreferencesStore((state) => state.showVoiceButton);
  const setPreference = usePreferencesStore((state) => state.setPreference);
  const available = useVoiceStore((state) => state.available);
  const model = useVoiceStore((state) => state.model);
  const recording = useVoiceStore((state) => state.session !== null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { void voice.init(); }, []);
  if (available === false) return null;

  const size = formatMegabytes(model.totalBytes);
  const percent = model.totalBytes > 0 ? Math.floor((model.receivedBytes / model.totalBytes) * 100) : 0;
  const failure = error ?? (model.problem ? problemCopy(model.problem).body : null);
  const state = model.downloading ? `Downloading, ${percent}% of ${size}.`
    : model.ready ? `Downloaded (${size}). Speech is turned into text on this PC and never leaves it. English only.`
    : `Not downloaded. Dictation needs one download of ${size}; speech is then turned into text on this PC. English only.`;
  const remove = () => {
    setError(null);
    void voice.removeModel().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Wright could not remove the speech model."));
  };

  return <>
    <SettingsRow label="Dictation button" hint="Show the microphone beside Send. Ctrl Shift M starts and finishes dictation."
      keywords={["voice", "microphone", "speech", "dictate", "dictation", "talk"]}>
      <Toggle checked={shown} label="Dictation button" onChange={(value) => setPreference("showVoiceButton", value)} />
    </SettingsRow>
    <SettingsRow label="Speech model" hint={failure ? <span className="text-fail">{failure}</span> : state}
      keywords={["voice", "microphone", "speech", "dictation", "model", "download", "Moonshine", "offline"]}>
      {model.downloading ? <SettingsButton size="sm" onClick={() => void voice.cancelDownload()}>Stop download</SettingsButton>
        : model.ready ? <SettingsButton size="sm" disabled={recording} onClick={remove}>Remove</SettingsButton>
        : <SettingsButton size="sm" onClick={() => { setError(null); void voice.download(); }}>{model.receivedBytes > 0 ? "Resume download" : "Download"}</SettingsButton>}
    </SettingsRow>
  </>;
}
