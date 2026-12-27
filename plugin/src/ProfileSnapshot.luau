--!nonstrict
local Players = game:GetService("Players")
local Stats = game:GetService("Stats")
local PathResolver = require(script.Parent.PathResolver)
local ScriptTools = require(script.Parent.ScriptTools)

local ProfileSnapshot = {}
local COUNTERS = {
	"InstanceCount", "PrimitivesCount", "MovingPrimitivesCount", "ContactsCount",
	"DataSendKbps", "DataReceiveKbps", "PhysicsSendKbps", "PhysicsReceiveKbps",
}
local RENDER = {
	"SceneDrawcallCount", "SceneTriangleCount", "ShadowsDrawcallCount", "ShadowsTriangleCount",
	"UI2DDrawcallCount", "UI2DTriangleCount", "UI3DDrawcallCount", "UI3DTriangleCount",
}

local function measure(out, name, fn, scale)
	local ok, value = pcall(fn)
	if ok and type(value) == "number" and value >= 0 and value < math.huge then
		if not scale or value > 0 then out[name] = math.round(value * (scale or 1) * 1000) / 1000 end
	end
end

function ProfileSnapshot.stats(report, atMs, includeTiming)
	local stats, memory = {}, {}
	local client = report.data.target == "client"
	for _, key in COUNTERS do measure(stats, key, function() return Stats[key] end) end
	stats.Players = #Players:GetPlayers()
	if client then
		for _, key in RENDER do measure(stats, key, function() return Stats[key] end) end
		measure(stats, "PingMs", function() return Players.LocalPlayer:GetNetworkPing() end, 1000)
		measure(stats, "ViewportWidth", function() return workspace.CurrentCamera.ViewportSize.X end)
		measure(stats, "ViewportHeight", function() return workspace.CurrentCamera.ViewportSize.Y end)
		if includeTiming then
			measure(stats, "FrameMs", function() return Stats.FrameTime end, 1000)
			if stats.FrameMs and stats.FrameMs > 0 then stats.LastFrameFps = math.round(1000 / stats.FrameMs) end
			measure(stats, "RenderCpuMs", function() return Stats.RenderCPUFrameTime end, 1000)
			measure(stats, "RenderGpuMs", function() return Stats.RenderGPUFrameTime end, 1000)
		end
	end
	if includeTiming then
		measure(stats, "HeartbeatMs", function() return Stats.HeartbeatTime end, 1000)
		measure(stats, "PhysicsStepMs", function() return Stats.PhysicsStepTime end, 1000)
	end
	measure(memory, "Process", function() return Stats:GetTotalMemoryUsageMb() end)
	if not memory.Process then report:note("Process memory is unavailable.") end
	local ok, tracking = pcall(function() return Stats.MemoryTrackingEnabled end)
	if ok and tracking then
		local available = false
		for _, tag in Enum.DeveloperMemoryTag:GetEnumItems() do
			measure(memory, tag.Name, function() return Stats:GetMemoryUsageMbForTag(tag) end)
			if (memory[tag.Name] or 0) > 0 then available = true end
		end
		if not available then
			memory = { Process = memory.Process }
			report:note("All memory tags read zero at startup; omitted until tracking has data.")
		end
	else
		report:note("Studio memory tag tracking is unavailable.")
	end
	return { atMs = atMs, stats = stats, memory = memory, memoryTracking = if ok then tracking else nil }
end

local function ownerLabel(owners)
	if type(owners) ~= "table" or #owners == 0 then return nil end
	local examples = {}
	for i = 1, math.min(3, #owners) do
		local owner = owners[i]
		if typeof(owner) == "Instance" then
			table.insert(examples, owner:GetFullName())
		elseif type(owner) == "table" and owner.Name then
			table.insert(examples, tostring(owner.Name))
		end
	end
	return tostring(#owners) .. " owners: " .. table.concat(examples, ", ")
end

local function breakdown(report, service, method, name, unit)
	local root = service[method](service)
	assert(type(root) == "table" and type(root.Children) == "table", "Missing scene data")
	if name == "triangles" then
		local tris = report:section(name, "triangles", root.Sizes.Triangles)
		local draws = report:section("draws", "draws", root.Sizes.Drawcalls)
		for i, row in root.Children do
			if i > 2000 then tris.truncated, draws.truncated = true, true; break end
			report:add(tris, row.Name, row.Sizes.Triangles)
			report:add(draws, row.Name, row.Sizes.Drawcalls)
		end
		return
	end
	local section = report:section(name, unit, root.Size)
	local seen = 0
	local function visit(node, parent, depth)
		if seen >= 30000 or depth > 8 then section.truncated = true; return end
		seen += 1
		if node.Children and #node.Children > 0 then
			local path = if not parent then node.Name else parent .. " / " .. node.Name
			for _, child in node.Children do
				visit(child, path, depth + 1)
				if seen >= 30000 then section.truncated = true; break end
			end
		else
			local key = node.AssetId or node.Name
			if unit == "instances" and parent then key = parent .. " / " .. node.Name end
			report:add(section, key, node.Size, ownerLabel(node.Owners))
		end
	end
	for _, row in root.Children do
		visit(row, nil, 1)
		if seen >= 30000 then section.truncated = true; break end
	end
end

function ProfileSnapshot.scene(report, context, selected)
	local service = game:GetService("SceneAnalysisService")
	local attempted = false
	local function read(method, name, unit)
		if selected and selected ~= name and not (name == "triangles" and selected == "draws") then return end
		if context and context.isCancelled() then error("Scene analysis cancelled.") end
		attempted = true
		local ok, problem = pcall(breakdown, report, service, method, name, unit)
		if not ok then
			report.data.sections[name] = nil
			if name == "triangles" then report.data.sections.draws = nil end
			report:note(name .. " unavailable: " .. tostring(problem))
		end
	end
	if report.data.kind == "memory" then
		read("GetUnparentedInstancesAsync", "retained", "instances")
		read("GetScriptMemoryAsync", "scripts", "bytes")
	else
		if report.data.target ~= "server" then read("GetTriangleCompositionAsync", "triangles") end
		read("GetAudioMemoryAsync", "audio", "bytes")
		read("GetAnimationMemoryAsync", "animations", "bytes")
		read("GetCollisionGeometryMemoryAsync", "collision", "reported size")
	end
	read("GetInstanceCompositionAsync", "instances", "instances")
	assert(attempted, "This Scene Analysis section is not available for this target or view.")
	if not next(report.data.sections) then
		error("No Scene Analysis data: " .. table.concat(report.data.notes, "; "))
	end
end

-- Object identity is local to the edit DataModel. Never hold references to
-- removed objects, or identify an object by its (possibly duplicate) name.
local function id(inst)
	return if inst then inst:GetDebugId(16) else ""
end

local COST_FIELDS = {
	BasePart = { "Size", "CFrame", "Anchored", "CanCollide", "CanTouch", "CanQuery", "Transparency", "Material", "CastShadow" },
	MeshPart = { "MeshId", "TextureID", "RenderFidelity", "CollisionFidelity" },
	ParticleEmitter = { "Rate", "Lifetime", "Texture", "Enabled" },
	Light = { "Range", "Shadows", "Enabled" },
	GuiObject = { "Size", "Position", "Visible" },
	LayerCollector = { "Enabled" }, BaseScript = { "Enabled", "RunContext" },
	Decal = { "Texture" }, Sound = { "SoundId", "Looped" }, Animation = { "AnimationId" },
	ImageLabel = { "Image" }, ImageButton = { "Image" },
}

function ProfileSnapshot.inventory(report, path, context)
	local root = PathResolver.resolve(path)
	assert(root and root ~= game, "Use a specific existing root such as Workspace.Lobby.")
	local encoding = game:GetService("EncodingService")
	local function hash(value)
		local digest = encoding:ComputeStringHash(tostring(value), Enum.HashAlgorithm.Sha256)
		return buffer.tostring(encoding:Base64Encode(buffer.fromstring(digest:sub(1, 16))))
	end
	local inventory = { root = id(root), items = {} }
	report.data.inventory = inventory
	local queue = { root }
	local index = 1
	local missed = 0
	while index <= #queue do
		local inst = queue[index]
		local fields = {}
		for class, properties in COST_FIELDS do
			if inst:IsA(class) then
				for _, property in properties do
					local ok, value = pcall(function() return inst[property] end)
					if ok then fields[property] = hash(value) else missed += 1 end
				end
			end
		end
		if inst:IsA("LuaSourceContainer") then
			local ok, source = pcall(ScriptTools.read, inst)
			if ok and type(source) == "string" then fields.Source = hash(source) else missed += 1 end
		end
		table.insert(inventory.items, {
			id = id(inst), parent = id(inst.Parent), path = report:clean(PathResolver.toPath(inst), 400),
			name = hash(inst.Name), class = inst.ClassName, fields = fields,
		})
		for _, child in inst:GetChildren() do
			if #queue >= 2000 then inventory.truncated = true; break end
			table.insert(queue, child)
		end
		if index % 100 == 0 then
			if context and context.isCancelled() then error("Inventory cancelled.") end
			task.wait()
		end
		index += 1
	end
	if missed > 0 then report:note(tostring(missed) .. " properties could not be read.") end
	if inventory.truncated then report:note("Inventory capped at 2000; use a smaller root to detect additions and removals.") end
end

return ProfileSnapshot
