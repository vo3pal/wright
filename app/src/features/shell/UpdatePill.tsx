import { ArrowDownToLine, LoaderCircle, RotateCw } from "lucide-react";
import { useUpdaterStore } from "@/features/updates/updaterStore";
import { updatePillPresentation } from "@/features/updates/updaterModel";

/**
 * Top-right blue pill inside the main chat header (or Settings chrome):
 * - "Update available" when a signed update is ready to download
 * - "Updating 42%" with a live progress fill while downloading
 * - "Restart to update vX.Y.Z" once downloaded and verified
 */
export function UpdatePill() {
  const status = useUpdaterStore((s) => s.status);
  const availableVersion = useUpdaterStore((s) => s.availableVersion);
  const percent = useUpdaterStore((s) => s.percent);
  const download = useUpdaterStore((s) => s.download);
  const install = useUpdaterStore((s) => s.install);

  const view = updatePillPresentation({ status, availableVersion, percent });
  if (!view.visible) return null;

  const interactive = view.action !== "none";
  const handleClick = () => {
    if (view.action === "download") void download();
    else if (view.action === "install") void install();
  };

  return (
    <button
      type="button"
      className={`update-pill is-${status}`}
      title={view.title}
      aria-label={view.title}
      disabled={!interactive}
      onClick={handleClick}
    >
      {status === "downloading" && view.progress !== null && (
        <span
          className="update-pill-fill"
          style={{ width: `${view.progress}%` }}
          aria-hidden="true"
        />
      )}
      <span className="update-pill-content">
        {status === "available" && <ArrowDownToLine size={12} strokeWidth={2.1} aria-hidden="true" />}
        {(status === "downloading" || status === "installing") && (
          <LoaderCircle size={12} strokeWidth={2.1} className="animate-spin" aria-hidden="true" />
        )}
        {status === "ready" && <RotateCw size={12} strokeWidth={2.1} aria-hidden="true" />}
        <span className="update-pill-label">{view.label}</span>
      </span>
    </button>
  );
}
