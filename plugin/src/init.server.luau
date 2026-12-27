--!nonstrict
-- Wright Studio plugin entry point.
--
-- Connects to the Node orchestrator's StudioBridge over a WebSocket, receives
-- tool commands, executes them against the live DataModel (undo-safe), and
-- sends structured results back. Studio-only.

local RunService = game:GetService("RunService")
local HttpService = game:GetService("HttpService")
local AssetService = game:GetService("AssetService")
local MarketplaceService = game:GetService("MarketplaceService")

-- Never run agent/bridge code inside a live experience.
if not RunService:IsStudio() then
	return
end

local Config = require(script.Config)
local WSClient = require(script.WSClient)
local CommandRouter = require(script.CommandRouter)
local RuntimeBridge = require(script.RuntimeBridge)
local PlaytestTools = require(script.PlaytestTools)
local Recording = require(script.Recording)

local isRunningAtLoad = RunService:IsRunning()

-- Inside a running test, record the game's output from the first moment.
if isRunningAtLoad then
	PlaytestTools.ensureRuntime()
end

local WRIGHT_ICON = "rbxassetid://136208093881316"

-- One label per state, matching the Wright app's connection indicator.
local STATES = {
	connected = { label = "Connected", color = Color3.fromRGB(52, 199, 89) },
	working = { label = "Working", color = Color3.fromRGB(255, 214, 10) },
	connecting = { label = "Connecting", color = Color3.fromRGB(255, 214, 10) },
	waiting = { label = "Waiting for Wright", color = Color3.fromRGB(160, 160, 160) },
	standby = { label = "Standing by", color = Color3.fromRGB(160, 160, 160) },
	helping = { label = "Helping a playtest", color = Color3.fromRGB(52, 199, 89) },
	update = { label = "Update the Wright plugin", color = Color3.fromRGB(255, 159, 10) },
	off = { label = "Off", color = Color3.fromRGB(255, 69, 58) },
}

local uiState = {
	status = "connecting",
	detail = "Starting up…",
	ready = false,
	connected = false,
	pendingToggle = false,
}

local applyStatusUi: ((status: string, detail: string?) -> ())? = nil
local applyActionButtonsUi: ((isReady: boolean, isConnected: boolean) -> ())? = nil
local onConnectToggle: (() -> ())? = nil
local onReconnectClick: (() -> ())? = nil

local function updateActionButtons(isReady: boolean, isConnected: boolean)
	uiState.ready = isReady
	uiState.connected = isConnected
	if applyActionButtonsUi then
		applyActionButtonsUi(isReady, isConnected)
	end
end

local function updateStatus(status: string, detail: string?)
	uiState.status = status
	if detail then
		uiState.detail = detail
	end
	if applyStatusUi then
		applyStatusUi(status, detail)
	end
end

-- Only create the toolbar and status widget in the edit DataModel. Playtest
-- server/client copies never show plugin UI, and creating the DockWidget in a
-- spawned task prevents CreateDockWidgetPluginGuiAsync from delaying WebSocket
-- connection on startup.
if not isRunningAtLoad then
	local toolbar = plugin:CreateToolbar("Wright")
	local toggleButton = toolbar:CreateButton(
		"WrightBridge",
		"Open the Wright status panel",
		WRIGHT_ICON,
		"Wright"
	)
	toggleButton.ClickableWhenViewportHidden = true

	local widget: DockWidgetPluginGui? = nil
	toggleButton.Click:Connect(function()
		if widget then
			widget.Enabled = not widget.Enabled
			toggleButton:SetActive(widget.Enabled)
		else
			uiState.pendingToggle = not uiState.pendingToggle
		end
	end)

	task.spawn(function()
		local widgetInfo = DockWidgetPluginGuiInfo.new(
			Enum.InitialDockState.Bottom,
			false, -- initially enabled
			false, -- don't override saved state
			360, 190, 280, 150
		)
		local okWidget, createdWidget = pcall(function()
			return plugin:CreateDockWidgetPluginGuiAsync("WrightStatus", widgetInfo)
		end)
		local resolvedWidget = if okWidget and createdWidget
			then createdWidget
			else plugin:CreateDockWidgetPluginGui("WrightStatus", widgetInfo)
		widget = resolvedWidget
		resolvedWidget.Title = "Wright"
		if uiState.pendingToggle then
			uiState.pendingToggle = false
			resolvedWidget.Enabled = not resolvedWidget.Enabled
		end
		toggleButton:SetActive(resolvedWidget.Enabled)

		pcall(function()
			resolvedWidget:GetPropertyChangedSignal("Enabled"):Connect(function()
				toggleButton:SetActive(resolvedWidget.Enabled)
			end)
		end)

		local function addCorner(parent: Instance, radius: number)
			local corner = Instance.new("UICorner")
			corner.CornerRadius = UDim.new(0, radius)
			corner.Parent = parent
		end

		local function addStroke(parent: Instance, color: Color3): UIStroke
			local stroke = Instance.new("UIStroke")
			stroke.Color = color
			stroke.Thickness = 1
			stroke.ApplyStrokeMode = Enum.ApplyStrokeMode.Border
			stroke.Parent = parent
			return stroke
		end

		local function addPadding(parent: Instance, px: number, py: number?)
			local pad = Instance.new("UIPadding")
			pad.PaddingLeft = UDim.new(0, px)
			pad.PaddingRight = UDim.new(0, px)
			pad.PaddingTop = UDim.new(0, py or px)
			pad.PaddingBottom = UDim.new(0, py or px)
			pad.Parent = parent
		end

		local root = Instance.new("Frame")
		root.Size = UDim2.fromScale(1, 1)
		root.BackgroundColor3 = Color3.fromRGB(28, 28, 30)
		root.BorderSizePixel = 0
		root.Parent = resolvedWidget
		addPadding(root, 12, 10)

		local rootLayout = Instance.new("UIListLayout")
		rootLayout.SortOrder = Enum.SortOrder.LayoutOrder
		rootLayout.Padding = UDim.new(0, 10)
		rootLayout.Parent = root

		-- Header: Wright logo + title + version on left, live state pill on right.
		local header = Instance.new("Frame")
		header.LayoutOrder = 1
		header.Size = UDim2.new(1, 0, 0, 24)
		header.BackgroundTransparency = 1
		header.Parent = root

		local brandRow = Instance.new("Frame")
		brandRow.Size = UDim2.new(0.5, 0, 1, 0)
		brandRow.BackgroundTransparency = 1
		brandRow.Parent = header

		local brandLayout = Instance.new("UIListLayout")
		brandLayout.FillDirection = Enum.FillDirection.Horizontal
		brandLayout.VerticalAlignment = Enum.VerticalAlignment.Center
		brandLayout.Padding = UDim.new(0, 6)
		brandLayout.Parent = brandRow

		local logo = Instance.new("ImageLabel")
		logo.Size = UDim2.fromOffset(18, 18)
		logo.BackgroundTransparency = 1
		logo.Image = WRIGHT_ICON
		logo.ScaleType = Enum.ScaleType.Fit
		logo.Parent = brandRow

		local titleLabel = Instance.new("TextLabel")
		titleLabel.AutomaticSize = Enum.AutomaticSize.X
		titleLabel.Size = UDim2.fromOffset(0, 20)
		titleLabel.BackgroundTransparency = 1
		titleLabel.Font = Enum.Font.GothamBold
		titleLabel.TextSize = 14
		titleLabel.TextColor3 = Color3.fromRGB(240, 240, 242)
		titleLabel.Text = "Wright"
		titleLabel.Parent = brandRow

		local versionLabel = Instance.new("TextLabel")
		versionLabel.AutomaticSize = Enum.AutomaticSize.X
		versionLabel.Size = UDim2.fromOffset(0, 20)
		versionLabel.BackgroundTransparency = 1
		versionLabel.Font = Enum.Font.Code
		versionLabel.TextSize = 11
		versionLabel.TextColor3 = Color3.fromRGB(130, 130, 138)
		versionLabel.Text = "v" .. tostring(Config.PLUGIN_VERSION)
		versionLabel.Parent = brandRow

		local statusPill = Instance.new("Frame")
		statusPill.AnchorPoint = Vector2.new(1, 0.5)
		statusPill.Position = UDim2.new(1, 0, 0.5, 0)
		statusPill.AutomaticSize = Enum.AutomaticSize.X
		statusPill.Size = UDim2.fromOffset(0, 22)
		statusPill.BackgroundColor3 = Color3.fromRGB(36, 36, 40)
		statusPill.BorderSizePixel = 0
		addCorner(statusPill, 11)
		addStroke(statusPill, Color3.fromRGB(52, 52, 58))
		addPadding(statusPill, 8, 0)
		statusPill.Parent = header

		local statusLabel = Instance.new("TextLabel")
		statusLabel.AutomaticSize = Enum.AutomaticSize.X
		statusLabel.Size = UDim2.new(0, 0, 1, 0)
		statusLabel.BackgroundTransparency = 1
		statusLabel.Font = Enum.Font.GothamMedium
		statusLabel.TextSize = 12
		statusLabel.TextXAlignment = Enum.TextXAlignment.Center
		statusLabel.TextColor3 = Color3.fromRGB(220, 220, 220)
		statusLabel.Text = "● Starting"
		statusLabel.Parent = statusPill

		-- Status detail card
		local detailCard = Instance.new("Frame")
		detailCard.LayoutOrder = 2
		detailCard.Size = UDim2.new(1, 0, 1, -74)
		detailCard.BackgroundColor3 = Color3.fromRGB(36, 36, 40)
		detailCard.BorderSizePixel = 0
		addCorner(detailCard, 6)
		addStroke(detailCard, Color3.fromRGB(52, 52, 58))
		addPadding(detailCard, 10, 8)
		detailCard.Parent = root
		pcall(function()
			local flex = Instance.new("UIFlexItem")
			flex.FlexMode = Enum.UIFlexMode.Fill
			flex.Parent = detailCard
		end)

		local logLabel = Instance.new("TextLabel")
		logLabel.Size = UDim2.fromScale(1, 1)
		logLabel.BackgroundTransparency = 1
		logLabel.Font = Enum.Font.Code
		logLabel.TextSize = 12
		logLabel.TextXAlignment = Enum.TextXAlignment.Left
		logLabel.TextYAlignment = Enum.TextYAlignment.Top
		logLabel.TextWrapped = true
		logLabel.TextColor3 = Color3.fromRGB(185, 185, 192)
		logLabel.Text = "Starting up…"
		logLabel.Parent = detailCard

		-- Footer actions: Disconnect / Connect + Reconnect
		local actions = Instance.new("Frame")
		actions.LayoutOrder = 3
		actions.Size = UDim2.new(1, 0, 0, 30)
		actions.BackgroundTransparency = 1
		actions.Parent = root

		local actionsLayout = Instance.new("UIListLayout")
		actionsLayout.FillDirection = Enum.FillDirection.Horizontal
		actionsLayout.VerticalAlignment = Enum.VerticalAlignment.Center
		actionsLayout.Padding = UDim.new(0, 8)
		actionsLayout.Parent = actions

		local connectButton = Instance.new("TextButton")
		connectButton.LayoutOrder = 1
		connectButton.AutomaticSize = Enum.AutomaticSize.X
		connectButton.Size = UDim2.fromOffset(0, 28)
		connectButton.BackgroundColor3 = Color3.fromRGB(42, 42, 46)
		connectButton.BorderSizePixel = 0
		connectButton.Font = Enum.Font.GothamMedium
		connectButton.TextSize = 12
		connectButton.TextColor3 = Color3.fromRGB(145, 145, 152)
		connectButton.Text = "Starting…"
		connectButton.AutoButtonColor = false
		connectButton.Active = false
		addCorner(connectButton, 6)
		local connectStroke = addStroke(connectButton, Color3.fromRGB(58, 58, 64))
		addPadding(connectButton, 12, 0)
		connectButton.Parent = actions

		local reconnectButton = Instance.new("TextButton")
		reconnectButton.LayoutOrder = 2
		reconnectButton.AutomaticSize = Enum.AutomaticSize.X
		reconnectButton.Size = UDim2.fromOffset(0, 28)
		reconnectButton.BackgroundColor3 = Color3.fromRGB(40, 40, 45)
		reconnectButton.BorderSizePixel = 0
		reconnectButton.Font = Enum.Font.GothamMedium
		reconnectButton.TextSize = 12
		reconnectButton.TextColor3 = Color3.fromRGB(220, 220, 226)
		reconnectButton.Text = "Reconnect"
		reconnectButton.AutoButtonColor = true
		reconnectButton.Visible = false
		addCorner(reconnectButton, 6)
		addStroke(reconnectButton, Color3.fromRGB(62, 62, 70))
		addPadding(reconnectButton, 12, 0)
		reconnectButton.Parent = actions

		applyActionButtonsUi = function(isReady: boolean, isConnected: boolean)
			if not isReady then
				connectButton.Text = "Starting…"
				connectButton.BackgroundColor3 = Color3.fromRGB(42, 42, 46)
				connectButton.TextColor3 = Color3.fromRGB(145, 145, 152)
				connectStroke.Color = Color3.fromRGB(58, 58, 64)
				connectButton.AutoButtonColor = false
				connectButton.Active = false
				reconnectButton.Visible = false
				return
			end
			connectButton.AutoButtonColor = true
			connectButton.Active = true
			if isConnected then
				connectButton.Text = "Disconnect"
				connectButton.BackgroundColor3 = Color3.fromRGB(48, 34, 36)
				connectButton.TextColor3 = Color3.fromRGB(255, 118, 112)
				connectStroke.Color = Color3.fromRGB(96, 52, 56)
				reconnectButton.Visible = true
			else
				connectButton.Text = "Connect"
				connectButton.BackgroundColor3 = Color3.fromRGB(240, 240, 242)
				connectButton.TextColor3 = Color3.fromRGB(20, 20, 22)
				connectStroke.Color = Color3.fromRGB(240, 240, 242)
				reconnectButton.Visible = false
			end
		end

		applyStatusUi = function(status: string, detail: string?)
			local state = STATES[status] or { label = status, color = Color3.fromRGB(255, 69, 58) }
			statusLabel.TextColor3 = state.color
			statusLabel.Text = "● " .. state.label
			if detail then
				logLabel.Text = detail
			end
		end

		connectButton.MouseButton1Click:Connect(function()
			if onConnectToggle then
				onConnectToggle()
			end
		end)

		reconnectButton.MouseButton1Click:Connect(function()
			if onReconnectClick then
				onReconnectClick()
			end
		end)

		applyActionButtonsUi(uiState.ready, uiState.connected)
		applyStatusUi(uiState.status, uiState.detail)
	end)
end

-- ── Connection lifecycle ───────────────────────────────────────────────────
-- Stable for this plugin/DataModel lifetime and different across concurrently
-- open Studio windows. A global plugin setting cannot be used here because it
-- gives every Studio process the same identity.
local pluginInstanceId = HttpService:GenerateGUID(false)
-- Stable in-memory identity for an unpublished place before any Wright edit
-- needs to persist it onto the DataModel.
local sessionUnpublishedId = "unpublished:" .. HttpService:GenerateGUID(false)

-- Poll fast right after opening (Studio may fill in PlaceId/GameId/PlaceVersion
-- asynchronously or publish mid-session), then settle to a calm 2 s cadence.
local PLACE_POLL_FAST_SECONDS = 1
local PLACE_POLL_FAST_TICKS = 15
local PLACE_POLL_STEADY_SECONDS = 2

local function placeAttribute(): string?
	local ok, value = pcall(function()
		return game:GetAttribute("WrightProjectId")
	end)
	return if ok and type(value) == "string" and value ~= "" then value else nil
end

local lastUnpublishedId: string? = nil

-- Persist the unpublished identity onto `game` lazily — only when Wright is
-- actually about to mutate or launch a playtest in an unpublished place. That
-- way merely opening a fresh Baseplate (or a slow-loading cloud place) never
-- dirties the DataModel.
local function ensureUnpublishedAttribute()
	if RunService:IsRunning() or game.PlaceId > 0 then
		return
	end
	if placeAttribute() then
		return
	end
	local id = lastUnpublishedId or sessionUnpublishedId
	pcall(function()
		game:SetAttribute("WrightProjectId", id)
	end)
end

-- Which place this DataModel is. Re-evaluated whenever Studio fills in or
-- updates PlaceId/GameId/PlaceVersion while the place stays open.
local function resolveIdentity(): { projectId: string, projectIdentitySource: string, formerProjectId: string? }
	-- Studio rebuilds the plugin inside a new DataModel for play/run, which
	-- may be named "Game" and lose DataModel attributes. A test Wright started
	-- carries the edit window's identity in its args (GetTestArgs), so the
	-- play server and client stay bound to the exact place that started it.
	local args = PlaytestTools.testArgs()
	if args and type(args.projectId) == "string" and args.projectId ~= "" then
		local source = if string.sub(args.projectId, 1, 6) == "place:" then "place" else "place_attribute"
		return { projectId = args.projectId, projectIdentitySource = source }
	end

	local attribute = placeAttribute()
	if game.PlaceId > 0 then
		-- A published place is always `place:<PlaceId>`. If it was previously
		-- worked on as an unpublished place in this session (or carried the
		-- attribute from an earlier save), pass `formerProjectId` so chats and
		-- plans follow it seamlessly. Nothing is ever written into a published place.
		local former = if attribute and string.sub(attribute, 1, 12) == "unpublished:"
			then attribute
			elseif lastUnpublishedId and string.sub(lastUnpublishedId, 1, 12) == "unpublished:"
				then lastUnpublishedId
			else nil
		return { projectId = "place:" .. tostring(game.PlaceId), projectIdentitySource = "place", formerProjectId = former }
	end

	if attribute then
		if string.sub(attribute, 1, 12) == "unpublished:" then
			lastUnpublishedId = attribute
		end
		return { projectId = attribute, projectIdentitySource = "place_attribute" }
	end

	lastUnpublishedId = sessionUnpublishedId
	return { projectId = sessionUnpublishedId, projectIdentitySource = "place_attribute" }
end

-- Roblox creates a newly published slot with a temporary name like
-- "<username>'s Place: 12252026_1" before applying the user's chosen title.
local function isTemporaryAutoPlaceName(name: string): boolean
	return string.match(name, "'s Place:%s*%d+_%d+$") ~= nil
end

-- Resolve the authoritative published place name inside Studio's authenticated
-- session. AssetService:GetGamePlacesAsync() works even for Private experiences
-- in ~70 ms; MarketplaceService:GetProductInfoAsync() is the secondary fallback.
local function fetchPublishedPlaceName(targetPlaceId: number): string?
	if targetPlaceId <= 0 then
		return nil
	end
	local okPages, resolved = pcall(function()
		local pages = AssetService:GetGamePlacesAsync()
		local pageCount = 0
		while pageCount < 10 do
			pageCount += 1
			for _, item in ipairs(pages:GetCurrentPage()) do
				if item.PlaceId == targetPlaceId and type(item.Name) == "string" and item.Name ~= "" then
					return item.Name
				end
			end
			if pages.IsFinished then
				break
			end
			pages:AdvanceToNextPageAsync()
		end
		return nil
	end)
	if okPages and type(resolved) == "string" and resolved ~= "" then
		return resolved
	end

	local okInfo, info = pcall(function()
		return MarketplaceService:GetProductInfoAsync(targetPlaceId, Enum.InfoType.Asset)
	end)
	if okInfo and type(info) == "table" and type(info.Name) == "string" and info.Name ~= "" then
		return info.Name
	end
	return nil
end

local identity = resolveIdentity()
local resolvedPlaceName: string? = nil

local client
client = WSClient.new({
	onCommand = function(command, params, context)
		return CommandRouter.dispatch(command, params, context, {
			projectId = client:projectId(),
		})
	end,
	onStatus = function(status, detail)
		updateStatus(status, detail)
	end,
	onBeforeMutate = ensureUnpublishedAttribute,
}, {
	pluginInstanceId = pluginInstanceId,
	projectId = identity.projectId,
	projectIdentitySource = identity.projectIdentitySource,
	formerProjectId = identity.formerProjectId,
	studioVersion = version(),
})

local unloading = false
local nameLookupSeq = 0

local function refreshPublishedName()
	if RunService:IsRunning() or unloading or game.PlaceId <= 0 then
		return
	end
	nameLookupSeq += 1
	local seq = nameLookupSeq
	local targetPlaceId = game.PlaceId
	local retries = { 0, 1.5, 3, 6 }
	task.spawn(function()
		for _, waitSeconds in ipairs(retries) do
			if waitSeconds > 0 then
				task.wait(waitSeconds)
			end
			if unloading or seq ~= nameLookupSeq or game.PlaceId ~= targetPlaceId then
				return
			end
			local name = fetchPublishedPlaceName(targetPlaceId)
			if unloading or seq ~= nameLookupSeq or game.PlaceId ~= targetPlaceId then
				return
			end
			if name and name ~= resolvedPlaceName then
				resolvedPlaceName = name
				client:updatePlace(resolveIdentity(), resolvedPlaceName)
			end
			-- Keep retrying while Roblox is mid-initial-publish (placeVersion 0,
			-- creatorId 0, or temporary "<user>'s Place: MMDDYYYY_N" title) or
			-- when the first lookup returned nothing.
			local midPublish = game.PlaceVersion == 0 or game.CreatorId == 0
			if name and not midPublish and not isTemporaryAutoPlaceName(name) then
				return
			end
		end
	end)
end

-- Kick off authenticated name resolution right away if already published.
if not RunService:IsRunning() and game.PlaceId > 0 then
	refreshPublishedName()
end

-- The edit window re-reads its place metadata instead of relying on
-- changed-signals (PlaceId's does not fire for a plugin). Updates stream over
-- the already-open WebSocket via `place_update` so publishing or late metadata
-- never drops the connection.
if not RunService:IsRunning() then
	local seen = {
		placeId = game.PlaceId,
		gameId = game.GameId,
		creatorId = game.CreatorId,
		placeVersion = game.PlaceVersion,
		name = game.Name,
	}
	task.spawn(function()
		local ticks = 0
		while not unloading do
			ticks += 1
			task.wait(if ticks <= PLACE_POLL_FAST_TICKS then PLACE_POLL_FAST_SECONDS else PLACE_POLL_STEADY_SECONDS)
			if unloading then
				break
			end
			local pId = game.PlaceId
			local gId = game.GameId
			local cId = game.CreatorId
			local pVer = game.PlaceVersion
			local pName = game.Name
			if pId ~= seen.placeId or gId ~= seen.gameId or cId ~= seen.creatorId or pVer ~= seen.placeVersion or pName ~= seen.name then
				local identityChanged = pId ~= seen.placeId or gId ~= seen.gameId or cId ~= seen.creatorId or pVer ~= seen.placeVersion
				seen = { placeId = pId, gameId = gId, creatorId = cId, placeVersion = pVer, name = pName }
				if pId <= 0 then
					resolvedPlaceName = nil
				end
				local next = resolveIdentity()
				if
					next.projectId ~= client:projectId()
					and not next.formerProjectId
					and string.sub(client:projectId(), 1, 12) == "unpublished:"
				then
					next.formerProjectId = client:projectId()
				end
				client:updatePlace(next, if pId > 0 then resolvedPlaceName else "")
				if pId > 0 and (identityChanged or not resolvedPlaceName) then
					refreshPublishedName()
				end
			end
		end
	end)
end

-- In a playtest, let the play server reach this plugin's copy in the play client.
RuntimeBridge.start(function(command, params)
	return CommandRouter.dispatch(command, params, nil, { projectId = client:projectId() })
end)

local connected = false

local function setConnected(value: boolean)
	if connected == value then
		return
	end
	connected = value
	updateActionButtons(true, value)
	if value then
		client:connect()
	else
		client:disconnect()
	end
end

onConnectToggle = function()
	setConnected(not connected)
end

onReconnectClick = function()
	connected = true
	updateActionButtons(true, true)
	client:disconnect()
	client:connect()
end

setConnected(true)

plugin.Unloading:Connect(function()
	unloading = true
	client:disconnect("unloading")
	pcall(CommandRouter.unload)
	if type((Recording :: any).unload) == "function" then
		pcall((Recording :: any).unload)
	end
end)

-- Inside a playtest this line would only be noise in the game's output.
if not RunService:IsRunning() then
	print("[Wright] Plugin loaded. Connecting to the Wright app automatically.")
end
