import { LoaderCircle } from "lucide-react";
import type { ProviderSummary } from "@/bridge/providers";
import { SettingsButton } from "../SettingsControls";
import { ProviderMark, ProviderStatusText } from "./ProviderMark";
import { providerDefinition, providerStatus, providerTitle, type ProviderRowStatus } from "./providerCatalog";

/**
 * One connection in the list: its mark, its name, and what can be done with
 * it. Setting it up happens in a dialog, so the list never changes shape.
 */
export function ProviderRow({
  summary,
  status: explicitStatus,
  selecting,
  disabled,
  onOpen,
  onUse,
}: {
  summary: ProviderSummary;
  /** Overrides `providerStatus(summary)` when a local CLI check is still pending. */
  status?: ProviderRowStatus;
  /** This row is being switched to right now. */
  selecting: boolean;
  /** Nothing on the page can change: a task is running, or another action is in flight. */
  disabled: boolean;
  onOpen: () => void;
  onUse: () => void;
}) {
  const item = providerDefinition(summary.kind);
  const status = explicitStatus ?? providerStatus(summary);
  const title = providerTitle(summary);
  const action = status === "none" ? "Connect" : status === "signin" ? "Sign in" : "Manage";

  return (
    <li className="provider-row">
      <ProviderMark provider={item} />
      <span className="provider-row-name">
        <span>{title}</span>
        {item.recommended && <span className="provider-recommended">Recommended</span>}
      </span>
      {(status === "active" || status === "signin" || status === "checking" || status === "check_error") && (
        <ProviderStatusText status={status} />
      )}
      {status === "connected" && (
        <SettingsButton size="sm" disabled={disabled} onClick={onUse} aria-label={`Use ${title}`}>
          {selecting && <LoaderCircle size={12} className="animate-spin" aria-hidden="true" />}
          Use
        </SettingsButton>
      )}
      <SettingsButton size="sm" onClick={onOpen} aria-label={`${action} ${title}`}>
        {action}
      </SettingsButton>
    </li>
  );
}
