import { useEffect } from "react";
import { Check, CircleAlert, Download, LoaderCircle, Plug, RefreshCw } from "lucide-react";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useAnyRunning } from "@/state/threadsStore";
import "./studioConnection.css";

/** The installed file, for Settings: its version, where it is, and how it compares with the copy bundled with this app. */
export function PluginFileDetails() {
  const plugin = useStudioPluginStore((state) => state.plugin);
  return (
    <dl className="plugin-file-details">
      <div><dt>Plugin version</dt><dd>{plugin?.version ? `v${plugin.version}` : "Not available"}</dd></div>
      <div><dt>Plugin folder</dt><dd><code>{plugin?.pluginDirectory ?? "%LOCALAPPDATA%\\Roblox\\Plugins"}</code></dd></div>
      <div><dt>Installed file</dt><dd><code>{plugin?.installedPath ?? "No verified plugin installed"}</code></dd></div>
      <div><dt>Hash check</dt><dd>{plugin?.state === "installed" ? "Matches the bundled plugin" : plugin?.state === "outdated" ? "Different from the bundled plugin" : "No matching copy detected"}</dd></div>
      {plugin?.expectedHash && <div><dt>Expected SHA-256</dt><dd><code>{plugin.expectedHash}</code></dd></div>}
    </dl>
  );
}

export function StudioPluginCard({ showRecheck = false }: { showRecheck?: boolean }) {
  const plugin = useStudioPluginStore((state) => state.plugin);
  const checking = useStudioPluginStore((state) => state.checking);
  const installing = useStudioPluginStore((state) => state.installing);
  const error = useStudioPluginStore((state) => state.error);
  const notice = useStudioPluginStore((state) => state.notice);
  const check = useStudioPluginStore((state) => state.check);
  const install = useStudioPluginStore((state) => state.install);
  const activeRun = useAnyRunning();
  const installed = plugin?.state === "installed";
  const outdated = plugin?.state === "outdated";
  const installable = plugin?.state === "missing" || outdated;

  useEffect(() => { void check(); }, [check]);

  const label = checking ? "Checking installed plugin…" : installing ? outdated ? "Updating plugin…" : "Installing plugin…"
    : installed ? "Verified and up to date" : outdated ? "Update available" : plugin?.state === "missing" ? "Not installed" : "Plugin check unavailable";

  return (
    <div className="studio-plugin-section">
      <div className={`studio-plugin-card ${installed ? "is-installed" : ""}`}>
        <div className="studio-plugin-icon" aria-hidden="true">
          {checking || installing ? <LoaderCircle size={20} className="animate-spin" /> : installed ? <Check size={20} /> : <Plug size={20} />}
        </div>
        <div className="studio-plugin-copy">
          <p className="studio-plugin-title">Wright Studio plugin</p>
          <p role="status" aria-live="polite">{label}</p>
        </div>
        {installable && (
          <button type="button" className="studio-connection-primary studio-plugin-install" disabled={checking || installing || !!activeRun} onClick={() => void install()}>
            {installing ? <LoaderCircle size={15} className="animate-spin" /> : outdated ? <RefreshCw size={15} /> : <Download size={15} />}
            {installing ? outdated ? "Updating…" : "Installing…" : outdated ? "Update plugin" : "Install plugin"}
          </button>
        )}
        {showRecheck && !installable && (
          <button type="button" className="studio-plugin-recheck" disabled={checking || installing} onClick={() => void check()} aria-label="Check Studio plugin again">
            <RefreshCw size={16} className={checking ? "animate-spin" : ""} />
          </button>
        )}
      </div>
      {error && <p className="studio-connection-feedback needs-attention" role="alert"><CircleAlert size={16} />{error}</p>}
      {notice && <p className="studio-plugin-notice" role="status" aria-live="polite">{notice}</p>}
      {activeRun && installable && <p className="studio-plugin-notice">Finish or stop your current task to install the plugin.</p>}
    </div>
  );
}
