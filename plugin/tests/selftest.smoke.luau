-- Run with Lune from the repository root: lune run plugin/tests/selftest.smoke.luau
-- Exercises the screenshot, playtest-snippet and input modules against small
-- fakes of the Studio services they call. No Studio session is accessed, so
-- this checks the plugin's own logic, not Studio's behaviour.
local fs = require("@lune/fs")
local luau = require("@lune/luau")
local roblox = require("@lune/roblox")
local serde = require("@lune/serde")
local task = require("@lune/task")

local Vector2 = roblox.Vector2
local passed = 0
local function check(name: string, condition: any)
	assert(condition, name)
	passed += 1
end

-- ── Fake instances ─────────────────────────────────────────────────────────
local ANCESTRY = {
	ScreenGui = { "LayerCollector" },
	Frame = { "GuiObject" },
	TextLabel = { "GuiObject" },
	TextBox = { "GuiObject" },
	TextButton = { "GuiButton", "GuiObject" },
	ImageButton = { "GuiButton", "GuiObject" },
	ImageLabel = { "GuiObject" },
	LocalScript = { "LuaSourceContainer" },
	ScrollingFrame = { "GuiObject" },
	PlayerGui = { "BasePlayerGui" },
}
local created: { any } = {}
local onParented: ((instance: any) -> ())? = nil

local function fakeInstance(className: string, name: string?, props: any?)
	local instance = { ClassName = className, Name = name or className, _children = {}, _parent = nil, Visible = true, Enabled = true, Active = false }
	for key, value in props or {} do
		instance[key] = value
	end
	function instance:IsA(kind)
		return kind == className or table.find(ANCESTRY[className] or {}, kind) ~= nil
	end
	function instance:GetChildren()
		return table.clone(self._children)
	end
	function instance:GetDescendants()
		local list = {}
		local function walk(node)
			for _, child in node._children do
				table.insert(list, child)
				walk(child)
			end
		end
		walk(self)
		return list
	end
	function instance:FindFirstChild(childName)
		for _, child in self._children do
			if child.Name == childName then
				return child
			end
		end
		return nil
	end
	instance.WaitForChild = instance.FindFirstChild
	function instance:FindFirstChildOfClass(kind)
		for _, child in self._children do
			if child.ClassName == kind then
				return child
			end
		end
		return nil
	end
	function instance:IsDescendantOf(other)
		local current = self._parent
		while current do
			if current == other then
				return true
			end
			current = current._parent
		end
		return false
	end
	function instance:GetFullName()
		local names, current = {}, self
		while current do
			table.insert(names, 1, current.Name)
			current = current._parent
		end
		return table.concat(names, ".")
	end
	function instance:Destroy()
		self.destroyed = true
	end
	function instance:FindFirstAncestorWhichIsA(kind)
		local current = self._parent
		while current do
			if current:IsA(kind) then
				return current
			end
			current = current._parent
		end
		return nil
	end
	function instance:Clone()
		local copied = {}
		for key, value in instance do
			if key ~= "_children" and key ~= "_parent" and key ~= "ClassName" and key ~= "Name" then
				copied[key] = value
			end
		end
		local copy = fakeInstance(className, instance.Name, copied)
		for _, child in instance._children do
			child:Clone().Parent = copy
		end
		return copy
	end
	function instance:Invoke(...)
		return self.OnInvoke(...)
	end
	table.insert(created, instance)
	return setmetatable({}, {
		__index = function(_, key)
			if key == "Parent" then
				return instance._parent
			end
			return instance[key]
		end,
		__newindex = function(proxy, key, value)
			if key == "Parent" then
				instance._parent = value
				if value then
					table.insert(value._children, proxy)
					if onParented then
						onParented(proxy)
					end
				end
			else
				instance[key] = value
			end
		end,
	})
end

local function loadModule(name: string, environment: { [string]: any }, dependencies: { [string]: any }?): any
	local scope = table.clone(roblox)
	scope.script = { Parent = setmetatable({}, { __index = function(_, key) return key end }) }
	scope.require = function(key)
		-- Undo recordings go through the real Recording module unless a test supplies one.
		if key == "Recording" and not (dependencies or {}).Recording then
			return loadModule("Recording", environment, { Config = { GROUP_RUN_UNDO = true } })
		end
		if key == "RevertStore" and not (dependencies or {})[key] then
			return { tokenOf = function() return "test-token" end, find = function() return nil end, target = function(inst) return { token = "test-token", path = inst.Name, className = inst.ClassName } end, hold = function() end, isHeld = function() return false end, release = function() end }
		end
		return assert((dependencies or {})[key], "missing dependency " .. tostring(key))
	end
	scope.task = task
	for key, value in environment do
		scope[key] = value
	end
	return luau.load(fs.readFile("plugin/src/" .. name .. ".luau"), { debugName = name, environment = scope })()
end

local function services(map: { [string]: any })
	return { GetService = function(_, name) return assert(map[name], "service " .. name) end }
end

local function decodeBase64(text: string): buffer
	local alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
	local values = {}
	for index = 1, 64 do
		values[string.byte(alphabet, index)] = index - 1
	end
	local padding = if string.sub(text, -2) == "==" then 2 elseif string.sub(text, -1) == "=" then 1 else 0
	local out = buffer.create(#text / 4 * 3 - padding)
	local cursor = 0
	for index = 1, #text, 4 do
		local a, b, c, d = string.byte(text, index, index + 3)
		local triple = values[a] * 262144 + values[b] * 4096 + (values[c] or 0) * 64 + (values[d] or 0)
		for shift = 16, 0, -8 do
			if cursor < buffer.len(out) then
				buffer.writeu8(out, cursor, bit32.band(bit32.rshift(triple, shift), 255))
				cursor += 1
			end
		end
	end
	return out
end

-- ── Screenshots ────────────────────────────────────────────────────────────
do
	local function pixelAt(x, y)
		return x % 251, y % 241, (x + y) % 239, 255
	end
	local function fakeImage(width, height, sample)
		local image = { Size = Vector2.new(width, height), reads = 0 }
		function image:ReadPixelsBuffer(position, size)
			assert(size.X <= 1024 and size.Y <= 1024, "a read must stay within one tile")
			assert(position.X + size.X <= width and position.Y + size.Y <= height, "a read must stay inside the image")
			self.reads += 1
			local out = buffer.create(size.X * size.Y * 4)
			for y = 0, size.Y - 1 do
				for x = 0, size.X - 1 do
					local r, g, b, a = sample(position.X + x, position.Y + y)
					local at = (y * size.X + x) * 4
					buffer.writeu8(out, at, r)
					buffer.writeu8(out, at + 1, g)
					buffer.writeu8(out, at + 2, b)
					buffer.writeu8(out, at + 3, a)
				end
			end
			return out
		end
		function image:DrawImageTransformed(_position, scale, _rotation, source)
			self.drawnFrom, self.drawnScale = source, scale
		end
		function image:Destroy()
			self.destroyed = true
		end
		return image
	end

	local native = { width = 1100, height = 1030 }
	local canScale = true
	local apiAllowed = true
	local renders = true
	local running = false
	local lastTarget = nil
	local camera = { ViewportSize = Vector2.new(1100, 1030), FieldOfView = 70 }
	local cf, vec = roblox.CFrame, roblox.Vector3
	local original, focus = cf.new(10, 3, 5), cf.new(10, 3, -5)
	camera.CFrame, camera.Focus = original, focus
	local target = fakeInstance("BasePart", "Box", { CFrame = cf.new(1, 2, 3), Size = vec.new(3, 3, 3) })
	local shotCamera = nil
	-- The game's UI: the StarterGui preview in edit mode, a player's ScreenGuis in a playtest.
	local starterGui = { ShowDevelopmentGui = true }
	local function screenGui(enabled: boolean)
		return { Enabled = enabled, IsA = function(_, class) return class == "ScreenGui" end }
	end
	local hud, closedMenu = screenGui(true), screenGui(false)
	local playerGui = { GetChildren = function() return { hud, closedMenu, { IsA = function() return false end } } end }
	local uiAtCapture = nil
	local capture = loadModule("CaptureTools", {
		game = services({
			AssetService = {
				CreateEditableImageAsync = function(_, content)
					if not apiAllowed then
						error("EditableImage API is not enabled")
					end
					assert(content == "rbxtemp://1", "the captured id is the one read")
					return fakeImage(native.width, native.height, pixelAt)
				end,
				CreateEditableImage = function(_, options)
					if not canScale then
						error("no scaling here")
					end
					lastTarget = fakeImage(options.Size.X, options.Size.Y, pixelAt)
					return lastTarget
				end,
			},
			CaptureService = {
				CaptureScreenshot = function(_, callback)
					shotCamera = camera.CFrame
					uiAtCapture = { preview = starterGui.ShowDevelopmentGui, hud = hud.Enabled, closedMenu = closedMenu.Enabled }
					if renders then
						task.delay(0.01, callback, "rbxtemp://1")
					end
				end,
			},
			HttpService = { GenerateGUID = function() return "capture-" .. tostring(os.clock()) end },
			Players = { LocalPlayer = { FindFirstChildOfClass = function(_, class) return if class == "PlayerGui" then playerGui else nil end } },
			StarterGui = starterGui,
			RunService = {
				IsRunning = function() return running end,
				RenderStepped = { Connect = function() error("no render loop in this test") end },
			},
		}),
		workspace = { CurrentCamera = camera },
		Content = { fromUri = function(uri) return uri end },
		Enum = setmetatable({}, { __index = function() return setmetatable({}, { __index = function() return true end }) end }),
	}, { PathResolver = { resolve = function(path) return if path == "Workspace.Box" then target else nil end, toPath = function() return "Workspace.Box" end } })

	local function encode(text)
		return capture.base64(buffer.fromstring(text), 0, #text)
	end
	for input, expected in { [""] = "", f = "Zg==", fo = "Zm8=", foo = "Zm9v", foob = "Zm9vYg==", fooba = "Zm9vYmE=", foobar = "Zm9vYmFy" } do
		check("base64 of '" .. input .. "'", encode(input) == expected)
	end
	check("base64 honours offset and length", capture.base64(buffer.fromstring("xxfoobarxx"), 2, 6) == "Zm9vYmFy")

	-- Unscaled: 1100x1030 fits within 1280, and needs four tiles.
	local shot = capture.screenshot(1280, nil)
	check("edit screenshot succeeds", shot.success and shot.data.width == 1100 and shot.data.height == 1030)
	check("it reports the viewport and native size", shot.data.viewportWidth == 1100 and shot.data.nativeHeight == 1030 and shot.data.bytes == 1100 * 1030 * 4)
	local total = shot.data.bytes
	local pixels = buffer.create(total)
	local offset = 0
	local pieces = 0
	while offset < total do
		local piece = capture.chunk(shot.data.captureId, offset, 393216)
		assert(piece.success and piece.data.offset == offset, "chunks arrive in order")
		local decoded = decodeBase64(piece.data.data)
		assert(buffer.len(decoded) == piece.data.length, "a chunk decodes to its stated length")
		buffer.copy(pixels, offset, decoded)
		offset += piece.data.length
		pieces += 1
		check("done is set only on the last chunk " .. pieces, piece.data.done == (offset >= total))
	end
	check("the picture needed several chunks", pieces == math.ceil(total / 393216))
	local intact = true
	for _, point in { { 0, 0 }, { 1023, 0 }, { 1024, 0 }, { 1099, 1029 }, { 500, 1024 }, { 1024, 1024 }, { 37, 911 } } do
		local r, g, b, a = pixelAt(point[1], point[2])
		local at = (point[2] * 1100 + point[1]) * 4
		if buffer.readu8(pixels, at) ~= r or buffer.readu8(pixels, at + 1) ~= g or buffer.readu8(pixels, at + 2) ~= b or buffer.readu8(pixels, at + 3) ~= a then
			intact = false
		end
	end
	check("tiles are stitched into one image in the right places", intact)
	check("a chunk past the end is refused", not capture.chunk(shot.data.captureId, total, 10).success)
	check("release forgets the capture", capture.release(shot.data.captureId).success and capture.chunk(shot.data.captureId, 0, 10).code == "capture_expired")

	-- Scaled down when larger than the limit.
	native = { width = 2200, height = 600 }
	local scaled = capture.read("rbxtemp://1", 1100)
	check("a large capture is scaled to the limit", scaled.success and scaled.data.width == 1100 and scaled.data.height == 300 and scaled.data.nativeWidth == 2200)
	check("scaling draws the source into the smaller image", lastTarget ~= nil and lastTarget.drawnFrom ~= nil and math.abs(lastTarget.drawnScale.X - 0.5) < 1e-6)
	canScale = false
	local unscaled = capture.read("rbxtemp://1", 1100)
	check("when Studio cannot scale, the full picture is sent", unscaled.success and unscaled.data.width == 2200 and unscaled.data.height == 600)
	canScale = true

	-- Only three captures are held.
	local ids = {}
	native = { width = 300, height = 200 }
	for index = 1, 4 do
		ids[index] = capture.read("rbxtemp://1", 1280).data.captureId
		task.wait(0.01)
	end
	check("old captures are dropped when too many are held", capture.chunk(ids[4], 0, 9).success and not capture.chunk(unscaled.data.captureId, 0, 9).success)

	apiAllowed = false
	local blocked = capture.read("rbxtemp://1", 1280)
	check("a disabled image API is explained", not blocked.success and blocked.code == "image_api_disabled" and string.find(blocked.error, "Allow Mesh / Image APIs", 1, true) ~= nil)
	apiAllowed = true

	renders = false
	local started = os.clock()
	local timedOut = capture.begin()
	check("a capture that never completes times out with advice", not timedOut.success and timedOut.code == "capture_timeout" and os.clock() - started < 12)
	renders = true

	-- Hiding the game's UI for one picture.
	native = { width = 300, height = 200 }
	local withUi = capture.screenshot(1280, nil)
	check("an ordinary edit picture keeps the UI preview", withUi.success and uiAtCapture.preview == true and withUi.data.uiHidden == nil)
	local sceneOnly = capture.screenshot(1280, nil, true)
	check("hideUi turns the UI preview off for the picture", sceneOnly.success and uiAtCapture.preview == false and sceneOnly.data.uiHidden == true)
	check("and turns it back on afterwards", starterGui.ShowDevelopmentGui == true)
	starterGui.ShowDevelopmentGui = false
	capture.screenshot(1280, nil, true)
	check("a preview the user had turned off stays off", starterGui.ShowDevelopmentGui == false)
	starterGui.ShowDevelopmentGui = true
	renders = false
	local hiddenTimeout = capture.begin(true)
	check("the UI comes back even when the capture fails", not hiddenTimeout.success and starterGui.ShowDevelopmentGui == true)
	renders = true
	running = true
	local playScene = capture.begin(true)
	check("in a playtest hideUi disables the player's open ScreenGuis for the picture", playScene.success and uiAtCapture.hud == false and playScene.data.uiHidden == true)
	check("and restores only the ones it disabled", hud.Enabled == true and closedMenu.Enabled == false and starterGui.ShowDevelopmentGui == true)
	local playWithUi = capture.begin()
	check("a playtest picture keeps the UI unless asked", playWithUi.success and uiAtCapture.hud == true and playWithUi.data.uiHidden == nil)
	running = false

	running = true
	check("a running game may not read pixels", capture.read("rbxtemp://1", 1280).code == "wrong_data_model")
	check("a running game can still capture", capture.begin().success)
	check("the one-step edit capture refuses in a running game", capture.screenshot(1280, nil).code == "wrong_data_model")
	running = false
	check("an unknown lookAt target is reported", string.find(capture.screenshot(1280, "Workspace.Nope").error, "Instance not found", 1, true) ~= nil)
	local overhead = capture.screenshot(1280, "Workspace.Box", true, { pitch = 90 })
	check("top view points straight down at the target", overhead.success and shotCamera.LookVector.Y < -0.999
		and (shotCamera.Position - target.CFrame.Position).Unit.Y > 0.999)
	check("framing restores both camera properties", camera.CFrame == original and camera.Focus == focus)
	local turned = capture.screenshot(1280, nil, false, { yaw = 90, roll = 90 })
	check("a free view turns and rolls in place", turned.success and shotCamera.Position == original.Position
		and shotCamera.LookVector.X > 0.999 and math.abs(shotCamera.UpVector.Y) < 0.001)
	local begin = capture.begin
	capture.begin = function() error("capture interrupted") end
	local interrupted = capture.screenshot(1280, "Workspace.Box", false, { yaw = 90 })
	capture.begin = begin
	check("a failed camera shot restores the view", not interrupted.success and camera.CFrame == original and camera.Focus == focus)
end

-- ── How printed and returned values read ───────────────────────────────────
do
	local text = loadModule("ValueText", {}).format
	check("top-level strings stay bare, nested ones are quoted", text("hi") == "hi" and text({ "a\nb" }) == '{ "a\\nb" }')
	check("arrays, maps and nesting read like Luau", text({ 1, { x = 2 }, ["two words"] = 3 }) == '{ 1, { x = 2 }, ["two words"] = 3 }')
	check("empty tables", text({}) == "{}")
	check("Roblox values read like the code that makes them", text({ roblox.Vector3.new(1, 2.5, -0.1234) }) == "{ Vector3.new(1, 2.5, -0.123) }"
		and text(roblox.Color3.fromRGB(220, 235, 255)) == "Color3.fromRGB(220, 235, 255)" and text(roblox.CFrame.new(1, 2, 3)) == "CFrame.new(1, 2, 3)")
	local loop = { name = "loop" }
	loop.self = loop
	check("a table that holds itself stops", text(loop) == '{ name = "loop", self = { <cycle> } }')
	local deep = { { { { { 1 } } } } }
	check("deep tables are cut", text(deep) == "{ { { { {...} } } } }")
	local many = {}
	for index = 1, 100 do many[index] = index end
	check("long tables say how much is left", string.find(text(many), "... 60 more }", 1, true) ~= nil)
	check("a __tostring is respected", text(setmetatable({}, { __tostring = function() return "Thing" end })) == "Thing")
	check("functions do not show an address", text({ print }) == "{ function }")
end

-- ── Snippets inside a running game, and the client relay ───────────────────
do
	local runningAsClient = false
	local replicated = fakeInstance("ReplicatedStorage")
	local serverScripts = fakeInstance("ServerScriptService")
	local player = fakeInstance("Player", "Tester")
	local playerScripts = fakeInstance("PlayerScripts")
	playerScripts.Parent = player
	local players = { LocalPlayer = player, GetPlayers = function() return { player } end }
	local http = { JSONEncode = function(_, value) return serde.encode("json", value) end }
	local testArgs = nil
	local gameServices = services({
		Players = players, ReplicatedStorage = replicated, ServerScriptService = serverScripts, HttpService = http,
		RunService = { IsRunning = function() return true end, IsClient = function() return runningAsClient end },
		StudioTestService = { GetTestArgs = function() return testArgs end },
	})
	local started = 0
	-- A script that gets a parent starts running, like in a real playtest.
	onParented = function(instance)
		if (instance.ClassName == "Script" or instance.ClassName == "LocalScript") and instance.Source then
			started += 1
			local scope = table.clone(roblox)
			scope.script = instance
			scope.game = gameServices
			scope.Instance = { new = function(kind) return fakeInstance(kind) end }
			scope.typeof = function(value)
				return if type(value) == "table" and value.ClassName then "Instance" else typeof(value)
			end
			scope.require = function(module)
				return luau.load(module.Source, { debugName = "snippet", environment = table.clone(scope) })()
			end
			luau.load(instance.Source, { debugName = instance.Name, environment = scope })()
		end
	end
	local bridge = loadModule("RuntimeBridge", {
		game = gameServices,
		Instance = { new = function(kind) return fakeInstance(kind) end },
		script = { Parent = { ValueText = fakeInstance("ModuleScript", "ValueText", { Source = fs.readFile("plugin/src/ValueText.luau") }) } },
	})

	local ran = bridge.eval("print('hi', 2)\nwarn('careful')\nreturn 1 + 1, 'x', { a = 1 }")
	check("a snippet runs inside the game", ran.success and ran.data.output[1] == "hi 2" and ran.data.output[2] == "[warn] careful")
	check("its return values come back as text", ran.data.returned[1] == "2" and ran.data.returned[2] == "x" and ran.data.returned[3] == "{ a = 1 }")
	local shaped = bridge.eval("return { -33, -11, 11, 33 }, { 1, 2, name = 'x', [false] = true }")
	check("returned tables show what they hold", shaped.success and shaped.data.returned[1] == "{ -33, -11, 11, 33 }"
		and shaped.data.returned[2] == '{ 1, 2, [false] = true, name = "x" }')
	check("the runner carries its own copy of the formatter", serverScripts:FindFirstChild("__WrightSnippetRunner"):FindFirstChild("ValueText") ~= nil)
	check("the runner is a Script in ServerScriptService", serverScripts:FindFirstChild("__WrightSnippetRunner") ~= nil and started == 1)
	local failed = bridge.eval("error('boom')")
	check("a failing snippet reports its error and keeps its output", not failed.success and failed.code == "luau_error" and string.find(failed.error, "boom", 1, true) ~= nil)
	check("the runner is reused", started == 1)
	local described = bridge.eval("return game:GetService('ServerScriptService')")
	check("instances come back as a path and class", described.success and string.find(described.data.returned[1], "(ServerScriptService)", 1, true) ~= nil)
	local noisy = bridge.eval("for index = 1, 500 do print(index) end")
	check("output is capped", noisy.success and #noisy.data.output == 200 and noisy.data.truncated == true)
	check("empty code is refused", not bridge.eval("").success)

	-- Relay: the server creates the RemoteFunction, the client answers it.
	bridge.start(function() error("the server never dispatches relayed work") end)
	local remote = replicated:FindFirstChild("__WrightClientRelay")
	check("the server creates the relay", remote ~= nil and remote.ClassName == "RemoteFunction")
	bridge.start(function() end)
	check("starting twice keeps one relay", #replicated:GetChildren() == 1)

	runningAsClient = true
	local seen = {}
	bridge.start(function(command, params)
		table.insert(seen, { command = command, params = params })
		if command == "runtime_eval" then
			error("exploded")
		end
		return { success = true, data = { echoed = params.value } }
	end)
	task.wait(0.05)
	check("the client answers the relay", type(remote.OnClientInvoke) == "function")
	local answered = remote.OnClientInvoke({ command = "ui_snapshot", params = { value = 7 } })
	check("an allowed command reaches the client's dispatcher", answered.success and answered.data.echoed == 7 and seen[1].command == "ui_snapshot")
	check("anything else is refused by the client", not remote.OnClientInvoke({ command = "create_instance", params = {} }).success and #seen == 1)
	check("a malformed request is refused", not remote.OnClientInvoke("nope").success)
	check("a client error becomes a failed result", not remote.OnClientInvoke({ command = "runtime_eval", params = {} }).success)
	check("the client cannot relay further", bridge.invokeClient("ui_snapshot", {}).code == "wrong_data_model")

	runningAsClient = false
	remote.InvokeClient = function(_, target, envelope)
		assert(target == player, "the relay goes to the player")
		return remote.OnClientInvoke(envelope)
	end
	local relayed = bridge.invokeClient("ui_snapshot", { value = 9 })
	check("the server reaches the client through the relay", relayed.success and relayed.data.echoed == 9)
	remote.InvokeClient = function() task.wait(5) end
	local slow = bridge.invokeClient("ui_snapshot", {}, 0.2)
	check("a silent client times out", not slow.success and slow.code == "client_timeout")
	players.GetPlayers = function() return {} end
	local began = os.clock()
	-- Wright passes the mode in the test's args (GetTestArgs); nothing is put in the game.
	testArgs = { wright = { sessionId = "s1", mode = "run" } }
	local runMode = bridge.invokeClient("ui_snapshot", {})
	check("Run mode is refused at once, without waiting for a player", runMode.code == "no_client" and os.clock() - began < 1)
	onParented = nil
end

-- ── Input and the on-screen UI ─────────────────────────────────────────────
do
	local inset = Vector2.new(0, 58)
	local sent = {}
	local focused = nil
	local robloxUiBelow = 0 -- points above this height belong to Roblox's top bar
	local playerGui = fakeInstance("PlayerGui")
	local player = fakeInstance("Player", "Tester")
	playerGui.Parent = player
	local function gui(className, name, parent, x, y, width, height, props)
		local object = fakeInstance(className, name, props)
		object.AbsolutePosition = Vector2.new(x, y)
		object.AbsoluteSize = Vector2.new(width, height)
		object.Parent = parent
		return object
	end
	local screen = fakeInstance("ScreenGui", "Menu")
	screen.Parent = playerGui
	local play = gui("TextButton", "PlayButton", screen, 60, 30, 240, 60, { Text = "Play", ContentText = "Play" })
	local shop = gui("ImageButton", "ShopButton", screen, 60, 120, 240, 60)
	gui("TextLabel", "Caption", shop, 70, 130, 100, 40, { Text = "Shop", ContentText = "Shop" })
	local nameBox = gui("TextBox", "NameBox", screen, 60, 210, 300, 45, { Text = "", ContentText = "" })
	gui("TextLabel", "Score", screen, 900, 30, 300, 45, { Text = "Score: 12", ContentText = "Score: 12" })
	local panel = gui("Frame", "Settings", screen, 600, 300, 400, 300, { Visible = false })
	gui("TextButton", "Close", panel, 620, 320, 60, 30, { Text = "Close", ContentText = "Close" })
	gui("TextButton", "OffScreen", screen, 4000, 30, 100, 40, { Text = "Far", ContentText = "Far" })
	local covered = gui("TextButton", "Covered", screen, 60, 600, 200, 50, { Text = "Buy", ContentText = "Buy" })
	local overlay = gui("Frame", "Overlay", screen, 0, 580, 1920, 200, { Active = true })
	local twinA = gui("TextButton", "Twin", screen, 1200, 300, 100, 40, { Text = "Same", ContentText = "Same" })
	gui("TextButton", "Twin2", screen, 1200, 360, 100, 40, { Text = "Same", ContentText = "Same" })

	playerGui.GetGuiObjectsAtPosition = function(_, x, y)
		local hits = {}
		local list = playerGui:GetDescendants()
		-- Later siblings draw on top.
		for index = #list, 1, -1 do
			local object = list[index]
			if object:IsA("GuiObject") and object.Visible then
				local position, size = object.AbsolutePosition, object.AbsoluteSize
				if x >= position.X and x <= position.X + size.X and y >= position.Y and y <= position.Y + size.Y then
					table.insert(hits, object)
				end
			end
		end
		return hits
	end

	local isClient, isRunning = true, true
	local input = loadModule("InputTools", {
		game = services({
			GuiService = { GetGuiInset = function() return inset, Vector2.new(0, 0) end },
			Players = { LocalPlayer = player },
			RunService = { IsRunning = function() return isRunning end, IsClient = function() return isClient end },
			StarterGui = playerGui,
			UserInputService = {
				CreateVirtualInput = function()
					return {
						SendKey = function(_, down, code) table.insert(sent, { "key", down, code.Name }) end,
						SendMouseButton = function(_, position, button, down)
							if position.Y < robloxUiBelow then
								error(string.format("VirtualInput::SendMouseButton: position (%.1f, %.1f) hits CoreGUI.", position.X, position.Y))
							end
							table.insert(sent, { "mouse", down, position.X, position.Y, button.Name })
						end,
						SendTextInput = function(_, text) table.insert(sent, { "text", text }) end,
					}
				end,
				GetFocusedTextBox = function() return focused end,
			},
		}),
		workspace = { CurrentCamera = { ViewportSize = Vector2.new(1920, 1080) } },
	}, { CaptureTools = { notRenderingReason = function() return nil end } })

	-- A 1920x1080 viewport is shown to the model as a 1280x720 picture.
	local view = { maxSide = 1280 }
	local listing = input.snapshot(view)
	check("snapshot succeeds", listing.success and listing.data.root == "PlayerGui" and listing.data.imageWidth == 1280 and listing.data.imageHeight == 720)
	local byPath = {}
	for _, element in listing.data.elements do
		byPath[element.path] = element
	end
	local playElement = byPath["PlayerGui.Menu.PlayButton"]
	check("a button is listed with its text and kind", playElement and playElement.kind == "button" and playElement.text == "Play")
	check("positions are in screenshot pixels and include the top bar", playElement.x == 40 and playElement.y == math.floor((30 + 58) * 2 / 3 + 0.5) and playElement.width == 160)
	check("an image button takes its caption from a child label", byPath["PlayerGui.Menu.ShopButton"].text == "Shop")
	check("a text label is listed", byPath["PlayerGui.Menu.Score"].kind == "label" and byPath["PlayerGui.Menu.Score"].text == "Score: 12")
	check("hidden and off-screen elements are left out and counted", byPath["PlayerGui.Menu.Settings.Close"] == nil and byPath["PlayerGui.Menu.OffScreen"] == nil and listing.data.hiddenOrOffScreen == 2)
	check("buttons and text boxes come before labels", listing.data.elements[1].kind ~= "label" and listing.data.elements[#listing.data.elements].kind == "label")
	local filtered = input.snapshot({ maxSide = 1280, filter = "score" })
	check("filter narrows by text", #filtered.data.elements == 1 and filtered.data.elements[1].path == "PlayerGui.Menu.Score")
	check("limit is respected", #input.snapshot({ maxSide = 1280, limit = 2 }).data.elements == 2)

	local clicked = input.click({ text = "play", maxSide = 1280 })
	check("ui_click finds a button by text, ignoring case", clicked.success and clicked.data.path == "PlayerGui.Menu.PlayButton")
	check("the click is a press and release at the button's centre in viewport pixels",
		#sent == 2 and sent[1][2] == true and sent[2][2] == false and sent[1][3] == 180 and sent[1][4] == 30 + 30 + 58 and sent[1][5] == "MouseButton1")
	check("the result is reported in screenshot pixels", clicked.data.x == 120 and clicked.data.y == math.floor(118 * 2 / 3 + 0.5))
	table.clear(sent)
	check("ui_click finds an element by path", input.click({ path = "PlayerGui.Menu.ShopButton" }).success and input.click({ path = "Menu.ShopButton" }).success)
	check("a hidden element is refused", input.click({ path = "PlayerGui.Menu.Settings.Close" }).code == "hidden")
	check("an off-screen element is refused", input.click({ path = "PlayerGui.Menu.OffScreen" }).code == "off_screen")
	local coveredResult = input.click({ path = "PlayerGui.Menu.Covered" })
	check("a covered element is refused, naming what covers it", coveredResult.code == "covered" and string.find(coveredResult.error, "PlayerGui.Menu.Overlay", 1, true) ~= nil)
	overlay.Active = false
	check("something that takes no input does not cover", input.click({ path = "PlayerGui.Menu.Covered" }).success)
	check("ambiguous text asks for a path", input.click({ text = "Same" }).code == "ambiguous")
	check("missing elements are reported", input.click({ text = "Nope" }).code == "not_found" and input.click({ path = "PlayerGui.Nope" }).code == "not_found")
	check("click needs path or text", not input.click({}).success)
	local _ = covered, twinA, play

	table.clear(sent)
	local pressed = input.send({ kind = "key", key = "w", hold = 0.05 })
	check("a key press is down then up", pressed.success and pressed.data.key == "W" and sent[1][2] == true and sent[2][2] == false and sent[1][3] == "W")
	table.clear(sent)
	check("down holds without releasing", input.send({ kind = "key", key = "LeftShift", mode = "down" }).success and #sent == 1 and sent[1][2] == true)
	check("an unknown key is refused", not input.send({ kind = "key", key = "NotAKey" }).success)
	table.clear(sent)
	local at = input.send({ kind = "click", x = 640, y = 360, maxSide = 1280 })
	check("a coordinate click is scaled from the picture to the viewport", at.success and sent[1][3] == 960 and sent[1][4] == 540)
	table.clear(sent)
	input.send({ kind = "click", x = 320, y = 180, imageWidth = 640, imageHeight = 360 })
	check("the size of the last screenshot decides the scale", sent[1][3] == 960 and sent[1][4] == 540)
	table.clear(sent)
	input.send({ kind = "click", x = 640, y = 360, maxSide = 1280, imageWidth = 500, imageHeight = 500 })
	check("a screenshot of another shape is ignored", sent[1][3] == 960 and sent[1][4] == 540)
	check("a click outside the picture is refused", not input.send({ kind = "click", x = 5000, y = 10, maxSide = 1280 }).success)
	robloxUiBelow = 200
	table.clear(sent)
	local onTopBar = input.click({ path = "PlayerGui.Menu.PlayButton" })
	check("ui_click on Roblox's own UI says so instead of raising Studio's error",
		onTopBar.code == "roblox_ui" and string.find(onTopBar.error, "PlayerGui.Menu.PlayButton has Roblox's own UI", 1, true) ~= nil and #sent == 0)
	local atTopBar = input.send({ kind = "click", x = 100, y = 20, maxSide = 1280 })
	check("a coordinate click on Roblox's own UI says so too", atTopBar.code == "roblox_ui" and string.find(atTopBar.error, "(100, 20)", 1, true) ~= nil)
	robloxUiBelow = 0
	check("typing needs a focused text box", input.send({ kind = "text", text = "Ada" }).code == "no_focus")
	focused = nameBox
	table.clear(sent)
	local typed = input.send({ kind = "text", text = "Ada", submit = true })
	check("typing sends the text and then Enter", typed.success and sent[1][2] == "Ada" and sent[2][3] == "Return" and sent[3][3] == "Return")
	check("the focused box is reported", input.snapshot(view).data.focusedTextBox == "PlayerGui.Menu.NameBox")

	isClient = false
	check("input is refused on the server", input.send({ kind = "key", key = "W" }).code == "no_client" and input.click({ text = "Play" }).code == "no_client")
	check("a server has no player screen", input.snapshot(view).code == "no_client")
	isRunning = false
	check("in edit the listing is StarterGui", input.snapshot(view).data.root == "StarterGui")
	check("input is refused in edit", input.send({ kind = "key", key = "W" }).code == "no_client")
end

-- ── Inserting someone else's asset ─────────────────────────────────────────
do
	local SCRIPT_CLASSES = { Script = true, LocalScript = true, ModuleScript = true }
	-- Unlike the fakes above, Destroy here really removes the node, as Studio does.
	local function node(className: string, name: string, children: { any }?, props: { [string]: any }?)
		local self = { ClassName = className, Name = name, children = children or {}, parent = nil :: any, destroyed = false }
		for key, value in props or {} do
			self[key] = value
		end
		for _, child in self.children do
			child.parent = self
		end
		function self:IsA(kind)
			return kind == className or (kind == "LuaSourceContainer" and SCRIPT_CLASSES[className] == true)
		end
		function self:GetDescendants()
			local list = {}
			local function walk(current)
				for _, child in current.children do
					table.insert(list, child)
					walk(child)
				end
			end
			walk(self)
			return list
		end
		function self:Destroy()
			self.destroyed = true
			if self.parent then
				local index = table.find(self.parent.children, self)
				if index then
					table.remove(self.parent.children, index)
				end
				self.parent = nil
			end
		end
		return self
	end
	local function names(list: { any }): string
		local out = {}
		for _, item in list do
			table.insert(out, item.Name)
		end
		table.sort(out)
		return table.concat(out, ",")
	end

	local loaded: { [number]: { any } } = {}
	local workspace = node("Workspace", "Workspace")
	local recordings = {}
	local parentFails = false
	local environment = {
		game = {
			GetService = function(_, service)
				if service == "ChangeHistoryService" then
					return {
						TryBeginRecording = function(_, label) table.insert(recordings, label); return #recordings end,
						FinishRecording = function(_, id, operation) recordings[id] = operation end,
					}
				end
				return {}
			end,
			GetObjects = function(_, url)
				local id = tonumber(string.match(url, "(%d+)$"))
				if not loaded[id] then error("HTTP 403 (Forbidden)") end
				return loaded[id]
			end,
		},
		Enum = { FinishRecordingOperation = { Commit = "Commit", Cancel = "Cancel" } },
	}
	local resolver = {
		resolve = function(path) return if path == "Workspace" then workspace else nil end,
		toPath = function(instance) return "Workspace." .. instance.Name end,
	}
	local tools = loadModule("LuauTools", environment, { PathResolver = resolver, ValueText = loadModule("ValueText", {}) })
	-- Parenting is how the asset enters the place: route it through the fake tree.
	local function adopt(objects: { any })
		for _, object in objects do
			setmetatable(object, { __newindex = function(self, key, value)
				if key == "Parent" then
					if parentFails then error("locked parent") end
					rawset(self, "parent", value)
					table.insert(value.children, self)
				else
					rawset(self, key, value)
				end
			end })
		end
		return objects
	end

	loaded[1] = adopt({
		node("Model", "Tree", {
			node("Part", "Trunk", { node("Script", "Backdoor", nil, { Source = "local x = require(4507891234)" }), node("PackageLink", "PackageLink") }),
			node("ModuleScript", "Loader", { node("LocalScript", "Nested") }),
			node("Decal", "Bark", nil, { Texture = "rbxassetid://777" }),
		}),
		node("Script", "TopLevelVirus", nil, { Source = "getfenv()['load' .. 'string']('print(1)')()" }),
	})
	local result = tools.insertAsset(1, "Workspace", false)
	check("an asset with scripts is inserted without them", result.success and #result.data.inserted == 1 and result.data.inserted[1].path == "Workspace.Tree")
	check("every script is reported, nested ones included", result.data.removed.scripts == 4 and result.data.removed.packageLinks == 1 and result.data.keptScripts == 0)
	check("removed scripts that behave like backdoors are counted", result.data.suspicious.count == 2 and #result.data.suspicious.scripts == 2)
	check("each one says why", result.data.suspicious.scripts[1].name == "Backdoor" and string.find(result.data.suspicious.scripts[1].reasons[1], "by id", 1, true) ~= nil)
	check("what was removed is named", #result.data.removed.scriptNames == 4 and table.find(result.data.removed.scriptNames, "Backdoor (Script)") ~= nil)
	local tree = workspace.children[1]
	check("nothing that can run is left in what was inserted", names(tree:GetDescendants()) == "Bark,Trunk")
	check("the top-level script never reached the place", #workspace.children == 1)
	check("the insert is one committed undo step", recordings[1] == "Commit")

	workspace.children = {}
	loaded[2] = adopt({ node("Model", "Kit", { node("ModuleScript", "Api"), node("PackageLink", "PackageLink") }) })
	local kept = tools.insertAsset(2, "Workspace", true)
	check("scripts are kept only when asked for, and package links still go", kept.success and kept.data.keptScripts == 1 and kept.data.removed.scripts == 0 and kept.data.removed.packageLinks == 1)
	check("the kept script is there and the link is not", names(workspace.children[1]:GetDescendants()) == "Api")
	check("an ordinary kept script raises nothing", kept.data.suspicious.count == 0)

	check("plain code is not flagged", #tools.scanSource("local Players = game:GetService('Players') return { add = function(a, b) return a + b end }") == 0)
	check("require of a ModuleScript instance is not flagged", #tools.scanSource("local Kit = require(script.Parent.Kit)") == 0)
	check("require by asset id is flagged, with or without brackets", #tools.scanSource("require(123456789)") == 1 and #tools.scanSource("require 123456789") == 1)
	check("loadstring, getfenv and HttpService are each flagged", #tools.scanSource("loadstring(x)() getfenv(0) game:GetService('HttpService')") == 3)
	check("a very long line reads as hidden code", #tools.scanSource("local s = '" .. string.rep("a", 2000) .. "'") == 1)
	check("many string.char calls read as hidden code", #tools.scanSource(string.rep("string.char(104) .. ", 12) .. "''") == 1)
	check("something that is not source is ignored", #tools.scanSource(nil) == 0 and #tools.scanSource("") == 0)
	workspace.children = {}
	loaded[6] = adopt({ node("Model", "Car", { node("Script", "Drive", nil, { Source = "game:GetService('HttpService'):GetAsync(url)" }) }) })
	local risky = tools.insertAsset(6, "Workspace", true)
	check("a kept script that reaches the internet is reported", risky.success and risky.data.keptScripts == 1 and risky.data.suspicious.count == 1 and risky.data.suspicious.scripts[1].className == "Script")

	workspace.children = {}
	loaded[3] = adopt({ node("Script", "OnlyCode") })
	local onlyCode = tools.insertAsset(3, "Workspace", false)
	check("an asset that is only scripts inserts nothing and says why", not onlyCode.success and string.find(onlyCode.error, "only scripts", 1, true) ~= nil and #workspace.children == 0)

	local missing = tools.insertAsset(404, "Workspace", false)
	check("an asset that cannot be loaded is an error, with the reason", not missing.success and string.find(missing.error, "403", 1, true) ~= nil)
	check("a bad id and a bad parent are refused before loading", not tools.insertAsset(-1, "Workspace").success and not tools.insertAsset(1.5, "Workspace").success and not tools.insertAsset(1, "Nowhere").success)

	loaded[5] = adopt({ node("Model", "Stuck", { node("Part", "P") }) })
	parentFails = true
	local stuck = tools.insertAsset(5, "Workspace", false)
	parentFails = false
	check("a failed insert is cancelled and leaves nothing behind", not stuck.success and recordings[#recordings] == "Cancel" and loaded[5][1].destroyed)

	loaded[6] = { node("Decal", "Logo", nil, { Texture = "http://www.roblox.com/asset/?id=123456" }) }
	local image = tools.decalImage(6)
	check("a decal reveals the image it wraps, and is not added to the place", image.success and image.data.imageId == 123456 and loaded[6][1].destroyed and #workspace.children == 0)
	loaded[7] = { node("Model", "NotADecal") }
	check("something that is not a decal has no image id", not tools.decalImage(7).success and not tools.decalImage(404).success)
end

-- ── Undo recordings joined per run ─────────────────────────────────────────
do
	local RUN_A = "11111111-1111-4111-8111-111111111111"
	local RUN_B = "22222222-2222-4222-8222-222222222222"
	local CHAT = "99999999-9999-4999-8999-999999999999"
	local function fresh(config: any, operations: any)
		local log, opened = {}, 0
		local handlers: { [string]: (...any) -> () } = {}
		local function signal(name: string)
			return { Connect = function(_, handler) handlers[name] = handler end }
		end
		local history = {
			TryBeginRecording = function(_, _label)
				opened += 1
				return "rec" .. opened
			end,
			FinishRecording = function(_, _id, operation) table.insert(log, operation) end,
			OnRecordingFinished = signal("finished"),
			OnUndo = signal("undo"),
			OnRedo = signal("redo"),
		}
		local recording = loadModule("Recording", {
			game = { GetService = function() return history end },
			Enum = { FinishRecordingOperation = operations or { Commit = "Commit", Cancel = "Cancel", Append = "Append" } },
		}, { Config = config or { GROUP_RUN_UNDO = true } })
		local function change(group: string?, succeeded: boolean?): any
			return recording.forRun(group, function()
				local id = recording.begin("AI: Test")
				recording.finish(id, succeeded ~= false)
				return recording.takeOutcome()
			end)
		end
		return recording, log, handlers, change
	end

	local recording, log, handlers, change = fresh()
	check("a tool call's operation names its run", recording.groupOf(CHAT .. ":" .. RUN_A .. ":call_1") == RUN_A
		and recording.groupOf(CHAT .. ":" .. RUN_A .. ":call_1:preflight") == RUN_A)
	check("the app's own operations belong to no run", recording.groupOf("ui:revert:" .. RUN_A) == nil
		and recording.groupOf(RUN_A .. ":cancel-stop-playtest") == nil and recording.groupOf(nil) == nil)

	local first = change(RUN_A)
	local second = change(RUN_A)
	check("a run's first change is a new undo step", log[1] == "Commit" and first.appended == false)
	check("its next change joins that step", log[2] == "Append" and second.appended == true)
	change(RUN_A, false)
	check("a failed change is cancelled", log[3] == "Cancel")
	change(RUN_A)
	check("and does not break the run's step", log[4] == "Append")
	handlers.finished("AI: Test", nil, "rec4")
	change(RUN_A)
	check("Wright's own finished recording is not taken for the user's", log[5] == "Append")
	handlers.finished("Move", nil, "studio-1")
	change(RUN_A)
	check("a change by the user starts a new step", log[6] == "Commit")
	change(RUN_A)
	handlers.undo()
	change(RUN_A)
	check("so does an undo", log[7] == "Append" and log[8] == "Commit")
	change(RUN_A)
	handlers.redo()
	change(RUN_A)
	check("and a redo", log[9] == "Append" and log[10] == "Commit")
	change(RUN_B)
	change(RUN_A)
	check("another chat's run never joins this one", log[11] == "Commit" and log[12] == "Commit")
	change(nil)
	change(RUN_A)
	check("a change outside any run stands alone", log[13] == "Commit" and log[14] == "Commit")

	local nested: string? = nil
	recording.forRun(RUN_A, function()
		recording.forRun(nil, function() end)
		local id = recording.begin("AI: Test")
		recording.finish(id, true)
		nested = log[#log]
	end)
	check("a command inside another keeps the outer run", nested == "Append")
	local raised, problem = pcall(recording.forRun, RUN_A, function() error("boom", 0) end)
	check("an error passes through forRun", not raised and problem == "boom")
	local twice = recording.forRun(RUN_B, function()
		recording.finish(recording.begin("AI: Test"), true)
		recording.finish(recording.begin("AI: Test"), true)
		return recording.takeOutcome()
	end)
	check("a command that began a new step reports it, even if it appended later", twice.appended == false and recording.takeOutcome() == nil)

	local _, offLog, _, offChange = fresh({ GROUP_RUN_UNDO = false })
	offChange(RUN_A)
	offChange(RUN_A)
	check("switched off, every change is its own step", offLog[1] == "Commit" and offLog[2] == "Commit")
	local _, oldLog, _, oldChange = fresh(nil, { Commit = "Commit", Cancel = "Cancel" })
	oldChange(RUN_A)
	oldChange(RUN_A)
	check("a Studio without Append commits each change", oldLog[1] == "Commit" and oldLog[2] == "Commit")
end

-- ── Layout at other screen sizes ───────────────────────────────────────────
do
	created = {}
	local BELOW = 20000
	local textWorks = true
	local frames = 0
	-- Stand in for Studio's layout pass: each frame, place what the test laid out.
	local function layoutPass()
		frames += 1
		local device = nil
		for _, instance in created do
			if instance.Name == "Device" then
				device = instance
			end
		end
		if not device then
			return
		end
		local width, height = device.Size.X.Offset, device.Size.Y.Offset
		device.AbsolutePosition = Vector2.new(0, BELOW)
		device.AbsoluteSize = Vector2.new(width, height)
		for _, instance in created do
			if instance.Name == "WrightFits" then
				instance.TextFits = true
			elseif instance.Name == "WrightOverflows" then
				instance.TextFits = not textWorks
			elseif instance.layout then
				local x, y, w, h = instance.layout(width, height)
				instance.AbsolutePosition = Vector2.new(x, y + BELOW)
				instance.AbsoluteSize = Vector2.new(w, h)
				if instance.fits then
					instance.TextFits = instance.fits(width, height)
				end
			end
		end
	end
	local function at(x: number, y: number, w: number, h: number)
		return function() return x, y, w, h end
	end
	local function phoneOr(phone: { number }, other: { number })
		return function(width: number)
			local rect = if width < 1000 then phone else other
			return rect[1], rect[2], rect[3], rect[4]
		end
	end

	local starterGui = fakeInstance("StarterGui", "StarterGui")
	local coreGui = fakeInstance("CoreGui", "CoreGui")
	local shop = fakeInstance("ScreenGui", "Shop", { IgnoreGuiInset = true })
	shop.Parent = starterGui
	local panel = fakeInstance("Frame", "Panel", { layout = function(w, h) return 0, 0, w, h end })
	panel.Parent = shop
	fakeInstance("TextButton", "Buy", { Text = "Buy now", layout = phoneOr({ 800, 100, 120, 30 }, { 1500, 100, 200, 60 }),
		fits = function(width) return width >= 1000 end }).Parent = panel
	fakeInstance("TextButton", "Sell", { Text = "Sell", layout = phoneOr({ 700, 100, 140, 50 }, { 1200, 100, 200, 60 }) }).Parent = panel
	fakeInstance("TextButton", "Hidden", { Text = "Secret", Visible = false, layout = at(0, 0, 10, 10) }).Parent = panel
	fakeInstance("TextLabel", "Parked", { Text = "Reward", layout = at(100, 3000, 200, 40) }).Parent = panel
	fakeInstance("TextLabel", "Blank", { Text = "  ", layout = at(-50, 0, 20, 20) }).Parent = panel
	local list = fakeInstance("ScrollingFrame", "List", { layout = at(20, 200, 300, 150) })
	list.Parent = panel
	fakeInstance("TextButton", "Row9", { Text = "Row 9", layout = at(20, 900, 300, 60) }).Parent = list
	fakeInstance("TextButton", "Row1", { Text = "Row 1", layout = at(20, 210, 300, 60) }).Parent = list
	fakeInstance("LocalScript", "Controller").Parent = panel
	fakeInstance("LocalScript", "Boot").Parent = shop
	local originals = #created

	local resolver = {
		resolve = function(path)
			return if path == "StarterGui.Shop" then shop elseif path == "StarterGui.Shop.Panel" then panel elseif path == "StarterGui" then starterGui else nil
		end,
		toPath = function(instance) return instance:GetFullName() end,
	}
	local running = false
	local layout = loadModule("LayoutCheck", {
		game = services({
			CoreGui = coreGui,
			StarterGui = starterGui,
			RunService = { IsRunning = function() return running end, Heartbeat = { Wait = layoutPass } },
		}),
		Instance = { new = function(className) return fakeInstance(className) end },
	}, { PathResolver = resolver })
	local SIZES = {
		{ name = "phone", width = 844, height = 390, touch = true },
		{ name = "console", width = 1920, height = 1080, touch = false },
	}
	local function issue(report: any, kind: string, path: string): any
		for _, entry in report.issues do
			if entry.kind == kind and entry.path == path then
				return entry
			end
		end
		return nil
	end

	local result = layout.run({ path = "StarterGui.Shop.Panel", sizes = SIZES })
	check("a path inside a ScreenGui checks that ScreenGui", result.success and result.data.guis[1] == "StarterGui.Shop" and result.data.textMeasured)
	local phone, console = result.data.sizes[1], result.data.sizes[2]
	local cut = issue(phone, "cut_off", "StarterGui.Shop.Panel.Buy")
	check("a button past the phone's edge is cut off", cut and cut.side == "right" and cut.by == 76 and cut.text == "Buy now")
	check("text that does not fit is reported", issue(phone, "text_cut", "StarterGui.Shop.Panel.Buy") ~= nil and phone.counts.text_cut == 1)
	local small = issue(phone, "small_target", "StarterGui.Shop.Panel.Buy")
	check("a button under 44 px is a small tap target on a touch screen", small and small.width == 120 and small.height == 30 and phone.counts.small_target == 1)
	local overlap = issue(phone, "overlap", "StarterGui.Shop.Panel.Buy")
	check("two buttons on top of each other are reported once", overlap and overlap.other == "StarterGui.Shop.Panel.Sell" and overlap.percent == 33 and phone.counts.overlap == 1)
	check("a label parked off screen is counted, not reported as broken", phone.offScreen == 1 and phone.offScreenPaths[1] == "StarterGui.Shop.Panel.Parked" and phone.counts.cut_off == 1)
	check("hidden and empty elements are ignored", issue(phone, "small_target", "StarterGui.Shop.Panel.Hidden") == nil and phone.elements == 4)
	check("rows scrolled out of a list are not problems", issue(phone, "cut_off", "StarterGui.Shop.Panel.List.Row9") == nil)
	check("the same UI is clean on a console", #console.issues == 0 and console.offScreen == 1 and next(console.counts) == nil)

	local holder = nil
	for index = originals + 1, #created do
		if created[index].Name == "WrightLayoutCheck" then
			holder = created[index]
		end
		check("no script is copied", created[index].ClassName ~= "LocalScript" or created[index].destroyed == true)
	end
	check("the copy went to CoreGui and was destroyed", holder and holder._parent == coreGui and holder.destroyed == true)
	check("the place's own UI was not touched", #shop:GetChildren() == 2 and #panel:GetChildren() == 7 and #starterGui:GetChildren() == 1)

	textWorks = false
	local unmeasured = layout.run({ sizes = SIZES })
	check("with no path, every enabled ScreenGui is checked", unmeasured.success and #unmeasured.data.guis == 1)
	check("text Studio cannot measure is said to be unmeasured, not reported", unmeasured.data.textMeasured == false
		and unmeasured.data.sizes[1].counts.text_cut == nil and unmeasured.data.sizes[1].counts.cut_off == 1)
	textWorks = true

	check("an unknown path is refused", not layout.run({ path = "StarterGui.Nope", sizes = SIZES }).success)
	check("something outside a ScreenGui is refused", not layout.run({ path = "StarterGui", sizes = SIZES }).success)
	check("a size must be sensible", not layout.run({ sizes = { { width = 10, height = 10 } } }).success and not layout.run({}).success)
	shop.Enabled = false
	check("a disabled ScreenGui is skipped unless named", not layout.run({ sizes = SIZES }).success and layout.run({ path = "StarterGui.Shop", sizes = SIZES }).success)
	running = true
	local blocked = layout.run({ path = "StarterGui.Shop", sizes = SIZES })
	check("a playtest is refused", not blocked.success and blocked.code == "playtest_active")
end

-- ── Playtest output: stack folding and repeats ─────────────────────────────
do
	local Capture = loadModule("PlaytestCapture", {})
	local capture = Capture.new("s1", "client")
	local function frame(at)
		capture:add("Players.P.ShopView:432: attempt to perform arithmetic (sub) on number and nil", "MessageError", at)
		capture:add("Stack Begin", "MessageInfo", at)
		capture:add("Script 'Players.P.ShopView', Line 432 - function step", "MessageInfo", at)
		capture:add("Script 'Players.P.TurretShopClient', Line 213", "MessageInfo", at)
		capture:add("Stack End", "MessageInfo", at)
	end
	capture:add("[Wright] Plugin loaded. Connecting to the Wright app automatically.", "MessageOutput", 0)
	capture:add("Round 1", "MessageOutput", 0.5)
	for index = 1, 862 do
		frame(1 + index / 100)
	end
	capture:flush(nil)
	check("the plugin's own lines are not recorded", capture.entries[1].message == "Round 1")
	check("862 identical errors with their stacks are one entry", #capture.entries == 2)
	local err = capture.entries[2]
	check("the entry counts every repeat", err.count == 862 and err.messageType == "MessageError")
	check("the stack is folded into the error", err.trace == "Script 'Players.P.ShopView', Line 432 - function step\nScript 'Players.P.TurretShopClient', Line 213")
	check("first and last time are kept", err.timestamp == 1.01 and err.lastTimestamp == 9.62)
	check("no stack line is an entry of its own", not string.find(capture.entries[1].message .. err.message, "Stack", 1, true))
	local counts = capture:counts()
	check("counts add the repeats up", counts.errors == 862 and counts.distinctErrors == 1 and counts.entries == 2)

	local seen = capture:latestRevision()
	check("nothing changed since the last revision", #capture:entriesAfter(seen) == 0)
	frame(20)
	capture:flush(nil)
	local changed = capture:entriesAfter(seen)
	check("a repeat sends the entry again with its new count", #changed == 1 and changed[1].count == 863 and changed[1].sequence == err.sequence)

	capture:add("Round 1", "MessageOutput", 21)
	capture:add("Round 1", "MessageOutput", 22)
	capture:add("Round 2", "MessageOutput", 23)
	capture:add("Round 1", "MessageOutput", 24)
	local rounds = {}
	for _, entry in capture.entries do
		if entry.messageType == "MessageOutput" then table.insert(rounds, entry.message .. "x" .. entry.count) end
	end
	check("a print merges only with the same print just before it", table.concat(rounds, ",") == "Round 1x1,Round 1x2,Round 2x1,Round 1x1")

	capture:add("Another:1: boom", "MessageError", 30)
	capture:add("Round 3", "MessageOutput", 30)
	check("an error with no stack is recorded when the next line arrives", capture.entries[#capture.entries - 1].message == "Another:1: boom"
		and capture.entries[#capture.entries - 1].trace == nil)
	capture:add("Late:2: oops", "MessageError", 40)
	capture:flush(40.1)
	check("an error waits briefly for its stack", capture.entries[#capture.entries].message == "Round 3")
	capture:flush(40.5)
	check("then is recorded without one", capture.entries[#capture.entries].message == "Late:2: oops")
	capture:add("Diff:3: x", "MessageWarning", 41)
	capture:add("Diff:3: x", "MessageWarning", 42)
	check("warnings repeat into one entry too", capture.entries[#capture.entries].count == 2)

	local tools = loadModule("PlaytestTools", {
		game = services({
			RunService = { IsRunning = function() return true end, IsClient = function() return true end },
			StudioTestService = { GetTestArgs = function() return { wright = { sessionId = "s1" } } end },
			LogService = { MessageOut = { Connect = function() end } },
			HttpService = {},
		}),
	}, { PlaytestCapture = { new = function() return capture end }, PlaytestLauncher = {} })
	local tail = tools.getOutput(0, "error+warn", nil, 2)
	check("limit takes the last matching entries in order without trimming capture", #tail.logs == 2
		and tail.logs[1].message == "Late:2: oops" and tail.logs[2].count == 2 and tail.errorCount == 865)
	local recent = tools.getOutput(41.5, "warn", nil, 1)
	check("a warning repeated after the cutoff still appears", #recent.logs == 1 and recent.logs[1].count == 2)
	check("subsequent polls can still read earlier output", tools.getOutput(0, "error", nil, 10).logs[1].count == 863)
end

-- ── Playtest launch: Studio's test API, nothing added to the place ─────────
do
	local endTest = nil
	local editModeActive = true
	local launchedWith = nil
	local studioTest = {
		ExecutePlayModeAsync = function(_, args)
			launchedWith = args
			editModeActive = false
			while not endTest do task.wait(0.01) end
			editModeActive = true
			return endTest
		end,
	}
	setmetatable(studioTest, { __index = function(_, key)
		if key == "EditModeActive" then return editModeActive end
		return nil
	end })
	local launcher = loadModule("PlaytestLauncher", {
		game = services({ RunService = { IsRunning = function() return false end }, StudioTestService = studioTest }),
	})
	local changes = {}
	launcher.onChange(function(state) table.insert(changes, state) end)
	local ok = launcher.start("play", "sess-1", "place:1", "both")
	check("a test starts", ok and launcher.running())
	check("its args carry the session and the place", launchedWith.wright.sessionId == "sess-1" and launchedWith.wright.projectId == "place:1"
		and launchedWith.wright.mode == "play" and launchedWith.wright.profile == "both" and type(launchedWith.wright.startedAt) == "number")
	check("a second start is refused while it runs", not launcher.start("play", "sess-2", "place:1"))
	endTest = launcher.endValue("sess-1")
	task.wait(0.1)
	local state = launcher.state()
	check("the edit window knows the test ended", state.state == "ended" and not launcher.running())
	check("and that Wright ended it", state.endedBy == "wright")
	check("listeners hear the start and the end", #changes == 2 and changes[1].state == "running" and changes[2].state == "ended")
	endTest = nil
	launcher.start("play", "sess-3", "place:1")
	endTest = "anything else"
	task.wait(0.1)
	check("an end Wright did not ask for is Studio's", launcher.state().endedBy == "studio")
	editModeActive = false
	check("a test started with Studio's Play button blocks a launch", not launcher.start("play", "sess-4", "place:1"))
	check("and is seen as running", launcher.studioTestRunning())
end

require("./profiling")(loadModule, services, check)

-- Compile every shipped module; Rojo packaging does not validate syntax.
for _, name in fs.readDir("plugin/src") do
	if name:match("%.luau$") then
		luau.compile(fs.readFile("plugin/src/" .. name))
	end
end
print("selftest.smoke: " .. passed .. " passed")
