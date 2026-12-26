import assert from "node:assert/strict";
import type { ConnectionInfoPayload } from "@/protocol/messages";
import { connectedProjectOf } from "@/state/connectionStore";
import { studioMenuSummary } from "./studioConnection";

const info = { projectId: "p", placeId: 0, universeId: 0, placeName: "Place2", pluginVersion: "2.10.0", studioVersion: "0.748.0.7481526", mode: "edit", targetVerified: true } as ConnectionInfoPayload;

assert.deepEqual(studioMenuSummary({ status: "connected", info }, true, "Unpublished experience"), {
  tone: "connected", title: "Studio connected", detail: "Unpublished experience", mode: "edit",
  versions: "Studio 0.748.0.7481526 · Plugin 2.10.0", settingsSection: "studio",
});
assert.equal(studioMenuSummary({ status: "connected", info }, true).detail, "Unpublished experience", "Place2 placeholder never leaks into menu summary");
assert.equal(
  studioMenuSummary({ status: "connected", info: { ...info, placeId: 42, placeName: "Place3", resolvedPlaceName: "Tower Defense" } }, true).detail,
  "Tower Defense",
  "resolvedPlaceName beats Studio Place3 counter",
);
assert.equal(
  studioMenuSummary({
    status: "connected",
    info: { ...info, placeId: 42, placeName: "Place3", resolvedPlaceName: "Tower Defense", otherStudioWaiting: { placeId: 99, placeName: "Arena", since: 1 } },
  }, true).detail,
  "Tower Defense · Arena standing by",
  "waiting second Studio window is surfaced cleanly",
);
assert.equal(studioMenuSummary({ status: "connected", info: { ...info, studioVersion: undefined } }, true).versions, "Plugin 2.10.0");

const stale = studioMenuSummary({ status: "disconnected", info }, true, "Unpublished experience");
assert.deepEqual([stale.tone, stale.title, stale.detail, stale.mode, stale.versions], ["waiting", "Waiting for Studio", "Open a place in Studio and Wright picks it up", null, null], "a place that left is not shown");
assert.equal(studioMenuSummary({ status: "disconnected", info: null }, true).detail, "Open a place in Studio and Wright picks it up");

assert.equal(studioMenuSummary({ status: "standby", info: null }, true).detail, "It will retry on its own");
assert.equal(studioMenuSummary({ status: "standby", info }, true, "Lobby").detail, "Lobby");

const rejection = { code: "plugin_update_required", reason: "Update the Studio plugin.", transient: false };
const rejected = studioMenuSummary({ status: "rejected", info: { ...info, rejection } }, true, "Lobby");
assert.deepEqual([rejected.tone, rejected.title, rejected.detail, rejected.mode], ["error", "Connection needs attention", "Update the Studio plugin.", null], "the reason beats the place name");

const down = studioMenuSummary({ status: "connected", info }, false, "Lobby");
assert.deepEqual([down.tone, down.title, down.detail, down.mode, down.settingsSection], ["error", "Connection unavailable", "Restart it from recovery settings", null, "advanced"]);

console.log("  ok   - studio menu summary");

// One Studio window: chats are filed under the host's place key, not the plugin's own identity.
const publishedLate = { ...info, projectId: "unpublished:x", projectKey: "place:42", placeId: 42 } as ConnectionInfoPayload;
assert.equal(connectedProjectOf({ status: "connected", info: publishedLate }), "place:42", "a published place is its place key");
assert.equal(connectedProjectOf({ status: "connected", info: publishedLate }, false), null, "nothing is open while the backend is down");
assert.equal(connectedProjectOf({ status: "standby", info: publishedLate }), null, "a window standing by is not the open place");
assert.equal(connectedProjectOf({ status: "disconnected", info: null }), null);
console.log("  ok   - the open place is the host's place key");
