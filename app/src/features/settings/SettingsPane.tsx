import { useEffect, useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  ChevronDown,
  LoaderCircle,
  RotateCcw,
  Zap,
} from "lucide-react";
import { hostClient } from "@/bridge/client";
import { isTauriRuntime } from "@/lib/tauri";
import { type AccessMode, type ReasoningEffort } from "@/protocol/messages";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import { ACCESS_MODE_OPTIONS } from "@/features/composer/AccessModeSelector";
import { SetupChecklist } from "@/features/onboarding/SetupChecklist";
import { PluginFileDetails, StudioPluginCard } from "@/features/onboarding/StudioPluginCard";
import { StudioHelp } from "@/features/onboarding/StudioHelp";
import { studioConnectionPresentation } from "@/features/onboarding/studioConnection";
import { useOnboardingStore } from "@/state/onboardingStore";
import { useConnectionStore } from "@/state/connectionStore";
import {
  usePreferencesStore,
  type ChatWidth,
  type NotificationThreshold,
  type ReasoningDisplay,
  type SendKey,
  type UiDensity,
} from "@/state/preferencesStore";
import { useStudioPluginStore } from "@/state/studioPluginStore";
import { useAnyRunning, useThreadsStore } from "@/state/threadsStore";
import { connectedPlaceName, meaningfulName } from "@/features/shell/sidebarModel";
import { DEFAULT_SIDEBAR_WIDTH, useUiStore, type Theme } from "@/state/uiStore";
import { Modal } from "@/ui/Modal";
import { DiagnosticsPanel } from "./DiagnosticsPanel";
import { ExtensionsPage } from "./IntegrationsPages";
import { SkillsPage } from "./SkillsPage";
import { StudioGeneratorsSettings } from "./StudioGeneratorsSettings";
import { ProjectRules } from "./ProjectRules";
import { GoalSetting } from "./GoalSetting";
import { VerificationSetting } from "./VerificationSetting";
import { QuestionsSetting } from "./QuestionsSetting";
import { ImagesSetting } from "./ImagesSetting";
import { VoiceSetting } from "./VoiceSetting";
import { UpdateSetting } from "./UpdateSetting";
import { ProviderSettings } from "./providers/ProviderSettings";
import {
  SegmentedControl,
  SettingsButton,
  SettingsGroup,
  SettingsPage,
  SettingsRow,
  SettingsSearchProvider,
  SettingsSelect,
  StatusBadge,
  Toggle,
} from "./SettingsControls";
import { settingsCategory } from "./settingsCatalog";
import "./settings.css";

const REASONING_OPTIONS = (Object.keys(REASONING_EFFORT_LABELS) as ReasoningEffort[]).map((value) => ({
  value,
  label: REASONING_EFFORT_LABELS[value],
}));

const THEME_OPTIONS: Array<{ value: Theme; title: string; subtitle: string }> = [
  { value: "mocha", title: "Graphite dark", subtitle: "Low-glare neutral dark palette" },
  { value: "latte", title: "Cool paper light", subtitle: "High-clarity daylight palette" },
];

function WidthGlyph({ width }: { width: number }) {
  return (
    <span className="width-glyph" aria-hidden="true">
      <span style={{ width }} />
      <span style={{ width: Math.max(4, width - 3) }} />
    </span>
  );
}

function AppearancePage() {
  const theme = useUiStore((state) => state.theme);
  const setTheme = useUiStore((state) => state.setTheme);
  const preferences = usePreferencesStore();
  const { density, chatWidth, setPreference } = preferences;

  return (
    <SettingsPage
      title="Appearance"
      keywords={["dark", "light", "mocha", "latte", "theme", "color", "density", "spacing", "width", "chat", "composer", "send", "enter", "drafts", "streaming", "scroll", "thoughts", "context", "cost"]}
    >
      <SettingsGroup title="Color theme" keywords={["palette"]} flush>
        <div role="radiogroup" aria-label="Color theme" className="theme-picker-grid">
          {THEME_OPTIONS.map((option) => {
            const active = theme === option.value;
            return (
              <button
                key={option.value}
                type="button"
                role="radio"
                aria-checked={active}
                onClick={() => setTheme(option.value)}
                className="theme-card"
              >
                <div className="theme-card-preview" data-theme={option.value} aria-hidden="true">
                  <div className="theme-preview-sidebar">
                    <div className="theme-preview-brand">
                      <span className="theme-preview-brand-dot" />
                      <span className="theme-preview-line is-strong" style={{ width: 26 }} />
                    </div>
                    <div className="theme-preview-nav-pill" />
                    <span className="theme-preview-line" style={{ width: "80%" }} />
                    <span className="theme-preview-line" style={{ width: "62%" }} />
                  </div>
                  <div className="theme-preview-canvas">
                    <div className="theme-preview-msg">
                      <span className="theme-preview-line is-strong" style={{ width: "42%" }} />
                      <span className="theme-preview-line" style={{ width: "86%" }} />
                      <span className="theme-preview-line" style={{ width: "68%" }} />
                    </div>
                    <div className="theme-preview-composer">
                      <span className="theme-preview-line" style={{ width: "44%" }} />
                      <span className="theme-preview-send" />
                    </div>
                  </div>
                </div>
                <div className="theme-card-footer">
                  <div>
                    <span className="theme-card-title">{option.title}</span>
                    <span className="theme-card-sub">{option.subtitle}</span>
                  </div>
                  <span className="theme-card-check" aria-hidden="true">
                    <Check size={12} strokeWidth={2.5} />
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      </SettingsGroup>

      <SettingsGroup title="Layout & spacing">
        <SettingsRow
          label="Chat content width"
          hint="Sets the maximum reading column for messages, diffs, and the composer."
        >
          <SegmentedControl<ChatWidth>
            value={chatWidth}
            label="Chat content width"
            options={[
              { value: "narrow", label: "Narrow", icon: <WidthGlyph width={8} /> },
              { value: "default", label: "Default", icon: <WidthGlyph width={11} /> },
              { value: "wide", label: "Wide", icon: <WidthGlyph width={15} /> },
            ]}
            onChange={(value) => setPreference("chatWidth", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Interface density"
          hint="Adjusts breathing room across chat turns and settings rows without shrinking controls."
        >
          <SegmentedControl<UiDensity>
            value={density}
            label="Interface density"
            options={[
              { value: "compact", label: "Compact" },
              { value: "default", label: "Default" },
              { value: "comfortable", label: "Comfortable" },
            ]}
            onChange={(value) => setPreference("density", value)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Composer">
        <SettingsRow label="Send message" hint="Choose whether Enter sends immediately or inserts a new line.">
          <SegmentedControl<SendKey>
            value={preferences.sendKey}
            label="Send message key"
            options={[
              { value: "enter", label: "Enter" },
              { value: "mod-enter", label: "Ctrl + Enter" },
            ]}
            onChange={(value) => setPreference("sendKey", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Focus composer automatically"
          hint="Place the cursor in the message box whenever you open or switch chats."
        >
          <Toggle
            checked={preferences.autoFocusComposer}
            label="Focus composer automatically"
            onChange={(value) => setPreference("autoFocusComposer", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Remember drafts"
          hint="Preserve unsent per-chat drafts locally across app restarts."
        >
          <Toggle
            checked={preferences.persistDrafts}
            label="Remember drafts"
            onChange={(value) => setPreference("persistDrafts", value)}
          />
        </SettingsRow>
        <VoiceSetting />
      </SettingsGroup>

      <SettingsGroup title="Responses">
        <SettingsRow
          label="Follow streaming output"
          hint="Keep the transcript pinned to new output until you scroll up."
        >
          <Toggle
            checked={preferences.autoFollow}
            label="Follow streaming output"
            onChange={(value) => setPreference("autoFollow", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Model thoughts"
          hint="Choose how reasoning blocks appear while a model works and after it finishes."
        >
          <SettingsSelect<ReasoningDisplay>
            value={preferences.reasoningDisplay}
            label="Model thoughts"
            options={[
              { value: "auto", label: "Auto", detail: "Expands while streaming, collapses once settled." },
              { value: "expanded", label: "Expanded", detail: "Keep reasoning visible by default." },
              { value: "collapsed", label: "Collapsed", detail: "Stay folded until you click to inspect." },
              { value: "hidden", label: "Hidden", detail: "Omit model reasoning blocks from chat." },
            ]}
            onChange={(value) => setPreference("reasoningDisplay", value)}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Composer indicators">
        <SettingsRow
          label="Context usage ring"
          hint="Show how much of the model's context window the current chat uses."
        >
          <Toggle
            checked={preferences.showContextMeter}
            label="Context usage ring"
            onChange={(value) => setPreference("showContextMeter", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Estimated session cost"
          hint="Include estimated token spend inside the context ring breakdown."
          disabled={!preferences.showContextMeter}
        >
          <Toggle
            checked={preferences.showEstimatedCost}
            label="Estimated session cost"
            disabled={!preferences.showContextMeter}
            onChange={(value) => setPreference("showEstimatedCost", value)}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

function NotificationsPage() {
  const notificationsEnabled = useUiStore((state) => state.notificationsEnabled);
  const setNotificationsEnabled = useUiStore((state) => state.setNotificationsEnabled);
  const completed = usePreferencesStore((state) => state.notificationCompleted);
  const attention = usePreferencesStore((state) => state.notificationAttention);
  const threshold = usePreferencesStore((state) => state.notificationMinSeconds);
  const setPreference = usePreferencesStore((state) => state.setPreference);

  return (
    <SettingsPage
      title="Notifications"
      keywords={["notification", "alert", "background", "operating system", "os"]}
    >
      <SettingsGroup title="Desktop alerts">
        <SettingsRow
          label="Allow notifications"
          hint="Wright only sends OS alerts while the window is unfocused."
        >
          <Toggle
            checked={notificationsEnabled}
            label="Allow notifications"
            onChange={setNotificationsEnabled}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Alert triggers">
        <SettingsRow
          label="Completed tasks"
          hint="Notify when a successful task runs longer than the minimum duration below."
          disabled={!notificationsEnabled}
        >
          <Toggle
            checked={completed}
            label="Completed task notifications"
            disabled={!notificationsEnabled}
            onChange={(value) => setPreference("notificationCompleted", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Tasks needing attention"
          hint="Approvals, failures, and interrupted tasks notify immediately regardless of duration."
          disabled={!notificationsEnabled}
        >
          <Toggle
            checked={attention}
            label="Attention notifications"
            disabled={!notificationsEnabled}
            onChange={(value) => setPreference("notificationAttention", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Minimum task duration"
          hint="Keep quick successful replies quiet."
          disabled={!notificationsEnabled || !completed}
        >
          <SettingsSelect<NotificationThreshold>
            value={threshold}
            label="Completion notification threshold"
            disabled={!notificationsEnabled || !completed}
            options={[
              { value: 0, label: "Immediately", detail: "Notify for every completed background run." },
              { value: 10, label: "10 seconds", detail: "Skip fast one-step replies." },
              { value: 30, label: "30 seconds", detail: "Only notify for longer multi-step tasks." },
              { value: 60, label: "1 minute", detail: "Only notify for extended autonomous runs." },
            ]}
            onChange={(value) => setPreference("notificationMinSeconds", value)}
          />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

function AgentPage() {
  const model = useConnectionStore((state) => state.model);
  const models = useConnectionStore((state) => state.models);
  const reasoningEffort = useConnectionStore((state) => state.reasoningEffort);
  const accessMode = usePreferencesStore((state) => state.accessMode);
  const modelSwitchHistory = usePreferencesStore((state) => state.modelSwitchHistory);
  const setPreference = usePreferencesStore((state) => state.setPreference);
  const [updating, setUpdating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const current = models.find((candidate) => candidate.id === model);
  const availableEfforts = current?.reasoningEfforts?.length
    ? REASONING_OPTIONS.filter((option) => current.reasoningEfforts?.includes(option.value))
    : current?.supportsReasoning
      ? REASONING_OPTIONS
      : [];

  const setReasoning = (value: ReasoningEffort) => {
    setUpdating(true);
    setError(null);
    void hostClient
      .request({ type: "set_reasoning_effort", reasoningEffort: value })
      .then((ack) => {
        if (!ack.ok) setError(ack.error ?? "Wright could not change reasoning effort.");
      })
      .catch((reason) =>
        setError(reason instanceof Error ? reason.message : "Wright could not change reasoning effort."),
      )
      .finally(() => setUpdating(false));
  };

  return (
    <SettingsPage
      title="Behavior"
      keywords={["agent", "project rules", "style", "conventions", "access mode", "permissions", "reasoning", "model"]}
    >
      <SettingsGroup title="Behavior defaults">
        <SettingsRow
          label="Default access mode"
          hint="Starting approval level for new chats. You can still change it per chat from the composer."
        >
          <SettingsSelect<AccessMode>
            value={accessMode}
            label="Default access mode"
            options={ACCESS_MODE_OPTIONS.filter((option) => option.value !== "plan").map((option) => ({
              value: option.value,
              label: option.label,
              detail: option.detail,
            }))}
            onChange={(value) => setPreference("accessMode", value)}
          />
        </SettingsRow>
        <SettingsRow
          label="Reasoning effort"
          hint={
            current?.supportsReasoning
              ? "Saved separately for each model."
              : "The active model does not expose configurable reasoning effort."
          }
          disabled={availableEfforts.length === 0}
        >
          <SettingsSelect<ReasoningEffort>
            value={reasoningEffort}
            label="Reasoning effort"
            disabled={updating || availableEfforts.length === 0}
            options={
              availableEfforts.length > 0
                ? availableEfforts
                : [{ value: reasoningEffort, label: "Model default" }]
            }
            onChange={setReasoning}
          />
        </SettingsRow>
        <SettingsRow
          label="Continue chat context on model switch"
          hint="Carry existing conversation history forward when picking a different model mid-chat."
        >
          <Toggle
            checked={modelSwitchHistory}
            label="Continue chat context when switching models"
            onChange={(value) => setPreference("modelSwitchHistory", value)}
          />
        </SettingsRow>
      </SettingsGroup>

      {error && (
        <p role="alert" className="settings-alert">
          {error}
        </p>
      )}

      <VerificationSetting />

      <QuestionsSetting />

      <ImagesSetting />

      <GoalSetting />
      <ProjectRules />
    </SettingsPage>
  );
}

function StudioPage() {
  const connection = useConnectionStore((state) => state.connection);
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const projects = useThreadsStore((state) => state.projects);
  const plugin = useStudioPluginStore((state) => state.plugin);
  const openSettings = useUiStore((state) => state.openSettings);
  const startSetup = useOnboardingStore((state) => state.start);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);

  const connected = hostAlive && connection.status === "connected";
  const connectedLabel = connectedPlaceName(connection.info, projects);
  const otherWaiting = connected ? connection.info?.otherStudioWaiting ?? null : null;
  const otherLabel = otherWaiting ? (meaningfulName(otherWaiting.placeName) || (otherWaiting.placeId > 0 ? "Another published place" : "Another Studio window")) : null;
  const presentation = studioConnectionPresentation(connection, hostAlive);

  const badgeTone = !hostAlive || connection.status === "rejected"
    ? "fail"
    : connected
      ? "pass"
      : plugin?.state === "outdated" || plugin?.state === "missing"
        ? "warn"
        : "muted";

  const runRoundTripTest = () => {
    setTesting(true);
    setTestResult(null);
    const started = performance.now();
    void hostClient
      .request({ type: "resync_studio" })
      .then((ack) => {
        const ms = Math.round(performance.now() - started);
        const state = ack.data as { mode?: string; targetVerified?: boolean } | undefined;
        setTestResult(
          ack.ok
            ? {
                ok: true,
                text: `Round trip ${ms} ms · ${state?.mode ?? "unknown"} mode · edits ${state?.targetVerified ? "allowed" : "paused"}`,
              }
            : { ok: false, text: ack.error ?? "Studio did not answer." },
        );
      })
      .catch((reason) =>
        setTestResult({
          ok: false,
          text: reason instanceof Error ? reason.message : "Studio did not answer.",
        }),
      )
      .finally(() => setTesting(false));
  };

  return (
    <SettingsPage
      title="Studio"
      keywords={["roblox", "studio", "plugin", "bridge", "place", "universe", "install", "update", "troubleshoot", "connectivity"]}
    >
      <SettingsGroup title="Connection">
        <SettingsRow
          label={connected ? connectedLabel || "Connected place" : presentation.title}
          hint={connected
            ? (otherLabel ? `${otherLabel} is standing by — Wright connects to one Studio window at a time.` : "Ready to inspect and edit this place.")
            : presentation.description}
        >
          <StatusBadge tone={badgeTone} dot>
            {connected ? "Connected" : presentation.statusLabel}
          </StatusBadge>
          {connected && (
            <SettingsButton size="sm" disabled={testing} onClick={runRoundTripTest}>
              {testing ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Zap size={13} strokeWidth={1.75} aria-hidden="true" />
              )}
              {testing ? "Testing…" : "Test connection"}
            </SettingsButton>
          )}
          {!hostAlive && (
            <SettingsButton variant="primary" size="sm" onClick={() => openSettings("advanced")}>
              Recovery settings
              <ArrowRight size={13} aria-hidden="true" />
            </SettingsButton>
          )}
        </SettingsRow>

        {connected && connection.info && (
          <dl className="settings-facts-grid">
            <div>
              <dt>Place ID</dt>
              <dd>{connection.info.placeId > 0 ? connection.info.placeId : "Local file"}</dd>
            </div>
            <div>
              <dt>Universe ID</dt>
              <dd>{connection.info.universeId > 0 ? connection.info.universeId : "—"}</dd>
            </div>
            <div>
              <dt>Studio mode</dt>
              <dd className="capitalize">{connection.info.mode || "—"}</dd>
            </div>
            <div>
              <dt>Plugin</dt>
              <dd>
                {connection.info.pluginVersion
                  ? /^\d/.test(connection.info.pluginVersion)
                    ? `v${connection.info.pluginVersion}`
                    : connection.info.pluginVersion
                  : "—"}
              </dd>
            </div>
          </dl>
        )}

        {testResult && (
          <p
            role={testResult.ok ? "status" : "alert"}
            className={`settings-card-note ${testResult.ok ? "" : "is-error"}`}
          >
            {testResult.text}
          </p>
        )}
        {presentation.detail && (
          <p role="alert" className="settings-card-note is-error">
            {presentation.detail}
          </p>
        )}
      </SettingsGroup>

      <StudioGeneratorsSettings />

      <SettingsGroup
        title="Setup"
        keywords={["onboarding", "wizard", "first run", "get started", "checklist"]}
        action={<SettingsButton size="sm" onClick={() => startSetup()}>Open setup</SettingsButton>}
        flush
      >
        <SetupChecklist />
      </SettingsGroup>

      <SettingsGroup title="Plugin" keywords={["bundled", "sha-256", "hash", "verify", "install", "update"]} flush>
        <StudioPluginCard showRecheck />
        <details className="settings-disclosure mt-2">
          <summary>
            <span>Plugin file details</span>
            <ChevronDown size={15} aria-hidden="true" />
          </summary>
          <div className="settings-disclosure-body">
            <PluginFileDetails />
          </div>
        </details>
      </SettingsGroup>

      <SettingsGroup title="Troubleshooting" keywords={["not connecting", "help", "standby", "restart", "waiting"]} flush>
        <div className="settings-card p-4">
          <StudioHelp showPlugin={false} />
        </div>
      </SettingsGroup>
    </SettingsPage>
  );
}

function ResetPreferencesButton() {
  const resetPreferences = usePreferencesStore((state) => state.resetPreferences);
  const setTheme = useUiStore((state) => state.setTheme);
  const setNotificationsEnabled = useUiStore((state) => state.setNotificationsEnabled);
  const setSidebarWidth = useUiStore((state) => state.setSidebarWidth);
  const [confirming, setConfirming] = useState(false);

  const reset = () => {
    resetPreferences();
    setTheme("mocha");
    setNotificationsEnabled(true);
    setSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
    setConfirming(false);
  };

  return (
    <>
      <SettingsButton size="sm" onClick={() => setConfirming(true)}>
        <RotateCcw size={13} aria-hidden="true" />
        Reset defaults
      </SettingsButton>
      <Modal open={confirming} onClose={() => setConfirming(false)} title="Reset interface preferences?" width={420}>
        <div className="space-y-4 p-5">
          <p className="text-[13px] leading-5 text-secondary">
            This restores Wright's theme, layout, composer, and notification defaults. Provider profiles, API keys, projects, and chat history are untouched.
          </p>
          <div className="flex justify-end gap-2">
            <SettingsButton onClick={() => setConfirming(false)}>Cancel</SettingsButton>
            <SettingsButton variant="primary" onClick={reset}>Reset preferences</SettingsButton>
          </div>
        </div>
      </Modal>
    </>
  );
}

function AdvancedPage() {
  const hostAlive = useConnectionStore((state) => state.hostAlive);
  const hostError = useConnectionStore((state) => state.hostError);
  const activeRun = useAnyRunning();
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState<string | null>(null);
  const desktop = isTauriRuntime();

  useEffect(() => {
    if (!hostAlive) return;
    setRestarting(false);
    setRestartError(null);
  }, [hostAlive]);

  const restartHost = () => {
    setRestarting(true);
    setRestartError(null);
    void hostClient.restartHost().catch((error) => {
      setRestarting(false);
      setRestartError(error instanceof Error ? error.message : "Wright could not restart the host.");
    });
  };

  return (
    <SettingsPage
      title="Advanced"
      keywords={["update", "updates", "auto-update", "diagnostics", "debug", "re-sync", "resync", "bridge", "log", "logs", "host", "restart", "recovery", "reset", "version", "versions", "protocol", "node", "uptime", "platform", "about", "export", "bundle"]}
    >
      <UpdateSetting />
      <DiagnosticsPanel />

      <SettingsGroup title="Host process">
        <SettingsRow
          label="Agent host"
          hint={
            hostAlive
              ? "Running normally and accepting Studio and chat commands."
              : "Stopped or unreachable. Restart to restore chat and Studio connectivity."
          }
        >
          <StatusBadge tone={hostAlive ? "pass" : "fail"} dot>
            {hostAlive ? "Running" : "Stopped"}
          </StatusBadge>
          <SettingsButton
            size="sm"
            variant={!hostAlive && desktop ? "primary" : "secondary"}
            disabled={!desktop || hostAlive || restarting || !!activeRun}
            onClick={restartHost}
          >
            {restarting && <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />}
            {restarting ? "Restarting…" : "Restart host"}
          </SettingsButton>
        </SettingsRow>
      </SettingsGroup>

      {hostError && (
        <p role="alert" className="settings-alert">
          {hostError}
        </p>
      )}
      {restartError && (
        <p role="alert" className="settings-alert">
          {restartError}
        </p>
      )}

      <SettingsGroup title="Preferences">
        <SettingsRow
          label="Reset interface defaults"
          hint="Restore appearance, composer, and notification settings without deleting providers or chats."
        >
          <ResetPreferencesButton />
        </SettingsRow>
      </SettingsGroup>
    </SettingsPage>
  );
}

export function SettingsPane() {
  const query = useUiStore((state) => state.settingsQuery);
  const setQuery = useUiStore((state) => state.setSettingsQuery);
  const closeSettings = useUiStore((state) => state.closeSettings);
  const section = useUiStore((state) => state.settingsSection);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const normalizedQuery = query.trim().toLowerCase();
  const activeCategory = settingsCategory(section);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      closeSettings();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [closeSettings]);

  useEffect(() => {
    scrollContainerRef.current?.scrollTo({ top: 0 });
    setScrolled(false);
  }, [section, normalizedQuery]);

  return (
    <div className="settings-pane" data-scrolled={scrolled ? "true" : undefined}>
      <header className="settings-header" data-tauri-drag-region>
        <div className="settings-breadcrumb">
          <span className="settings-breadcrumb-root">Settings</span>
          <span className="settings-breadcrumb-sep" aria-hidden="true">/</span>
          <span className="settings-breadcrumb-current">
            {normalizedQuery ? "Search results" : activeCategory.label}
          </span>
        </div>
      </header>

      <div className="settings-card">
      <div
        ref={scrollContainerRef}
        className="settings-scroll"
        aria-label={normalizedQuery ? "Settings search results" : activeCategory.label}
        onScroll={(event) => {
          const next = event.currentTarget.scrollTop > 4;
          setScrolled((current) => (current === next ? current : next));
        }}
      >
        <SettingsSearchProvider query={normalizedQuery}>
          {normalizedQuery && (
            <div className="settings-search-banner">
              <div className="settings-search-banner-title">
                Results for <span className="settings-search-banner-query">“{query.trim()}”</span>
              </div>
              <SettingsButton variant="ghost" size="sm" onClick={() => setQuery("")}>
                Clear search
              </SettingsButton>
            </div>
          )}

          <div className={`settings-search-results ${normalizedQuery ? "is-searching" : ""}`}>
            {(normalizedQuery || section === "appearance") && (
              <section id="settings-section-appearance" className="scroll-mt-4">
                <AppearancePage />
              </section>
            )}
            {(normalizedQuery || section === "notifications") && (
              <section id="settings-section-notifications" className="scroll-mt-4">
                <NotificationsPage />
              </section>
            )}
            {(normalizedQuery || section === "providers") && (
              <section id="settings-section-providers" className="scroll-mt-4">
                <ProviderSettings />
              </section>
            )}
            {(normalizedQuery || section === "agent") && (
              <section id="settings-section-agent" className="scroll-mt-4">
                <AgentPage />
              </section>
            )}
            {(normalizedQuery || section === "skills") && (
              <section id="settings-section-skills" className="scroll-mt-4">
                <SkillsPage />
              </section>
            )}
            {(normalizedQuery || section === "studio") && (
              <section id="settings-section-studio" className="scroll-mt-4">
                <StudioPage />
              </section>
            )}
            {(normalizedQuery || section === "integrations" || section === "mcp") && (
              <section id="settings-section-integrations" className="scroll-mt-4">
                <ExtensionsPage />
              </section>
            )}
            {(normalizedQuery || section === "advanced") && (
              <section id="settings-section-advanced" className="scroll-mt-4">
                <AdvancedPage />
              </section>
            )}
            {normalizedQuery && (
              <div className="settings-search-empty">
                No settings match <strong>“{query.trim()}”</strong>.
              </div>
            )}
          </div>
        </SettingsSearchProvider>
      </div>
      </div>
    </div>
  );
}
