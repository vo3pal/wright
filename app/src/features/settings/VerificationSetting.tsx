/**
 * How strictly a run must prove its work before it reports done.
 * Saved in the host store as integrations.verification.
 */
import { useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { SegmentedControl, SettingsGroup, SettingsRow } from "./SettingsControls";

type Mode = "off" | "suggest" | "require";

const HINTS: Record<Mode, string> = {
  require: "Before finishing, the agent is sent back once to playtest changed scripts and look at what it built. The end of each run says what was checked.",
  suggest: "The end of each run says what was checked, but the agent is not sent back to check the rest.",
  off: "No checks are asked for and no report is shown.",
};

export function VerificationSetting() {
  const saved = useConnectionStore((state) => state.integrations.settings.verification?.mode);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const mode: Mode = saved === "off" || saved === "suggest" ? saved : "require";
  const [error, setError] = useState<string | null>(null);

  const choose = (next: Mode) => {
    setError(null);
    void hostClient.request({ type: "set_integration", name: "verification", settings: { mode: next } })
      .then((ack) => { if (!ack.ok) setError(ack.error ?? "Wright could not save this setting."); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not save this setting."));
  };

  return (
    <SettingsGroup title="Checking its work">
      <SettingsRow label="Prove changes before finishing" hint={HINTS[mode]} keywords={["verify", "verification", "playtest", "screenshot", "report", "evidence", "check"]}>
        <SegmentedControl<Mode>
          label="Verification"
          value={mode}
          disabled={!hostAlive}
          onChange={choose}
          options={[{ value: "require", label: "Require" }, { value: "suggest", label: "Report only" }, { value: "off", label: "Off" }]}
        />
      </SettingsRow>
      {error && <p role="alert" className="settings-alert">{error}</p>}
    </SettingsGroup>
  );
}
