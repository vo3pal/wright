/**
 * Project rules: the user's own conventions for code
 * Wright writes, appended to every request. Replaces the style rules that used
 * to be hard-coded into the system prompt.
 */
import { useEffect, useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { SettingsButton, SettingsGroup } from "./SettingsControls";

const MAX_LENGTH = 4_000;
const PLACEHOLDER =
  "For example:\n- Use camelCase for locals and PascalCase for modules.\n- Put shared code in ReplicatedStorage.Shared.\n- Use --!strict in new scripts.";

export function ProjectRules() {
  const saved = useConnectionStore((state) => state.projectRules);
  const setProjectRules = useConnectionStore((state) => state.setProjectRules);
  const [value, setValue] = useState(saved);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");

  useEffect(() => {
    setValue(saved);
  }, [saved]);

  const dirty = value !== saved;

  const save = () => {
    setStatus("saving");
    void hostClient
      .request({ type: "set_project_rules", rules: value })
      .then((ack) => {
        if (!ack.ok) {
          setStatus("error");
          return;
        }
        setProjectRules(value);
        setStatus("saved");
        window.setTimeout(() => setStatus("idle"), 1_800);
      })
      .catch(() => setStatus("error"));
  };

  const revert = () => {
    setValue(saved);
    setStatus("idle");
  };

  const saving = status === "saving";

  return (
    <SettingsGroup
      title="Project rules"
      keywords={["rules", "style", "conventions", "luau", "strict", "prompt"]}
      flush
    >
      <div className="settings-card project-rules">
        <textarea
          className="project-rules-input selectable"
          value={value}
          maxLength={MAX_LENGTH}
          placeholder={PLACEHOLDER}
          aria-label="Project rules"
          rows={4}
          onChange={(event) => {
            setValue(event.target.value);
            setStatus("idle");
          }}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && dirty && !saving) {
              event.preventDefault();
              save();
            }
          }}
        />
        <div className="project-rules-footer">
          <span className={`project-rules-status ${status === "error" ? "is-problem" : ""}`} aria-live="polite">
            {status === "error"
              ? "Could not save"
              : status === "saved"
                ? "Saved"
                : `${value.length.toLocaleString()} / ${MAX_LENGTH.toLocaleString()}`}
          </span>
          {dirty && (
            <div className="project-rules-actions">
              <SettingsButton variant="ghost" size="sm" disabled={saving} onClick={revert}>
                Revert
              </SettingsButton>
              <SettingsButton variant="primary" size="sm" disabled={saving} onClick={save}>
                {saving ? "Saving…" : "Save"}
              </SettingsButton>
            </div>
          )}
        </div>
      </div>
    </SettingsGroup>
  );
}
