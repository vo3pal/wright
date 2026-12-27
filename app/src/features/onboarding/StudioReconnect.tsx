/**
 * Returning-user connection screen. Someone who has connected before does not
 * need the setup checklist again: show which game they were in, what Wright is
 * waiting for, one action that fits the state, and a way back into recent work.
 */
import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, CircleAlert, Download, LoaderCircle, RefreshCw } from "lucide-react";
import { isDemoHostEnabled } from "@/bridge/demoMode";
import { openStudio } from "@/bridge/studioApp";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useAnyRunning, useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { isUntitledPlace, projectName } from "@/features/shell/sidebarModel";
import { studioConnectionPresentation } from "./studioConnection";

const RECENT_LIMIT = 4;

function age(timestamp: number, now = Date.now()) {
  const minutes = Math.floor(Math.max(0, now - timestamp) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

type Tone = "waiting" | "attention" | "error";

export function StudioReconnect({ onOpenHelp }: { onOpenHelp: () => void }) {
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const bridgeError = useConnectionStore((state) => state.bridgeError);
  const plugin = useStudioPluginStore((state) => state.plugin);
  const checking = useStudioPluginStore((state) => state.checking);
  const installing = useStudioPluginStore((state) => state.installing);
  const pluginError = useStudioPluginStore((state) => state.error);
  const notice = useStudioPluginStore((state) => state.notice);
  const install = useStudioPluginStore((state) => state.install);
  const check = useStudioPluginStore((state) => state.check);
  const activeRun = useAnyRunning();
  const projects = useThreadsStore((state) => state.projects);
  const threads = useThreadsStore((state) => state.threads);
  const selectThread = useThreadsStore((state) => state.selectThread);
  const setSurface = useUiStore((state) => state.setSurface);
  const openSettings = useUiStore((state) => state.openSettings);
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);

  useEffect(() => { void check(); }, [check]);
  useEffect(() => { setSwitchError(null); }, [connection.status, hostAlive]);

  const presentation = studioConnectionPresentation(connection, hostAlive, true);
  const lastProject = useMemo(() => [...projects].sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)[0], [projects]);
  const projectsById = useMemo(() => new Map(projects.map((project) => [project.id, project])), [projects]);
  const recent = useMemo(() => threads.filter((thread) => !thread.archived).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, RECENT_LIMIT), [threads]);

  const outdated = plugin?.state === "outdated";
  const missing = plugin?.state === "missing";
  const needsPlugin = hostAlive && (outdated || missing);

  const status: { tone: Tone; label: string } =
    !hostAlive ? { tone: "error", label: "Connection service stopped" }
      : connection.status === "rejected" ? { tone: "error", label: "Connection blocked" }
        : outdated ? { tone: "attention", label: "Plugin update ready" }
          : missing ? { tone: "attention", label: "Plugin not installed" }
            : notice && plugin?.state === "installed" ? { tone: "attention", label: isDemoHostEnabled()
              ? "Preview only: no plugin files changed" : "Save your place and restart Studio" }
              : { tone: "waiting", label: connection.status === "standby" ? "Studio on standby" : "Waiting for Studio" };

  const goToStudio = () => {
    if (switching) return;
    setSwitching(true);
    setSwitchError(null);
    // Brings an open Studio forward, and starts one that is closed.
    void openStudio()
      .catch((error: unknown) => setSwitchError(error instanceof Error ? error.message : String(error)))
      .finally(() => setSwitching(false));
  };

  const primary = !hostAlive
    ? <button type="button" className="reconnect-primary" onClick={() => openSettings("advanced")}>Recovery settings</button>
    : needsPlugin
      ? <button type="button" className="reconnect-primary" disabled={checking || installing || !!activeRun} onClick={() => void install()}>
        {installing ? <LoaderCircle size={14} className="animate-spin" /> : outdated ? <RefreshCw size={14} /> : <Download size={14} />}
        {installing ? outdated ? "Updating…" : "Installing…" : outdated ? "Update plugin" : "Install plugin"}
      </button>
      : isTauriRuntime() || isDemoHostEnabled()
        ? <button type="button" className="reconnect-primary" disabled={switching} onClick={goToStudio}>
          {switching ? <LoaderCircle size={14} className="animate-spin" /> : <ArrowUpRight size={14} />}Open Studio
        </button>
        : null;

  const feedback = switchError ?? bridgeError ?? pluginError;

  return (
    <section className="reconnect" aria-label="Reconnect Roblox Studio">
      <h1 className="reconnect-title">{lastProject && !isUntitledPlace(lastProject) ? projectName(lastProject) : "Welcome back"}</h1>
      <div className={`reconnect-status is-${status.tone}`} role="status" aria-live="polite">
        <span className="reconnect-status-dot" aria-hidden />{status.label}
      </div>
      {hostAlive && connection.status === "rejected" && <p className="reconnect-note">{presentation.detail}</p>}

      <div className="reconnect-actions">
        {primary}
        <button type="button" className="reconnect-secondary" aria-label="Connection help" onClick={onOpenHelp}>Help</button>
      </div>
      {activeRun && needsPlugin && <p className="reconnect-note">Finish or stop the current task to change the plugin.</p>}
      {feedback && <p className="reconnect-note is-error" role="alert"><CircleAlert size={13} />{feedback}</p>}

      {recent.length > 0 && <div className="reconnect-recent">
        <h2>Recent</h2>
        <ul>
          {recent.map((thread) => {
            const project = projectsById.get(thread.projectId);
            return <li key={thread.id}>
              <button type="button" onClick={() => { selectThread(thread.id); setSurface({ kind: "chat" }); }}>
                <span className="reconnect-recent-title">{thread.title || "Untitled chat"}</span>
                {project && project.id !== lastProject?.id && !isUntitledPlace(project) && <span className="reconnect-recent-meta">{projectName(project)}</span>}
                <span className="reconnect-recent-age">{age(thread.updatedAt)}</span>
              </button>
            </li>;
          })}
        </ul>
      </div>}
    </section>
  );
}
