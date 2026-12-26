/**
 * The sidebar's account button: the active provider, its plan and how much
 * of the plan (or budget) is used. It opens a menu with the full usage, the
 * Studio connection and the app-level options that used to hide behind the
 * settings gear.
 */
import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ArrowLeftRight, ChevronsUpDown, LogOut, Server, Settings } from "lucide-react";
import { hostClient } from "@/bridge/client";
import type { ProviderKind } from "@/bridge/providers";
import { isTauriRuntime } from "@/lib/tauri";
import type { UsageSnapshot, UsageWindow } from "@/protocol/messages";
import { useConnectionStore } from "@/state/connectionStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { FadeText } from "@/ui/FadeText";
import { Popover } from "@/ui/Popover";
import { UsageRing } from "@/ui/UsageRing";
import { VisuallyHidden } from "@/ui/VisuallyHidden";
import { providerDefinition } from "@/features/settings/providers/providerCatalog";
import { studioMenuSummary } from "@/features/onboarding/studioConnection";
import { IS_MAIN_WINDOW } from "@/features/workspace/windows";
import { projectName } from "./sidebarModel";
import { creditsValue, ringState, spendPercent, untilText, usageSummary, usd, windowTone } from "./usageModel";

type StudioSummary = ReturnType<typeof studioMenuSummary>;

function useStudioSummary(): StudioSummary {
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const projects = useThreadsStore((state) => state.projects);
  const project = projects.find((candidate) => candidate.id === connection.info?.projectKey);
  return studioMenuSummary(connection, hostAlive, project ? projectName(project) : undefined);
}

/** A provider's mark by its kind; a custom connection has none and shows a server. `tip` names it on hover. */
export function ProviderGlyph({ kind, size = 16, className = "sb-account-mark", tip }: { kind: string; size?: number; className?: string; tip?: string }) {
  const definition = providerDefinition(kind as ProviderKind);
  return <span className={className} aria-hidden data-tooltip={tip}>
    {definition.icon
      ? <img src={definition.icon} alt="" width={size} height={size} className={definition.monochrome ? "ai-brand-icon--mono" : undefined} />
      : <Server size={size - 2} strokeWidth={1.65} />}
  </span>;
}

function UsageBar({ percent, tone }: { percent: number | null; tone: "normal" | "high" | "full" }) {
  return <span className={`usage-bar is-${tone}`} aria-hidden>
    <span style={{ width: `${percent === null ? 0 : Math.max(2, Math.min(100, percent))}%` }} />
  </span>;
}

function WindowRow({ window, now }: { window: UsageWindow; now: number }) {
  const tone = windowTone(window);
  const value = window.status === "rejected" ? "Limit reached"
    : window.usedPercent !== null ? `${Math.round(window.usedPercent)}% used`
    : window.status === "warning" ? "Near the limit" : "Within limit";
  return <div className="usage-row">
    <div className="usage-row-top"><span>{window.label}</span><span className={`usage-row-value is-${tone}`}>{value}</span></div>
    <UsageBar percent={window.status === "rejected" ? 100 : window.usedPercent} tone={tone} />
    {window.resetsAt !== null && <span className="usage-row-foot">Resets {untilText(window.resetsAt, now)}</span>}
  </div>;
}

function UsageDetails({ snapshot, now }: { snapshot: UsageSnapshot; now: number }) {
  if (snapshot.kind === "spend") {
    const spend = snapshot.spend;
    const percent = spendPercent(snapshot);
    return <>
      <dl className="usage-spend">
        <div><dt>Today</dt><dd>{spend?.estimated ? "~" : ""}{usd(spend?.todayUsd ?? 0)}</dd></div>
        <div><dt>This month</dt><dd>{spend?.estimated ? "~" : ""}{usd(spend?.monthUsd ?? 0)}</dd></div>
      </dl>
      {spend?.limitUsd != null && spend.remainingUsd != null && <div className="usage-row">
        <div className="usage-row-top"><span>{spend.limitReset ? `${spend.limitReset[0]!.toUpperCase()}${spend.limitReset.slice(1)} limit` : "Key limit"}</span><span className={`usage-row-value is-${windowTone({ usedPercent: percent })}`}>{usd(spend.remainingUsd)} left of {usd(spend.limitUsd)}</span></div>
        <UsageBar percent={percent} tone={windowTone({ usedPercent: percent })} />
        {spend.resetsAt != null && <span className="usage-row-foot">Resets {untilText(spend.resetsAt, now)}</span>}
      </div>}
    </>;
  }
  return <>{snapshot.windows.map((window) => <WindowRow key={window.id} window={window} now={now} />)}</>;
}

/** One row for the Studio connection; it opens Studio settings, where the details live. */
function StudioRow({ studio, onSelect }: { studio: StudioSummary; onSelect: () => void }) {
  const target = studio.settingsSection === "advanced" ? "Open recovery settings" : "Open Studio settings";
  const label = [studio.title, studio.detail, studio.mode && `${studio.mode} mode`].filter(Boolean).join(", ");
  return <button type="button" className={`account-menu-item account-studio is-${studio.tone}`} aria-label={`${label}. ${target}`} title={studio.versions ?? undefined} onClick={onSelect}>
    <span className="account-studio-dot" aria-hidden />
    <span className="account-studio-copy">
      <span className="account-menu-label">{studio.title}</span>
      {studio.detail && <span className="account-studio-detail">{studio.detail}</span>}
    </span>
    {studio.mode && <span className="account-menu-hint account-studio-mode">{studio.mode}</span>}
  </button>;
}

function AccountMenu({ open, onClose, anchor, studio }: { open: boolean; onClose: () => void; anchor: HTMLElement | null; studio: StudioSummary }) {
  const usage = useConnectionStore((state) => state.usage);
  const provider = useConnectionStore((state) => state.provider);
  const providerKind = useConnectionStore((state) => state.providerKind);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const openSettings = useUiStore((state) => state.openSettings);
  const [now, setNow] = useState(Date.now);

  // Every opening asks the provider again; the last numbers show until the answer arrives.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    if (hostAlive) void hostClient.request({ type: "get_usage", refresh: true }, 30_000).catch(() => undefined).finally(() => setNow(Date.now()));
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [open]);

  const act = (action: () => void) => () => { onClose(); action(); };
  const items: Array<{ key: string; icon: typeof Settings; label: string; hint?: string; onSelect: () => void }> = [
    { key: "provider", icon: ArrowLeftRight, label: "Switch model or provider", onSelect: act(() => openSettings("providers")) },
    { key: "settings", icon: Settings, label: "Settings", hint: "Ctrl ,", onSelect: act(() => openSettings()) },
    ...(isTauriRuntime() ? [{ key: "quit", icon: LogOut, label: IS_MAIN_WINDOW ? "Quit Wright" : "Close window", onSelect: act(() => void getCurrentWindow().close()) }] : []),
  ];
  const credits = creditsValue(usage);

  return <Popover open={open} onClose={onClose} anchor={anchor} width={300} align="start" label="Account, usage and Studio" className="account-menu-panel">
    <div className="account-menu">
      <header className="account-menu-head">
        <ProviderGlyph kind={providerKind} size={18} />
        <div><strong>{provider}</strong><span>{usage?.plan ? `${usage.plan} plan` : usage?.kind === "spend" ? "Pay as you go" : providerDefinition(providerKind as ProviderKind).label}</span></div>
      </header>
      {usage && (usage.kind === "spend" || usage.windows.length > 0) && <section className="account-usage" aria-label="Usage">
        <UsageDetails snapshot={usage} now={now} />
        {credits && <div className="usage-row-top"><span>Credits</span><span className="usage-row-value">{credits}</span></div>}
      </section>}
      <div role="separator" className="menu-separator" />
      <StudioRow studio={studio} onSelect={act(() => openSettings(studio.settingsSection))} />
      <div role="separator" className="menu-separator" />
      {items.map((item) => <button key={item.key} type="button" className="account-menu-item" onClick={item.onSelect}>
        <item.icon size={16} strokeWidth={1.7} aria-hidden />
        <span className="account-menu-label">{item.label}</span>
        {item.hint && <kbd className="account-menu-hint">{item.hint}</kbd>}
      </button>)}
    </div>
  </Popover>;
}

/** Footer row: who is answering, on which plan, and how close to its limit. */
export function AccountButton() {
  const usage = useConnectionStore((state) => state.usage);
  const provider = useConnectionStore((state) => state.provider);
  const providerKind = useConnectionStore((state) => state.providerKind);
  const providerId = useConnectionStore((state) => state.providerId);
  const ready = useConnectionStore((state) => state.bootstrapped && state.hostAlive);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const studio = useStudioSummary();
  // Ask as soon as the host is up (and again after a provider switch), not only when the menu opens.
  useEffect(() => {
    if (ready) void hostClient.request({ type: "get_usage", refresh: true }, 30_000).catch(() => undefined);
  }, [ready, providerId]);
  const summary = usageSummary(usage);
  const ring = ringState(usage);
  return <>
    <button ref={ref} type="button" aria-haspopup="dialog" aria-expanded={open} aria-label={`${provider}${summary ? `, ${summary}` : ""}. Account, usage and Studio`}
      className={`sb-account ${open ? "is-open" : ""}`} onClick={() => setOpen((value) => !value)}>
      <ProviderGlyph kind={providerKind} />
      <span className="sb-account-copy">
        <FadeText className="sb-account-name">{provider}</FadeText>
        {summary && <span className={`sb-account-detail is-${ring.tone}`}>{summary}</span>}
      </span>
      {ring.percent !== null && <UsageRing percent={ring.percent} tone={ring.tone} />}
      <ChevronsUpDown size={14} strokeWidth={1.75} className="sb-account-chevron" aria-hidden />
    </button>
    <VisuallyHidden><span role="status">{studio.title}</span></VisuallyHidden>
    <AccountMenu open={open} onClose={() => setOpen(false)} anchor={ref.current} studio={studio} />
  </>;
}
