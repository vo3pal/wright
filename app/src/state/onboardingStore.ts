/**
 * onboardingStore — whether the first-run wizard is on screen and which page
 * it shows. The rules themselves are in features/onboarding/onboardingModel.ts.
 */
import { create } from "zustand";
import {
  firstRunStep, openingStep, setupProgress, type OnboardingStep, type SetupFacts, type SetupProgress,
} from "@/features/onboarding/onboardingModel";
import { useConnectionStore } from "./connectionStore";
import { useStudioPluginStore } from "./studioPluginStore";

const DISMISSED_KEY = "wright.onboarding";

/** Setup was skipped or finished on this computer. */
export function onboardingDismissed(): boolean {
  try { return localStorage.getItem(DISMISSED_KEY) === "done"; } catch { return false; }
}

/** Remember that setup is behind this user, as it is for anyone whose Studio has connected before. */
export function markOnboardingDone(): void {
  try { localStorage.setItem(DISMISSED_KEY, "done"); } catch { /* session only */ }
}

const GREETED_KEY = "wright.hello";

/** The hello's button has been pressed on this computer, so a first run that opens again goes straight to its steps. */
function greeted(): boolean {
  try { return localStorage.getItem(GREETED_KEY) === "seen"; } catch { return false; }
}

function currentFacts(): SetupFacts {
  const connection = useConnectionStore.getState();
  return {
    providerReady: connection.providerAuth.configured,
    providerError: !!connection.providerError,
    pluginState: useStudioPluginStore.getState().plugin?.state ?? null,
    connection: connection.connection,
    hostAlive: connection.hostAlive,
  };
}

/** What is set up right now, read outside React. */
export const currentSetupProgress = (): SetupProgress => setupProgress(currentFacts());

/** What is set up right now, as a hook. */
export function useSetupProgress(): SetupProgress {
  const providerReady = useConnectionStore((state) => state.providerAuth.configured);
  const providerError = useConnectionStore((state) => !!state.providerError);
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const pluginState = useStudioPluginStore((state) => state.plugin?.state ?? null);
  return setupProgress({ providerReady, providerError, pluginState, connection, hostAlive });
}

interface OnboardingStore {
  open: boolean;
  step: OnboardingStep;
  /** Open the wizard, on `step` or on the page that fits what is already set up. */
  start: (step?: OnboardingStep) => void;
  /** Open the wizard by itself on a first run: on the hello, until its button has been pressed once. */
  startFirstRun: () => void;
  /** The hello's button: on to pre-setup preferences. */
  begin: () => void;
  /** The preferences button: on to the first setup step with something missing. */
  continueToSetup: () => void;
  go: (step: OnboardingStep) => void;
  /** Leave the wizard, skipped or finished: it never opens by itself again. */
  close: () => void;
  /** Step out of the wizard without ending setup, to reach something behind it. */
  leave: () => void;
}

export const useOnboardingStore = create<OnboardingStore>()((set) => ({
  open: false,
  step: "provider",
  start: (step) => set({ open: true, step: step ?? openingStep(currentSetupProgress()) }),
  startFirstRun: () => set({ open: true, step: firstRunStep(currentSetupProgress(), greeted()) }),
  begin: () => {
    try { localStorage.setItem(GREETED_KEY, "seen"); } catch { /* session only */ }
    set({ step: "preferences" });
  },
  continueToSetup: () => set({ step: openingStep(currentSetupProgress()) }),
  go: (step) => set({ step }),
  close: () => {
    markOnboardingDone();
    set({ open: false });
  },
  leave: () => set({ open: false }),
}));
