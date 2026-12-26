--!nonstrict
-- ui_layout_check: how screen UI lays out at other screen sizes.
--
-- A plugin cannot switch Studio's device emulator, so this lays a copy of the
-- UI out inside a frame of each size and measures the copy. The copy sits in
-- CoreGui, below the visible screen, for a few frames: the place is not
-- changed, nothing joins the undo history, and scripts in the copy are removed.
--
-- Whether Studio measures text that is not on screen is checked every time
-- with two labels of known answer; when they come back wrong, text is reported
-- as not measured instead of guessed.
--
-- What this cannot see: a device's safe area (notch, rounded corners), and
-- anything a script moves or resizes while the game runs.

local CoreGui = game:GetService("CoreGui")
local RunService = game:GetService("RunService")
local StarterGui = game:GetService("StarterGui")

local PathResolver = require(script.Parent.PathResolver)

local LayoutCheck = {}

local MAX_GUIS = 8
local MAX_SIZES = 4
local MAX_OBJECTS = 6000
local MAX_ISSUES = 30
local MAX_INTERACTIVE = 300
local TEXT_PREVIEW = 60
-- Roblox's top bar, which a ScreenGui that keeps IgnoreGuiInset off starts below.
local TOP_BAR = 58
-- The smallest side a finger can press reliably.
local MIN_TOUCH = 44
-- How far past an edge counts as cut off, in pixels.
local EDGE_SLACK = 2
-- Two controls overlap when this share of the smaller one is covered.
local OVERLAP_SHARE = 0.25
-- Far enough down that no part of the copy is drawn.
local BELOW_SCREEN = 20000

local function ok(data: any)
	return { success = true, data = data }
end

local function fail(message: string, code: string?)
	return { success = false, error = message, code = code }
end

local function preview(text: string): string
	local flat = string.gsub(text, "%s+", " ")
	return if #flat > TEXT_PREVIEW then string.sub(flat, 1, TEXT_PREVIEW) .. "…" else flat
end

local function read(object: any, property: string): any
	local found, value = pcall(function()
		return object[property]
	end)
	return if found then value else nil
end

local function textOf(object: Instance): string?
	if object:IsA("TextLabel") or object:IsA("TextButton") or object:IsA("TextBox") then
		local text = read(object, "Text")
		if type(text) == "string" and string.find(text, "%S") then
			return text
		end
	end
	return nil
end

type Rect = { x: number, y: number, w: number, h: number }

local function intersect(a: Rect, b: Rect): Rect
	local x, y = math.max(a.x, b.x), math.max(a.y, b.y)
	local right, bottom = math.min(a.x + a.w, b.x + b.w), math.min(a.y + a.h, b.y + b.h)
	return { x = x, y = y, w = math.max(0, right - x), h = math.max(0, bottom - y) }
end

local function round(value: number): number
	return math.floor(value + 0.5)
end

-- The ScreenGuis to check: the one at `path` (or the one `path` sits in), or
-- every enabled ScreenGui in StarterGui.
local function targets(path: any): ({ Instance }?, string?)
	if type(path) == "string" and path ~= "" then
		local instance = PathResolver.resolve(path)
		if not instance then
			return nil, "Instance not found: " .. path
		end
		local gui = if instance:IsA("ScreenGui") then instance else instance:FindFirstAncestorWhichIsA("ScreenGui")
		if not gui then
			return nil, path .. " is not a ScreenGui or inside one. This checks screen UI only."
		end
		return { gui }, nil
	end
	local found = {}
	for _, child in StarterGui:GetChildren() do
		if child:IsA("ScreenGui") and read(child, "Enabled") ~= false and #found < MAX_GUIS then
			table.insert(found, child)
		end
	end
	if #found == 0 then
		return nil, "StarterGui has no enabled ScreenGui to check. Pass the path of the one you mean."
	end
	return found, nil
end

local function sizesFrom(raw: any): ({ any }?, string?)
	if type(raw) ~= "table" or #raw == 0 then
		return nil, "Missing sizes."
	end
	local sizes = {}
	for index, entry in raw do
		if index > MAX_SIZES then
			break
		end
		local width, height = tonumber(entry.width), tonumber(entry.height)
		if not width or not height or width < 200 or height < 200 or width > 4096 or height > 4096 then
			return nil, "Each size needs a width and height between 200 and 4096."
		end
		table.insert(sizes, {
			name = if type(entry.name) == "string" then entry.name else string.format("%dx%d", width, height),
			width = math.floor(width),
			height = math.floor(height),
			touch = entry.touch == true,
		})
	end
	return sizes, nil
end

local function calibration(device: Instance, name: string, size: UDim2, text: string, textSize: number): Instance
	local label = Instance.new("TextLabel")
	label.Name = name
	label.BackgroundTransparency = 1
	label.Size = size
	label.Text = text
	label.TextSize = textSize
	label.TextScaled = false
	label.TextWrapped = false
	label.Parent = device
	return label
end

-- Copy a ScreenGui's contents into a frame that stands in for its screen.
local function copyInto(device: Instance, gui: Instance): Instance
	local inset = if read(gui, "IgnoreGuiInset") == true then 0 else TOP_BAR
	local copy = Instance.new("Frame")
	copy.Name = gui.Name
	copy.BackgroundTransparency = 1
	copy.BorderSizePixel = 0
	copy.Position = UDim2.new(0, 0, 0, inset)
	copy.Size = UDim2.new(1, 0, 1, -inset)
	for _, child in gui:GetChildren() do
		if not child:IsA("LuaSourceContainer") then
			local cloned, clone = pcall(function()
				return child:Clone()
			end)
			if cloned and clone then
				for _, descendant in clone:GetDescendants() do
					if descendant:IsA("LuaSourceContainer") then
						descendant:Destroy()
					end
				end
				clone.Parent = copy
			end
		end
	end
	copy.Parent = device
	return copy
end

local function pathIn(object: Instance, copy: Instance, prefix: string): string
	local names = {}
	local current: Instance? = object
	while current and current ~= copy do
		table.insert(names, 1, current.Name)
		current = current.Parent
	end
	return if #names > 0 then prefix .. "." .. table.concat(names, ".") else prefix
end

-- Measure one copy at the size the device frame has now.
local function measure(copy: Instance, prefix: string, device: any, size: any, textMeasured: boolean, report: any)
	local origin = device.AbsolutePosition
	local screen: Rect = { x = 0, y = 0, w = size.width, h = size.height }
	local interactive = {}

	local function add(kind: string, issue: any)
		report.counts[kind] = (report.counts[kind] or 0) + 1
		if #report.issues < MAX_ISSUES then
			issue.kind = kind
			table.insert(report.issues, issue)
		else
			report.truncated = true
		end
	end

	local function evaluate(object: any, visible: Rect, scrolling: boolean)
		local button = object:IsA("GuiButton")
		local textBox = object:IsA("TextBox")
		local text = textOf(object)
		local image = (object:IsA("ImageLabel") or object:IsA("ImageButton")) and read(object, "Image") ~= ""
		if not (button or textBox or text or image) then
			return
		end
		report.elements += 1
		local path = pathIn(object, copy, prefix)
		local outside = visible.x >= screen.w or visible.y >= screen.h or visible.x + visible.w <= 0 or visible.y + visible.h <= 0
		if outside then
			-- Usually a panel parked off screen until a script slides it in.
			if not scrolling then
				report.offScreen += 1
				if #report.offScreenPaths < 5 then
					table.insert(report.offScreenPaths, path)
				end
			end
			return
		end
		if not scrolling then
			local sides = {
				{ "left", -visible.x },
				{ "top", -visible.y },
				{ "right", visible.x + visible.w - screen.w },
				{ "bottom", visible.y + visible.h - screen.h },
			}
			table.sort(sides, function(a, b)
				return a[2] > b[2]
			end)
			if sides[1][2] > EDGE_SLACK then
				add("cut_off", { path = path, class = object.ClassName, side = sides[1][1], by = round(sides[1][2]), text = text and preview(text) })
			end
		end
		if text and textMeasured and read(object, "TextFits") == false then
			add("text_cut", { path = path, class = object.ClassName, text = preview(text), width = round(visible.w), height = round(visible.h) })
		end
		if button or textBox then
			if size.touch and math.min(visible.w, visible.h) < MIN_TOUCH then
				add("small_target", { path = path, class = object.ClassName, text = text and preview(text), width = round(visible.w), height = round(visible.h) })
			end
			if #interactive < MAX_INTERACTIVE then
				local parent = object.Parent
				table.insert(interactive, { path = path, rect = visible, parent = parent, grand = parent and parent.Parent })
			end
		end
	end

	local function walk(node: Instance, clip: Rect, scrolling: boolean)
		for _, child in node:GetChildren() do
			if child:IsA("GuiObject") then
				local object = child :: any
				if object.Visible then
					local position, extent = object.AbsolutePosition, object.AbsoluteSize
					local rect: Rect = { x = position.X - origin.X, y = position.Y - origin.Y, w = extent.X, h = extent.Y }
					local visible = intersect(rect, clip)
					if visible.w >= 1 and visible.h >= 1 then
						evaluate(object, visible, scrolling)
					end
					if object:IsA("ScrollingFrame") then
						walk(object, visible, true)
					elseif object.ClipsDescendants or object:IsA("CanvasGroup") then
						walk(object, visible, scrolling)
					else
						walk(object, clip, scrolling)
					end
				end
			elseif child:IsA("Folder") then
				walk(child, clip, scrolling)
			end
		end
	end

	local everything: Rect = { x = -1e6, y = -1e6, w = 2e6, h = 2e6 }
	walk(copy, everything, false)

	for first = 1, #interactive do
		local a = interactive[first]
		for second = first + 1, #interactive do
			local b = interactive[second]
			if a.parent == b.parent or a.grand == b.grand then
				local shared = intersect(a.rect, b.rect)
				local smaller = math.min(a.rect.w * a.rect.h, b.rect.w * b.rect.h)
				if smaller > 0 and shared.w * shared.h / smaller >= OVERLAP_SHARE then
					add("overlap", { path = a.path, other = b.path, percent = round(shared.w * shared.h / smaller * 100) })
				end
			end
		end
	end
end

local function frame()
	RunService.Heartbeat:Wait()
end

function LayoutCheck.run(params: any)
	if RunService:IsRunning() then
		return fail("ui_layout_check lays the UI out in the edit window. Stop the playtest first.", "playtest_active")
	end
	local sizes, sizeProblem = sizesFrom(params.sizes)
	if not sizes then
		return fail(sizeProblem or "Missing sizes.")
	end
	local guis, targetProblem = targets(params.path)
	if not guis then
		return fail(targetProblem or "No ScreenGui to check.")
	end
	local objects = 0
	for _, gui in guis do
		objects += #gui:GetDescendants()
	end
	if objects > MAX_OBJECTS then
		return fail(string.format("That is %d instances, more than this check copies at once (%d). Pass the path of one ScreenGui.", objects, MAX_OBJECTS))
	end

	local holder = Instance.new("ScreenGui")
	holder.Name = "WrightLayoutCheck"
	holder.IgnoreGuiInset = true
	holder.ResetOnSpawn = false
	holder.DisplayOrder = -10000
	local device = Instance.new("Frame")
	device.Name = "Device"
	device.BackgroundTransparency = 1
	device.BorderSizePixel = 0
	device.Position = UDim2.fromOffset(0, BELOW_SCREEN)
	device.Size = UDim2.fromOffset(sizes[1].width, sizes[1].height)
	device.Parent = holder

	local finished, result = pcall(function()
		local fits = calibration(device, "WrightFits", UDim2.fromOffset(240, 60), "Ok", 14)
		local overflows = calibration(device, "WrightOverflows", UDim2.fromOffset(20, 10), "This sentence cannot fit in a box this small", 30)
		local copies = {}
		for _, gui in guis do
			table.insert(copies, { copy = copyInto(device, gui), prefix = PathResolver.toPath(gui) })
		end
		holder.Parent = CoreGui

		local reports = {}
		local textMeasuredEverywhere = true
		for _, size in sizes do
			device.Size = UDim2.fromOffset(size.width, size.height)
			local laidOut = false
			for _ = 1, 12 do
				frame()
				local extent = device.AbsoluteSize
				if math.abs(extent.X - size.width) <= 1 and math.abs(extent.Y - size.height) <= 1 then
					laidOut = true
					break
				end
			end
			if not laidOut then
				error("Studio did not lay the test copy out. Make sure the Studio window is open and showing the place, then try again.", 0)
			end
			local textMeasured = false
			for _ = 1, 8 do
				frame()
				if read(fits, "TextFits") == true and read(overflows, "TextFits") == false then
					textMeasured = true
					break
				end
			end
			textMeasuredEverywhere = textMeasuredEverywhere and textMeasured
			local report = {
				name = size.name, width = size.width, height = size.height, touch = size.touch,
				elements = 0, issues = {}, counts = {}, offScreen = 0, offScreenPaths = {}, truncated = false,
			}
			for _, entry in copies do
				measure(entry.copy, entry.prefix, device, size, textMeasured, report)
			end
			table.insert(reports, report)
		end

		local paths = {}
		for _, entry in copies do
			table.insert(paths, entry.prefix)
		end
		return { guis = paths, textMeasured = textMeasuredEverywhere, topBar = TOP_BAR, sizes = reports }
	end)
	pcall(function()
		holder:Destroy()
	end)
	if not finished then
		return fail(tostring(result))
	end
	return ok(result)
end

return LayoutCheck
