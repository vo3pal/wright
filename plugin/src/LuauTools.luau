--!nonstrict
-- run_luau, insert_asset, get_selection and get_project_map.

local Recording = require(script.Parent.Recording)
local Selection = game:GetService("Selection")

local PathResolver = require(script.Parent.PathResolver)
local ValueText = require(script.Parent.ValueText)
local RevertStore = require(script.Parent.RevertStore)

local LuauTools = {}

local MAX_OUTPUT_LINES = 200
local MAX_OUTPUT_CHARS = 12000
local SLICE_SECONDS = 0.004
local DEFAULT_RUN_TIMEOUT = 55
local PROGRESS_INTERVAL_SECONDS = 1.5
local STALL_WARN_SECONDS = 1.5

local function descendantCount(inst: Instance): number
	if type((inst :: any).GetChildren) ~= "function" then
		return #inst:GetDescendants()
	end
	local count = 0
	local stack = inst:GetChildren()
	local sliceStart = os.clock()
	while #stack > 0 do
		local node = table.remove(stack)
		count += 1
		if node then
			local children = node:GetChildren()
			for i = #children, 1, -1 do
				table.insert(stack, children[i])
			end
		end
		if count % 256 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
			task.wait()
			sliceStart = os.clock()
		end
	end
	return count
end

local function describe(value: any): string
	return ValueText.format(value, PathResolver.toPath)
end

-- Compile a snippet into a function that receives print and warn. Plugins
-- usually cannot use loadstring, so fall back to a throwaway ModuleScript.
local function compile(code: string): (((...any) -> ...any)?, string?)
	local wrapped = "return function(print, warn, ...)\n" .. code .. "\nend"
	local okLoad, loader = pcall(function()
		return (loadstring :: any)(wrapped, "run_luau")
	end)
	if okLoad and type(loader) == "function" then
		local okRun, fn = pcall(loader)
		if okRun and type(fn) == "function" then return fn, nil end
	end
	local module = Instance.new("ModuleScript")
	module.Name = "WrightRunLuau"
	local okSource, sourceError = pcall(function()
		module.Source = wrapped
	end)
	if not okSource then
		module:Destroy()
		return nil, "Could not prepare the snippet: " .. tostring(sourceError)
	end
	local okRequire, result = pcall(require, module)
	module:Destroy()
	if not okRequire then
		return nil, "Luau error: " .. tostring(result)
	end
	if type(result) ~= "function" then
		return nil, "The snippet did not compile to a function."
	end
	return result, nil
end

-- Run a Luau snippet in the edit DataModel inside one undo recording,
-- capturing print/warn output and the returned values. A yielding snippet is
-- bounded by a watchdog/cancellation check so it can never hold Studio's undo
-- recording open indefinitely.
function LuauTools.run(code: any, context: any?, timeoutSeconds: number?): { success: boolean, data: any?, error: string?, code: string? }
	if type(code) ~= "string" or code == "" then
		return { success = false, error = "Missing code." }
	end
	local output = {}
	local chars = 0
	local truncated = false
	local function capture(prefix: string)
		return function(...)
			local parts = table.pack(...)
			local pieces = {}
			for index = 1, parts.n do
				pieces[index] = describe(parts[index])
			end
			local line = prefix .. table.concat(pieces, " ")
			if #output >= MAX_OUTPUT_LINES or chars + #line > MAX_OUTPUT_CHARS then
				truncated = true
				return
			end
			chars += #line
			table.insert(output, line)
		end
	end

	local fn, compileError = compile(code)
	if not fn then
		return { success = false, error = compileError }
	end

	local recording = Recording.begin("Wright: run Luau")
	if not recording then
		return { success = false, error = "Could not begin an undo recording (another may be active)." }
	end

	local runTimeout = math.max(0.05, tonumber(timeoutSeconds) or DEFAULT_RUN_TIMEOUT)
	local done = false
	local results: any = nil
	local startedAt = os.clock()
	local worker = task.spawn(function()
		results = table.pack(pcall(fn, capture(""), capture("[warn] ")))
		done = true
	end)
	local maxStall = os.clock() - startedAt
	local yielded = not done
	if not done then
		local deadline = startedAt + runTimeout
		local lastProgressAt = startedAt
		local cancelled = false
		while not done do
			if context and context.isCancelled and context.isCancelled() then
				cancelled = true
				break
			end
			local now = os.clock()
			if now >= deadline then
				break
			end
			if context and context.progress and (now - lastProgressAt) >= PROGRESS_INTERVAL_SECONDS then
				lastProgressAt = now
				context.progress(math.floor(now - startedAt), math.ceil(runTimeout), "Running Luau…")
			end
			local waitStart = os.clock()
			task.wait(0.05)
			local gap = (os.clock() - waitStart) - 0.05
			if gap > maxStall then
				maxStall = gap
			end
		end
		if not done then
			pcall(task.cancel, worker)
			Recording.finish(recording, false)
			local reason = if cancelled
				then "Luau snippet cancelled (all changes from this snippet were undone)."
				else string.format("Luau snippet timed out after %.1fs while yielding (all changes from this snippet were undone). Split very large builds across multiple smaller run_luau calls.", runTimeout)
			return {
				success = false,
				code = if cancelled then "cancelled" else "timeout",
				error = reason,
				data = {
					output = output,
					truncated = true,
					blockedSeconds = if maxStall >= STALL_WARN_SECONDS then math.floor(maxStall * 10 + 0.5) / 10 else nil,
				},
			}
		end
	end

	-- Give Studio a fresh frame boundary before ChangeHistoryService serializes
	-- a potentially large undo commit (e.g. terrain voxels).
	if yielded or maxStall >= SLICE_SECONDS then
		task.wait()
	end

	local ok = results[1]
	Recording.finish(recording, ok)
	if context and context.isCancelled and context.isCancelled() then
		truncated = true
	end
	local blockedSeconds = if maxStall >= STALL_WARN_SECONDS then math.floor(maxStall * 10 + 0.5) / 10 else nil
	if not ok then
		return {
			success = false,
			error = "Luau error (all changes from this snippet were undone): " .. tostring(results[2]),
			data = { output = output, truncated = truncated, blockedSeconds = blockedSeconds },
		}
	end
	local returned = {}
	for index = 2, results.n do
		table.insert(returned, describe(results[index]))
	end
	return {
		success = true,
		data = {
			output = output,
			returned = returned,
			truncated = truncated,
			recordingId = tostring(recording),
			blockedSeconds = blockedSeconds,
		},
	}
end

-- Insert a Roblox asset (model, mesh package, free marketplace item) by ID.
local MAX_REMOVED_NAMES = 12
local MAX_FLAGGED_SCRIPTS = 12
local LONG_LINE = 1500

-- What a script in someone else's asset does that deserves a second look.
-- These are the habits of backdoors in free models: pulling in more code by
-- asset id, running text as code, reaching the internet, or hiding what the
-- code says. Ordinary code can match too, so a match is a reason to read the
-- script, not proof that it is harmful.
local SUSPICIOUS: { { pattern: string, reason: string } } = {
	{ pattern = "require%s*%(?%s*%d%d%d%d+", reason = "loads another asset's code by id (require with a number)" },
	{ pattern = "loadstring", reason = "runs text as code (loadstring)" },
	{ pattern = "[gs]etfenv", reason = "changes its own environment (getfenv/setfenv)" },
	{ pattern = "HttpService", reason = "can reach the internet (HttpService)" },
	{ pattern = "InsertService", reason = "loads other assets while the game runs (InsertService)" },
	{ pattern = "MarketplaceService", reason = "touches purchases (MarketplaceService)" },
	{ pattern = "TeleportService", reason = "can send players to another place (TeleportService)" },
	{ pattern = "DataStoreService", reason = "reads or writes saved data (DataStoreService)" },
	{ pattern = "MessagingService", reason = "talks to other servers (MessagingService)" },
	{ pattern = ":Kick%s*%(", reason = "can kick players" },
}

-- Reasons a script's source deserves reading before it is trusted.
function LuauTools.scanSource(source: any): { string }
	local reasons: { string } = {}
	if type(source) ~= "string" or source == "" then
		return reasons
	end
	for _, rule in SUSPICIOUS do
		if string.find(source, rule.pattern) then
			table.insert(reasons, rule.reason)
		end
	end
	local _, escapes = string.gsub(source, "\\%d%d?%d?", "")
	local _, charCalls = string.gsub(source, "string%.char", "")
	local longLine = false
	for line in string.gmatch(source, "[^\n]+") do
		if #line > LONG_LINE then
			longLine = true
			break
		end
	end
	if escapes > 40 or charCalls > 8 or longLine then
		table.insert(reasons, "looks deliberately hard to read (long encoded strings or very long lines)")
	end
	return reasons
end

-- Someone else's asset can carry code. Before anything is parented into the
-- place, every script and every PackageLink (which would let the asset change
-- later, by itself) is removed while the objects are still outside the
-- DataModel, where nothing can run. Scripts stay only when asked for.
local function sanitizeLoaded(objects: { Instance }, keepScripts: boolean)
	local removed = { scripts = 0, packageLinks = 0, scriptNames = {} }
	local suspicious = { count = 0, scripts = {} }
	local doomed: { Instance } = {}
	local kept = 0
	local function consider(instance: Instance)
		if instance:IsA("PackageLink") then
			removed.packageLinks += 1
			table.insert(doomed, instance)
		elseif instance:IsA("LuaSourceContainer") then
			-- Read every script before it is removed or kept, while nothing can run.
			local readOk, source = pcall(function()
				return (instance :: any).Source
			end)
			local reasons = if readOk then LuauTools.scanSource(source) else { "its source could not be read" }
			if #reasons > 0 then
				suspicious.count += 1
				if #suspicious.scripts < MAX_FLAGGED_SCRIPTS then
					table.insert(suspicious.scripts, { name = instance.Name, className = instance.ClassName, reasons = reasons })
				end
			end
			if keepScripts then
				kept += 1
			else
				removed.scripts += 1
				if #removed.scriptNames < MAX_REMOVED_NAMES then
					table.insert(removed.scriptNames, instance.Name .. " (" .. instance.ClassName .. ")")
				end
				table.insert(doomed, instance)
			end
		end
	end
	for _, object in objects do
		consider(object)
		for _, descendant in object:GetDescendants() do
			consider(descendant)
		end
	end
	local gone: { [Instance]: boolean } = {}
	for _, instance in doomed do
		gone[instance] = true
		pcall(function()
			instance:Destroy()
		end)
	end
	local safe: { Instance } = {}
	for _, object in objects do
		if not gone[object] then
			table.insert(safe, object)
		end
	end
	-- Look again: nothing that should be gone may remain, or nothing is inserted.
	local remaining = 0
	for _, object in safe do
		for _, descendant in object:GetDescendants() do
			if descendant:IsA("PackageLink") or (not keepScripts and descendant:IsA("LuaSourceContainer")) then
				remaining += 1
			end
		end
	end
	return safe, removed, kept, remaining, suspicious
end

local function discard(objects: { Instance })
	for _, object in objects do
		pcall(function()
			object:Destroy()
		end)
	end
end

function LuauTools.insertAsset(assetId: any, parentPath: any, keepScripts: any): { success: boolean, data: any?, error: string? }
	local id = tonumber(assetId)
	if not id or id <= 0 or id % 1 ~= 0 then
		return { success = false, error = "assetId must be a positive whole number." }
	end
	local parent = PathResolver.resolve(parentPath or "Workspace")
	if not parent then
		return { success = false, error = "Instance not found: " .. tostring(parentPath) }
	end
	local okLoad, objects = pcall(function()
		return game:GetObjects("rbxassetid://" .. tostring(id))
	end)
	if not okLoad or type(objects) ~= "table" or #objects == 0 then
		return { success = false, error = "Could not load asset " .. tostring(id) .. ": " .. tostring(objects) .. ". It may be private, not a model, or not available to this account." }
	end
	local safe, removed, kept, remaining, suspicious = sanitizeLoaded(objects, keepScripts == true)
	if remaining > 0 then
		discard(safe)
		return { success = false, error = "Asset " .. tostring(id) .. " still contained scripts or package links after cleaning, so nothing was inserted." }
	end
	if #safe == 0 then
		return { success = false, error = "Asset " .. tostring(id) .. " contains only scripts, which were removed, so there is nothing to insert. Pass keepScripts to insert its code after the user approves." }
	end
	local recording = Recording.begin("Wright: insert asset " .. tostring(id))
	local inserted = {}
	local reverts = {}
	local okParent, parentError = pcall(function()
		for _, object in safe do
			object.Parent = parent
			local path = PathResolver.toPath(object)
			table.insert(inserted, { path = path, className = object.ClassName })
			table.insert(reverts, { kind = "create", target = RevertStore.target(object, path), count = descendantCount(object) })
		end
	end)
	if recording then
		Recording.finish(recording, okParent)
	end
	if not okParent then
		discard(safe)
		return { success = false, error = "Could not insert asset: " .. tostring(parentError) }
	end
	return { success = true, data = { assetId = id, inserted = inserted, removed = removed, keptScripts = kept, suspicious = suspicious, revert = reverts } }
end

-- A Decal asset wraps an image. Image and Texture properties need the image's
-- own id, which only loading the decal reveals. Nothing is added to the place.
function LuauTools.decalImage(assetId: any): { success: boolean, data: any?, error: string? }
	local id = tonumber(assetId)
	if not id or id <= 0 or id % 1 ~= 0 then
		return { success = false, error = "assetId must be a positive whole number." }
	end
	local okLoad, objects = pcall(function()
		return game:GetObjects("rbxassetid://" .. tostring(id))
	end)
	if not okLoad or type(objects) ~= "table" or #objects == 0 then
		return { success = false, error = "Could not load decal " .. tostring(id) .. ": " .. tostring(objects) .. ". It may still be in moderation." }
	end
	local imageId: number? = nil
	for _, object in objects do
		if imageId == nil and (object:IsA("Decal") or object:IsA("Texture")) then
			imageId = tonumber(string.match((object :: any).Texture, "(%d+)%s*$"))
		end
	end
	discard(objects)
	if not imageId then
		return { success = false, error = "Asset " .. tostring(id) .. " is not a decal." }
	end
	return { success = true, data = { assetId = id, imageId = imageId } }
end

function LuauTools.selection(): { success: boolean, data: any? }
	local items = {}
	for index, instance in Selection:Get() do
		if index > 50 then break end
		table.insert(items, { path = PathResolver.toPath(instance), className = instance.ClassName })
	end
	return { success = true, data = { items = items, count = #Selection:Get() } }
end

local MAP_SERVICES = {
	"Workspace", "ReplicatedStorage", "ReplicatedFirst", "ServerScriptService", "ServerStorage",
	"StarterGui", "StarterPack", "StarterPlayer", "Lighting", "SoundService", "Teams",
}

function LuauTools.projectMap(maxScripts: any, context: any?): { success: boolean, data: any? }
	local limit = math.clamp(tonumber(maxScripts) or 200, 1, 500)
	local services = {}
	local scripts = {}
	local scriptCount = 0
	local sliceStart = os.clock()
	local visited = 0
	local cancelled = false

	-- Single time-sliced pass over the place's own services: counts descendants
	-- and indexes scripts without calling GetDescendants() twice or timing out.
	for _, name in MAP_SERVICES do
		if cancelled then break end
		local ok, service = pcall(function() return game:GetService(name) end)
		if ok and service then
			local topChildren = service:GetChildren()
			local descCount = 0
			local stack = {}
			for i = #topChildren, 1, -1 do
				table.insert(stack, topChildren[i])
			end
			while #stack > 0 do
				local instance = table.remove(stack)
				if instance then
					descCount += 1
					if instance:IsA("LuaSourceContainer") then
						scriptCount += 1
						if #scripts < limit then
							local okSource, source = pcall(function() return (instance :: any).Source end)
							local lines = 0
							if okSource and type(source) == "string" and source ~= "" then
								lines = select(2, string.gsub(source, "\n", "\n")) + 1
							end
							table.insert(scripts, { path = PathResolver.toPath(instance), class = instance.ClassName, lines = lines })
						end
					end
					local children = instance:GetChildren()
					for i = #children, 1, -1 do
						table.insert(stack, children[i])
					end
				end
				visited += 1
				if visited % 256 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
					if context and context.isCancelled and context.isCancelled() then
						cancelled = true
						break
					end
					task.wait()
					sliceStart = os.clock()
				end
			end
			table.insert(services, {
				name = name,
				children = #topChildren,
				descendants = descCount,
			})
		end
	end
	local selection = {}
	for index, instance in Selection:Get() do
		if index > 10 then break end
		table.insert(selection, { path = PathResolver.toPath(instance), class = instance.ClassName })
	end
	local openScript = nil
	pcall(function()
		local active = game:GetService("StudioService").ActiveScript
		if active then openScript = PathResolver.toPath(active) end
	end)
	return {
		success = true,
		data = {
			placeName = game.Name,
			services = services,
			scripts = scripts,
			scriptCount = scriptCount,
			selection = selection,
			openScript = openScript,
		},
	}
end

return LuauTools
