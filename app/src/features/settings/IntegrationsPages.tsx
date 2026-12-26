/**
 * Settings page for optional integrations and their saved credentials.
 * Each integration adds its own controls here when it ships. A saved vault key
 * that no control on the page manages is listed on its own, so it can always
 * be removed.
 */
import { useEffect, useState } from "react";
import { secretClient } from "@/bridge/secrets";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { OpenCloudSettings } from "./OpenCloudSettings";
import { SettingsButton, SettingsGroup, SettingsPage, SettingsRow } from "./SettingsControls";

/** Saved keys nothing else on the page manages, by name. Values never reach this window. */
export function SavedKeys() {
  const hostSecrets = useConnectionStore((state) => state.integrations.secrets);
  const [names, setNames] = useState<string[]>(hostSecrets);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const desktop = isTauriRuntime();

  // The vault is the source of truth; the host's list covers the browser preview.
  useEffect(() => {
    if (!desktop) {
      setNames(hostSecrets);
      return;
    }
    let live = true;
    void secretClient
      .status()
      .then((saved) => {
        if (live) setNames(saved);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [desktop, hostSecrets]);

  const remove = (name: string) => {
    setBusy(name);
    setError(null);
    void secretClient
      .clear(name)
      .then(setNames)
      .catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))
      .finally(() => setBusy(null));
  };

  if (names.length === 0) return null;

  return (
    <SettingsGroup
      title="Other saved keys"
      keywords={["vault", "credentials", "credential manager", "secrets", "api key"]}
    >
      {names.map((name) => (
        <SettingsRow key={name} label={name}>
          <SettingsButton variant="danger" size="sm" disabled={!desktop || busy !== null} onClick={() => remove(name)}>
            {busy === name ? "Removing…" : "Remove"}
          </SettingsButton>
        </SettingsRow>
      ))}
      {error && (
        <div className="settings-row-divider px-4 py-2.5">
          <p role="alert" className="text-[12px] text-fail">{error}</p>
        </div>
      )}
    </SettingsGroup>
  );
}

export function ExtensionsPage() {
  return (
    <SettingsPage
      title="Extensions"
      keywords={["integrations", "open cloud", "upload", "assets", "api key"]}
    >
      <OpenCloudSettings />
      <SavedKeys />
    </SettingsPage>
  );
}
