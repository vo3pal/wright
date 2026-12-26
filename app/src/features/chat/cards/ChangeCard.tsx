import { memo, useEffect, useRef, useState } from "react";
import { Crosshair, LoaderCircle } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useChatProjectId } from "../ChatContext";
import { ClassIcon } from "@/lib/classIcon";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import { Badge } from "@/ui/Badge";
import { IconButton } from "@/ui/IconButton";
import type { ChangeCard } from "@/state/turnReducer";
import { ArtifactFrame } from "../components/ArtifactFrame";
import { ScriptChangeCard } from "./ScriptChangeCard";
import { StudioLink } from "../components/StudioLink";
import { ToolErrorNotice } from "../components/ToolErrorNotice";
import { studioPathName } from "../presentation/toolErrorPresentation";

/** Bound draft rendering to one paint per 60ms; final evidence paints immediately. */
function useDisplayedDraft(latest: ChangeCard): ChangeCard {
  const [shown, setShown] = useState(latest);
  const shownRef = useRef(latest);
  const latestRef = useRef(latest);
  const timerRef = useRef<number | null>(null);
  const lastCommitRef = useRef(performance.now());
  latestRef.current = latest;
  useEffect(() => {
    const commit = (next: ChangeCard) => {
      if (shownRef.current === next) return;
      shownRef.current = next;
      lastCommitRef.current = performance.now();
      setShown(next);
    };
    const clearTimer = () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = null;
    };
    if (latest.status !== "drafting" || shownRef.current.status !== "drafting") {
      clearTimer(); commit(latest); return;
    }
    const remaining = 60 - (performance.now() - lastCommitRef.current);
    if (remaining <= 0) { clearTimer(); commit(latest); }
    else if (timerRef.current === null) timerRef.current = window.setTimeout(() => {
      timerRef.current = null; commit(latestRef.current);
    }, remaining);
  }, [latest]);
  useEffect(() => () => { if (timerRef.current !== null) window.clearTimeout(timerRef.current); }, []);
  return latest.status === "drafting" ? shown : latest;
}

export function ChangeCardView({ card, referenceClasses }: { card: ChangeCard; referenceClasses?: ReadonlyMap<string, string> }) {
  const displayed = useDisplayedDraft(card);
  return displayed.isScript
    ? <ScriptChangeCard card={displayed} referenceClasses={referenceClasses} />
    : <InstanceChangeCard card={displayed} referenceClasses={referenceClasses} />;
}

const InstanceChangeCard = memo(function InstanceChangeCard({ card, referenceClasses }: { card: ChangeCard; referenceClasses?: ReadonlyMap<string, string> }) {
  const projectId = useChatProjectId();
  const defaultView = usePreferencesStore((state) => state.changeCardDefault);
  const saved = useChatUiStore((state) => state.activities[card.activityId]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const [selectionError, setSelectionError] = useState<string>();
  const [selecting, setSelecting] = useState(false);
  const live = card.status === "drafting" || card.status === "active";
  const open = saved?.open ?? (card.status !== "failed" && (card.status === "drafting" || defaultView !== "collapsed"));
  const path = card.displayPath ?? card.path;
  const deleted = card.deleted && card.status === "done";
  const canSelect = !deleted && card.status !== "failed" && (!card.isNew || card.status === "done");
  const iconClass = card.className && card.className !== "Instance" ? card.className : referenceClasses?.get(card.path) ?? "";
  const selectInStudio = async () => {
    if (selecting) return;
    setSelecting(true); setSelectionError(undefined);
    try {
      const ack = await hostClient.request({ type: "select_instance", path: card.path, ...(projectId ? { projectId } : {}) });
      if (!ack.ok) setSelectionError(ack.error ?? "Studio could not select this item.");
    } catch (error) { setSelectionError(error instanceof Error ? error.message : "Studio could not select this item."); }
    finally { setSelecting(false); }
  };
  const phase = card.status === "drafting" ? "Writing…" : card.status === "active" ? "Applying…"
    : card.status === "failed" ? card.indeterminate ? "Unconfirmed" : "Failed"
    : card.deleted ? "Deleted" : card.skipped ? "Skipped" : undefined;
  return <ArtifactFrame
    leadingIcon={iconClass && iconClass !== "Instance" ? <ClassIcon className={iconClass} size={14} /> : undefined}
    glyph="bulk"
    interactiveTitle
    className={card.status === "failed" ? "is-failed" : ""}
    title={<StudioLink path={card.path} disabled={!canSelect} className={deleted ? "line-through" : ""}>{studioPathName(path)}</StudioLink>}
    status={phase ? <span className={live ? "shimmer-text" : card.status === "failed" ? "text-fail" : undefined}>{phase}</span> : undefined}
    open={open} onToggle={() => updateActivity(card.activityId, { open: !open })}
    actions={<>
      {card.warnings.length > 0 && <Badge tone="warn">{card.warnings.length} warning{card.warnings.length === 1 ? "" : "s"}</Badge>}
      {card.isNew && !card.deleted && !card.skipped && <Badge tone="pass">new</Badge>}
      {card.indeterminate && <Badge tone="warn">unconfirmed</Badge>}
      {!live && canSelect && <IconButton label={selecting ? "Selecting in Studio" : "Select in Studio"} size="sm" disabled={selecting} aria-busy={selecting} onClick={() => void selectInStudio()}>{selecting ? <LoaderCircle size={13} className="animate-spin" /> : <Crosshair size={13} />}</IconButton>}
    </>}
  >{open && <>
    {card.reparented && <div className="px-3 py-1.5 text-[11px] text-muted">Moved from {card.reparented.from}</div>}
    {(card.properties.length > 0 || card.attributes.length > 0) && <div className="grid grid-cols-[minmax(7rem,35%)_minmax(0,1fr)] text-[12px]">
      {[...card.properties, ...card.attributes].map((prop, index) => <div key={`${prop.name}:${index}`} className="contents">
        <div className="border-b border-[var(--chat-hairline)] px-3 py-1.5 text-secondary">{index >= card.properties.length ? `@ ${prop.name}` : prop.name}</div>
        <div className="selectable break-words border-b border-[var(--chat-hairline)] px-3 py-1.5 text-primary/85">{prop.name === "Name" && index < card.properties.length
          ? <StudioLink path={card.path} disabled={!canSelect}>{prop.value}</StudioLink> : prop.value}</div>
      </div>)}
    </div>}
    {card.patchNotes.filter((note) => note !== card.error).map((note, index) => <div key={index} className="px-3 py-1.5 text-[12px] text-warn">{note}</div>)}
    {card.warnings.map((warning, index) => <div key={index} className="px-3 py-1.5 text-[12px] text-warn">{warning}</div>)}
    {card.status === "failed" && card.error && <ToolErrorNotice error={card.error} />}
    {selectionError && <div role="alert" className="px-3 py-2 text-[12px] text-fail">{selectionError}</div>}
  </>}</ArtifactFrame>;
});
