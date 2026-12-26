/**
 * Pre-setup preferences: lets a new user pick Dark or Light mode, spacing,
 * and how Wright handles Studio edits before walking into the setup steps.
 * Every choice applies live to the real stores (uiStore, preferencesStore).
 */
import { useEffect, useRef } from "react";
import { ArrowRight, Check } from "lucide-react";
import { useOnboardingStore } from "@/state/onboardingStore";
import { usePreferencesStore, type UiDensity } from "@/state/preferencesStore";
import { useUiStore, type Theme } from "@/state/uiStore";
import { WizardFooter } from "./WizardPage";

const THEMES: Array<{ value: Theme; label: string }> = [
  { value: "mocha", label: "Dark" },
  { value: "latte", label: "Light" },
];

const DENSITIES: Array<{ value: UiDensity; label: string }> = [
  { value: "compact", label: "Compact" },
  { value: "default", label: "Default" },
  { value: "comfortable", label: "Comfortable" },
];

const ACCESS_CHOICES: Array<{ value: "ask_first" | "auto"; label: string; hint: string }> = [
  { value: "ask_first", label: "Ask first", hint: "Confirm before editing your place" },
  { value: "auto", label: "Auto", hint: "Edit freely, ask before uploads" },
];

export function PreferencesPage() {
  const theme = useUiStore((state) => state.theme);
  const setTheme = useUiStore((state) => state.setTheme);
  const density = usePreferencesStore((state) => state.density);
  const accessMode = usePreferencesStore((state) => state.accessMode);
  const setPreference = usePreferencesStore((state) => state.setPreference);
  const continueToSetup = useOnboardingStore((state) => state.continueToSetup);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, []);

  const selectedAccess = accessMode === "ask_first" ? "ask_first" : "auto";
  const accessHint = ACCESS_CHOICES.find((choice) => choice.value === selectedAccess)?.hint ?? "";

  return (
    <>
      <section ref={panel} className="ob-panel ob-prefs-panel" aria-label="Preferences" tabIndex={-1}>
        <div className="ob-panel-body ob-prefs">
          <div className="ob-themes" role="radiogroup" aria-label="Appearance">
            {THEMES.map((option) => {
              const active = theme === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  className="ob-theme-card"
                  onClick={() => setTheme(option.value)}
                >
                  <div className="ob-theme-preview" data-theme={option.value} aria-hidden="true">
                    <div className="ob-theme-sidebar">
                      <span className="ob-theme-dot" />
                      <span className="ob-theme-bar is-active" />
                      <span className="ob-theme-bar" style={{ width: "78%" }} />
                      <span className="ob-theme-bar" style={{ width: "58%" }} />
                    </div>
                    <div className="ob-theme-canvas">
                      <div className="ob-theme-msg">
                        <span className="ob-theme-bar is-strong" style={{ width: "44%" }} />
                        <span className="ob-theme-bar" style={{ width: "86%" }} />
                        <span className="ob-theme-bar" style={{ width: "64%" }} />
                      </div>
                      <div className="ob-theme-composer">
                        <span className="ob-theme-bar" style={{ width: "42%" }} />
                        <span className="ob-theme-send" />
                      </div>
                    </div>
                  </div>
                  <div className="ob-theme-foot">
                    <span>{option.label}</span>
                    <span className="ob-theme-check" aria-hidden="true">
                      {active && <Check size={12} strokeWidth={2.6} />}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          <div className="ob-pref-rows">
            <div className="ob-pref-row">
              <div className="ob-pref-copy">
                <span className="ob-pref-label">Spacing</span>
                <span className="ob-pref-hint">Chat and sidebar density</span>
              </div>
              <div className="ob-seg" role="radiogroup" aria-label="Spacing">
                {DENSITIES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={density === option.value}
                    onClick={() => setPreference("density", option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="ob-pref-row">
              <div className="ob-pref-copy">
                <span className="ob-pref-label">Studio changes</span>
                <span className="ob-pref-hint">{accessHint}</span>
              </div>
              <div className="ob-seg" role="radiogroup" aria-label="Studio changes">
                {ACCESS_CHOICES.map((option) => (
                  <button
                    key={option.value}
                    type="button"
                    role="radio"
                    aria-checked={selectedAccess === option.value}
                    onClick={() => setPreference("accessMode", option.value)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>
      <WizardFooter primary={{
        label: <>Continue<ArrowRight className="ob-continue-arrow" size={16} aria-hidden="true" /></>,
        onClick: continueToSetup,
      }} />
    </>
  );
}
