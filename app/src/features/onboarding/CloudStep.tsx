import { useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChartColumn, Check, Store, Upload } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore, useSetupProgress } from "@/state/onboardingStore";
import { useUiStore } from "@/state/uiStore";
import { WizardPage } from "./WizardPage";

export const DISCLOSURE = "When you ask, Wright shares game summaries with your AI and saves answers and charts in chat history.";
interface CheckedGame { game: string; owner: string; universeId: number }
export async function checkGame(projectId: string, target: "open"): Promise<CheckedGame>;
export async function checkGame(projectId: string, target: "saved"): Promise<Omit<CheckedGame, "owner">>;
export async function checkGame(projectId: string, target: "open" | "saved") {
  const ack = await hostClient.request({ type: "cloud_check", projectId, target }, 45_000);
  if (!ack.ok || !ack.data) throw new Error(ack.error || "Game access not confirmed.");
  return ack.data as CheckedGame;
}

export function useRobloxConnection() {
  const account = useConnectionStore(s => s.integrations.roblox);
  const [busy, setBusy] = useState("");
  const [message, setMessage] = useState("");
  const act = async (action: "login" | "logout" | "cancel") => {
    setMessage("");
    setBusy(action);
    try {
      if (!isTauriRuntime()) throw new Error("Sign in with Roblox in the Wright desktop app.");
      const ack = await invoke<{ revoked?: boolean }>("roblox_account", { action });
      if (ack.revoked === false) setMessage("Disconnected here. Remove Wright in Roblox Settings > Connected Apps to revoke access.");
    } catch (e) { setMessage(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(""); }
  };
  const loginLabel = account?.link ? "Sign in again" : "Sign in with Roblox";
  const hint = !account?.configured ? "Roblox sign-in is unavailable in this build."
    : account.needsReauth ? "Sign in again to allow uploads and shop changes."
    : !account.link ? "Choose which games to share on Roblox. Wright asks before each upload or shop change."
    : "Wright asks before each upload or shop change.";
  return { account, busy, message, act, hint, loginLabel };
}

const CLOUD_USES = [
  { icon: ChartColumn, text: "Player counts, retention, and Robux earnings" },
  { icon: Upload, text: "Decal, model, and audio uploads" },
  { icon: Store, text: "Game passes and developer products" },
];

export function CloudStep() {
  const { account, busy, message, act, loginLabel } = useRobloxConnection();
  const go = useOnboardingStore(s => s.go);
  const progress = useSetupProgress();
  const next = !progress.provider ? "provider" : !progress.studio ? "studio" : "done";
  const done = () => go(next);
  const login = !!account?.configured && (!account.link || !!account.needsReauth);
  const linked = !!account?.link && !account.needsReauth;
  const finish = next === "done" ? "Finish setup" : next === "provider" ? "Connect an AI" : "Connect Studio";
  const subtitle = busy === "login" ? "Choose which games to share in your browser, then return here."
    : !account?.configured ? "Roblox sign-in is unavailable in this build."
    : account.needsReauth ? "Sign in again to allow uploads and shop changes."
    : linked ? "Your Roblox account is connected."
    : "Skip this if you only want to build and playtest in Studio.";
  return <WizardPage label="Connect Roblox Cloud (optional)"
    primary={{ label: login ? loginLabel : finish, busy: !!busy,
      onClick: login ? () => void act("login") : done }}
    note={message ? { text: message, tone: "fail" } : null}
    links={busy === "login" ? <button type="button" className="ob-quiet" onClick={() => void act("cancel")}>Cancel sign-in</button>
      : login && <button type="button" className="ob-quiet" disabled={!!busy} onClick={done}>Not now</button>}>
    <div className="ob-panel-body ob-cloud">
      <div className="ob-cloud-head">
        <h2>
          {account?.link ? `Linked as ${account.name}` : "Roblox Cloud"}
          {linked && <Check className="text-pass" size={15} strokeWidth={2.4} aria-label="Connected" />}
        </h2>
        <p role="status">{subtitle}</p>
      </div>
      <ul className="ob-cloud-list">
        {CLOUD_USES.map(({ icon: Icon, text }) => (
          <li key={text}>
            <Icon size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>{text}</span>
          </li>
        ))}
      </ul>
      <p className="ob-cloud-foot">Wright asks before every upload or shop change.</p>
    </div>
  </WizardPage>;
}

export function CloudNotice({ message }: { message: string }) {
  const open = useUiStore(s => s.openSettings);
  return <div className="run-failure generator-setup-notice" role="alert">
    <div className="run-failure-body">
      <p className="run-failure-detail selectable">{message}</p>
      <button className="run-failure-button" onClick={() => open("integrations")}>Check Roblox Cloud</button>
    </div>
  </div>;
}
