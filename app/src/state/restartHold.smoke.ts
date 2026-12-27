import assert from "node:assert/strict";

// The store schedules its fallback with window timers.
(globalThis as unknown as { window: typeof globalThis }).window ??= globalThis;
const { useConnectionStore } = await import("./connectionStore");
import type { BootstrapState, ConnectionState } from "@/protocol/messages";

const connected: ConnectionState = { status: "connected", info: { projectId: "p", projectKey: "p", placeName: "Place3", mode: "edit" } as NonNullable<ConnectionState["info"]> };
const disconnected: ConnectionState = { status: "disconnected", info: null };
const bootstrap = (connection: ConnectionState, providerId = "chatgpt"): BootstrapState => ({
  protocolVersion: 14, sessionId: "s", model: "m", reasoningEffort: "medium", provider: providerId, providerId, providerKind: providerId,
  providerAuth: { configured: true, source: "vault" }, connection, projects: [], threads: [], queue: [], hasConnectedOnce: true,
  activeThreadIds: [],
});
const store = () => useConnectionStore.getState();

store().applyHostEvent({ type: "bootstrap", state: bootstrap(connected, "openrouter") });
assert.equal(store().connection.status, "connected");

// A provider switch: the old backend exits, the new one starts without Studio.
store().beginRestartHold();
store().applyHostEvent({ type: "error", message: "The Wright backend stopped (host process exited). Restart it from Settings, or relaunch the app." });
assert.equal(store().hostAlive, true, "the old backend exiting is not shown during a switch");
store().applyHostEvent({ type: "bootstrap", state: bootstrap(disconnected) });
assert.equal(store().providerId, "chatgpt", "everything but the Studio connection updates at once");
assert.equal(store().connection.status, "connected", "the fresh backend's 'disconnected' is held back");
store().applyHostEvent({ type: "connection", connection: disconnected });
assert.equal(store().connection.status, "connected");
store().applyHostEvent({ type: "connection", connection: connected });
assert.equal(store().restarting, false, "Studio finding the new backend ends the hold");
assert.equal(store().connection.status, "connected");

// When Studio never comes back, the hold ends with the real state.
store().beginRestartHold();
store().applyHostEvent({ type: "bootstrap", state: bootstrap(disconnected) });
store().endRestartHold();
assert.equal(store().connection.status, "disconnected");
assert.equal(store().hostAlive, true);

// Without a deliberate restart, a dead backend still shows at once.
store().applyHostEvent({ type: "error", message: "The Wright backend stopped (host process exited)." });
assert.equal(store().hostAlive, false);

// A backend that exits during a switch and never returns is reported when the hold ends.
store().applyHostEvent({ type: "bootstrap", state: bootstrap(connected) });
store().beginRestartHold();
store().applyHostEvent({ type: "error", message: "The Wright backend stopped (host process exited)." });
store().endRestartHold();
assert.equal(store().hostAlive, false);

// Bridge startup failures (e.g. port 48271 busy) surface until the bridge recovers.
store().applyHostEvent({ type: "bootstrap", state: bootstrap(disconnected) });
assert.equal(store().bridgeError, null);
store().applyHostEvent({ type: "error", message: "Another Wright is already running (port 48271 is in use)." });
assert.match(store().bridgeError ?? "", /port 48271/);
assert.equal(store().hostAlive, true);
store().applyHostEvent({ type: "connection", connection: disconnected });
assert.equal(store().bridgeError, null, "bridge recovery clears the startup error");

// Playtest handoff hold: exiting a playtest does not flash disconnected or standby before Edit reconnects.
const playing: ConnectionState = {
  status: "connected",
  info: { projectId: "p", projectKey: "p", placeName: "Game", mode: "play", dataModelId: "dm-play" } as NonNullable<ConnectionState["info"]>,
};
const editBack: ConnectionState = {
  status: "connected",
  info: { projectId: "p", projectKey: "p", placeName: "Tower Defense", mode: "edit", dataModelId: "dm-edit" } as NonNullable<ConnectionState["info"]>,
};
const playtestDrop: ConnectionState = {
  status: "disconnected",
  info: { projectId: "p", projectKey: "p", placeName: "Game", mode: "disconnected", dataModelId: "dm-play", playtestTransition: true } as NonNullable<ConnectionState["info"]>,
};
const standbyClient: ConnectionState = {
  status: "standby",
  info: { projectId: "p", projectKey: "p", placeName: "Game", mode: "play", dataModelId: "dm-client" } as NonNullable<ConnectionState["info"]>,
};

store().applyHostEvent({ type: "connection", connection: playing });
store().applyHostEvent({ type: "connection", connection: playtestDrop });
assert.equal(store().connection.status, "connected", "playtest stop holds connected state instead of flashing disconnected");
assert.equal(store().connection.info?.mode, "transitioning");
assert.equal(store().connection.info?.projectKey, "p", "projectKey stays intact during handoff");
assert.equal(store().playtestTransitioning, true);
store().applyHostEvent({ type: "connection", connection: standbyClient });
assert.equal(store().connection.status, "connected", "transient standby from play client stays hidden during handoff");
store().applyHostEvent({ type: "connection", connection: editBack });
assert.equal(store().connection.status, "connected");
assert.equal(store().connection.info?.mode, "edit");
assert.equal(store().playtestTransitioning, false, "Edit reconnecting ends the handoff hold");

// Starting a playtest from Edit where Edit disconnects first also holds connected.
store().applyHostEvent({ type: "connection", connection: { ...playtestDrop, info: { ...playtestDrop.info!, dataModelId: "dm-edit" } } });
assert.equal(store().connection.status, "connected", "playtestTransition flag holds even when disconnecting from edit mode");
store().applyHostEvent({ type: "connection", connection: playing });
assert.equal(store().playtestTransitioning, false);

// If Studio actually closed during a playtest, expiring the hold surfaces disconnected (not a transient standby).
store().applyHostEvent({ type: "connection", connection: playtestDrop });
store().applyHostEvent({ type: "connection", connection: standbyClient });
store().endPlaytestHold();
assert.equal(store().connection.status, "disconnected", "timeout reveals the real disconnected state");
assert.equal(store().playtestTransitioning, false);

// A real rejection (e.g. plugin update required) breaks through the handoff hold immediately.
store().applyHostEvent({ type: "connection", connection: playing });
store().applyHostEvent({ type: "connection", connection: playtestDrop });
const rejected: ConnectionState = {
  status: "rejected",
  info: { ...editBack.info!, rejection: { code: "plugin_update_required", reason: "Update plugin", transient: false } },
};
store().applyHostEvent({ type: "connection", connection: rejected });
assert.equal(store().connection.status, "rejected", "real rejections are never hidden by playtest hold");
assert.equal(store().playtestTransitioning, false);

// Closing Studio normally from Edit mode (no playtest transition) disconnects immediately.
store().applyHostEvent({ type: "connection", connection: editBack });
store().applyHostEvent({ type: "connection", connection: disconnected });
assert.equal(store().connection.status, "disconnected", "normal Edit disconnect is immediate");
assert.equal(store().playtestTransitioning, false);

console.log("  ok   - a provider switch and playtest handoffs keep the Studio connection on screen");
process.exit(0);
