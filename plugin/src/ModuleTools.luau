--!nonstrict
-- install_module and list_modules.
--
-- The host fetches a community module, checks it, and sends its files as a
-- tree of Folders and scripts. Everything is built unparented, then parented
-- in one undo step together with a copy of the module's licence. A module
-- Wright installed carries attributes saying what it is, so a later install
-- can tell an update from someone else's code with the same name, which it
-- never replaces.

local Recording = require(script.Parent.Recording)

local PathResolver = require(script.Parent.PathResolver)
local LuauTools = require(script.Parent.LuauTools)
local RevertStore = require(script.Parent.RevertStore)

local ModuleTools = {}

local CLASSES = { Folder = true, ModuleScript = true, Script = true, LocalScript = true }
local MAX_DEPTH = 24
local MAX_NODES = 600
local MAX_FLAGGED = 12
local LICENCE_FOLDER = "_Licenses"
local SEARCHED_SERVICES = { "ReplicatedStorage", "ServerScriptService", "ServerStorage", "ReplicatedFirst", "StarterPlayer" }

local SLICE_SECONDS = 0.004

local function descendantCount(inst: Instance): number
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

local function fail(message: string, code: string?)
	return { success = false, error = message, code = code }
end

-- Build one node and its children, unparented. Returns the instance or an error.
local function build(spec: any, depth: number, state: any): (Instance?, string?)
	if type(spec) ~= "table" then
		return nil, "Each part of the module must be a table."
	end
	if depth > MAX_DEPTH then
		return nil, "The module is nested too deeply."
	end
	state.nodes += 1
	if state.nodes > MAX_NODES then
		return nil, "The module has too many files."
	end
	local name, className = spec.name, spec.className
	if type(name) ~= "string" or name == "" or #name > 100 then
		return nil, "A part of the module has no usable name."
	end
	if not CLASSES[className] then
		return nil, "Wright installs only Folders and scripts, not " .. tostring(className) .. "."
	end
	local instance = Instance.new(className)
	instance.Name = name
	if className ~= "Folder" then
		if type(spec.source) ~= "string" then
			instance:Destroy()
			return nil, name .. " has no source."
		end
		(instance :: any).Source = spec.source
		state.scripts += 1
		if state.scan then
			local reasons = LuauTools.scanSource(spec.source)
			if #reasons > 0 then
				state.flagged.count += 1
				if #state.flagged.scripts < MAX_FLAGGED then
					table.insert(state.flagged.scripts, { name = name, className = className, reasons = reasons })
				end
			end
		end
	end
	for _, child in (if type(spec.children) == "table" then spec.children else {}) do
		local built, problem = build(child, depth + 1, state)
		if not built then
			instance:Destroy()
			return nil, problem
		end
		built.Parent = instance
	end
	return instance, nil
end

-- The parent folder, creating missing Folders below the deepest part that exists.
local function resolveParent(path: string, createMissing: boolean, created: { Instance }): (Instance?, string?)
	local found = PathResolver.resolve(path)
	if found then
		return found, nil
	end
	if not createMissing then
		return nil, "Parent not found: " .. path
	end
	local parts = string.split(path, ".")
	for count = #parts - 1, 1, -1 do
		local base = PathResolver.resolve(table.concat(parts, ".", 1, count))
		if base then
			local current = base
			for index = count + 1, #parts do
				local name = parts[index]
				if not string.match(name, "^[%w_]+$") then
					return nil, "Cannot create a folder named " .. name .. "."
				end
				local existing = current:FindFirstChild(name)
				if existing then
					current = existing
				else
					local folder = Instance.new("Folder")
					folder.Name = name
					folder.Parent = current
					table.insert(created, folder)
					current = folder
				end
			end
			return current, nil
		end
	end
	return nil, "Parent not found: " .. path
end

function ModuleTools.install(p: any)
	local tree, meta = p.tree, p.meta
	if type(tree) ~= "table" or type(tree.name) ~= "string" then
		return fail("install_module needs a tree.")
	end
	if type(meta) ~= "table" or type(meta.id) ~= "string" then
		return fail("install_module needs meta.id.")
	end
	if type(p.parentPath) ~= "string" or p.parentPath == "" then
		return fail("install_module needs parentPath.")
	end
	local onExisting = if p.onExisting == "replace" or p.onExisting == "keep" then p.onExisting else "refuse"

	-- Look before building: an install that changes nothing should not build anything.
	local parentNow = PathResolver.resolve(p.parentPath)
	local existing = parentNow and parentNow:FindFirstChild(tree.name)
	if existing then
		local existingId = existing:GetAttribute("WrightModule")
		local version = existing:GetAttribute("WrightModuleVersion")
		local path = PathResolver.toPath(existing)
		if onExisting == "keep" then
			return { success = true, data = { kept = true, unmodified = true, path = path, className = existing.ClassName, version = version } }
		end
		if existingId ~= meta.id then
			return fail(
				path .. " already exists and Wright did not install it, so it was left alone. Install into another parentPath, or use what is there.",
				"name_taken"
			)
		end
		if onExisting ~= "replace" then
			return { success = true, data = { alreadyInstalled = true, unmodified = true, path = path, className = existing.ClassName, version = version } }
		end
	end

	local state = { nodes = 0, scripts = 0, scan = p.scan == true, flagged = { count = 0, scripts = {} } }
	local root, problem = build(tree, 1, state)
	if not root then
		return fail(problem or "The module could not be built.")
	end
	root:SetAttribute("WrightModule", meta.id)
	root:SetAttribute("WrightModuleVersion", tostring(meta.version or ""))
	root:SetAttribute("WrightModuleSource", tostring(meta.source or ""))
	root:SetAttribute("WrightModuleHash", tostring(meta.hash or ""))

	local recording = Recording.begin("Wright: install " .. tree.name)
	local created: { Instance } = {}
	local result = nil
	local okInstall, installError = pcall(function()
		local parent, parentProblem = resolveParent(p.parentPath, p.createMissing == true, created)
		if not parent then
			error(parentProblem, 0)
		end
		local old = parent:FindFirstChild(tree.name)
		local replaced = false
		if old then
			if old:GetAttribute("WrightModule") ~= meta.id then
				error(PathResolver.toPath(old) .. " already exists and Wright did not install it, so it was left alone.", 0)
			end
			old:Destroy()
			replaced = true
		end
		root.Parent = parent
		local licencePath = nil
		local licenceFolder: Instance? = nil
		local licenceValue: Instance? = nil
		if type(p.licence) == "table" and type(p.licence.text) == "string" and type(p.licence.name) == "string" then
			local folder = parent:FindFirstChild(LICENCE_FOLDER)
			if not folder then
				folder = Instance.new("Folder")
				folder.Name = LICENCE_FOLDER
				folder.Parent = parent
				licenceFolder = folder
			end
			local value = folder:FindFirstChild(p.licence.name)
			if not (value and value:IsA("StringValue")) then
				value = Instance.new("StringValue")
				value.Name = p.licence.name
				value.Parent = folder
				licenceValue = value
			end
			value.Value = p.licence.text
			licencePath = PathResolver.toPath(value)
		end
		local records = nil
		if not replaced then
			records = {}
			for _, folder in created do
				table.insert(records, { kind = "create", target = RevertStore.target(folder), count = descendantCount(folder) })
			end
			table.insert(records, { kind = "create", target = RevertStore.target(root), count = descendantCount(root) })
			local licenceRoot = licenceFolder or licenceValue
			if licenceRoot then
				table.insert(records, { kind = "create", target = RevertStore.target(licenceRoot), count = descendantCount(licenceRoot) })
			end
		end
		result = {
			path = PathResolver.toPath(root),
			className = root.ClassName,
			scripts = state.scripts,
			replaced = replaced,
			licencePath = licencePath,
			suspicious = state.flagged,
			revert = records,
		}
	end)
	if recording then
		Recording.finish(recording, okInstall)
	end
	if not okInstall then
		pcall(function()
			root:Destroy()
		end)
		for index = #created, 1, -1 do
			pcall(function()
				created[index]:Destroy()
			end)
		end
		return fail("Could not install " .. tree.name .. ": " .. tostring(installError))
	end
	return { success = true, data = result }
end

-- Modules Wright installed, and modules with a catalog name that are already
-- in the place some other way. Parts of an installed module (ZonePlus bundles
-- its own Signal) are not reported as separate modules.
function ModuleTools.list(names: any)
	local wanted = {}
	for _, name in (if type(names) == "table" then names else {}) do
		if type(name) == "string" then
			wanted[name] = true
		end
	end
	local roots: { Instance } = {}
	local modules, byName = {}, {}
	local descendants: { Instance } = {}
	local sliceStart = os.clock()
	local scanned = 0
	for _, serviceName in SEARCHED_SERVICES do
		local ok, service = pcall(function()
			return game:GetService(serviceName)
		end)
		if ok and service then
			local stack = service:GetChildren()
			while #stack > 0 do
				local item = table.remove(stack)
				if item then
					table.insert(descendants, item)
					local id = item:GetAttribute("WrightModule")
					if type(id) == "string" and #modules < 100 then
						table.insert(roots, item)
						table.insert(modules, {
							path = PathResolver.toPath(item),
							id = id,
							version = item:GetAttribute("WrightModuleVersion"),
							className = item.ClassName,
						})
					end
					local children = item:GetChildren()
					for i = #children, 1, -1 do
						table.insert(stack, children[i])
					end
				end
				scanned += 1
				if scanned % 256 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
					task.wait()
					sliceStart = os.clock()
				end
			end
		end
	end
	for idx, item in descendants do
		if #byName >= 50 then
			break
		end
		if wanted[item.Name] and item:IsA("ModuleScript") and item:GetAttribute("WrightModule") == nil then
			local inside = false
			for _, root in roots do
				if item:IsDescendantOf(root) then
					inside = true
					break
				end
			end
			if not inside then
				table.insert(byName, { path = PathResolver.toPath(item), name = item.Name })
			end
		end
		if idx % 256 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
			task.wait()
			sliceStart = os.clock()
		end
	end
	return { success = true, data = { modules = modules, byName = byName } }
end

return ModuleTools
