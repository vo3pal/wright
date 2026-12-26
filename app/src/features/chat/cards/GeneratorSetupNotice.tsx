/** Shown under a generator's failed row when Studio's MCP server is not connected to the place. */
import { AlertCircle, Settings } from "lucide-react";
import { useUiStore } from "@/state/uiStore";
import type { ToolCallState } from "@/state/turnReducer";
import { generatorSetupProblem } from "../presentation/generatorSetup";

export function GeneratorSetupNotice({ call }: { call: ToolCallState }) {
  const openSettings = useUiStore((state) => state.openSettings);
  const problem = generatorSetupProblem(call);
  if (!problem) return null;
  return (
    <div className="run-failure generator-setup-notice" role="alert">
      <AlertCircle size={15} strokeWidth={1.75} className="run-failure-icon" aria-hidden="true" />
      <div className="run-failure-body">
        <p className="run-failure-title">{problem.title}</p>
        <p className="run-failure-detail selectable">{problem.detail}</p>
        <div className="run-failure-actions">
          <button type="button" className="run-failure-button" onClick={() => openSettings("studio")}>
            <Settings size={13} strokeWidth={1.75} />Check in Settings
          </button>
        </div>
      </div>
    </div>
  );
}
