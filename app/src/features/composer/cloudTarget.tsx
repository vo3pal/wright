import { useState } from "react";
import { create } from "zustand";
import type { QueueEntry } from "@/protocol/messages";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { checkGame, DISCLOSURE } from "@/features/onboarding/CloudStep";
import { meaningfulName, projectName } from "@/features/shell/sidebarModel";
import "./dock/dock.css";

type Selection = NonNullable<QueueEntry["cloud"]>;
export const useCloudTargets = create<Record<string, Selection | undefined>>(() => ({}));

/** This is an explicit choice, not a fallback when a Studio connection drops. */
export function CloudPicker({ threadId, projectId, onPick }: {
  threadId: string | null; projectId?: string; onPick?: (target: Selection) => void;
}) {
  const account = useConnectionStore(s => s.integrations.roblox);
  const projects = useThreadsStore(s => s.projects);
  const open = useUiStore(s => s.openSettings);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  if (!account?.configured) return null;
  if (!account.link) return <button className="shelf-action cloud-signin" onClick={() => open("integrations")}>Sign in with Roblox</button>;
  const choices = projects.filter(p => p.universeId && p.placeId && (!threadId || p.id === projectId));
  if (!choices.length) return null;
  const game = choices.find(p => p.id === (threadId ? projectId : selected));
  const choose = async () => {
    if (!game || !account.link) return;
    setBusy(true);
    setError("");
    try {
      const check = await checkGame(game.id, "saved");
      if (check.universeId !== game.universeId || useConnectionStore.getState().integrations.roblox?.link !== account.link) {
        throw new Error("The game or account changed. Choose it again.");
      }
      const target = { projectId: game.id, universeId: check.universeId, link: account.link };
      if (threadId) useCloudTargets.setState({ [threadId]: target });
      else onPick?.(target);
    } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  };
  return <div className="cloud-select">
    {!threadId && <select aria-label="Saved game" disabled={busy} value={selected} onChange={e => { setSelected(e.target.value); setError(""); }}>
      <option value="">Choose a saved game</option>
      {choices.map(p => {
        const title = projectName(p);
        const sub = meaningfulName(p.placeName);
        return <option key={p.id} value={p.id}>{title}{sub && sub !== title ? ` (${sub})` : ""}</option>;
      })}
    </select>}
    <button className="shelf-action" disabled={!game || busy} onClick={() => void choose()}>
      {busy ? "Checking access..." : `Ask about ${game ? projectName(game) : "a game"} in Cloud`}
    </button>
    {game && <span className="cloud-disclosure">Linked as {account.name}. {DISCLOSURE}</span>}
    {error && <span role="alert">{error}</span>}
  </div>;
}

export function CloudLabel({ name, onExit }: { name: string; onExit: () => void }) {
  return <div className="shelf-row">
    <span className="shelf-text" title={DISCLOSURE}>{name} &middot; Cloud only (read only)</span>
    <button className="shelf-action" onClick={onExit}>Leave Cloud</button>
  </div>;
}
