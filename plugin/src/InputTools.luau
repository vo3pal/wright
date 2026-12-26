--!nonstrict
-- Playing the game the way a player would: keys, clicks, typing, and a list of
-- what is on screen. Input goes through UserInputService:CreateVirtualInput,
-- which feeds the real input pipeline, so the game's own controls and buttons
-- react exactly as they do for a person.
--
-- Coordinates the host sends and receives are in screenshot pixels. A
-- screenshot may be smaller than the viewport, so every command carries the
-- size of the picture it refers to and positions are scaled here.

local GuiService = game:GetService("GuiService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local StarterGui = game:GetService("StarterGui")
local UserInputService = game:GetService("UserInputService")

local CaptureTools = require(script.Parent.CaptureTools)

local InputTools = {}

local MAX_HOLD_SECONDS = 5
local MAX_TEXT = 500
local MAX_ELEMENTS = 150
local TEXT_PREVIEW = 80

local function ok(data: any)
	return { success = true, data = data }
end

local function fail(message: string, code: string?)
	return { success = false, error = message, code = code }
end

local virtualInput: any = nil
local function input(): any
	if virtualInput then
		return virtualInput
	end
	local created, value = pcall(function()
		return (UserInputService :: any):CreateVirtualInput()
	end)
	if created and value then
		virtualInput = value
	end
	return virtualInput
end

local function viewport(): Vector2
	local camera = workspace.CurrentCamera
	return if camera then camera.ViewportSize else Vector2.new(0, 0)
end

-- Screenshot pixels per viewport pixel. `imageWidth` is the width of the last
-- screenshot when its shape still matches the viewport; otherwise the same
-- rule the screenshot uses (long side at most maxSide) gives the answer.
local function imageScale(params: any): number
	local size = viewport()
	if size.X < 1 or size.Y < 1 then
		return 1
	end
	local imageWidth, imageHeight = tonumber(params.imageWidth), tonumber(params.imageHeight)
	if imageWidth and imageHeight and imageWidth > 0 and imageHeight > 0 then
		local sameShape = math.abs(imageWidth / imageHeight - size.X / size.Y) < 0.02
		if sameShape then
			return imageWidth / size.X
		end
	end
	local maxSide = tonumber(params.maxSide) or 1280
	return math.min(1, maxSide / math.max(size.X, size.Y))
end

local function requireClient(action: string)
	if not (RunService:IsRunning() and RunService:IsClient()) then
		return fail(action .. ' needs a playtest in "play" mode, which has a player and a screen.', "no_client")
	end
	local reason = CaptureTools.notRenderingReason()
	if reason then
		return fail(reason, "window_hidden")
	end
	if not input() then
		return fail("This version of Studio does not offer simulated input to plugins.", "input_unavailable")
	end
	return nil
end

local BUTTONS = {
	left = Enum.UserInputType.MouseButton1,
	right = Enum.UserInputType.MouseButton2,
	middle = Enum.UserInputType.MouseButton3,
}

local function keyCode(name: any): Enum.KeyCode?
	if type(name) ~= "string" then
		return nil
	end
	local found, code = pcall(function()
		return (Enum.KeyCode :: any)[name]
	end)
	if found and typeof(code) == "EnumItem" then
		return code
	end
	-- Accept "space", "leftshift", "w" as well as the exact enum names.
	local wanted = string.lower(name)
	for _, item in Enum.KeyCode:GetEnumItems() do
		if string.lower(item.Name) == wanted then
			return item
		end
	end
	return nil
end

-- Returns false when the point is on Roblox's own UI (the top bar, the escape
-- menu), which Studio refuses to press: "... hits CoreGUI."
local function clickAt(position: Vector2, button: Enum.UserInputType): boolean
	local device = input()
	local sent, problem = pcall(function()
		device:SendMouseButton(position, button, true)
	end)
	if not sent then
		if string.find(string.lower(tostring(problem)), "coregui", 1, true) then
			return false
		end
		error(problem, 0)
	end
	task.wait(0.05)
	device:SendMouseButton(position, button, false)
	-- The click handlers run after the release yields back to the engine.
	task.wait(0.1)
	return true
end

-- kind = "key":   key, mode ("press" | "down" | "up"), hold (seconds)
-- kind = "click": x, y in screenshot pixels, button
-- kind = "text":  text typed into the focused TextBox
function InputTools.send(params: any)
	local blocked = requireClient("Input")
	if blocked then
		return blocked
	end
	local device = input()
	local kind = params.kind

	if kind == "key" then
		local code = keyCode(params.key)
		if not code then
			return fail('Unknown key "' .. tostring(params.key) .. '". Use an Enum.KeyCode name such as W, Space, E or LeftShift.')
		end
		local mode = params.mode or "press"
		if mode == "down" then
			device:SendKey(true, code)
		elseif mode == "up" then
			device:SendKey(false, code)
		elseif mode == "press" then
			local hold = math.clamp(tonumber(params.hold) or 0.1, 0.03, MAX_HOLD_SECONDS)
			device:SendKey(true, code)
			task.wait(hold)
			device:SendKey(false, code)
			task.wait(0.05)
			return ok({ kind = "key", key = code.Name, mode = mode, held = hold })
		else
			return fail('mode must be "press", "down" or "up".')
		end
		task.wait(0.05)
		return ok({ kind = "key", key = code.Name, mode = mode })
	end

	if kind == "click" then
		local x, y = tonumber(params.x), tonumber(params.y)
		if not x or not y then
			return fail("A click needs x and y.")
		end
		local button = BUTTONS[params.button or "left"]
		if not button then
			return fail('button must be "left", "right" or "middle".')
		end
		local scale = imageScale(params)
		local size = viewport()
		local position = Vector2.new(x / scale, y / scale)
		if position.X < 0 or position.Y < 0 or position.X > size.X or position.Y > size.Y then
			return fail(string.format(
				"(%d, %d) is outside the screenshot, which is %d by %d.",
				x, y, math.floor(size.X * scale), math.floor(size.Y * scale)
			))
		end
		if not clickAt(position, button) then
			return fail(string.format(
				"(%d, %d) is on Roblox's own UI (the top bar or a Roblox menu), which a test click cannot press. Nothing was clicked.",
				x, y
			), "roblox_ui")
		end
		return ok({ kind = "click", x = x, y = y, button = params.button or "left" })
	end

	if kind == "text" then
		local text = params.text
		if type(text) ~= "string" or text == "" then
			return fail("Missing text.")
		end
		if #text > MAX_TEXT then
			return fail("Text is limited to " .. MAX_TEXT .. " characters per call.")
		end
		local focused = UserInputService:GetFocusedTextBox()
		if not focused then
			return fail("No text box has focus. Click one first (ui_click), then type.", "no_focus")
		end
		device:SendTextInput(text)
		task.wait(0.05)
		if params.submit == true then
			device:SendKey(true, Enum.KeyCode.Return)
			task.wait(0.03)
			device:SendKey(false, Enum.KeyCode.Return)
			task.wait(0.05)
		end
		return ok({ kind = "text", length = #text, submitted = params.submit == true, textBox = focused:GetFullName() })
	end

	return fail('kind must be "key", "click" or "text".')
end

-- ── What is on screen ──────────────────────────────────────────────────────

local function guiRoot(): (Instance?, string)
	if RunService:IsRunning() then
		if not RunService:IsClient() then
			return nil, "server"
		end
		local player = Players.LocalPlayer
		local playerGui = if player then player:FindFirstChildOfClass("PlayerGui") else nil
		return playerGui, "PlayerGui"
	end
	return StarterGui, "StarterGui"
end

-- True when the object and everything above it is switched on.
local function shown(object: GuiObject): boolean
	local current: Instance? = object
	while current do
		if current:IsA("GuiObject") then
			if not current.Visible then
				return false
			end
		elseif current:IsA("LayerCollector") then
			return (current :: any).Enabled ~= false
		end
		current = current.Parent
	end
	return true
end

local function relativePath(object: Instance, root: Instance, rootLabel: string): string
	local names = {}
	local current: Instance? = object
	while current and current ~= root do
		table.insert(names, 1, current.Name)
		current = current.Parent
	end
	table.insert(names, 1, rootLabel)
	return table.concat(names, ".")
end

local function textOf(object: Instance): string?
	if object:IsA("TextLabel") or object:IsA("TextButton") or object:IsA("TextBox") then
		local text = (object :: any).ContentText
		if type(text) ~= "string" or text == "" then
			text = (object :: any).Text
		end
		if type(text) == "string" and text ~= "" then
			return text
		end
	end
	-- An image button usually has its caption in a child label.
	if object:IsA("GuiButton") then
		for _, child in object:GetDescendants() do
			if child:IsA("TextLabel") and child.Text ~= "" then
				return child.ContentText ~= "" and child.ContentText or child.Text
			end
		end
	end
	return nil
end

local function kindOf(object: Instance): string?
	if object:IsA("GuiButton") then
		return "button"
	elseif object:IsA("TextBox") then
		return "textbox"
	elseif object:IsA("TextLabel") then
		return "label"
	end
	return nil
end

-- Where the object is in viewport pixels, counting the top bar that
-- AbsolutePosition leaves out.
local function windowRect(object: GuiObject): (Vector2, Vector2)
	local inset = GuiService:GetGuiInset()
	return object.AbsolutePosition + inset, object.AbsoluteSize
end

local function onScreen(position: Vector2, size: Vector2): boolean
	local screen = viewport()
	return size.X >= 1 and size.Y >= 1
		and position.X + size.X > 0 and position.Y + size.Y > 0
		and position.X < screen.X and position.Y < screen.Y
end

local function preview(text: string?): string?
	if not text then
		return nil
	end
	local flat = string.gsub(text, "%s+", " ")
	return if #flat > TEXT_PREVIEW then string.sub(flat, 1, TEXT_PREVIEW) .. "…" else flat
end

-- Buttons, text boxes and labels that are visible right now, with their place
-- on screen in screenshot pixels.
function InputTools.snapshot(params: any)
	local root, rootLabel = guiRoot()
	if not root then
		return fail(
			if rootLabel == "server"
				then 'This playtest has no player screen. Start it in "play" mode to inspect its UI.'
				else "The player's UI has not loaded yet. Try again in a moment.",
			"no_client"
		)
	end
	local scale = imageScale(params)
	local limit = math.clamp(tonumber(params.limit) or 80, 1, MAX_ELEMENTS)
	local filter = if type(params.filter) == "string" and params.filter ~= "" then string.lower(params.filter) else nil
	local interactive, labels = {}, {}
	local hidden = 0
	for _, object in root:GetDescendants() do
		local kind = kindOf(object)
		if kind then
			local text = textOf(object)
			if kind ~= "label" or text then
				local position, size = windowRect(object)
				if not shown(object) or not onScreen(position, size) then
					hidden += 1
				else
					local path = relativePath(object, root, rootLabel)
					local matches = not filter
						or string.find(string.lower(path), filter, 1, true) ~= nil
						or (text ~= nil and string.find(string.lower(text), filter, 1, true) ~= nil)
					if matches then
						table.insert(if kind == "label" then labels else interactive, {
							kind = kind,
							path = path,
							class = object.ClassName,
							text = preview(text),
							x = math.floor(position.X * scale + 0.5),
							y = math.floor(position.Y * scale + 0.5),
							width = math.floor(size.X * scale + 0.5),
							height = math.floor(size.Y * scale + 0.5),
						})
					end
				end
			end
		end
	end
	local elements = {}
	for _, list in { interactive, labels } do
		for _, element in list do
			if #elements < limit then
				table.insert(elements, element)
			end
		end
	end
	local screen = viewport()
	return ok({
		root = rootLabel,
		elements = elements,
		total = #interactive + #labels,
		hiddenOrOffScreen = hidden,
		imageWidth = math.floor(screen.X * scale + 0.5),
		imageHeight = math.floor(screen.Y * scale + 0.5),
		focusedTextBox = (function()
			local focused = UserInputService:GetFocusedTextBox()
			return if focused and focused:IsDescendantOf(root) then relativePath(focused, root, rootLabel) else nil
		end)(),
	})
end

local function findByPath(root: Instance, rootLabel: string, path: string): { GuiObject }
	local names = string.split(path, ".")
	if names[1] == rootLabel or names[1] == "PlayerGui" or names[1] == "StarterGui" then
		table.remove(names, 1)
	end
	local found = { root }
	for _, name in names do
		local nextLevel = {}
		for _, parent in found do
			for _, child in parent:GetChildren() do
				if child.Name == name then
					table.insert(nextLevel, child)
				end
			end
		end
		found = nextLevel
		if #found == 0 then
			break
		end
	end
	local objects = {}
	for _, instance in found do
		if instance:IsA("GuiObject") then
			table.insert(objects, instance)
		end
	end
	return objects
end

local function findByText(root: Instance, text: string): ({ GuiObject }, { GuiObject })
	local wanted = string.lower(text)
	local exact, partial = {}, {}
	for _, object in root:GetDescendants() do
		if (object:IsA("GuiButton") or object:IsA("TextBox")) and shown(object) then
			local label = textOf(object)
			if label then
				local lowered = string.lower(label)
				if lowered == wanted then
					table.insert(exact, object)
				elseif string.find(lowered, wanted, 1, true) then
					table.insert(partial, object)
				end
			end
		end
	end
	return exact, partial
end

-- What a click at this point would land on instead of `target`, if anything.
local function coveredBy(root: Instance, target: GuiObject, centre: Vector2): GuiObject?
	local inset = GuiService:GetGuiInset()
	local hitsOk, hits = pcall(function()
		return (root :: any):GetGuiObjectsAtPosition(centre.X - inset.X, centre.Y - inset.Y)
	end)
	if not hitsOk or type(hits) ~= "table" then
		return nil
	end
	for _, hit in hits do
		if hit == target or hit:IsDescendantOf(target) then
			return nil
		end
		-- Only things that take input can swallow the click.
		if hit:IsA("GuiButton") or hit:IsA("TextBox") or hit.Active then
			return hit
		end
	end
	return nil
end

-- Click a UI element found by its path or by its text.
function InputTools.click(params: any)
	local blocked = requireClient("Clicking UI")
	if blocked then
		return blocked
	end
	local root, rootLabel = guiRoot()
	if not root then
		return fail("The player's UI has not loaded yet. Try again in a moment.", "no_client")
	end

	local candidates: { GuiObject }
	if type(params.path) == "string" and params.path ~= "" then
		candidates = findByPath(root, rootLabel, params.path)
		if #candidates == 0 then
			return fail("No UI element at " .. params.path .. ". Call ui_snapshot to see what is on screen.", "not_found")
		end
	elseif type(params.text) == "string" and params.text ~= "" then
		local exact, partial = findByText(root, params.text)
		candidates = if #exact > 0 then exact else partial
		if #candidates == 0 then
			return fail('No visible button or text box says "' .. params.text .. '". Call ui_snapshot to see what is on screen.', "not_found")
		end
		if #candidates > 1 then
			local paths = {}
			for index, object in candidates do
				if index > 6 then
					break
				end
				table.insert(paths, relativePath(object, root, rootLabel))
			end
			return fail(
				'More than one element says "' .. params.text .. '". Pass the path of the one you mean: ' .. table.concat(paths, ", "),
				"ambiguous"
			)
		end
	else
		return fail("Pass path or text.")
	end

	local target: GuiObject? = nil
	for _, object in candidates do
		if shown(object) then
			target = object
			break
		end
	end
	local path = relativePath(target or candidates[1], root, rootLabel)
	if not target then
		return fail(path .. " is hidden (it, or something it sits inside, is not visible), so a player could not click it.", "hidden")
	end
	local position, size = windowRect(target)
	if not onScreen(position, size) then
		return fail(path .. " is off screen, so a player could not click it.", "off_screen")
	end
	local centre = position + size / 2
	local cover = coveredBy(root, target, centre)
	if cover then
		return fail(
			path .. " is covered by " .. relativePath(cover, root, rootLabel) .. ", which would take the click instead.",
			"covered"
		)
	end

	if not clickAt(centre, Enum.UserInputType.MouseButton1) then
		return fail(
			path .. " has Roblox's own UI (the top bar or a Roblox menu) over its centre, which a test click cannot press. Nothing was clicked; move it clear of the top bar or check what it does another way.",
			"roblox_ui"
		)
	end
	local scale = imageScale(params)
	return ok({
		path = path,
		class = target.ClassName,
		text = preview(textOf(target)),
		x = math.floor(centre.X * scale + 0.5),
		y = math.floor(centre.Y * scale + 0.5),
	})
end

return InputTools
