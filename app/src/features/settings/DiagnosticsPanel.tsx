/**
 * Diagnostics: install versions, live bridge state, the last 50 bridge
 * events, Re-sync Studio, an exportable debug bundle and the logs folder.
 * Restart host lives beside it on the Advanced page.
 */
import { useCallback, useEffect, useState } from "react";
import { Download, FolderOpen, LoaderCircle, RefreshCw } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { SettingsButton, SettingsGroup } from "./SettingsControls";

interface DiagnosticsHost {
  appVersion?: string | null;
  hostProtocolVersion?: number;
  studioProtocolVersion?: number;
  minimumPluginVersion?: string;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  pid?: number;
  startedAt?: number;
  uptimeMs?: number;
  dataDir?: string;
}

interface Diagnostics {
  bridge?: Record<string, unknown>;
  events?: Array<{ at: number; event: string; detail?: string }>;
  logFile?: string | null;
  hostPid?: number;
  host?: DiagnosticsHost;
  logTail?: string;
  logTailTruncatedBytes?: number;
}

type DotTone = "pass" | "warn" | "fail" | null;

interface MetricSpec {
  key: string;
  label: string;
  format: (value: unknown) => string;
  tone?: (value: unknown) => DotTone;
}

function readable(value: unknown): string {
  if (typeof value !== "string" || !value) return "—";
  const words = value.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

const METRICS: MetricSpec[] = [
  {
    key: "connected",
    label: "Plugin socket",
    format: (value) => (value ? "Connected" : "Disconnected"),
    tone: (value) => (value === undefined ? null : value ? "pass" : "fail"),
  },
  {
    key: "mode",
    label: "Studio mode",
    format: readable,
  },
  {
    key: "targetVerified",
    label: "Edits allowed",
    format: (value) => (value ? "Yes" : "Paused"),
    tone: (value) => (value === undefined ? null : value ? "pass" : "warn"),
  },
  {
    key: "projectIdentitySource",
    label: "Place identity",
    format: readable,
  },
  {
    key: "pluginVersion",
    label: "Plugin version",
    format: (value) => (typeof value === "string" && value ? `v${value.replace(/^v/i, "")}` : "—"),
  },
  {
    key: "lastMessageAgoMs",
    label: "Last Studio ping",
    format: (value) => (typeof value === "number" ? `${(value / 1000).toFixed(1)} s ago` : "—"),
  },
];

function formatTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

function platformName(platform: string | undefined, arch: string | undefined): string {
  if (!platform) return "—";
  const name = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : platform;
  return arch ? `${name} ${arch}` : name;
}

function versioned(value: string | null | undefined): string {
  if (typeof value !== "string" || !value) return "—";
  return /^\d/.test(value) ? `v${value}` : value;
}

/** The desktop shell's own version, knowable even while the host is down. */
function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let live = true;
    void import("@tauri-apps/api/app")
      .then((api) => api.getVersion())
      .then((found) => { if (live) setVersion(found); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);
  return version;
}

export function DiagnosticsPanel() {
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const plugin = useStudioPluginStore((state) => state.plugin);
  const checkPlugin = useStudioPluginStore((state) => state.check);
  const appVersion = useAppVersion();
  const [data, setData] = useState<Diagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [resyncing, setResyncing] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => { void checkPlugin(); }, [checkPlugin]);

  const refresh = useCallback(() => {
    if (!hostAlive) return;
    void hostClient
      .request({ type: "get_diagnostics" })
      .then((ack) => {
        if (ack.ok) {
          setData(ack.data as Diagnostics);
          setError(null);
        } else {
          setError(ack.error ?? "Wright could not read diagnostics.");
        }
      })
      .catch((reason) =>
        setError(reason instanceof Error ? reason.message : "Wright could not read diagnostics."),
      );
  }, [hostAlive]);

  useEffect(() => {
    refresh();
    const timer = window.setInterval(refresh, 3_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const resync = () => {
    setResyncing(true);
    setNote(null);
    void hostClient
      .request({ type: "resync_studio" })
      .then((ack) => {
        const state = ack.data as { mode?: string; targetVerified?: boolean } | undefined;
        setNote(
          ack.ok
            ? `Studio reports ${state?.mode ?? "unknown"} mode; edits ${state?.targetVerified ? "allowed" : "paused"}.`
            : ack.error ?? "Re-sync failed.",
        );
        refresh();
      })
      .catch((reason) => setNote(reason instanceof Error ? reason.message : "Re-sync failed."))
      .finally(() => setResyncing(false));
  };

  /** Everything a bug report needs, in one JSON: versions, bridge state, events and the end of the host log. */
  const exportBundle = () => {
    setExporting(true);
    setNote(null);
    void hostClient
      .request({ type: "get_diagnostics", logTailBytes: 256 * 1024 })
      .then((ack) => {
        if (!ack.ok) {
          setNote(ack.error ?? "Wright could not read diagnostics.");
          return;
        }
        const full = (ack.data ?? {}) as Diagnostics;
        const connection = useConnectionStore.getState();
        const bundle = {
          exportedAt: new Date().toISOString(),
          app: {
            version: appVersion ?? full.host?.appVersion ?? null,
            userAgent: navigator.userAgent,
            desktop: isTauriRuntime(),
          },
          host: full.host ?? null,
          bridge: full.bridge ?? {},
          events: full.events ?? [],
          logFile: full.logFile ?? null,
          logTail: full.logTail ?? "",
          logTailTruncatedBytes: full.logTailTruncatedBytes ?? 0,
          connection: connection.connection,
          model: connection.model,
          provider: connection.provider,
          providerId: connection.providerId,
          providerKind: connection.providerKind,
          usage: connection.usage,
          plugin: useStudioPluginStore.getState().plugin,
        };
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = `wright-debug-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
        link.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      })
      .catch((reason) => setNote(reason instanceof Error ? reason.message : "Wright could not read diagnostics."))
      .finally(() => setExporting(false));
  };

  const openLogs = () => {
    setNote(null);
    void hostClient
      .request({ type: "open_logs_folder" })
      .then((ack) => {
        if (!ack.ok) setNote(ack.error ?? "Wright could not open the logs folder.");
      })
      .catch((reason) => setNote(reason instanceof Error ? reason.message : "Wright could not open the logs folder."));
  };

  const host = data?.host ?? {};
  const bridge = data?.bridge ?? {};
  const events = [...(data?.events ?? [])].reverse();
  const pending = typeof bridge.pendingCommands === "number" ? bridge.pendingCommands : null;
  const wrightVersion = appVersion ?? host.appVersion ?? null;
  const pluginInstalled = plugin?.version
    ? `${versioned(plugin.version)}${plugin.state === "outdated" ? " (outdated)" : plugin.state === "missing" ? " (not installed)" : ""}`
    : "—";

  return (
    <>
      <SettingsGroup
        title="Versions"
        keywords={["version", "protocol", "node", "uptime", "platform", "install", "about", "data", "folder"]}
        flush
      >
        <div className="settings-card">
          <dl className="settings-facts-grid" style={{ borderTop: 0 }}>
            <div>
              <dt>Wright</dt>
              <dd>{versioned(wrightVersion)}</dd>
            </div>
            <div>
              <dt>Host protocol</dt>
              <dd>{host.hostProtocolVersion ?? "—"}</dd>
            </div>
            <div>
              <dt>Studio protocol</dt>
              <dd>{host.studioProtocolVersion ?? "—"}</dd>
            </div>
            <div>
              <dt>Node</dt>
              <dd>{versioned(host.nodeVersion)}</dd>
            </div>
            <div>
              <dt>Plugin installed</dt>
              <dd>{pluginInstalled}</dd>
            </div>
            <div>
              <dt>Plugin required</dt>
              <dd>{host.minimumPluginVersion ? `${versioned(host.minimumPluginVersion)} or later` : "—"}</dd>
            </div>
            <div>
              <dt>Host uptime</dt>
              <dd title={host.pid ? `pid ${host.pid}` : undefined}>
                {typeof host.uptimeMs === "number" ? formatUptime(host.uptimeMs) : "—"}
              </dd>
            </div>
            <div>
              <dt>Platform</dt>
              <dd>{platformName(host.platform, host.arch)}</dd>
            </div>
          </dl>
          {host.dataDir && (
            <div className="diagnostics-log-foot">
              <span>Data folder</span>
              <span className="diagnostics-log-path selectable">{host.dataDir}</span>
            </div>
          )}
        </div>
      </SettingsGroup>

      <SettingsGroup
        title="Studio bridge"
        keywords={[
          "diagnostics",
          "telemetry",
          "events",
          "plugin socket",
          "commands in flight",
          "resync",
          "re-sync",
          "debug bundle",
          "export",
          "log",
        ]}
        flush
        action={
          <div className="diagnostics-toolbar">
            <SettingsButton size="sm" disabled={!hostAlive || resyncing} onClick={resync}>
              {resyncing ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
              {resyncing ? "Re-syncing…" : "Re-sync Studio"}
            </SettingsButton>
            <SettingsButton size="sm" disabled={!data || exporting} onClick={exportBundle}>
              {exporting ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Download size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
              {exporting ? "Exporting…" : "Export bundle"}
            </SettingsButton>
          </div>
        }
      >
        <div className="settings-card">
          {note && (
            <p className="diagnostics-note" role="status">
              {note}
            </p>
          )}
          <div className="diagnostics-metrics">
            {METRICS.map((metric) => {
              const raw = bridge[metric.key];
              const display = raw === undefined || raw === null ? "—" : metric.format(raw);
              const tone = metric.tone?.(raw) ?? null;
              return (
                <div key={metric.key} className="diagnostics-metric">
                  <div className="diagnostics-metric-label">{metric.label}</div>
                  <div className="diagnostics-metric-value" title={display}>
                    {tone && <span className={`diagnostics-metric-dot is-${tone}`} aria-hidden="true" />}
                    <span className="truncate">{display}</span>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="diagnostics-log-head">
            <span>Recent events</span>
            {pending ? <span className="tabular-nums">{pending} in flight</span> : null}
          </div>

          <div className="diagnostics-events selectable" role="log" aria-label="Recent bridge events">
            {events.length === 0 ? (
              <p className="diagnostics-empty">{error ?? "No bridge events recorded yet."}</p>
            ) : (
              events.map((entry, index) => (
                <div key={`${entry.at}-${index}`} className="diagnostics-event">
                  <span className="diagnostics-event-time">{formatTime(entry.at)}</span>
                  <span className="diagnostics-event-name">{entry.event}</span>
                  {entry.detail && <span className="diagnostics-event-detail">{entry.detail}</span>}
                </div>
              ))
            )}
          </div>

          <p className="settings-card-note">
            Export bundle downloads one JSON with the versions above, this bridge state, recent events and the end of
            the host log — attach it when reporting a problem.
          </p>

          {data?.logFile && (
            <div className="diagnostics-log-foot">
              <span>Host log</span>
              <span className="diagnostics-log-path selectable">{data.logFile}</span>
              <SettingsButton size="sm" disabled={!hostAlive} onClick={openLogs}>
                <FolderOpen size={13} strokeWidth={1.75} aria-hidden="true" />
                Open logs
              </SettingsButton>
            </div>
          )}
        </div>
      </SettingsGroup>
    </>
  );
}
