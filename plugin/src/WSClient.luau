--!nonstrict
-- Authenticated, identity-bound WebSocket client for the Wright bridge.

local HttpService = game:GetService("HttpService")
local RunService = game:GetService("RunService")

local Config = require(script.Parent.Config)
local PlaytestTools = require(script.Parent.PlaytestTools)
local ProfileTools = require(script.Parent.ProfileTools)
local Recording = require(script.Parent.Recording)

export type Handlers = {
	onCommand: (command: string, params: any, context: any) -> { success: boolean, data: any?, error: string? },
	onStatus: ((status: string, detail: string?) -> ())?,
	onBeforeMutate: (() -> ())?,
}

local WSClient = {}
WSClient.__index = WSClient

local MUTATING = {
	write_script = "single",
	create_script = "single",
	patch_script = "single",
	create_instance = "single",
	set_property = "single",
	reparent_instance = "single",
	transform_instance = "single",
	delete_instance = "single",
	create_ui_tree = "batch",
	batch_ops = "batch",
	run_luau = "single",
	insert_asset = "single",
	install_module = "single",
	revert_changes = "batch",
}

local function undoOutcome(command: string, success: boolean, result: any?, recorded: any?)
	local boundary = MUTATING[command]
	if not boundary then
		return { boundary = "none", outcome = "none" }
	end
	if type(result) == "table" and type(result.data) == "table" and (result.data.skipped == true or result.data.unmodified == true) then
		return { boundary = "none", outcome = "none" }
	end
	local recordingId = nil
	if type(result) == "table" and type(result.data) == "table" then
		recordingId = result.data.recordingId
	end
	return {
		boundary = boundary,
		outcome = if success then "committed" else "cancelled",
		recordingId = recordingId,
		-- Joined to the run's previous undo step instead of starting a new one.
		appended = if success and recorded and recorded.appended then true else nil,
	}
end

function WSClient.new(handlers: Handlers, identity: any)
	local self = setmetatable({}, WSClient)
	self._handlers = handlers
	self._identity = identity or {}
	self._identity.pluginInstanceId = self._identity.pluginInstanceId or HttpService:GenerateGUID(false)
	self._identity.projectId = self._identity.projectId or ("session:" .. HttpService:GenerateGUID(false))
	self._identity.dataModelId = HttpService:GenerateGUID(false)
	self._identity.connectionEpoch = ""
	self._client = nil
	self._conns = {}
	self._alive = true
	self._fails = 0
	self._welcomed = false
	self._peer = false
	self._updateRequired = false
	self._reconnectPending = false
	self._lastReceivedAt = os.clock()
	self._connectedDetail = nil
	self._commands = {}
	self._resultsByOperation = {}
	self._resultOrder = {}
	self._logLoopActive = false
	self._launcherDirty = false
	if RunService:IsRunning() then
		self:_startLogPushLoop()
	end
	-- The edit window tells Wright at once when a test it launched starts or
	-- ends, whether it is the main connection or the helper beside the test.
	-- If a transition happens while reconnecting (before welcome), remember it
	-- and flush as soon as welcome arrives so the end is never lost.
	PlaytestTools.onLauncherChange(function()
		if not self._welcomed then
			self._launcherDirty = true
			return
		end
		self._launcherDirty = false
		self:_send({
			type = "playtest_state",
			connectionEpoch = self._identity.connectionEpoch,
			playtest = PlaytestTools.launcherState(),
		})
	end)
	return self
end

function WSClient:_status(status: string, detail: string?)
	if self._handlers.onStatus then
		self._handlers.onStatus(status, detail)
	end
end

local function sanitizeForJson(value: any, seen: { [any]: boolean }): any
	local kind = type(value)
	if kind == "number" then
		if value ~= value or value == math.huge or value == -math.huge then
			return nil
		end
		return value
	elseif kind == "string" or kind == "boolean" or value == nil then
		return value
	elseif kind == "table" then
		if seen[value] then
			return "[circular]"
		end
		seen[value] = true
		local out: { [any]: any } = {}
		for k, v in value do
			local keyKind = type(k)
			if keyKind == "string" or keyKind == "number" then
				local cleaned = sanitizeForJson(v, seen)
				if cleaned ~= nil then
					out[k] = cleaned
				end
			end
		end
		seen[value] = nil
		return out
	end
	return tostring(value)
end

local function encodeJson(payload: any): (boolean, string)
	local ok, encoded = pcall(HttpService.JSONEncode, HttpService, payload)
	if ok and type(encoded) == "string" then
		return true, encoded
	end
	local safe = sanitizeForJson(payload, {})
	local okSafe, safeEncoded = pcall(HttpService.JSONEncode, HttpService, safe)
	if okSafe and type(safeEncoded) == "string" then
		return true, safeEncoded
	end
	return false, tostring(safeEncoded or encoded)
end

function WSClient:_send(payload: any, client: any?)
	local target = client or self._client
	if not target then return false end
	local encodedOk, encoded = encodeJson(payload)
	if not encodedOk then
		return false
	end
	local ok = pcall(function()
		target:Send(encoded)
	end)
	return ok
end

function WSClient:_sendHello(client: any?)
	local playtestActive = PlaytestTools.ensureLiveSession()
	if playtestActive then ProfileTools.onLaunch() end
	self._launcherDirty = false
	self:_send({
		type = "hello",
		protocolVersion = Config.PROTOCOL_VERSION,
		pluginVersion = Config.PLUGIN_VERSION,
		pluginInstanceId = self._identity.pluginInstanceId,
		dataModelId = self._identity.dataModelId,
		connectionEpoch = self._identity.connectionEpoch,
		projectId = self._identity.projectId,
		projectIdentitySource = self._identity.projectIdentitySource or "place_attribute",
		formerProjectId = self._identity.formerProjectId,
		placeId = game.PlaceId,
		universeId = game.GameId,
		studioVersion = self._identity.studioVersion,
		placeName = game.Name,
		resolvedPlaceName = self._identity.resolvedPlaceName,
		placeVersion = game.PlaceVersion,
		creatorId = game.CreatorId,
		studioMode = PlaytestTools.getStudioMode(),
		playtestActive = playtestActive,
		playtestSessionId = PlaytestTools.getSessionId(),
		dataModelRole = PlaytestTools.role(),
		playtest = PlaytestTools.launcherState(),
		pairingToken = if Config.PAIRING_TOKEN ~= "" then Config.PAIRING_TOKEN else nil,
	}, client)
end

function WSClient:_handleReconcile(msg: any, client: any)
	if type(msg.id) ~= "string" or type(msg.operationId) ~= "string" then return end
	local cached = self._resultsByOperation[msg.operationId]
	if cached then
		self:_send({
			type = "operation_status",
			id = msg.id,
			operationId = msg.operationId,
			connectionEpoch = self._identity.connectionEpoch,
			state = "completed",
			success = cached.success,
			data = cached.data,
			error = cached.error,
			code = cached.code,
			cancelled = cached.cancelled,
			undo = cached.undo,
		}, client)
		return
	end

	for _, state in self._commands do
		if state.operationId == msg.operationId then
			self:_send({
				type = "operation_status",
				id = msg.id,
				operationId = msg.operationId,
				connectionEpoch = self._identity.connectionEpoch,
				state = "running",
			}, client)
			return
		end
	end

	self:_send({
		type = "operation_status",
		id = msg.id,
		operationId = msg.operationId,
		connectionEpoch = self._identity.connectionEpoch,
		state = "unknown",
	}, client)
end

-- Commands that change the edit DataModel. While this DataModel is running
-- (Run mode, or a play client/server), changes would be thrown away when the
-- playtest stops, so these are refused here. Everything else, including the
-- playtest lifecycle commands, runs in any mode: dataModelId plus
-- connectionEpoch already pin the exact plugin instance, and a mode mismatch
-- is exactly what stop_playtest_session exists to resolve.
local EDIT_ONLY_COMMANDS: { [string]: boolean } = {
	write_script = true, create_script = true, patch_script = true,
	create_instance = true, set_property = true, reparent_instance = true,
	delete_instance = true, transform_instance = true, create_ui_tree = true,
	batch_ops = true, run_luau = true, insert_asset = true, install_module = true,
	revert_changes = true,
}

-- Mirror peers.ts at the receiving end. The game-side relay has its own
-- allow-list and never carries privileged profiler requests.
local EDIT_PEER_COMMANDS = { capture_read = true, capture_chunk = true, capture_release = true }

function WSClient:_validateTarget(msg: any): string?
	if msg.protocolVersion ~= Config.PROTOCOL_VERSION then
		return "Protocol version mismatch."
	end
	if type(msg.operationId) ~= "string" or msg.operationId == "" then
		return "Missing operationId."
	end
	local target = msg.target
	if type(target) ~= "table" then return "Missing command target." end
	if target.projectId ~= self._identity.projectId then return "Project identity changed." end
	if target.placeId ~= game.PlaceId or target.universeId ~= game.GameId then
		return "Place identity changed."
	end
	if target.dataModelId ~= self._identity.dataModelId then return "DataModel identity changed." end
	if target.connectionEpoch ~= self._identity.connectionEpoch then return "Connection epoch changed." end
	if PlaytestTools.role() == "client" then
		local p = msg.params
		if not self._peer or msg.command ~= "performance" or type(p) ~= "table" or p.target ~= "client"
			or not p.sessionId or p.sessionId ~= PlaytestTools.getSessionId() or p.projectId ~= target.projectId then
			return "The play client only accepts profiling requests for this project and playtest."
		end
	elseif self._peer and not EDIT_PEER_COMMANDS[msg.command] then
		return "The edit helper only accepts screenshot reads and releases."
	end
	return nil
end

function WSClient:_editBlocked(command: string): string?
	if EDIT_ONLY_COMMANDS[command] and RunService:IsRunning() then
		return "Studio is running a playtest, so edits are paused. Stop the playtest, then try again."
	end
	return nil
end

function WSClient:_cacheResult(operationId: string, result: any)
	if not self._resultsByOperation[operationId] then
		table.insert(self._resultOrder, operationId)
	end
	self._resultsByOperation[operationId] = result
	-- Several chats can be working at once, so keep enough finished results for
	-- every one of them to recover its own after a reconnect.
	while #self._resultOrder > 1024 do
		local old = table.remove(self._resultOrder, 1)
		self._resultsByOperation[old] = nil
	end
end

function WSClient:_handleCancel(msg: any, client: any)
	if type(msg.id) ~= "string" or type(msg.operationId) ~= "string" then return end
	local state = self._commands[msg.id]
	if state and state.operationId == msg.operationId then
		state.cancelled = true
	end
	self:_send({
		type = "cancel_ack",
		id = msg.id,
		operationId = msg.operationId,
		connectionEpoch = self._identity.connectionEpoch,
		accepted = state ~= nil,
	}, client)
end

function WSClient:_handleCommand(msg: any, client: any)
	if type(msg.id) ~= "string" or type(msg.command) ~= "string" then return end
	-- A host that predates the welcome reply still proves the link by sending work.
	self:_markWelcomed()
	local commandClient = client or self._client
	local commandEpoch = self._identity.connectionEpoch
	local targetError = self:_validateTarget(msg)
	local targetCode = "target_mismatch"
	if not targetError then
		targetError = self:_editBlocked(msg.command)
		targetCode = "playtest_active"
	end
	if targetError then
		self:_send({
			type = "result",
			id = msg.id,
			operationId = tostring(msg.operationId or ""),
			connectionEpoch = commandEpoch,
			success = false,
			code = targetCode,
			error = targetError,
			undo = { boundary = "none", outcome = "none" },
		}, commandClient)
		return
	end

	local cached = self._resultsByOperation[msg.operationId]
	-- A reconnect discards the recorder. Its old start acknowledgement no
	-- longer means that there is a live recording on this socket.
	if msg.command == "performance" and cached and cached.connectionEpoch ~= commandEpoch then cached = nil end
	if cached then
		local replay = table.clone(cached)
		replay.id = msg.id
		replay.connectionEpoch = commandEpoch
		self:_send(replay, commandClient)
		return
	end

	local state = { operationId = msg.operationId, cancelled = false }
	self._commands[msg.id] = state
	task.spawn(function()
		self:_status("working", tostring(msg.command))
		local lastProgressCompleted = -1
		local lastProgressAt = 0
		local context = {
			operationId = msg.operationId,
			isCancelled = function()
				return state.cancelled or (msg.command == "performance" and self._client ~= commandClient)
			end,
			progress = function(completed: number, total: number?, message: string?)
				if self._client ~= commandClient or self._identity.connectionEpoch ~= commandEpoch then return end
				-- Progress is a live status signal, not a per-instance audit log.
				-- Limit a long batch to roughly 25 frames while always retaining the
				-- initial and final values, so the desktop UI stays responsive.
				local now = os.clock()
				local interval = if total and total > 0 then math.max(1, math.ceil(total / 25)) else 1
				local isFirst = completed <= 0
				local isFinal = total ~= nil and completed >= total
				local advanced = completed - lastProgressCompleted >= interval
				local stale = now - lastProgressAt >= 0.5
				if not isFirst and not isFinal and not advanced and not stale then return end
				lastProgressCompleted = completed
				lastProgressAt = now
				self:_send({
					type = "progress",
					id = msg.id,
					operationId = msg.operationId,
					connectionEpoch = commandEpoch,
					completed = completed,
					total = total,
					message = message,
				}, commandClient)
			end,
		}

		local ok, result
		if state.cancelled then
			ok = true
			result = { success = false, error = "Command cancelled before execution.", code = "cancelled" }
		else
			if not RunService:IsRunning() and (MUTATING[msg.command] ~= nil or msg.command == "start_playtest_session") and self._handlers.onBeforeMutate then
				pcall(self._handlers.onBeforeMutate)
			end
			ok, result = pcall(Recording.forRun, Recording.groupOf(msg.operationId), function()
				return self._handlers.onCommand(msg.command, msg.params or {}, context)
			end)
		end

		local recorded = Recording.takeOutcome()
		local response
		if ok and type(result) == "table" then
			response = {
				type = "result",
				id = msg.id,
				operationId = msg.operationId,
				connectionEpoch = commandEpoch,
				success = result.success == true,
				data = result.data,
				error = result.error,
				code = result.code,
				cancelled = result.code == "cancelled",
				undo = undoOutcome(msg.command, result.success == true, result, recorded),
			}
		else
			response = {
				type = "result",
				id = msg.id,
				operationId = msg.operationId,
				connectionEpoch = commandEpoch,
				success = false,
				code = "handler_error",
				error = ok and "Handler returned a non-table result." or tostring(result),
				undo = undoOutcome(msg.command, false, result),
			}
		end
		-- Replay the small recorder control acknowledgements (especially marks),
		-- but never pin large screenshots or measurements in the operation cache.
		local profileControl = msg.command == "performance" and msg.params and
			(msg.params.action == "start" or msg.params.action == "mark" or msg.params.action == "cancel")
		if msg.command ~= "capture_chunk" and (msg.command ~= "performance" or (profileControl and self._client == commandClient)) then
			self:_cacheResult(msg.operationId, response)
		end
		self._commands[msg.id] = nil
		if self._client == commandClient and self._identity.connectionEpoch == commandEpoch then
			local sent = self:_send(response, commandClient)
			if not sent then
				self:_send({
					type = "result",
					id = msg.id,
					operationId = msg.operationId,
					connectionEpoch = commandEpoch,
					success = false,
					code = "send_failed",
					error = "Studio could not send the result for " .. tostring(msg.command) .. " (encoding or message size limit).",
					undo = response.undo,
				}, commandClient)
			end
		end
		self:_status(if not self._welcomed then "connecting" elseif self._peer then "helping" else "connected", "Done: " .. tostring(msg.command))
	end)
end

function WSClient:_handleRaw(raw: string, client: any)
	if client and self._client ~= client then return end
	local okDecode, msg = pcall(function()
		return HttpService:JSONDecode(raw)
	end)
	if not okDecode or type(msg) ~= "table" then return end
	self._lastReceivedAt = os.clock()

	if msg.type == "welcome" then
		if type(msg.placeLabel) == "string" and msg.placeLabel ~= "" then
			self._connectedDetail = "Connected to Wright (" .. msg.placeLabel .. ")"
		end
		-- While a playtest runs, the play server owns the link and this edit
		-- window stays connected beside it to read screenshots.
		self._peer = msg.role == "peer"
		if self._welcomed then
			if not self._peer then
				self:_status("connected", self._connectedDetail or "Connected to Wright")
			end
		else
			self:_markWelcomed()
		end
		return
	end
	if msg.type == "ping" then
		self:_send({ type = "pong" }, client)
		return
	end
	if msg.type == "pong" then
		return
	end
	if msg.type == "standby" then
		local retry = tonumber(msg.retry) or Config.STANDBY_RETRY
		self:_standby(retry, tostring(msg.reason or "bridge busy"), msg.code)
		return
	end
	if msg.type == "cancel" then
		self:_handleCancel(msg, client)
		return
	end
	if msg.type == "reconcile_operation" then
		self:_handleReconcile(msg, client)
		return
	end
	if msg.type == "command" then
		self:_handleCommand(msg, client)
	end
end

function WSClient:_startLogPushLoop()
	if self._logLoopActive then return end
	self._logLoopActive = true
	local lastSessionId = nil
	local lastRevision = 0
	local lastClient = nil
	task.spawn(function()
		while self._alive do
			task.wait(0.5)
			if not self._alive then break end
			PlaytestTools.flush()
			local sessionId = PlaytestTools.getSessionId()
			-- A new connection gets everything again: Wright replaces entries by id.
			if sessionId ~= lastSessionId or self._client ~= lastClient then
				lastSessionId = sessionId
				lastClient = self._client
				lastRevision = 0
			end
			if sessionId and self._client and self._welcomed and PlaytestTools.getLatestRevision() > lastRevision then
				local changed = PlaytestTools.getEntriesAfter(lastRevision)
				table.sort(changed, function(a, b) return a.revision < b.revision end)
				-- The wire validator accepts at most 2,000 entries per push.
				-- Small batches also let a reconnect replay a large session.
				while #changed > 500 do table.remove(changed) end
				if #changed > 0 and self:_send({
					type = "log_push",
					connectionEpoch = self._identity.connectionEpoch,
					sessionId = sessionId,
					entries = changed,
				}) then
					lastRevision = changed[#changed].revision
				end
			end
		end
		self._logLoopActive = false
	end)
end

function WSClient:_markWelcomed()
	if self._welcomed then return end
	self._welcomed = true
	self._updateRequired = false
	-- Only an acknowledged hello counts as a healthy link, so backoff resets here
	-- and not when the socket object is created.
	self._fails = 0
	if self._peer and PlaytestTools.role() == "client" then
		self:_status("helping", "Sending this playtest's client output to Wright.")
	elseif self._peer then
		self:_status("helping", "A playtest is running. This window reads its screenshots for Wright.")
	else
		self:_status("connected", self._connectedDetail or "Connected to Wright")
	end
	if self._launcherDirty and not RunService:IsRunning() then
		self._launcherDirty = false
		self:_send({
			type = "playtest_state",
			connectionEpoch = self._identity.connectionEpoch,
			playtest = PlaytestTools.launcherState(),
		})
	end
end

function WSClient:_startHeartbeat(client: any)
	task.spawn(function()
		while self._alive and self._client == client do
			task.wait(Config.HEARTBEAT_INTERVAL)
			if not self._alive or self._client ~= client then break end
			if os.clock() - self._lastReceivedAt > Config.HEARTBEAT_TIMEOUT then
				self:_dropClient()
				self._fails += 1
				self:_scheduleReconnect("Lost contact with Wright")
				break
			end
			self:_send({ type = "ping" }, client)
		end
	end)
end

function WSClient:connect()
	self._alive = true
	if RunService:IsRunning() then
		self:_startLogPushLoop()
	end
	if self._client then return end
	self._identity.connectionEpoch = HttpService:GenerateGUID(false)
	self._welcomed = false
	local ok, client = pcall(function()
		return HttpService:CreateWebStreamClient(Enum.WebStreamClientType.WebSocket, {
			Url = Config.BRIDGE_URL,
		})
	end)
	if not ok or not client then
		self._fails += 1
		self:_scheduleReconnect("connect failed: " .. tostring(client))
		return
	end

	local c: any = client
	self._client = c
	self._lastReceivedAt = os.clock()
	if self._fails == 0 and not self._updateRequired then
		self:_status("connecting", "Connecting to Wright…")
	end
	local helloSent = false
	local function lost(detail: string)
		if self._client ~= c then return end
		self:_dropClient()
		if self._alive then
			self._fails += 1
			self:_scheduleReconnect(detail)
		end
	end
	table.insert(self._conns, c.MessageReceived:Connect(function(raw: string)
		self:_handleRaw(raw, c)
	end))
	pcall(function()
		table.insert(self._conns, c.ErrorOccurred:Connect(function(err)
			lost("error: " .. tostring(err))
		end))
	end)
	pcall(function()
		table.insert(self._conns, c.Closed:Connect(function()
			lost("closed")
		end))
	end)
	local hookedOpened = pcall(function()
		table.insert(self._conns, c.Opened:Connect(function()
			if self._client ~= c then return end
			helloSent = true
			self:_sendHello(c)
		end))
	end)
	task.delay(0.2, function()
		if self._alive and self._client == client and not helloSent then
			helloSent = true
			self:_sendHello(client)
		end
	end)
	if not hookedOpened then
		helloSent = true
		self:_sendHello(c)
	end
	self:_startHeartbeat(c)
end

function WSClient:_dropClient()
	-- A client that said hello before the server may be put on standby
	-- before its first welcome. Keep its launch samples through that retry.
	if self._welcomed or not self._alive then task.spawn(ProfileTools.disconnect) end
	for _, conn in self._conns do conn:Disconnect() end
	table.clear(self._conns)
	local client = self._client
	self._client = nil
	self._welcomed = false
	self._peer = false
	if client then pcall(function() client:Close() end) end
end

function WSClient:_retryDelay(): number
	local steps = Config.RECONNECT_STEPS
	local index = math.clamp(self._fails, 1, #steps)
	return steps[index]
end

local function isPermissionError(detail: string?): boolean
	if type(detail) ~= "string" then return false end
	local lower = string.lower(detail)
	return string.find(lower, "permission", 1, true) ~= nil
		or string.find(lower, "http", 1, true) ~= nil
		or string.find(lower, "denied", 1, true) ~= nil
		or string.find(lower, "not enabled", 1, true) ~= nil
		or string.find(lower, "allow", 1, true) ~= nil
end

function WSClient:_scheduleReconnect(detail: string?)
	if self._reconnectPending then return end
	local delay = self:_retryDelay()
	-- With Wright closed every attempt fails at once; say so plainly instead of
	-- flickering between Connected and Disconnected.
	if not self._updateRequired then
		if isPermissionError(detail) then
			self:_status("waiting", string.format("Allow HTTP access for Wright in Plugins -> Manage Plugins. Retrying in %d s.", delay))
		else
			self:_status("waiting", string.format("Open the Wright app to connect. Retrying in %d s.", delay))
		end
	end
	self._lastDetail = detail
	self._reconnectPending = true
	task.delay(delay, function()
		self._reconnectPending = false
		if self._alive and not self._client then self:connect() end
	end)
end

function WSClient:_standby(retry: number, reason: string, code: any)
	self:_dropClient()
	if code == "plugin_update_required" then
		self._updateRequired = true
		self:_status("update", "Update the Wright plugin: in Wright choose Install plugin, then restart Studio. " .. reason)
		retry = math.max(retry, 10)
	elseif code == "host_update_required" then
		self._updateRequired = true
		self:_status("update", "This plugin is newer than the Wright app. Update Wright. " .. reason)
		retry = math.max(retry, 10)
	elseif code == "peer_released" then
		-- The playtest ended; take the link back straight away.
		self._updateRequired = false
		self:_status("connecting", "Playtest ended. Reconnecting to Wright…")
	else
		self._updateRequired = false
		self:_status("standby", "Another Studio window or playtest is using Wright: " .. reason)
	end
	self._fails = 0
	if self._reconnectPending then return end
	self._reconnectPending = true
	task.delay(retry, function()
		self._reconnectPending = false
		if self._alive and not self._client then self:connect() end
	end)
end

function WSClient:disconnect(reason: string?)
	self._alive = false
	self._fails = 0
	if self._client and self._welcomed then
		self:_send({
			type = "bye",
			connectionEpoch = self._identity.connectionEpoch,
			reason = reason or "disconnect",
		}, self._client)
	end
	self:_dropClient()
	self:_status("off", "Wright is disconnected. Click Connect to reconnect.")
end

function WSClient:projectId(): string
	return self._identity.projectId
end

-- Stream updated place identity or resolved name over the existing open socket
-- without tearing down the connection or bumping connectionEpoch.
function WSClient:updatePlace(identity: any, resolvedPlaceName: string?)
	self._identity.projectId = identity.projectId
	self._identity.projectIdentitySource = identity.projectIdentitySource
	self._identity.formerProjectId = identity.formerProjectId
	if resolvedPlaceName ~= nil then
		self._identity.resolvedPlaceName = if resolvedPlaceName ~= "" then resolvedPlaceName else nil
	elseif game.PlaceId <= 0 then
		self._identity.resolvedPlaceName = nil
	end
	if not self._alive or not self._client or not self._welcomed or self._peer then
		return
	end
	self:_send({
		type = "place_update",
		connectionEpoch = self._identity.connectionEpoch,
		projectId = self._identity.projectId,
		projectIdentitySource = self._identity.projectIdentitySource or "place_attribute",
		formerProjectId = self._identity.formerProjectId,
		placeId = game.PlaceId,
		universeId = game.GameId,
		placeName = game.Name,
		resolvedPlaceName = self._identity.resolvedPlaceName,
		placeVersion = game.PlaceVersion,
		creatorId = game.CreatorId,
	}, self._client)
end

function WSClient:rebind(identity: any)
	self:updatePlace(identity)
end

return WSClient
