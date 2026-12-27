/**
 * One page of the setup wizard, laid out like a quick start: the steps as
 * a list on the left, the current step's panel on the right, and the page's
 * one button centred under both. The list is the progress indicator and the
 * way back to a step; the button always names what it does.
 */
import { useEffect, useRef, type ReactNode } from "react";
import { Check, LoaderCircle } from "lucide-react";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore, useSetupProgress } from "@/state/onboardingStore";
import { studioMcpKey, useStudioMcpStore } from "@/state/studioMcpStore";
import { useThreadsStore } from "@/state/threadsStore";
import { connectedPlaceName } from "@/features/shell/sidebarModel";
import { WIZARD_STEPS, nextStep, wizardStepDone, type WizardStep } from "./onboardingModel";

/** The page's one button. `form` makes it submit a form drawn in the panel. */
export interface WizardAction {
  label: ReactNode;
  onClick?: () => void;
  form?: string;
  disabled?: boolean;
  /** Working: shows a spinner and cannot be pressed. */
  busy?: boolean;
}

/** A line over the button, for what the panel cannot say: a problem, or a task in the way. */
export interface WizardNote {
  text: string;
  tone?: "muted" | "warn" | "fail";
}

const STEP_COPY: Record<WizardStep, { title: string; hint: string }> = {
  provider: { title: "Connect an AI", hint: "ChatGPT, Claude or Gemini" },
  studio: { title: "Connect Roblox Studio", hint: "Plugin and an open place" },
  mcp: { title: "Connect Roblox MCP", hint: "Optional · 3D generators" },
  cloud: { title: "Connect Roblox Cloud", hint: "Optional" },
};

function StepList() {
  const step = useOnboardingStore((state) => state.step);
  const go = useOnboardingStore((state) => state.go);
  const progress = useSetupProgress();
  const providerName = useConnectionStore((state) => state.provider);
  const connection = useConnectionStore((state) => state.connection);
  const roblox = useConnectionStore((state) => state.integrations.roblox);
  const projects = useThreadsStore((state) => state.projects);
  const placeName = connectedPlaceName(connection.info, projects);
  const mcpStatus = useStudioMcpStore((state) => state.status);
  const mcpKey = useStudioMcpStore((state) => state.key);
  const mcpConnected = mcpKey === studioMcpKey(connection) && mcpStatus?.state === "connected";
  const cloudLinked = !!roblox?.link && !roblox.needsReauth;
  const doneDetail: Record<WizardStep, string> = {
    provider: providerName,
    studio: placeName || "Connected",
    mcp: "Connected",
    cloud: roblox?.name || "Connected",
  };
  return (
    <nav className="ob-steps" aria-label="Setup steps">
      <ol>
        {WIZARD_STEPS.map((name, index) => {
          const done = name === "mcp" ? mcpConnected : name === "cloud" ? cloudLinked : wizardStepDone(name, progress);
          const current = step === name;
          return (
            <li key={name}>
              <button
                type="button"
                className={`ob-step${current ? " is-current" : ""}${done ? " is-done" : ""}`}
                aria-current={current ? "step" : undefined}
                onClick={() => go(name)}
              >
                <span className="ob-step-mark" aria-hidden="true">
                  {done ? <Check size={12} strokeWidth={2.6} /> : index + 1}
                </span>
                <span className="ob-step-copy">
                  <span className="ob-step-title">{STEP_COPY[name].title}<span className="sr-only">{done ? ", done" : ""}</span></span>
                  <span className="ob-step-hint">{done ? doneDetail[name] : STEP_COPY[name].hint}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** What stands under a page: a line, the page's one button, quiet links. The hello has the same, so its button is where setup's is. */
export function WizardFooter({ primary, note, links }: {
  primary: WizardAction;
  note?: WizardNote | null;
  /** Quiet links under the button: help, a way out. */
  links?: ReactNode;
}) {
  // Enter presses the page's button from anywhere that has no use of its own for the key.
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Enter" || event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("button, a, input, textarea, select, summary, [contenteditable], [role=dialog]") || document.querySelector("[role=dialog]")) return;
      if (button.current && !button.current.disabled) {
        event.preventDefault();
        button.current.click();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="ob-footer">
      <p className={`ob-note is-${note?.tone ?? "muted"}`} role={note?.tone === "fail" ? "alert" : "status"} aria-live="polite">{note?.text}</p>
      <button
        ref={button}
        type={primary.form ? "submit" : "button"}
        form={primary.form}
        className="ob-primary"
        disabled={primary.disabled || primary.busy}
        aria-busy={primary.busy || undefined}
        onClick={primary.onClick}
      >
        {primary.busy && <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />}
        {primary.label}
      </button>
      <div className="ob-links">{links}</div>
    </div>
  );
}

export function WizardPage({ label, children, primary, note, links }: {
  /** Names the panel for a screen reader. */
  label: string;
  children: ReactNode;
  primary: WizardAction;
  note?: WizardNote | null;
  links?: ReactNode;
}) {
  // A new page takes the keyboard at its panel, so a screen reader announces it and Tab starts at its controls.
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);
  return (
    <>
      <div className="ob-columns">
        <StepList />
        <section ref={panel} className="ob-panel" aria-label={label} tabIndex={-1}>{children}</section>
      </div>
      <WizardFooter primary={primary} note={note} links={links} />
    </>
  );
}

/** How long a step's tick shows before the wizard moves on by itself. */
const ADVANCE_MS = 900;

/** When a step finishes while its page is showing, move to the next page. A page opened already finished stays. */
export function useAdvanceWhenDone(done: boolean, step: WizardStep): void {
  const go = useOnboardingStore((state) => state.go);
  const wasDone = useRef(done);
  useEffect(() => {
    if (!done || wasDone.current) {
      wasDone.current = done;
      return;
    }
    wasDone.current = true;
    const timer = window.setTimeout(() => go(nextStep(step)), ADVANCE_MS);
    return () => window.clearTimeout(timer);
  }, [done, go, step]);
}
