import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { SettingsButton, SettingsGroup, SettingsRow } from "./SettingsControls";
import { useRobloxConnection } from "@/features/onboarding/CloudStep";

interface UploadFile { name: string; bytes: number }

const message = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

function folderSummary(files: UploadFile[] | null): string {
  if (!files || files.length === 0) return "Only files in this folder can be uploaded.";
  const names = files.slice(0, 3).map((file) => file.name).join(", ");
  const more = files.length - 3;
  return `${files.length} file${files.length === 1 ? "" : "s"}: ${names}${more > 0 ? ` and ${more} more` : ""}`;
}

export function OpenCloudSettings() {
  const desktop = isTauriRuntime();
  const cloud = useRobloxConnection();
  const [files, setFiles] = useState<UploadFile[] | null>(null);
  const [busy, setBusy] = useState<"folder" | "files" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadFiles = () => {
    setBusy((current) => current ?? "files");
    void hostClient
      .request({ type: "get_upload_files" })
      .then((ack) => {
        const data = ack.data as { files?: UploadFile[] } | undefined;
        if (ack.ok && Array.isArray(data?.files)) setFiles(data.files);
      })
      .catch(() => {})
      .finally(() => setBusy((current) => (current === "files" ? null : current)));
  };
  useEffect(loadFiles, []);

  const run = (kind: NonNullable<typeof busy>, action: () => Promise<void>) => {
    setBusy(kind);
    setError(null);
    void action()
      .catch((reason) => setError(message(reason)))
      .finally(() => setBusy(null));
  };

  const openFolder = () =>
    run("folder", async () => {
      const ack = await hostClient.request({ type: "open_uploads_folder" });
      if (!ack.ok) throw new Error(ack.error ?? "Wright could not open the uploads folder.");
    });

  return (
    <SettingsGroup
      title="Roblox Cloud"
      keywords={["open cloud", "analytics", "earnings", "feedback", "funnel", "shop", "game pass", "developer product", "upload", "asset", "decal", "model", "audio", "sign in", "creator", "group"]}
    >
      <SettingsRow label={cloud.account?.link ? `Linked as ${cloud.account.name}` : "Roblox account"} hint={cloud.hint}>
        {cloud.account?.link && <SettingsButton size="sm" variant="ghost" disabled={!desktop || !!cloud.busy}
          onClick={() => void cloud.act("logout")}>{cloud.busy === "logout" ? "Disconnecting..." : "Disconnect"}</SettingsButton>}
        {cloud.account?.configured && <SettingsButton disabled={!desktop || (!!cloud.busy && cloud.busy !== "login")}
          onClick={() => void cloud.act(cloud.busy === "login" ? "cancel" : "login")}>
          {cloud.busy === "login" ? "Cancel sign-in" : cloud.loginLabel}
        </SettingsButton>}
      </SettingsRow>
      <SettingsRow label="Uploads folder" hint={folderSummary(files)}>
        <SettingsButton
          size="sm"
          variant="ghost"
          className="is-icon"
          disabled={busy !== null}
          onClick={loadFiles}
          aria-label="Refresh the file list"
          title="Refresh the file list"
        >
          <RefreshCw size={13} className={busy === "files" ? "animate-spin" : undefined} aria-hidden="true" />
        </SettingsButton>
        <SettingsButton size="sm" disabled={busy !== null} onClick={openFolder}>
          Open folder
        </SettingsButton>
      </SettingsRow>

      {(error || cloud.message) && (
        <div className="settings-row-divider px-4 py-2.5">
          <p role="alert" className="text-[12px] text-fail">{error || cloud.message}</p>
        </div>
      )}
    </SettingsGroup>
  );
}
