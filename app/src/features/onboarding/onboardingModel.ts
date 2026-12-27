/**
 * The rules of first-run setup, with no DOM and no stores: what counts as done,
 * which page the wizard opens on, when it shows by itself, and what each step
 * says. The wizard, the in-pane card and Settings all read these.
 */
import type { ConnectionState, StudioMcpStatus } from "@/protocol/messages";
import { connectedPlaceName } from "@/features/shell/sidebarModel";

/** The three things setup checks. Settings lists all three; the wizard asks for them on two pages. */
export const SETUP_STEPS = ["provider", "plugin", "studio"] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

/** The wizard's pages: required AI and Studio, then optional Studio MCP and Roblox Cloud. */
export const WIZARD_STEPS = ["provider", "studio", "mcp", "cloud"] as const;
export type WizardStep = (typeof WIZARD_STEPS)[number];
/** Every page of the wizard. "hello" is a first run's opening screen; "preferences" lets the user pick theme and defaults before setup. */
export type OnboardingStep = "hello" | "preferences" | WizardStep | "done";

export type PluginState = "missing" | "outdated" | "installed" | "unavailable";

export interface SetupFacts {
  providerReady: boolean;
  providerError: boolean;
  /** Null until the first plugin check answers. */
  pluginState: PluginState | null;
  connection: ConnectionState;
  hostAlive: boolean;
}

export type SetupProgress = Record<SetupStep, boolean>;

export function setupProgress({ providerReady, providerError, pluginState, connection, hostAlive }: SetupFacts): SetupProgress {
  const studio = hostAlive && connection.status === "connected";
  return {
    provider: providerReady && !providerError,
    // A place that connected proves a working plugin, whatever the file check says.
    plugin: pluginState === "installed" || (studio && !connection.info?.rejection),
    studio,
  };
}

/** Whether a wizard page's required work is done. The Studio page needs the plugin and a connected place. */
export function wizardStepDone(step: WizardStep, progress: SetupProgress): boolean {
  if (step === "mcp" || step === "cloud") return false;
  return step === "provider" ? progress.provider : progress.plugin && progress.studio;
}

/** Where the wizard opens: the first required page with something missing. Opened with everything done, it starts over. */
export function openingStep(progress: SetupProgress): WizardStep {
  return WIZARD_STEPS.find((step) => step !== "mcp" && step !== "cloud" && !wizardStepDone(step, progress)) ?? "provider";
}

/**
 * Where a wizard that opened by itself starts: on the hello, until its button
 * has been pressed once on this computer. Setup opened by hand never shows it.
 */
export function firstRunStep(progress: SetupProgress, greeted: boolean): OnboardingStep {
  return greeted ? openingStep(progress) : "hello";
}

/** The page after this one. */
export function nextStep(step: WizardStep | "done"): OnboardingStep {
  return step === "provider" ? "studio" : step === "studio" ? "mcp" : step === "mcp" ? "cloud" : "done";
}

/**
 * Whether the wizard opens by itself. Only in the main window, only once the
 * backend has really reported in, and only until Studio has connected once or
 * the user has skipped or finished it.
 */
export function shouldOfferOnboarding({ mainWindow, hostAlive, hasConnectedOnce, dismissed }: {
  mainWindow: boolean;
  hostAlive: boolean;
  hasConnectedOnce: boolean;
  dismissed: boolean;
}): boolean {
  return mainWindow && hostAlive && !hasConnectedOnce && !dismissed;
}

/** The plugin step's one state line. */
export function pluginStepLine({ state, version, checking, installing }: {
  state: PluginState | null;
  version?: string | null;
  checking: boolean;
  installing: boolean;
}): string {
  if (installing) return state === "outdated" ? "Updating…" : "Installing…";
  if (state === null || checking) return "Checking…";
  if (state === "installed") return version ? `Installed · v${version}` : "Installed";
  if (state === "outdated") return "Update available";
  if (state === "missing") return "Not installed";
  return "Plugin check unavailable";
}

/** What the desktop side knows about the Studio program itself. */
export interface StudioAppState {
  installed: boolean;
  running: boolean;
  /** Every running Studio started before the plugin file was written, so none has loaded it. */
  needsRestart: boolean;
  /** Studio is open, but every main window is still on the Start Page (plugins only load in a place). */
  startPageOnly?: boolean;
}

export type StudioStepKind = "connected" | "unavailable" | "blocked" | "standby" | "missing" | "restart" | "closed" | "waiting";

export interface StudioStepState {
  kind: StudioStepKind;
  line: string;
  /** The state needs the user to act, so it is shown as a warning. */
  attention: boolean;
}

/** The Studio step's one state line. `app` is null where the desktop side cannot be asked. */
export function studioStepState({ connection, hostAlive, app, placeLabel }: {
  connection: ConnectionState;
  hostAlive: boolean;
  app: StudioAppState | null;
  placeLabel?: string | null;
}): StudioStepState {
  if (!hostAlive) return { kind: "unavailable", line: "Wright’s connection service has stopped", attention: true };
  if (connection.status === "connected") {
    const label = placeLabel || connectedPlaceName(connection.info);
    return { kind: "connected", line: `Connected to ${label || "your place"}`, attention: false };
  }
  if (connection.status === "rejected") {
    return { kind: "blocked", line: connection.info?.rejection?.reason ?? "Studio couldn’t connect", attention: true };
  }
  if (connection.status === "standby") return { kind: "standby", line: "Studio on standby", attention: false };
  if (app && !app.installed && !app.running) return { kind: "missing", line: "Roblox Studio isn’t installed", attention: true };
  if (app?.running && app.needsRestart) {
    return { kind: "restart", line: "Restart Studio to load the plugin", attention: true };
  }
  // Studio is open and has the plugin: distinguish the Start Page from an open place.
  if (app?.running && app.startPageOnly) {
    return { kind: "waiting", line: "Studio is on the Start Page", attention: false };
  }
  if (app?.running) return { kind: "waiting", line: "Waiting for a place in Studio…", attention: false };
  if (app) return { kind: "closed", line: "Studio isn’t open", attention: false };
  return { kind: "waiting", line: "Waiting for Studio…", attention: false };
}

/** What the Studio page's one button does. `install-open` installs the plugin, then opens Studio. */
export type StudioActionKind = "install" | "install-open" | "open" | "focus" | "get" | "continue" | "none";

export interface StudioAction {
  kind: StudioActionKind;
  label: string;
  busy?: boolean;
  disabled?: boolean;
}

export interface StudioPageRow {
  done: boolean;
  detail: string;
  /** The row needs the user to do something about it. */
  attention: boolean;
}

export interface StudioPage {
  plugin: StudioPageRow;
  studio: StudioPageRow;
  action: StudioAction;
  /** One sentence under the rows: what to do now. */
  hint: string;
}

/** The Studio page: the plugin and Studio as two rows, the one button that fits, and what to do now. */
export function studioPage({ step, plugin, version, pluginDone, installing, checking, taskRunning, app }: {
  step: StudioStepState;
  plugin: PluginState | null;
  version?: string | null;
  /** The plugin counts as working (installed, or a place connected through it). */
  pluginDone: boolean;
  installing: boolean;
  checking: boolean;
  /** A task is running; the plugin file is not replaced under it. */
  taskRunning: boolean;
  app: StudioAppState | null;
}): StudioPage {
  const installable = !pluginDone && (plugin === "missing" || plugin === "outdated");
  const outdated = plugin === "outdated";
  const pluginRow: StudioPageRow = {
    done: pluginDone,
    detail: pluginDone ? (plugin === "installed" && version ? `Version ${version}` : "Installed")
      : installing ? (outdated ? "Updating…" : "Installing…")
        : outdated ? "Update available"
          : plugin === "missing" ? "Not installed"
            : plugin === "unavailable" ? "Can’t be checked here"
              : "Checking…",
    attention: outdated && !installing,
  };
  const studioRow: StudioPageRow = { done: step.kind === "connected", detail: step.line, attention: step.attention };
  const page = (action: StudioAction, hint: string): StudioPage => ({ plugin: pluginRow, studio: studioRow, action, hint });

  if (step.kind === "connected") return page({ kind: "continue", label: "Continue" }, "Wright can see your place.");
  if (step.kind === "unavailable") return page({ kind: "none", label: "Open Roblox Studio", disabled: true }, "Open Settings to restart it.");
  const installLabel = outdated ? "Update plugin" : "Install plugin";
  if (installing) return page({ kind: "install", label: outdated ? "Updating plugin" : "Installing plugin", busy: true }, "Adding the plugin to Roblox Studio…");
  if (installable) {
    if (taskRunning) return page({ kind: "install", label: installLabel, disabled: true }, "Wait for the running task to finish, then install the plugin.");
    if (step.kind === "missing") return page({ kind: "install", label: installLabel, disabled: checking }, "Roblox Studio isn’t on this computer yet. Install the plugin now, then get Studio from Roblox.");
    if (app?.running) return page({ kind: "install", label: installLabel, disabled: checking }, "Studio is open, so after this, close it and open it again to load the plugin.");
    return page({ kind: "install-open", label: `${installLabel} and open Studio`, disabled: checking }, "Wright adds its plugin to Studio, then opens Studio for you.");
  }
  if (plugin === null) return page({ kind: "none", label: "Open Roblox Studio", busy: true }, "Checking for the plugin…");
  if (step.kind === "missing") return page({ kind: "get", label: "Get Roblox Studio" }, "Roblox Studio isn’t on this computer. Install it from Roblox, then come back here.");
  if (step.kind === "restart") return page({ kind: "focus", label: "Go to Studio" }, "Studio was open before the plugin was installed. Save your work, close Studio and open it again.");
  if (step.kind === "blocked") return page({ kind: app?.running ? "focus" : "open", label: app?.running ? "Go to Studio" : "Open Roblox Studio" }, step.line);
  if (step.kind === "standby") return page({ kind: "focus", label: "Go to Studio" }, "Keep your place open. The plugin is on standby and tries again by itself.");
  if (app?.running && app.startPageOnly) {
    return page({ kind: "focus", label: "Go to Studio" }, "Studio is open on the Start Page — open any place (a published experience or a new Baseplate). Wright connects by itself.");
  }
  if (app?.running) return page({ kind: "focus", label: "Go to Studio" }, "Open any place in Studio (a published experience or a new Baseplate). Wright connects by itself.");
  return page({ kind: "open", label: "Open Roblox Studio" }, "Open Studio, then open any place (a published experience or a new Baseplate). Wright connects by itself.");
}

/** What the Roblox MCP page's primary button does. */
export type McpActionKind = "check" | "studio" | "continue";

export interface McpAction {
  kind: McpActionKind;
  label: string;
  busy?: boolean;
  disabled?: boolean;
}

export interface McpPage {
  row: StudioPageRow;
  action: McpAction;
  /** Whether the numbered Studio instructions should be shown. */
  showSteps: boolean;
  /** Whether a "Go to Studio" link helps bring Studio forward. */
  showOpenStudio: boolean;
  /** Whether the user can skip this optional step right now. */
  skippable: boolean;
  /** Extra status detail when something specific needs attention (e.g. another place, error). */
  detail: string | null;
}

/** Step 3: connect Roblox Studio's built-in MCP server for mesh, material and animation generators. */
export function mcpPage({ hostAlive, studioConnected, placeLabel, status, checking, error }: {
  hostAlive: boolean;
  studioConnected: boolean;
  placeLabel?: string | null;
  status: StudioMcpStatus | null;
  checking: boolean;
  error: string | null;
}): McpPage {
  if (!hostAlive) {
    return {
      row: { done: false, detail: "Wright’s connection service has stopped", attention: true },
      action: { kind: "continue", label: "Continue" },
      showSteps: false,
      showOpenStudio: false,
      skippable: false,
      detail: "Open Settings to restart it, or set up Roblox MCP later.",
    };
  }
  if (!checking && status?.state === "unavailable") {
    return {
      row: { done: false, detail: "Unavailable here", attention: false },
      action: { kind: "continue", label: "Continue" },
      showSteps: false,
      showOpenStudio: false,
      skippable: false,
      detail: status.detail,
    };
  }
  if (!checking && status?.state === "connected") {
    return {
      row: { done: true, detail: placeLabel ? `Connected to ${placeLabel}` : "Connected", attention: false },
      action: { kind: "continue", label: "Continue" },
      showSteps: false,
      showOpenStudio: false,
      skippable: false,
      detail: null,
    };
  }
  if (!studioConnected) {
    return {
      row: {
        done: false,
        detail: status?.state === "no_place" ? "MCP is on, waiting for Wright plugin" : "Connect a place in Studio first",
        attention: false,
      },
      action: { kind: "studio", label: "Back to Studio setup" },
      showSteps: true,
      showOpenStudio: false,
      skippable: true,
      detail: null,
    };
  }
  if (checking) {
    return {
      row: { done: false, detail: "Checking Studio…", attention: false },
      action: { kind: "check", label: "Checking Studio…", busy: true },
      showSteps: true,
      showOpenStudio: true,
      skippable: true,
      detail: null,
    };
  }
  if (error) {
    return {
      row: { done: false, detail: "Check failed", attention: true },
      action: { kind: "check", label: "Check again" },
      showSteps: true,
      showOpenStudio: true,
      skippable: true,
      detail: error,
    };
  }
  if (status?.state === "other_place") {
    return {
      row: { done: false, detail: "Connected to another place", attention: true },
      action: { kind: "check", label: "Check again" },
      showSteps: false,
      showOpenStudio: true,
      skippable: true,
      detail: status.detail,
    };
  }
  if (status?.state === "error") {
    return {
      row: { done: false, detail: "Couldn’t reach Studio MCP", attention: true },
      action: { kind: "check", label: "Check again" },
      showSteps: true,
      showOpenStudio: true,
      skippable: true,
      detail: status.detail,
    };
  }
  const detail = status?.state === "not_set_up" ? "Not set up in Studio yet"
    : status?.state === "off" ? "Not enabled in Studio"
      : status?.state === "no_place" ? "Waiting for your place"
        : "Not checked yet";
  return {
    row: { done: false, detail, attention: status?.state === "off" || status?.state === "not_set_up" },
    action: { kind: "check", label: status ? "Check again" : "Check connection" },
    showSteps: true,
    showOpenStudio: true,
    skippable: true,
    detail: null,
  };
}
