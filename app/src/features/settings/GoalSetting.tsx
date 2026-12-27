/**
 * How many runs in a row Wright may start by itself for one /goal before it
 * pauses and waits. Saved in the host store as integrations.goal.
 */
import { useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { SegmentedControl, SettingsGroup, SettingsRow } from "./SettingsControls";

// The control holds text; the setting is saved as a number.
const CHOICES = ["5", "10", "25", "50"] as const;
type Cap = (typeof CHOICES)[number];
const DEFAULT_CAP: Cap = "25";

export function GoalSetting() {
  const saved = useConnectionStore((state) => state.integrations.settings.goal?.maxRuns);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const cap: Cap = CHOICES.find((choice) => Number(choice) === saved) ?? DEFAULT_CAP;
  const [error, setError] = useState<string | null>(null);

  const choose = (next: Cap) => {
    setError(null);
    void hostClient.request({ type: "set_integration", name: "goal", settings: { maxRuns: Number(next) } })
      .then((ack) => { if (!ack.ok) setError(ack.error ?? "Wright could not save this setting."); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not save this setting."));
  };

  return (
    <SettingsGroup title="Goals">
      <SettingsRow
        label="Runs in a row for one goal"
        hint={`After /goal, Wright starts the next run itself until the agent reports the goal reached. It pauses after ${cap} runs without a message from you, after a run that does nothing new, when you press Stop, and when a run fails. It never starts when the app opens.`}
        keywords={["goal", "autonomous", "continue", "unattended", "runs", "limit", "cap"]}
      >
        <SegmentedControl<Cap>
          label="Runs in a row for one goal"
          value={cap}
          disabled={!hostAlive}
          onChange={choose}
          options={CHOICES.map((value) => ({ value, label: value }))}
        />
      </SettingsRow>
      {error && <p role="alert" className="settings-alert">{error}</p>}
    </SettingsGroup>
  );
}
