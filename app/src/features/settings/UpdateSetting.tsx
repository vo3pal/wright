import { LoaderCircle, RotateCw } from "lucide-react";
import { isTauriRuntime } from "@/lib/tauri";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useUpdaterStore } from "@/features/updates/updaterStore";
import { formatVersionTag, updateSettingsSummary } from "@/features/updates/updaterModel";
import { SettingsButton, SettingsGroup, SettingsRow, Toggle } from "./SettingsControls";

export function UpdateSetting() {
  const autoDownloadUpdates = usePreferencesStore((s) => s.autoDownloadUpdates);
  const setPreference = usePreferencesStore((s) => s.setPreference);
  const status = useUpdaterStore((s) => s.status);
  const currentVersion = useUpdaterStore((s) => s.currentVersion);
  const availableVersion = useUpdaterStore((s) => s.availableVersion);
  const percent = useUpdaterStore((s) => s.percent);
  const error = useUpdaterStore((s) => s.error);
  const lastCheckedAt = useUpdaterStore((s) => s.lastCheckedAt);
  const check = useUpdaterStore((s) => s.check);
  const download = useUpdaterStore((s) => s.download);
  const install = useUpdaterStore((s) => s.install);

  const versionTag = formatVersionTag(currentVersion) || "v0.1.0";
  const summary = updateSettingsSummary({
    status,
    currentVersion,
    availableVersion,
    percent,
    error,
    lastCheckedAt,
  });
  const desktop = isTauriRuntime();

  const onToggleAutoDownload = (enabled: boolean) => {
    setPreference("autoDownloadUpdates", enabled);
    if (enabled && status === "available") {
      void download({ silent: true });
    }
  };

  return (
    <SettingsGroup title="Updates" keywords={["update", "updates", "auto-update", "version", "release", "restart"]}>
      <SettingsRow
        label={`Wright ${versionTag}`}
        hint={summary}
      >
        {status === "ready" ? (
          <SettingsButton size="sm" variant="primary" onClick={() => void install()}>
            <RotateCw size={13} aria-hidden="true" />
            Restart to update
          </SettingsButton>
        ) : status === "available" ? (
          <SettingsButton size="sm" variant="primary" onClick={() => void download()}>
            Download {formatVersionTag(availableVersion)}
          </SettingsButton>
        ) : (
          <SettingsButton
            size="sm"
            disabled={(!desktop && !availableVersion && status !== "idle") || status === "checking" || status === "downloading" || status === "installing"}
            onClick={() => void check()}
          >
            {(status === "checking" || status === "downloading" || status === "installing") && (
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            )}
            {status === "checking"
              ? "Checking…"
              : status === "downloading"
                ? percent !== null
                  ? `Downloading ${percent}%`
                  : "Downloading…"
                : status === "installing"
                  ? "Restarting…"
                  : "Check for updates"}
          </SettingsButton>
        )}
      </SettingsRow>
      <SettingsRow
        label="Auto-update Wright & Studio plugin"
        hint="Download signed Wright updates in the background and automatically update an installed Studio plugin when Wright updates."
      >
        <Toggle
          checked={autoDownloadUpdates}
          onChange={onToggleAutoDownload}
          label="Auto-update Wright & Studio plugin"
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
