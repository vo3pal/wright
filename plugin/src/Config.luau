--!strict
-- Shared plugin configuration.

local Config = {
	-- Must match the StudioBridge in the Node orchestrator
	-- (src/bridge/protocol.ts: DEFAULT_BRIDGE_PORT / DEFAULT_BRIDGE_PATH).
	BRIDGE_URL = "ws://127.0.0.1:48271/ws",

	PLUGIN_VERSION = "1.0.0",
	PROTOCOL_VERSION = 8,

	-- Join the edits of one run into a single undo step (Recording.luau). Off:
	-- every edit is its own Ctrl+Z, as before 2.11.0.
	GROUP_RUN_UNDO = true,

	-- Optional for isolated developer tests. Normal Wright installs connect
	-- automatically and never require a pairing code.
	PAIRING_TOKEN = "",

	-- Seconds to wait before each reconnect attempt after a failure. The last
	-- step repeats, so a closed Wright app costs one attempt every 10 s.
	RECONNECT_STEPS = { 1, 2, 5, 10 },

	-- Keepalive: ping every HEARTBEAT_INTERVAL seconds and drop the socket when
	-- nothing has arrived for HEARTBEAT_TIMEOUT seconds.
	HEARTBEAT_INTERVAL = 5,
	HEARTBEAT_TIMEOUT = 12,

	-- How long to wait before retrying after the bridge tells us to stand down
	-- (another DataModel or Studio window owns the slot). Fixed, not
	-- exponential, so we calmly reclaim the slot soon after the owner closes
	-- without storming the bridge while it is busy.
	STANDBY_RETRY = 2,
}

return Config
