import { useState } from "react";
import { hostClient } from "@/bridge/client";
import { useConnectionStore } from "@/state/connectionStore";
import { SegmentedControl, SettingsGroup, SettingsRow, Toggle } from "./SettingsControls";

const GENERATORS = {
  auto: "Wright chooses per image using connected plans. GPT Image suits transparent icons and precise layouts; Nano Banana suits scenes and reference-based edits.",
  chatgpt: "Uses your ChatGPT subscription. Supports transparent backgrounds and up to five reference images.",
  antigravity: "Uses your signed-in Antigravity CLI and Google plan. Supports up to three references; the background may be opaque.",
};
type Generator = keyof typeof GENERATORS;

export function ImagesSetting() {
  const saved = useConnectionStore((state) => state.integrations.settings.images);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const on = saved?.anyModel !== false;
  const provider: Generator = saved?.provider === "auto" || saved?.provider === "antigravity" ? saved.provider : "chatgpt";
  const [error, setError] = useState<string | null>(null);

  const choose = (settings: { anyModel?: boolean; provider?: Generator }) => {
    setError(null);
    void hostClient.request({ type: "set_integration", name: "images", settings: { ...saved, ...settings } })
      .then((ack) => { if (!ack.ok) setError(ack.error ?? "Wright could not save this setting."); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not save this setting."));
  };

  return (
    <SettingsGroup title="Images">
      <SettingsRow label="Image generator" hint={GENERATORS[provider]} keywords={["auto", "GPT Image", "Nano Banana", "Antigravity", "image", "generator"]}>
        <SegmentedControl<Generator> label="Image generator" value={provider} disabled={!hostAlive} onChange={(value) => choose({ provider: value })}
          options={[{ value: "auto", label: "Auto" }, { value: "chatgpt", label: "GPT Image" }, { value: "antigravity", label: "Nano Banana" }]} />
      </SettingsRow>
      <SettingsRow label="Generate images on any model" hint="When off, only chats on the image generator's own provider can generate pictures." keywords={["image", "images", "picture", "pictures", "icon", "icons", "generate", "chatgpt", "subscription", "connect"]}>
        <Toggle checked={on} label="Generate images on any model" disabled={!hostAlive} onChange={(value) => choose({ anyModel: value })} />
      </SettingsRow>
      {error && <p role="alert" className="settings-alert">{error}</p>}
    </SettingsGroup>
  );
}
