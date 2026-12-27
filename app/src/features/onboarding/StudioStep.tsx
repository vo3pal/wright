/**
 * Step 2 of setup: connect Roblox Studio. The plugin and the open place are two
 * rows on one page, and one button does what is missing: install the plugin and
 * open Studio, open Studio, or bring it forward. What it says and does is
 * `studioPage` in onboardingModel.ts.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, CircleHelp, LoaderCircle } from "lucide-react";
import appIconUrl from "../../../src-tauri/icons/128x128.png";
import { openStudio, studioAppState } from "@/bridge/studioApp";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore, useSetupProgress } from "@/state/onboardingStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useAnyRunning, useThreadsStore } from "@/state/threadsStore";
import { useUiStore, type SettingsSection } from "@/state/uiStore";
import { connectedPlaceName } from "@/features/shell/sidebarModel";
import { Modal } from "@/ui/Modal";
import { nextStep, studioPage, studioStepState, type StudioAppState, type StudioPageRow } from "./onboardingModel";
import { StudioHelp } from "./StudioHelp";
import { WizardPage, useAdvanceWhenDone, type WizardAction, type WizardNote } from "./WizardPage";
import "./studioConnection.css";

/** How often the desktop side is asked whether Studio is installed, open, and has loaded the plugin. */
const STUDIO_POLL_MS = 2_000;
const STUDIO_SETUP_URL = "https://create.roblox.com/docs/studio/setup";

function openLink(url: string) {
  if (isTauriRuntime()) void invoke("open_external_link", { url });
  else window.open(url, "_blank", "noopener");
}

function Row({ icon, title, row, busy }: { icon: ReactNode; title: string; row: StudioPageRow; busy?: boolean }) {
  return (
    <li className={`ob-row${row.done ? " is-done" : ""}${row.attention ? " is-attention" : ""}`}>
      <span className="ob-row-icon" aria-hidden="true">{icon}</span>
      <span className="ob-row-copy">
        <span className="ob-row-title">{title}</span>
        <span className="ob-row-detail">{row.detail}</span>
      </span>
      <span className="ob-row-end" aria-hidden="true">
        {row.done ? <Check size={15} strokeWidth={2.4} /> : busy ? <LoaderCircle size={14} className="animate-spin" /> : null}
      </span>
    </li>
  );
}

export function StudioStep() {
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const bridgeError = useConnectionStore((state) => state.bridgeError);
  const projects = useThreadsStore((state) => state.projects);
  const plugin = useStudioPluginStore((state) => state.plugin);
  const checking = useStudioPluginStore((state) => state.checking);
  const installing = useStudioPluginStore((state) => state.installing);
  const pluginError = useStudioPluginStore((state) => state.error);
  const check = useStudioPluginStore((state) => state.check);
  const install = useStudioPluginStore((state) => state.install);
  const taskRunning = !!useAnyRunning();
  const go = useOnboardingStore((state) => state.go);
  const leave = useOnboardingStore((state) => state.leave);
  const openSettings = useUiStore((state) => state.openSettings);
  const progress = useSetupProgress();
  const connected = progress.studio;
  const [app, setApp] = useState<StudioAppState | null>(null);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const autoInstallTried = useRef(false);
  useAdvanceWhenDone(progress.plugin && connected, "studio");

  useEffect(() => { void check(); }, [check]);
  useEffect(() => { setError(null); }, [connected, app?.running]);
  // Silently install/update the Studio plugin when Studio isn't running so new users
  // don't need an extra click before opening Studio.
  useEffect(() => {
    if (autoInstallTried.current || connected || progress.plugin || checking || installing || taskRunning || pluginError) return;
    if (!app || app.running) return;
    if (plugin?.state !== "missing" && plugin?.state !== "outdated") return;
    autoInstallTried.current = true;
    void install();
  }, [app, checking, connected, install, installing, plugin?.state, pluginError, progress.plugin, taskRunning]);
  useEffect(() => {
    if (connected) return;
    let live = true;
    const read = () => void studioAppState().then((state) => { if (live) setApp(state); });
    read();
    const timer = window.setInterval(read, STUDIO_POLL_MS);
    return () => {
      live = false;
      window.clearInterval(timer);
    };
  }, [connected]);

  const placeLabel = connectedPlaceName(connection.info, projects);
  const step = studioStepState({ connection, hostAlive, app, placeLabel });
  const page = studioPage({
    step, plugin: plugin?.state ?? null, version: plugin?.version, pluginDone: progress.plugin, installing, checking, taskRunning, app,
  });

  const open = async () => {
    setOpening(true);
    setError(null);
    try {
      await openStudio();
      setApp((current) => (current ? { ...current, running: true } : current));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setOpening(false);
    }
  };
  const run = async () => {
    const { kind } = page.action;
    if (kind === "continue") go(nextStep("studio"));
    else if (kind === "get") openLink(STUDIO_SETUP_URL);
    else if (kind === "open" || kind === "focus") await open();
    else if (kind === "install" || kind === "install-open") {
      setError(null);
      await install();
      if (kind === "install-open" && !useStudioPluginStore.getState().error) await open();
    }
  };
  const primary: WizardAction = { label: page.action.label, disabled: page.action.disabled, busy: page.action.busy || opening, onClick: () => void run() };
  const problem = error ?? bridgeError ?? (pluginError && !progress.plugin ? pluginError : null);
  const note: WizardNote | null = problem ? { text: problem, tone: "fail" }
    : taskRunning && page.action.disabled ? { text: "A task is running. Install the plugin when it finishes.", tone: "warn" }
      : null;
  // Settings is behind the wizard, so going there steps out of it without ending setup.
  const toSettings = (section: SettingsSection) => {
    setHelpOpen(false);
    leave();
    openSettings(section);
  };
  const waiting = !connected && (step.kind === "waiting" || step.kind === "standby") && progress.plugin;

  return (
    <>
      <WizardPage
        label="Connect Roblox Studio"
        primary={primary}
        note={note}
        links={!connected && (
          <button type="button" className="ob-quiet" onClick={() => setHelpOpen(true)}>
            <CircleHelp size={13} strokeWidth={1.9} aria-hidden="true" />
            Not connecting?
          </button>
        )}
      >
        <div className="ob-panel-body">
          <p className="ob-lead">Wright works in any place you have open in Roblox Studio, published or new.</p>
          <ul className="ob-rows">
            <Row icon={<img src={appIconUrl} alt="" />} title="Wright plugin" row={page.plugin} busy={installing || (checking && !plugin)} />
            <Row icon={<img src="/brand/roblox-studio.png" alt="" />} title="Roblox Studio" row={page.studio} busy={waiting || opening} />
          </ul>
          <p className={`ob-text${step.attention && !connected ? " is-attention" : " is-muted"}`}>{page.hint}</p>
        </div>
      </WizardPage>

      <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Connection help" width={560}>
        <div className="studio-help-scroll"><StudioHelp onNavigate={toSettings} /></div>
      </Modal>
    </>
  );
}
