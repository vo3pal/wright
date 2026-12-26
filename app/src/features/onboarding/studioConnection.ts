import type { ConnectionState } from "@/protocol/messages";
import { connectedPlaceName, meaningfulName } from "@/features/shell/sidebarModel";

/** Keep connection recovery copy consistent across setup, chat, and settings. */
export function studioConnectionPresentation(
  connection: ConnectionState,
  hostAlive: boolean,
  hasConnectedOnce = false,
) {
  if (!hostAlive) {
    return {
      title: "Restore the Studio connection",
      description: "Wright’s connection service has stopped. Restart it to reconnect to your place.",
      statusLabel: "Connection unavailable",
      detail: null,
      attention: true,
      settingsSection: "advanced" as const,
    };
  }

  if (connection.status === "rejected") {
    return {
      title: "Studio couldn’t connect",
      description: connection.info?.rejection?.code === "plugin_update_required"
        ? "Update the Studio plugin, then restart Studio to reconnect."
        : "Check the Studio plugin connection to get your place back into Wright.",
      statusLabel: "Connection needs attention",
      detail: connection.info?.rejection?.reason ?? "Check the plugin in Studio, then try connecting again.",
      attention: true,
      settingsSection: "studio" as const,
    };
  }

  if (connection.status === "standby") {
    return {
      title: "Waiting for Roblox Studio",
      description: "Keep your place open. The Studio plugin is on standby and will retry automatically.",
      statusLabel: "Studio on standby",
      detail: connection.info?.rejection?.reason ?? null,
      attention: false,
      settingsSection: "studio" as const,
    };
  }

  if (connection.status === "connected") {
    return {
      title: "Roblox Studio connected",
      description: "Your place is connected and ready to work on.",
      statusLabel: "Studio connected",
      detail: null,
      attention: false,
      settingsSection: "studio" as const,
    };
  }

  return {
    title: hasConnectedOnce ? "Reconnect Roblox Studio" : "Connect Roblox Studio",
    description: hasConnectedOnce
      ? "Connect your place to continue building with Wright."
      : "Open any place in Studio to start building with Wright.",
    statusLabel: "Waiting for Studio",
    detail: null,
    attention: false,
    settingsSection: "studio" as const,
  };
}

export type StudioMenuTone = "connected" | "waiting" | "error";

/**
 * The account menu's Studio row: a dot, the status, one quiet line and the
 * Studio mode. Versions go in its tooltip; the rest is in Studio settings.
 */
export function studioMenuSummary(connection: ConnectionState, hostAlive: boolean, placeLabel?: string) {
  const presentation = studioConnectionPresentation(connection, hostAlive);
  const status = hostAlive ? connection.status : "unavailable";
  // A disconnected Studio can leave its last place behind; only a live one is named.
  const info = status === "connected" || status === "standby" ? connection.info : null;
  const place = info ? placeLabel || connectedPlaceName(info) : null;
  const waitingOther = status === "connected" && info?.otherStudioWaiting ? info.otherStudioWaiting : null;
  const otherName = waitingOther ? (meaningfulName(waitingOther.placeName) || (waitingOther.placeId > 0 ? "another published place" : "another Studio window")) : null;
  const connectedDetail = place && otherName ? `${place} · ${otherName} standing by` : place;
  const tone: StudioMenuTone = status === "connected" ? "connected" : status === "unavailable" || status === "rejected" ? "error" : "waiting";
  return {
    tone,
    title: presentation.statusLabel,
    detail: status === "unavailable" ? "Restart it from recovery settings"
      : presentation.detail ?? connectedDetail ?? (status === "standby" ? "It will retry on its own" : status === "disconnected" ? "Open a place in Studio and Wright picks it up" : null),
    mode: status === "connected" ? info?.mode || null : null,
    versions: status === "connected" && info
      ? [info.studioVersion && `Studio ${info.studioVersion}`, info.pluginVersion && `Plugin ${info.pluginVersion}`].filter(Boolean).join(" · ") || null
      : null,
    settingsSection: presentation.settingsSection,
  };
}
