/**
 * How readily Wright asks the user a question (ask_user) instead of choosing
 * itself. Saved in the host store as integrations.questions.
 */
import { useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { SegmentedControl, SettingsGroup, SettingsRow } from "./SettingsControls";

type Mode = "off" | "needed" | "eager";

const HINTS: Record<Mode, string> = {
  needed: "Wright asks only when a choice is yours to make and no tool can find the answer. The question appears above the message box and the task waits for you.",
  eager: "As above, and before a large or loosely described build Wright first asks a few questions about scope and style.",
  off: "Wright never stops to ask. It chooses something reasonable and says what it chose.",
};

export function QuestionsSetting() {
  const saved = useConnectionStore((state) => state.integrations.settings.questions?.mode);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const mode: Mode = saved === "off" || saved === "eager" ? saved : "needed";
  const [error, setError] = useState<string | null>(null);

  const choose = (next: Mode) => {
    setError(null);
    void hostClient.request({ type: "set_integration", name: "questions", settings: { mode: next } })
      .then((ack) => { if (!ack.ok) setError(ack.error ?? "Wright could not save this setting."); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not save this setting."));
  };

  return (
    <SettingsGroup title="Questions">
      <SettingsRow label="Ask me before deciding" hint={HINTS[mode]} keywords={["question", "questions", "ask", "clarify", "choose", "options", "interrupt"]}>
        <SegmentedControl<Mode>
          label="Questions"
          value={mode}
          disabled={!hostAlive}
          onChange={choose}
          options={[{ value: "needed", label: "When needed" }, { value: "eager", label: "Before big builds" }, { value: "off", label: "Off" }]}
        />
      </SettingsRow>
      {error && <p role="alert" className="settings-alert">{error}</p>}
    </SettingsGroup>
  );
}
