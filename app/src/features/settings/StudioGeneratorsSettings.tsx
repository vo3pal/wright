/**
 * Roblox's generators (meshes, materials, animations) run through the MCP
 * server built into Roblox Studio, which the user switches on in Studio.
 * Wright cannot switch it on; this group says whether it reaches the place
 * Wright is working in, and gives the clicks when it does not.
 */
import { useEffect, useState } from "react";
import { LoaderCircle, RefreshCw } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { STUDIO_MCP_STEPS } from "@/features/chat/presentation/generatorSetup";
import type { StudioMcpStatus } from "@/protocol/messages";
import { useConnectionStore } from "@/state/connectionStore";
import { SettingsButton, SettingsGroup, SettingsRow, StatusBadge } from "./SettingsControls";

type Tone = "pass" | "warn" | "fail" | "muted";
const BADGES: Record<StudioMcpStatus["state"], { tone: Tone; label: string }> = {
  connected: { tone: "pass", label: "Connected" },
  off: { tone: "warn", label: "Not connected" },
  not_set_up: { tone: "warn", label: "Not set up" },
  other_place: { tone: "warn", label: "Another place" },
  no_place: { tone: "muted", label: "Place unknown" },
  unavailable: { tone: "muted", label: "Unavailable" },
  error: { tone: "fail", label: "Error" },
};
/** States the clicks in Studio would fix. */
const NEEDS_STEPS = new Set<StudioMcpStatus["state"]>(["off", "not_set_up"]);
/** The check starts Studio's server, so one answer serves every part of Settings for a while. */
const FRESH_MS = 30_000;

let cached: { status: StudioMcpStatus; key: string; at: number } | null = null;
let running: Promise<StudioMcpStatus> | null = null;

function askHost(key: string): Promise<StudioMcpStatus> {
  // The server is given 20 s to find Studio, twice when a running one has to be replaced.
  running ??= hostClient.request({ type: "studio_mcp_status" }, 60_000)
    .then((ack) => {
      const status = ack.data as StudioMcpStatus | undefined;
      if (!ack.ok || !status?.state) throw new Error(ack.error ?? "Wright could not check Studio's MCP server.");
      cached = { status, key, at: Date.now() };
      return status;
    })
    .finally(() => { running = null; });
  return running;
}

export function StudioGeneratorsSettings() {
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const connection = useConnectionStore((state) => state.connection);
  // The answer depends on which place Wright's plugin is in.
  const key = `${connection.status}:${connection.info?.placeId ?? ""}:${connection.info?.placeName ?? ""}`;
  const [status, setStatus] = useState<StudioMcpStatus | null>(cached?.key === key ? cached.status : null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const check = () => {
    setChecking(true);
    setError(null);
    void askHost(key)
      .then(setStatus)
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setChecking(false));
  };

  useEffect(() => {
    if (!hostAlive) return;
    if (cached && cached.key === key && Date.now() - cached.at < FRESH_MS) {
      setStatus(cached.status);
      return;
    }
    check();
    // Checked again only when the connected place changes.
  }, [hostAlive, key]);

  const badge = status ? BADGES[status.state] : null;
  const hint = error
    ?? status?.detail
    ?? (hostAlive ? "Checking whether Studio's MCP server reaches this place. This can take 20 seconds." : "Wright's host is not running, so this cannot be checked.");

  return (
    <SettingsGroup
      title="Roblox generators"
      keywords={["mcp", "mcp server", "assistant", "generate", "generator", "mesh", "material", "animation", "connect"]}
    >
      <SettingsRow
        label="Studio's MCP server"
        hint={hint}
        keywords={["meshes", "materials", "animations", "enable studio as mcp server"]}
        footer={status && NEEDS_STEPS.has(status.state) && !error ? (
          <div className="settings-steps">
            <p>Wright generates meshes, materials and animations through it. To connect it:</p>
            <ol>
              {STUDIO_MCP_STEPS.map((step) => <li key={step}>{step}</li>)}
              <li>Come back here and press Check again.</li>
            </ol>
          </div>
        ) : undefined}
      >
        {error
          ? <StatusBadge tone="fail" dot>Check failed</StatusBadge>
          : badge
            ? <StatusBadge tone={badge.tone} dot>{badge.label}</StatusBadge>
            : <StatusBadge tone="muted">{hostAlive ? "Checking…" : "Unknown"}</StatusBadge>}
        <SettingsButton size="sm" disabled={checking || !hostAlive} onClick={check}>
          {checking
            ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            : <RefreshCw size={13} strokeWidth={1.75} aria-hidden="true" />}
          {checking ? "Checking…" : "Check again"}
        </SettingsButton>
      </SettingsRow>
    </SettingsGroup>
  );
}
