--!nonstrict
-- Screenshots of the Studio viewport.
--
-- A capture has two halves, because during a playtest they happen in different
-- DataModels:
--   begin  CaptureService:CaptureScreenshot hands back a temporary content id.
--          Any DataModel that renders can do this, including the play client.
--   read   The edit DataModel opens that id as an EditableImage, scales it
--          down, and keeps the RGBA pixels. A running game is not allowed to
--          read a temporary image, so this half always runs in edit.
-- The host then pulls the pixels in chunks, so no single message is large.

local AssetService = game:GetService("AssetService")
local CaptureService = game:GetService("CaptureService")
local HttpService = game:GetService("HttpService")
local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local StarterGui = game:GetService("StarterGui")

local PathResolver = require(script.Parent.PathResolver)

local CaptureTools = {}

local CAPTURE_TIMEOUT = 8
local RENDER_PROBE_SECONDS = 0.4
local BASE64_SLICE_SECONDS = 0.004
local READ_TILE = 1024
local MAX_CHUNK_BYTES = 768 * 1024
local HOLD_SECONDS = 90
local MAX_HELD = 3
local MIN_SIDE = 256
local MAX_SIDE = 2048

type Held = { pixels: buffer, bytes: number, createdAt: number }
local held: { [string]: Held } = {}

local function ok(data: any)
	return { success = true, data = data }
end

local function fail(message: string, code: string?)
	return { success = false, error = message, code = code }
end

-- ── Is this window drawing? ────────────────────────────────────────────────
-- A minimised Studio keeps running scripts but stops rendering, and then a
-- capture never completes. Probe RenderStepped on demand instead of keeping a
-- 60-240 Hz listener active while idle. In a server DataModel (or headless test)
-- RenderStepped cannot be connected, so this stays unknown (nil).
function CaptureTools.notRenderingReason(): string?
	local sawFrame = false
	local okConn, conn = pcall(function()
		return RunService.RenderStepped:Connect(function()
			sawFrame = true
		end)
	end)
	if not okConn or not conn then
		return nil
	end
	local deadline = os.clock() + RENDER_PROBE_SECONDS
	while not sawFrame and os.clock() < deadline do
		task.wait()
	end
	pcall(function()
		conn:Disconnect()
	end)
	if not sawFrame then
		return "Studio's window is minimised or hidden, so it is not drawing anything. Bring Studio to the front and try again."
	end
	return nil
end

function CaptureTools.unload()
	table.clear(held)
end

local function viewportSize(): (number, number)
	local camera = workspace.CurrentCamera
	if camera then
		return math.floor(camera.ViewportSize.X), math.floor(camera.ViewportSize.Y)
	end
	return 0, 0
end

-- ── Base64 ─────────────────────────────────────────────────────────────────
local ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local CODES = table.create(64)
for index = 1, 64 do
	CODES[index] = string.byte(ALPHABET, index)
end
local PAD = string.byte("=")

function CaptureTools.base64(source: buffer, offset: number, length: number): string
	local out = buffer.create(math.ceil(length / 3) * 4)
	local cursor = 0
	local whole = length - length % 3
	local sliceStart = os.clock()
	local processed = 0
	for index = offset, offset + whole - 1, 3 do
		local triple = buffer.readu8(source, index) * 65536
			+ buffer.readu8(source, index + 1) * 256
			+ buffer.readu8(source, index + 2)
		buffer.writeu8(out, cursor, CODES[bit32.rshift(triple, 18) + 1])
		buffer.writeu8(out, cursor + 1, CODES[bit32.band(bit32.rshift(triple, 12), 63) + 1])
		buffer.writeu8(out, cursor + 2, CODES[bit32.band(bit32.rshift(triple, 6), 63) + 1])
		buffer.writeu8(out, cursor + 3, CODES[bit32.band(triple, 63) + 1])
		cursor += 4
		processed += 1
		if processed % 8192 == 0 and (os.clock() - sliceStart) >= BASE64_SLICE_SECONDS then
			task.wait()
			sliceStart = os.clock()
		end
	end
	local rest = length - whole
	if rest > 0 then
		local first = buffer.readu8(source, offset + whole)
		local second = if rest == 2 then buffer.readu8(source, offset + whole + 1) else 0
		local triple = first * 65536 + second * 256
		buffer.writeu8(out, cursor, CODES[bit32.rshift(triple, 18) + 1])
		buffer.writeu8(out, cursor + 1, CODES[bit32.band(bit32.rshift(triple, 12), 63) + 1])
		buffer.writeu8(out, cursor + 2, if rest == 2 then CODES[bit32.band(bit32.rshift(triple, 6), 63) + 1] else PAD)
		buffer.writeu8(out, cursor + 3, PAD)
	end
	return buffer.tostring(out)
end

-- ── Capture ────────────────────────────────────────────────────────────────

local function waitFrames(count: number)
	local frames = 0
	local okConn, conn = pcall(function()
		return RunService.RenderStepped:Connect(function()
			frames += 1
		end)
	end)
	if not okConn or not conn then
		for _ = 1, count do
			task.wait()
		end
		return
	end
	local deadline = os.clock() + count * 0.25
	while frames < count and os.clock() < deadline do
		task.wait()
	end
	pcall(function()
		conn:Disconnect()
	end)
end

-- Take the game's own UI off screen for one picture. Returns how many things
-- were hidden and a function that puts them back. In edit mode that is the
-- StarterGui preview; in a playtest it is the player's enabled ScreenGuis.
-- Roblox's own top bar and menus are left alone.
local function hideGameUi(): (number, () -> ())
	if not RunService:IsRunning() then
		local readOk, shown = pcall(function()
			return StarterGui.ShowDevelopmentGui
		end)
		if not readOk or shown ~= true then
			return 0, function() end
		end
		local setOk = pcall(function()
			StarterGui.ShowDevelopmentGui = false
		end)
		if not setOk then
			return 0, function() end
		end
		return 1, function()
			pcall(function()
				StarterGui.ShowDevelopmentGui = true
			end)
		end
	end
	local hidden: { any } = {}
	local player = Players.LocalPlayer
	local playerGui = player and player:FindFirstChildOfClass("PlayerGui")
	if playerGui then
		for _, gui in playerGui:GetChildren() do
			if gui:IsA("ScreenGui") and gui.Enabled then
				local setOk = pcall(function()
					gui.Enabled = false
				end)
				if setOk then
					table.insert(hidden, gui)
				end
			end
		end
	end
	return #hidden, function()
		for _, gui in hidden do
			pcall(function()
				gui.Enabled = true
			end)
		end
	end
end

-- Ask Studio for a screenshot of this DataModel's viewport. With hideUi the
-- game's UI is off screen for the picture and back before this returns.
function CaptureTools.begin(hideUi: any)
	local reason = CaptureTools.notRenderingReason()
	if reason then
		return fail(reason, "window_hidden")
	end
	if hideUi == true then
		local count, restoreUi = hideGameUi()
		if count > 0 then
			waitFrames(2)
		end
		local shot = CaptureTools.begin(false)
		restoreUi()
		if shot.success then
			shot.data.uiHidden = true
		end
		return shot
	end
	local contentId: string? = nil
	local called, callError = pcall(function()
		CaptureService:CaptureScreenshot(function(id: string)
			contentId = id
		end)
	end)
	if not called then
		return fail("Studio could not take a screenshot here: " .. tostring(callError), "capture_unavailable")
	end
	local deadline = os.clock() + CAPTURE_TIMEOUT
	while contentId == nil and os.clock() < deadline do
		task.wait(0.05)
	end
	if contentId == nil then
		return fail(
			"Studio did not produce a screenshot. Its window is probably minimised or covered; bring Studio to the front and try again.",
			"capture_timeout"
		)
	end
	local width, height = viewportSize()
	return ok({ contentId = contentId, viewportWidth = width, viewportHeight = height })
end

local function sweep()
	local now = os.clock()
	local count = 0
	local oldestId, oldestAt = nil, math.huge
	for id, capture in held do
		if now - capture.createdAt > HOLD_SECONDS then
			held[id] = nil
		else
			count += 1
			if capture.createdAt < oldestAt then
				oldestId, oldestAt = id, capture.createdAt
			end
		end
	end
	if count >= MAX_HELD and oldestId then
		held[oldestId] = nil
	end
end

-- Copy an EditableImage into one RGBA buffer. Reads are tiled because a single
-- read is limited in size.
local function readPixels(image: any, width: number, height: number): buffer
	local pixels = buffer.create(width * height * 4)
	for top = 0, height - 1, READ_TILE do
		local tileHeight = math.min(READ_TILE, height - top)
		for left = 0, width - 1, READ_TILE do
			local tileWidth = math.min(READ_TILE, width - left)
			local tile = image:ReadPixelsBuffer(Vector2.new(left, top), Vector2.new(tileWidth, tileHeight))
			if tileWidth == width then
				buffer.copy(pixels, top * width * 4, tile, 0, tileWidth * tileHeight * 4)
			else
				for row = 0, tileHeight - 1 do
					buffer.copy(pixels, ((top + row) * width + left) * 4, tile, row * tileWidth * 4, tileWidth * 4)
				end
			end
		end
	end
	return pixels
end

-- Open a captured content id, scale it so its long side is at most maxSide,
-- and hold the pixels for capture_chunk.
function CaptureTools.read(contentId: any, maxSide: any)
	if type(contentId) ~= "string" or contentId == "" then
		return fail("Missing contentId.")
	end
	if RunService:IsRunning() then
		return fail("A running game cannot read screenshot pixels; the edit DataModel does that.", "wrong_data_model")
	end
	local limit = math.clamp(tonumber(maxSide) or 1280, MIN_SIDE, MAX_SIDE)

	local opened, image = pcall(function()
		return AssetService:CreateEditableImageAsync(Content.fromUri(contentId))
	end)
	if not opened or not image then
		return fail(
			"Studio would not let Wright read the screenshot. In this place, open File > Game Settings > Security, turn on "
				.. '"Allow Mesh / Image APIs", then try again. (Studio said: ' .. tostring(image) .. ")",
			"image_api_disabled"
		)
	end

	local nativeWidth = math.floor(image.Size.X)
	local nativeHeight = math.floor(image.Size.Y)
	if nativeWidth < 1 or nativeHeight < 1 then
		pcall(function() image:Destroy() end)
		return fail("Studio returned an empty screenshot.", "capture_empty")
	end
	local width, height = nativeWidth, nativeHeight
	local scale = math.min(1, limit / math.max(nativeWidth, nativeHeight))
	if scale < 1 then
		local targetWidth = math.max(1, math.floor(nativeWidth * scale + 0.5))
		local targetHeight = math.max(1, math.floor(nativeHeight * scale + 0.5))
		local scaledOk, scaled = pcall(function()
			local target = AssetService:CreateEditableImage({ Size = Vector2.new(targetWidth, targetHeight) })
			target:DrawImageTransformed(
				Vector2.new(targetWidth / 2, targetHeight / 2),
				Vector2.new(targetWidth / nativeWidth, targetHeight / nativeHeight),
				0,
				image,
				{ CombineType = Enum.ImageCombineType.Overwrite, SamplingMode = Enum.ResamplerMode.Default }
			)
			return target
		end)
		-- If this Studio cannot scale, send the full-size picture instead.
		if scaledOk and scaled then
			pcall(function() image:Destroy() end)
			image = scaled
			width, height = targetWidth, targetHeight
		end
	end

	local readOk, pixels = pcall(readPixels, image, width, height)
	pcall(function() image:Destroy() end)
	if not readOk then
		return fail("Studio could not read the screenshot's pixels: " .. tostring(pixels), "capture_read_failed")
	end

	sweep()
	local captureId = HttpService:GenerateGUID(false)
	held[captureId] = { pixels = pixels, bytes = width * height * 4, createdAt = os.clock() }
	return ok({
		captureId = captureId,
		width = width,
		height = height,
		nativeWidth = nativeWidth,
		nativeHeight = nativeHeight,
		bytes = width * height * 4,
	})
end

-- One slice of a held capture, as base64.
function CaptureTools.chunk(captureId: any, offset: any, length: any)
	local capture = if type(captureId) == "string" then held[captureId] else nil
	if not capture then
		return fail("That screenshot is no longer held. Take it again.", "capture_expired")
	end
	local from = math.floor(tonumber(offset) or 0)
	if from < 0 or from >= capture.bytes then
		return fail("Chunk offset is outside the screenshot.")
	end
	local size = math.clamp(math.floor(tonumber(length) or MAX_CHUNK_BYTES), 1, MAX_CHUNK_BYTES)
	size = math.min(size, capture.bytes - from)
	capture.createdAt = os.clock()
	return ok({
		offset = from,
		length = size,
		data = CaptureTools.base64(capture.pixels, from, size),
		done = from + size >= capture.bytes,
	})
end

function CaptureTools.release(captureId: any)
	if type(captureId) == "string" then
		held[captureId] = nil
	end
	return ok({ released = true })
end

-- ── Framing (edit mode) ────────────────────────────────────────────────────

local function boundsOf(instance: Instance): (CFrame?, Vector3?)
	if instance:IsA("Model") then
		local boxOk, cframe, size = pcall(function()
			return instance:GetBoundingBox()
		end)
		if boxOk and size.Magnitude > 0 then
			return cframe, size
		end
	end
	if instance:IsA("BasePart") then
		return instance.CFrame, instance.Size
	end
	local low, high = nil, nil
	for _, descendant in instance:GetDescendants() do
		if descendant:IsA("BasePart") then
			local half = descendant.Size / 2
			for _, corner in {
				Vector3.new(half.X, half.Y, half.Z), Vector3.new(-half.X, half.Y, half.Z),
				Vector3.new(half.X, -half.Y, half.Z), Vector3.new(half.X, half.Y, -half.Z),
				Vector3.new(-half.X, -half.Y, half.Z), Vector3.new(half.X, -half.Y, -half.Z),
				Vector3.new(-half.X, half.Y, -half.Z), Vector3.new(-half.X, -half.Y, -half.Z),
			} do
				local point = descendant.CFrame:PointToWorldSpace(corner)
				low = if low then low:Min(point) else point
				high = if high then high:Max(point) else point
			end
		end
	end
	if low and high then
		return CFrame.new((low + high) / 2), high - low
	end
	return nil, nil
end

-- Build the basis directly so the horizon stays defined even looking straight down.
local function rotation(angles, orbit)
	local yaw = math.rad((if orbit then 180 else 0) - (angles.yaw or 0))
	local pitch = math.rad((angles.pitch or 0) * (if orbit then -1 else 1))
	return CFrame.Angles(0, yaw, 0) * CFrame.Angles(pitch, 0, math.rad(angles.roll or 0))
end

local function frame(instance: Instance?, angles): ((() -> ())?, string?)
	local camera = workspace.CurrentCamera
	if not camera then
		return nil, "This place has no camera to move."
	end
	local previousCFrame, previousFocus = camera.CFrame, camera.Focus
	if instance then
		local cframe, size = boundsOf(instance)
		if not cframe or not size then
			return nil, instance.Name .. " has no parts to look at. Pass a part, a model, or a folder of parts."
		end
		local radius = math.max(size.Magnitude / 2, 2)
		local distance = radius / math.sin(math.rad(camera.FieldOfView) / 2) * 1.15
		if angles then
			camera.CFrame = cframe * rotation(angles, true) * CFrame.new(0, 0, distance)
		else
			local direction = cframe:VectorToWorldSpace(Vector3.new(0.55, 0.45, -1).Unit)
			camera.CFrame = CFrame.lookAt(cframe.Position + direction * distance, cframe.Position)
		end
		camera.Focus = CFrame.new(cframe.Position)
	else
		camera.CFrame = CFrame.new(previousCFrame.Position) * rotation(angles, false)
		camera.Focus = camera.CFrame * CFrame.new(0, 0, -math.max(1, (previousFocus.Position - previousCFrame.Position).Magnitude))
	end
	return function()
		camera.CFrame = previousCFrame
		camera.Focus = previousFocus
	end, nil
end

-- Edit mode: capture and read in one step, optionally framing an instance.
function CaptureTools.screenshot(maxSide: any, lookAt: any, hideUi: any, orientation: any)
	if RunService:IsRunning() then
		return fail("capture_screenshot is for edit mode. During a playtest use capture_begin and capture_read.", "wrong_data_model")
	end
	local restore: (() -> ())? = nil
	local framed: string? = nil
	local instance = nil
	if type(lookAt) == "string" and lookAt ~= "" then
		instance = PathResolver.resolve(lookAt)
		if not instance then
			return fail("Instance not found: " .. lookAt)
		end
		framed = PathResolver.toPath(instance)
	end
	if instance or orientation then
		local restoreCamera, frameError = frame(instance, orientation)
		if not restoreCamera then
			return fail(frameError or "Could not frame that instance.")
		end
		restore = restoreCamera
	end
	local success, captured = pcall(function()
		if restore then waitFrames(3) end
		return CaptureTools.begin(hideUi)
	end)
	if restore then
		restore()
	end
	if not success then return fail(tostring(captured), "capture_unavailable") end
	if not captured.success then
		return captured
	end
	local result = CaptureTools.read(captured.data.contentId, maxSide)
	if result.success then
		result.data.viewportWidth = captured.data.viewportWidth
		result.data.uiHidden = captured.data.uiHidden
		result.data.viewportHeight = captured.data.viewportHeight
		result.data.lookAt = framed
		result.data.orientation = orientation
	end
	return result
end

return CaptureTools
