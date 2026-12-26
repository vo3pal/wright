/**
 * The three things setup needs: model provider, Studio
 * plugin and Studio connection, each with a live check mark and a few words
 * of state. Settings shows it with a way to the providers; the in-pane card
 * shows it read-only beside "Continue setup".
 */
import { ArrowRight, Check, Circle } from "lucide-react";
import { useConnectionStore } from "@/state/connectionStore";
import { useSetupProgress } from "@/state/onboardingStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { connectedPlaceName } from "@/features/shell/sidebarModel";
import { pluginStepLine } from "./onboardingModel";

type Step = { key: string; label: string; done: boolean; detail: string; action?: { label: string; onClick: () => void } };

export function SetupChecklist({ readOnly = false }: { readOnly?: boolean }) {
  const providerError = useConnectionStore((state) => state.providerError);
  const provider = useConnectionStore((state) => state.provider);
  const connection = useConnectionStore((state) => state.connection);
  const projects = useThreadsStore((state) => state.projects);
  const plugin = useStudioPluginStore((state) => state.plugin);
  const checking = useStudioPluginStore((state) => state.checking);
  const installing = useStudioPluginStore((state) => state.installing);
  const openSettings = useUiStore((state) => state.openSettings);
  const progress = useSetupProgress();

  const steps: Step[] = [
    {
      key: "provider",
      label: "Model provider",
      done: progress.provider,
      detail: progress.provider ? provider : providerError || "Not connected",
      action: progress.provider || readOnly ? undefined : { label: providerError ? "Fix" : "Connect", onClick: () => openSettings("providers") },
    },
    {
      key: "plugin",
      label: "Studio plugin",
      done: progress.plugin,
      detail: pluginStepLine({
        state: progress.plugin ? "installed" : plugin?.state ?? null,
        version: plugin?.state === "installed" ? plugin.version : null,
        checking,
        installing,
      }),
    },
    {
      key: "studio",
      label: "Roblox Studio",
      done: progress.studio,
      detail: progress.studio ? connectedPlaceName(connection.info, projects) || "Connected"
        : connection.status === "standby" ? "On standby"
          : connection.status === "rejected" ? connection.info?.rejection?.reason ?? "Blocked"
            : "Not open",
    },
  ];

  return (
    <div className="setup-checklist" aria-label="Setup checklist">
      <ol>
        {steps.map((step) => (
          <li key={step.key} className={step.done ? "is-done" : ""}>
            <span className="setup-checklist-mark" aria-hidden="true">
              {step.done ? <Check size={12} strokeWidth={2.4} /> : <Circle size={12} strokeWidth={1.75} />}
            </span>
            <span className="setup-checklist-copy">
              <span className="setup-checklist-label">{step.label}<span className="sr-only">{step.done ? ", done" : ", not done"}</span></span>
              <span className="setup-checklist-detail">{step.detail}</span>
            </span>
            {step.action && (
              <button type="button" className="setup-checklist-action" onClick={step.action.onClick}>
                {step.action.label}<ArrowRight size={12} />
              </button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
