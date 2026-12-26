/**
 * What a chat pane shows while Studio is not connected. Someone who has been
 * set up before gets the reconnect card; someone who has not (they skipped the
 * wizard, or their provider is gone) sees what is left and the way back in.
 */
import { useId, useState } from "react";
import { ArrowRight } from "lucide-react";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore } from "@/state/onboardingStore";
import { useUiStore } from "@/state/uiStore";
import { Modal } from "@/ui/Modal";
import { SetupChecklist } from "./SetupChecklist";
import { StudioHelp } from "./StudioHelp";
import { StudioReconnect } from "./StudioReconnect";
import "./studioConnection.css";

export function StudioConnectionSetup() {
  const headingId = useId();
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const hasConnectedOnce = useConnectionStore((state) => state.hasConnectedOnce);
  const providerReady = useConnectionStore((state) => state.providerAuth.configured);
  const providerError = useConnectionStore((state) => state.providerError);
  const openSettings = useUiStore((state) => state.openSettings);
  const startSetup = useOnboardingStore((state) => state.start);
  const [helpOpen, setHelpOpen] = useState(false);

  // Someone who has connected before only needs to know what is missing now.
  if (hasConnectedOnce && providerReady && !providerError) {
    return (
      <>
        <StudioReconnect onOpenHelp={() => setHelpOpen(true)} />
        <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Connection help" width={560}>
          <div className="studio-help-scroll">
            <StudioHelp onNavigate={(section) => { setHelpOpen(false); openSettings(section); }} />
          </div>
        </Modal>
      </>
    );
  }

  return (
    <section className="setup-card" aria-labelledby={headingId}>
      <h1 id={headingId}>Finish setting up Wright</h1>
      <SetupChecklist readOnly />
      {!hostAlive && <p className="studio-connection-feedback needs-attention" role="alert">Wright’s connection service has stopped</p>}
      <div className="setup-card-actions">
        {hostAlive
          ? <button type="button" className="studio-connection-primary" onClick={() => startSetup()}>Continue setup<ArrowRight size={15} /></button>
          : <button type="button" className="studio-connection-primary" onClick={() => openSettings("advanced")}>Open recovery settings<ArrowRight size={15} /></button>}
      </div>
    </section>
  );
}
