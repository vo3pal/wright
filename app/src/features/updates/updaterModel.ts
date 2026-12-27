/**
 * Pure presentation and transition rules for Wright's auto-updater.
 * Kept free of Tauri and DOM globals so it can be verified directly by smoke tests.
 */

export type UpdateStatus =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "ready"
  | "installing";

export interface UpdateSnapshot {
  status: UpdateStatus;
  currentVersion: string | null;
  availableVersion: string | null;
  percent: number | null;
  error: string | null;
  lastCheckedAt: number | null;
}

export type UpdatePillAction = "download" | "install" | "none";

export interface UpdatePillView {
  visible: boolean;
  label: string;
  title: string;
  progress: number | null;
  action: UpdatePillAction;
  busy: boolean;
}

export function formatVersionTag(version: string | null | undefined): string {
  const trimmed = (version ?? "").trim().replace(/^v/i, "");
  return trimmed ? `v${trimmed}` : "";
}

export function clampPercent(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function shouldAutoDownloadUpdate(autoDownloadUpdates: boolean, status: UpdateStatus): boolean {
  return autoDownloadUpdates && status === "available";
}

/** Auto-update an already-installed Studio plugin when Wright ships a newer bundled copy; never silently install if missing. */
export function shouldAutoUpdatePlugin(autoDownloadUpdates: boolean, pluginState: string | null | undefined): boolean {
  return autoDownloadUpdates && pluginState === "outdated";
}

export function updatePillPresentation(snapshot: Pick<UpdateSnapshot, "status" | "availableVersion" | "percent">): UpdatePillView {
  const tag = formatVersionTag(snapshot.availableVersion);
  switch (snapshot.status) {
    case "available":
      return {
        visible: Boolean(tag),
        label: "Update available",
        title: tag ? `Download Wright ${tag}` : "Download update",
        progress: null,
        action: "download",
        busy: false,
      };
    case "downloading": {
      const pct = clampPercent(snapshot.percent);
      const label = pct !== null ? `Updating ${pct}%` : "Updating…";
      return {
        visible: true,
        label,
        title: tag ? `Downloading Wright ${tag}` : "Downloading update",
        progress: pct,
        action: "none",
        busy: true,
      };
    }
    case "ready":
      return {
        visible: true,
        label: tag ? `Restart to update ${tag}` : "Restart to update",
        title: tag ? `Restart Wright to install ${tag}` : "Restart Wright to install update",
        progress: 100,
        action: "install",
        busy: false,
      };
    case "installing":
      return {
        visible: true,
        label: "Restarting…",
        title: tag ? `Installing Wright ${tag}` : "Installing update",
        progress: 100,
        action: "none",
        busy: true,
      };
    default:
      return {
        visible: false,
        label: "",
        title: "",
        progress: null,
        action: "none",
        busy: false,
      };
  }
}

export function updateSettingsSummary(snapshot: UpdateSnapshot): string {
  const tag = formatVersionTag(snapshot.availableVersion);
  switch (snapshot.status) {
    case "checking":
      return "Checking for updates…";
    case "available":
      return tag ? `Wright ${tag} is available to download.` : "A newer version of Wright is available.";
    case "downloading": {
      const pct = clampPercent(snapshot.percent);
      if (pct !== null) {
        return tag ? `Downloading Wright ${tag} (${pct}%)…` : `Downloading update (${pct}%)…`;
      }
      return tag ? `Downloading Wright ${tag}…` : "Downloading update…";
    }
    case "ready":
      return tag
        ? `Wright ${tag} is downloaded and verified. Restart to finish updating.`
        : "Update downloaded and verified. Restart to finish updating.";
    case "installing":
      return "Closing host and starting installer…";
    default:
      if (snapshot.error) return snapshot.error;
      if (snapshot.lastCheckedAt) return "You're on the latest version of Wright.";
      return "Checks GitHub Releases for signed Wright updates.";
  }
}
