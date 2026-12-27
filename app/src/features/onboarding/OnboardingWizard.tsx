/**
 * First-run setup as a full-window wizard, laid out like a quick start: a
 * heading, the required steps and optional Roblox Cloud as a list beside the
 * current step's panel, and one button under both. It takes the place of the
 * sidebar and workspace while it is open (App.tsx); the rules for when it
 * opens and what counts as done are in onboardingModel.ts. A first run opens
 * on the hello, the same page before its steps are drawn, which arrives once
 * with the window; after that nothing moves unless the user did something.
 */
import { useEffect, useLayoutEffect, useRef } from "react";
import { ArrowRight, Check } from "lucide-react";
import type { ProviderKind } from "@/bridge/providers";
import appIconUrl from "../../../src-tauri/icons/128x128.png";
import markUrl from "../../../src-tauri/icons/icon.png";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore } from "@/state/onboardingStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { connectedPlaceName } from "@/features/shell/sidebarModel";
import { WindowControls } from "@/features/shell/WindowChrome";
import { ProviderMark } from "@/features/settings/providers/ProviderMark";
import { providerDefinition } from "@/features/settings/providers/providerCatalog";
import { ProviderStep } from "./ProviderStep";
import { StudioStep } from "./StudioStep";
import { McpStep } from "./McpStep";
import { CloudStep } from "./CloudStep";
import { PreferencesPage } from "./PreferencesPage";
import { WizardFooter, WizardPage } from "./WizardPage";
import { captureHello, playSetupIn } from "./helloHandoff";
import "./onboarding.css";

/**
 * The hello: the setup page with the mark standing where the steps and the
 * panel will be. Its button is in the footer every page has, so it is already
 * where setup's button is, and pressing it plays setup in (helloHandoff.ts).
 */
function HelloPage() {
  const begin = useOnboardingStore((state) => state.begin);
  // The keyboard starts at the page rather than on its button: Enter presses the button from here, and no focus ring is drawn on a screen nobody has touched.
  const stage = useRef<HTMLElement>(null);
  useEffect(() => { stage.current?.focus({ preventScroll: true }); }, []);
  const start = () => {
    const wizard = stage.current?.closest<HTMLElement>(".ob");
    if (wizard) captureHello(wizard);
    begin();
  };
  return (
    <>
      <section ref={stage} className="ob-hello" aria-label="Welcome to Wright" tabIndex={-1}>
        <img className="ob-hello-mark" src={markUrl} alt="" draggable={false} />
      </section>
      <WizardFooter primary={{
        label: <>Continue<ArrowRight className="ob-continue-arrow" size={16} aria-hidden="true" /></>,
        onClick: start,
      }} />
    </>
  );
}

function DonePage() {
  const close = useOnboardingStore((state) => state.close);
  const go = useOnboardingStore((state) => state.go);
  const providerName = useConnectionStore((state) => state.provider);
  const providerKind = useConnectionStore((state) => state.providerKind);
  const info = useConnectionStore((state) => state.connection.info);
  const projects = useThreadsStore((state) => state.projects);
  const placeName = connectedPlaceName(info, projects);
  const connected = useConnectionStore((state) => state.hostAlive && state.connection.status === "connected");
  const start = () => {
    close();
    // The workspace is drawn again on the next frame; its message box takes the keyboard.
    requestAnimationFrame(() => requestAnimationFrame(() => document.querySelector<HTMLElement>('[aria-label="Message Wright"]')?.focus()));
  };
  return (
    <WizardPage
      label="Ready"
      primary={{ label: "Start building", onClick: start }}
      note={connected ? null : { text: "Studio isn’t connected right now. Open any place in Studio and Wright picks it up.", tone: "warn" }}
      links={!connected && <button type="button" className="ob-quiet" onClick={() => go("studio")}>Back to Studio setup</button>}
    >
      <div className="ob-panel-body">
        <ul className="ob-rows">
          <li className="ob-row is-done">
            <span className="ob-row-icon" aria-hidden="true">{providerKind ? <ProviderMark provider={providerDefinition(providerKind as ProviderKind)} /> : <img src={appIconUrl} alt="" />}</span>
            <span className="ob-row-copy"><span className="ob-row-title">{providerName}</span><span className="ob-row-detail">Your AI</span></span>
            <span className="ob-row-end" aria-hidden="true"><Check size={15} strokeWidth={2.4} /></span>
          </li>
          <li className={`ob-row${connected ? " is-done" : " is-attention"}`}>
            <span className="ob-row-icon" aria-hidden="true"><img src="/brand/roblox-studio.png" alt="" /></span>
            <span className="ob-row-copy"><span className="ob-row-title">{connected ? placeName || "Your place" : "Roblox Studio"}</span><span className="ob-row-detail">{connected ? "Open in Roblox Studio" : "Not connected"}</span></span>
            <span className="ob-row-end" aria-hidden="true">{connected && <Check size={15} strokeWidth={2.4} />}</span>
          </li>
        </ul>
        <div className="ob-example">
          <span>Ask in plain words, for example</span>
          <p>Add a coin counter to the top of the screen that goes up when I touch a coin.</p>
        </div>
      </div>
    </WizardPage>
  );
}

export function OnboardingWizard() {
  const step = useOnboardingStore((state) => state.step);
  const close = useOnboardingStore((state) => state.close);
  const leave = useOnboardingStore((state) => state.leave);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const info = useConnectionStore((state) => state.connection.info);
  const projects = useThreadsStore((state) => state.projects);
  const placeName = connectedPlaceName(info, projects);
  const openSettings = useUiStore((state) => state.openSettings);
  const hello = step === "hello";
  const preferences = step === "preferences";
  const done = step === "done";
  const wizard = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (!hello && wizard.current) playSetupIn(wizard.current); }, [hello]);
  const titleLead = hello ? "Welcome to" : preferences ? "Personalize" : "Set up";

  return (
    <div ref={wizard} className={`ob${hello ? " is-hello" : ""}`}>
      <header className="ob-bar" data-tauri-drag-region>
        <div className="ob-brand"><img src={appIconUrl} alt="" aria-hidden="true" /><span>Wright</span></div>
        <div className="ob-bar-end">
          {!done && <button type="button" className="ob-skip" onClick={close}>Skip setup</button>}
          <WindowControls />
        </div>
      </header>
      <main className="ob-main" aria-label="Set up Wright">
        <div className="ob-content">
          {!hostAlive && (
            <div className="ob-notice" role="alert">
              Wright’s connection service has stopped.
              <button type="button" onClick={() => { leave(); openSettings("advanced"); }}>Open recovery settings</button>
            </div>
          )}
          <div className="ob-head">
            <h1 className="ob-title">
              {done ? "You’re all set" : <><span className="ob-title-lead" key={hello ? "hello" : preferences ? "preferences" : "setup"}>{titleLead}</span> <span className="ob-title-name">Wright</span></>}
            </h1>
            {done && <p className="ob-sub">{placeName ? `Wright is connected to ${placeName}.` : "Wright is ready."}</p>}
          </div>
          <div className="ob-page" key={step}>
            {hello ? <HelloPage /> : preferences ? <PreferencesPage /> : step === "provider" ? <ProviderStep /> : step === "studio" ? <StudioStep /> : step === "mcp" ? <McpStep /> : step === "cloud" ? <CloudStep /> : <DonePage />}
          </div>
        </div>
      </main>
    </div>
  );
}
