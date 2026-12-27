import assert from "node:assert/strict";
import type { ConnectionInfoPayload, ConnectionState } from "@/protocol/messages";
import {
  firstRunStep, mcpPage, nextStep, openingStep, pluginStepLine, setupProgress, shouldOfferOnboarding, studioPage, studioStepState, wizardStepDone,
  type SetupFacts, type StudioAppState,
} from "./onboardingModel";

const info = { projectId: "p", projectKey: "p", placeName: "Baseplate", mode: "edit" } as ConnectionInfoPayload;
const connected: ConnectionState = { status: "connected", info };
const disconnected: ConnectionState = { status: "disconnected", info: null };
const fresh: SetupFacts = { providerReady: false, providerError: false, pluginState: "missing", connection: disconnected, hostAlive: true };

// What counts as done.
assert.deepEqual(setupProgress(fresh), { provider: false, plugin: false, studio: false });
assert.deepEqual(setupProgress({ ...fresh, providerReady: true, pluginState: "installed" }), { provider: true, plugin: true, studio: false });
assert.equal(setupProgress({ ...fresh, providerReady: true, providerError: true }).provider, false, "a provider that needs attention is not done");
assert.equal(setupProgress({ ...fresh, pluginState: null }).plugin, false, "an unanswered plugin check is not done");
assert.deepEqual(setupProgress({ ...fresh, pluginState: "unavailable", connection: connected }), { provider: false, plugin: true, studio: true }, "a connected place proves the plugin");
assert.equal(setupProgress({ ...fresh, connection: connected, hostAlive: false }).studio, false, "nothing is connected while the backend is down");
const refused: ConnectionState = { status: "connected", info: { ...info, rejection: { code: "plugin_update_required", reason: "Update the Studio plugin.", transient: false } } };
assert.equal(setupProgress({ ...fresh, pluginState: "outdated", connection: refused }).plugin, false, "a refused plugin is not done");
console.log("  ok   - setup progress");

// Where the wizard opens and how it walks: an AI, then Studio (the plugin and a place on one page).
const none = { provider: false, plugin: false, studio: false };
assert.equal(openingStep(none), "provider");
assert.equal(openingStep({ ...none, provider: true }), "studio");
assert.equal(openingStep({ ...none, plugin: true }), "provider");
assert.equal(openingStep({ provider: true, plugin: true, studio: false }), "studio");
assert.equal(openingStep({ provider: true, plugin: false, studio: true }), "studio", "a place that connected without a working plugin is not done");
assert.equal(openingStep({ provider: true, plugin: true, studio: true }), "provider", "opened again with everything done, it starts over");
assert.equal(wizardStepDone("studio", { provider: false, plugin: true, studio: true }), true, "the Studio page does not wait for the AI");
assert.deepEqual(["provider", "studio", "mcp", "cloud", "done"].map((step) => nextStep(step as never)), ["studio", "mcp", "cloud", "done", "done"]);
assert.equal(wizardStepDone("mcp", { provider: true, plugin: true, studio: true }), false, "connecting Studio does not prove Studio MCP is enabled");
assert.equal(wizardStepDone("cloud", { provider: true, plugin: true, studio: true }), false, "connecting Studio does not grant Cloud permissions");
assert.equal(firstRunStep(none, false), "hello", "a first run opens on the hello");
assert.equal(firstRunStep({ ...none, provider: true }, false), "hello", "whatever is already set up");
assert.equal(firstRunStep(none, true), "provider", "once its button has been pressed, the steps open directly");
assert.equal(firstRunStep({ ...none, provider: true }, true), "studio");
console.log("  ok   - wizard pages");

// When it shows by itself.
const offer = { mainWindow: true, hostAlive: true, hasConnectedOnce: false, dismissed: false };
assert.equal(shouldOfferOnboarding(offer), true);
assert.equal(shouldOfferOnboarding({ ...offer, hasConnectedOnce: true }), false, "never again once Studio has connected");
assert.equal(shouldOfferOnboarding({ ...offer, dismissed: true }), false, "never again once skipped or finished");
assert.equal(shouldOfferOnboarding({ ...offer, mainWindow: false }), false, "never in a pop-out window");
assert.equal(shouldOfferOnboarding({ ...offer, hostAlive: false }), false, "a backend that never reported in knows nothing about first run");
console.log("  ok   - when the wizard shows by itself");

// The plugin step's line.
const quiet = { checking: false, installing: false };
assert.equal(pluginStepLine({ ...quiet, state: "missing" }), "Not installed");
assert.equal(pluginStepLine({ ...quiet, state: "installed", version: "2.13.0" }), "Installed · v2.13.0");
assert.equal(pluginStepLine({ ...quiet, state: "installed", version: null }), "Installed");
assert.equal(pluginStepLine({ ...quiet, state: "outdated" }), "Update available");
assert.equal(pluginStepLine({ ...quiet, state: "unavailable" }), "Plugin check unavailable");
assert.equal(pluginStepLine({ ...quiet, state: null }), "Checking…");
assert.equal(pluginStepLine({ state: "missing", checking: false, installing: true }), "Installing…");
assert.equal(pluginStepLine({ state: "outdated", checking: false, installing: true }), "Updating…");
console.log("  ok   - plugin step line");

// The Studio step's line.
const open: StudioAppState = { installed: true, running: true, needsRestart: false };
const step = (connection: ConnectionState, app: StudioAppState | null = open, hostAlive = true) => studioStepState({ connection, hostAlive, app });
assert.deepEqual(step(disconnected), { kind: "waiting", line: "Waiting for a place in Studio…", attention: false }, "an open Studio only lacks a place");
assert.deepEqual(step(disconnected, { ...open, startPageOnly: true }), { kind: "waiting", line: "Studio is on the Start Page", attention: false }, "Studio on the Start Page says so plainly");
assert.deepEqual(step(disconnected, { ...open, running: false }), { kind: "closed", line: "Studio isn’t open", attention: false });
assert.deepEqual(step(disconnected, null), { kind: "waiting", line: "Waiting for Studio…", attention: false }, "where the desktop side cannot be asked, it only waits");
assert.deepEqual(step(disconnected, { ...open, needsRestart: true }), { kind: "restart", line: "Restart Studio to load the plugin", attention: true });
assert.equal(step(disconnected, { installed: true, running: false, needsRestart: true }).kind, "closed", "a closed Studio needs no restart");
assert.deepEqual(step(disconnected, { installed: false, running: false, needsRestart: false }), { kind: "missing", line: "Roblox Studio isn’t installed", attention: true });
assert.equal(step(disconnected, { installed: false, running: true, needsRestart: false }).kind, "waiting", "a running Studio is installed, whatever the lookup found");
assert.deepEqual(step(connected), { kind: "connected", line: "Connected to Baseplate", attention: false });
assert.equal(step({ status: "connected", info: { ...info, placeName: "" } }).line, "Connected to Unpublished experience");
assert.equal(step({ status: "connected", info: { ...info, placeName: "Place3", placeId: 42, resolvedPlaceName: "Tower Defense" } }).line, "Connected to Tower Defense");
assert.equal(step({ status: "connected", info: { ...info, placeName: "Place2", placeId: 0 } }).line, "Connected to Unpublished experience");
assert.equal(step({ status: "standby", info: null }).line, "Studio on standby");
assert.deepEqual(step({ status: "rejected", info: refused.info }), { kind: "blocked", line: "Update the Studio plugin.", attention: true });
assert.equal(step(connected, open, false).kind, "unavailable", "a stopped backend outranks everything");
console.log("  ok   - Studio step line");

// The Studio page: two rows, one button, one sentence.
const closedApp: StudioAppState = { installed: true, running: false, needsRestart: false };
const runningApp: StudioAppState = { ...closedApp, running: true };
const page = (overrides: Partial<Parameters<typeof studioPage>[0]> & { app?: StudioAppState | null; connection?: ConnectionState } = {}) => {
  const app = overrides.app === undefined ? closedApp : overrides.app;
  const studio = studioStepState({ connection: overrides.connection ?? disconnected, hostAlive: true, app });
  return studioPage({ step: studio, plugin: "missing", pluginDone: false, installing: false, checking: false, taskRunning: false, ...overrides, app });
};
assert.deepEqual(page().action, { kind: "install-open", label: "Install plugin and open Studio", disabled: false }, "one button installs the plugin and opens Studio");
assert.equal(page({ plugin: "outdated" }).action.label, "Update plugin and open Studio");
assert.equal(page({ plugin: "outdated" }).plugin.attention, true);
assert.equal(page({ app: runningApp }).action.kind, "install", "an open Studio is not opened again; it needs a restart instead");
assert.match(page({ app: runningApp }).hint, /close it and open it again/);
assert.equal(page({ app: { installed: false, running: false, needsRestart: false } }).action.kind, "install", "the plugin can go in before Studio is installed");
assert.deepEqual(page({ installing: true }).action, { kind: "install", label: "Installing plugin", busy: true });
assert.equal(page({ installing: true }).plugin.detail, "Installing…");
assert.equal(page({ taskRunning: true }).action.disabled, true, "the plugin file is not replaced under a running task");
assert.equal(page({ checking: true }).action.disabled, true);
const installed = { plugin: "installed" as const, version: "2.5.2", pluginDone: true };
assert.deepEqual(page(installed).plugin, { done: true, detail: "Version 2.5.2", attention: false });
assert.deepEqual(page(installed).action, { kind: "open", label: "Open Roblox Studio" });
assert.deepEqual(page({ ...installed, app: runningApp }).action, { kind: "focus", label: "Go to Studio" });
assert.match(page({ ...installed, app: runningApp }).hint, /Wright connects by itself/);
assert.equal(page({ ...installed, app: { ...runningApp, needsRestart: true } }).studio.attention, true);
assert.match(page({ ...installed, app: { ...runningApp, needsRestart: true } }).hint, /close Studio and open it again/);
assert.deepEqual(page({ ...installed, app: { installed: false, running: false, needsRestart: false } }).action, { kind: "get", label: "Get Roblox Studio" });
assert.equal(page({ ...installed, plugin: null, pluginDone: false }).action.busy, true, "nothing to press until the plugin check answers");
assert.equal(page({ plugin: "unavailable", app: null }).action.kind, "open", "where nothing can be checked, the page offers to open Studio");
const done = page({ ...installed, connection: connected });
assert.deepEqual(done.action, { kind: "continue", label: "Continue" });
assert.deepEqual(done.studio, { done: true, detail: "Connected to Baseplate", attention: false });
assert.equal(page({ plugin: "unavailable", pluginDone: true, connection: connected }).plugin.detail, "Installed", "a connected place proves the plugin");
assert.equal(studioPage({ step: studioStepState({ connection: disconnected, hostAlive: false, app: closedApp }), plugin: "installed", pluginDone: true, installing: false, checking: false, taskRunning: false, app: closedApp }).action.disabled, true, "nothing to open while the backend is down");
console.log("  ok   - Studio page");

// Step 3: Roblox MCP page.
const mcpBase = { hostAlive: true, studioConnected: true, placeLabel: "Baseplate", status: null, checking: false, error: null };
assert.deepEqual(mcpPage(mcpBase).action, { kind: "check", label: "Check connection" });
assert.equal(mcpPage(mcpBase).showSteps, true);
assert.equal(mcpPage(mcpBase).skippable, true);
assert.deepEqual(mcpPage({ ...mcpBase, checking: true }).action, { kind: "check", label: "Checking Studio…", busy: true });
assert.equal(mcpPage({ ...mcpBase, checking: true }).showSteps, true, "directions stay visible while checking");
assert.equal(mcpPage({ ...mcpBase, checking: true }).skippable, true, "user can skip while checking");
assert.deepEqual(
  mcpPage({ ...mcpBase, status: { state: "connected", detail: "Ready", studios: ["Baseplate"] } }).action,
  { kind: "continue", label: "Continue" },
);
assert.equal(mcpPage({ ...mcpBase, status: { state: "connected", detail: "Ready", studios: ["Baseplate"] } }).row.done, true);
assert.equal(mcpPage({ ...mcpBase, status: { state: "connected", detail: "Ready", studios: ["Baseplate"] } }).row.detail, "Connected to Baseplate");
assert.equal(mcpPage({ ...mcpBase, status: { state: "connected", detail: "Ready", studios: ["Baseplate"] } }).showSteps, false);
assert.equal(mcpPage({ ...mcpBase, status: { state: "off", detail: "Off", studios: [] } }).row.attention, true);
assert.deepEqual(mcpPage({ ...mcpBase, status: { state: "off", detail: "Off", studios: [] } }).action, { kind: "check", label: "Check again" });
assert.equal(mcpPage({ ...mcpBase, status: { state: "other_place", detail: "Reaches Obby", studios: ["Obby"] } }).showSteps, false);
assert.equal(mcpPage({ ...mcpBase, status: { state: "other_place", detail: "Reaches Obby", studios: ["Obby"] } }).detail, "Reaches Obby");
assert.deepEqual(mcpPage({ ...mcpBase, studioConnected: false }).action, { kind: "studio", label: "Back to Studio setup" });
assert.equal(mcpPage({ ...mcpBase, studioConnected: false }).skippable, true);
assert.deepEqual(mcpPage({ ...mcpBase, hostAlive: false }).action, { kind: "continue", label: "Continue" });
assert.deepEqual(mcpPage({ ...mcpBase, status: { state: "unavailable", detail: "Windows only", studios: [] } }).action, { kind: "continue", label: "Continue" });
assert.equal(mcpPage({ ...mcpBase, error: "Timed out" }).detail, "Timed out");
console.log("  ok   - Roblox MCP page");
