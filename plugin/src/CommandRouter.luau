--!strict
-- Maps protocol commands (src/bridge/protocol.ts) to tool handlers and returns
-- a { success, data?, error? } table that the bridge forwards to the agent.

local HttpService = game:GetService("HttpService")
local Selection = game:GetService("Selection")

local CommandRouter: any = {}

local loadedModules: { [string]: any } = {}
local loadErrors: { [string]: string } = {}

local function loadModule(name: string): any
	local cached = loadedModules[name]
	if cached ~= nil then
		return cached
	end
	if loadErrors[name] then
		error("Module " .. name .. " failed to load: " .. loadErrors[name], 0)
	end
	local okLoad, mod = pcall(function()
		return require((script.Parent :: any)[name])
	end)
	if not okLoad then
		loadErrors[name] = tostring(mod)
		error("Module " .. name .. " failed to load: " .. tostring(mod), 0)
	end
	loadedModules[name] = mod
	if name == "BatchTools" and type(mod) == "table" and type(mod.init) == "function" then
		mod.init(CommandRouter)
	end
	return mod
end

local function lazy(name: string): any
	return setmetatable({}, {
		__index = function(_, key)
			return loadModule(name)[key]
		end,
	})
end

local PathResolver = lazy("PathResolver")
local Serializer = lazy("Serializer")
local ReadTools = lazy("ReadTools")
local ScriptTools = lazy("ScriptTools")
local InstanceTools = lazy("InstanceTools")
local DiagnosticTools = lazy("DiagnosticTools")
local PlaytestTools = lazy("PlaytestTools")
local UITreeTools = lazy("UITreeTools")
local BatchTools = lazy("BatchTools")
local ReferenceTools = lazy("ReferenceTools")
local LuauTools = lazy("LuauTools")
local ModuleTools = lazy("ModuleTools")
local CaptureTools = lazy("CaptureTools")
local InputTools = lazy("InputTools")
local LayoutCheck = lazy("LayoutCheck")
local RuntimeBridge = lazy("RuntimeBridge")
local ProfileTools = lazy("ProfileTools")
local RevertStore = lazy("RevertStore")
local RevertTools = lazy("RevertTools")
local ReadPages = lazy("ReadPages")
local ScriptIndex = lazy("ScriptIndex")

local SLICE_SECONDS = 0.004

export type CommandResult = {
	success: boolean,
	data: any?,
	error: string?,
	code: string?,
}

export type CommandContext = {
	operationId: string,
	isCancelled: () -> boolean,
	progress: (completed: number, total: number?, message: string?) -> (),
}

-- Trusted metadata supplied by init.server, never taken from model-visible
-- command parameters. It is used only to hand the verified edit identity into
-- the runtime DataModel created by a playtest.
export type BridgeIdentity = {
	projectId: string,
}

local function ok(data: any?): CommandResult
	return { success = true, data = data }
end

local function fail(message: string): CommandResult
	return { success = false, error = message }
end

local PUBLIC_COMMANDS: { [string]: boolean } = {
	get_tree = true, get_children = true, get_properties = true,
	get_properties_tree = true, grep = true, read_script = true, list_scripts = true,
	write_script = true, create_script = true, patch_script = true,
	create_instance = true, set_property = true, reparent_instance = true,
	transform_instance = true,
	delete_instance = true, create_ui_tree = true, batch_ops = true,
	scan_scripts = true, scan_script = true,
	get_studio_mode = true, start_playtest_session = true,
	stop_playtest_session = true, get_playtest_output = true,
	select_instance = true, search_instances = true, resolve_references = true,
	run_luau = true, insert_asset = true, get_selection = true, get_project_map = true,
	install_module = true, list_modules = true,
	resolve_decal_image = true,
	capture_screenshot = true, capture_begin = true, capture_read = true,
	capture_chunk = true, capture_release = true,
	runtime_eval = true, send_input = true, ui_snapshot = true, ui_click = true,
	performance = true,
	ui_layout_check = true, revert_changes = true,
}

-- Run `handler` here, or in the play client when the host asks for the client
-- and this is the play server. The client never forwards, so a request cannot loop.
local function onTarget(command: string, p: any, handler: (params: any) -> CommandResult, timeout: number?): CommandResult
	if p.target == "client" and RuntimeBridge.isServer() then
		local forwarded = table.clone(p)
		forwarded.target = nil
		return RuntimeBridge.invokeClient(command, forwarded, timeout)
	end
	if p.target == "server" and RuntimeBridge.isClient() then
		return fail("This command was meant for the play server.")
	end
	return handler(p)
end

local function notFound(path: any): CommandResult
	return fail("Instance not found: " .. tostring(path == nil and "(empty)" or path))
end

local function requireScript(path: any): (LuaSourceContainer?, CommandResult?)
	local inst = PathResolver.resolve(path)
	if not inst then
		return nil, notFound(path)
	end
	if not inst:IsA("LuaSourceContainer") then
		return nil, fail(inst.Name .. " is not a script.")
	end
	return inst, nil
end

-- Return only the properties requested by an operation, serialized from the
-- live Instance after the write. Source is deliberately summarized rather
-- than echoed so a successful write cannot leak a secret into diagnostics.
local function requestedPropertySnapshot(inst: Instance, requested: any): { [string]: any }
	local snapshot: { [string]: any } = {}
	if type(requested) == "table" then
		for property, _ in requested do
			local key = Serializer.resolvePropertyName(inst, tostring(property)) or tostring(property)
			if key ~= "Parent" then
				if key == "Source" and inst:IsA("LuaSourceContainer") then
					local source = (inst :: any).Source
					snapshot.Source = { written = true, length = #source }
				else
					local readOk, value = pcall(function()
						return (inst :: any)[key]
					end)
					snapshot[key] = if readOk then Serializer.serialize(value) else "[unreadable]"
				end
			end
		end
	end
	-- Always include the final name because it determines the canonical path.
	if snapshot.Name == nil then snapshot.Name = inst.Name end
	return snapshot
end

local function requestedAttributeSnapshot(inst: Instance, requested: any): { [string]: any }
	local snapshot: { [string]: any } = {}
	if type(requested) ~= "table" then return snapshot end
	for attribute, _ in requested do
		local key = tostring(attribute)
		snapshot[key] = Serializer.serialize(inst:GetAttribute(key))
	end
	return snapshot
end

local function propertySnapshot(inst: Instance, property: any): any
	local key = tostring(property)
	if key == "Source" and inst:IsA("LuaSourceContainer") then
		local source = (inst :: any).Source
		return { written = true, length = #source }
	end
	local readOk, value = pcall(function()
		return (inst :: any)[key]
	end)
	return if readOk then Serializer.serialize(value) else "[unreadable]"
end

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

local function createRecord(inst: Instance, path: string?): any
	return { kind = "create", target = RevertStore.target(inst, path), count = descendantCount(inst) }
end

local function sourceRecord(inst: Instance): any
	return { kind = "source", target = RevertStore.target(inst) }
end

local COMMANDS: { [string]: (params: any, context: CommandContext?) -> CommandResult } = {
	-- Unlike game input, privileged profiling is never relayed over a RemoteFunction.
	performance = function(p, context)
		return ProfileTools.run(p, context)
	end,
	list_scripts = function(p, context)
		local root = PathResolver.resolve(p.path or "game")
		if not root then return notFound(p.path) end
		local scope = "scripts:" .. PathResolver.toPath(root)
		if p.cursor then return ok(ReadPages.next(scope, p.cursor, tonumber(p.limit) or 50)) end
		local rows = {}
		local sliceStart = os.clock()
		for index, inst in ScriptIndex.list(root, context) do
			local source, lines, revision = ScriptIndex.source(inst)
			table.insert(rows, {path = PathResolver.toPath(inst), name = inst.Name, class = inst.ClassName, lines = #lines, bytes = #source, sourceRevision = revision})
			if index % 16 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
				if context and context.isCancelled() then return fail("Script inventory cancelled.") end
				task.wait()
				sliceStart = os.clock()
			end
		end
		return ok(ReadPages.first(scope, rows, tonumber(p.limit) or 50, context))
	end,
	get_tree = function(p)
		local root = PathResolver.resolve(p.path or "Workspace")
		if not root then
			return notFound(p.path)
		end
        local depth = math.clamp(tonumber(p.depth) or 3, 0, 8)
        local maxNodes = math.clamp(tonumber(p.maxNodes) or 300, 1, 300)
		return ok(ReadTools.serializeTree(root, depth, 0, { n = 0 }, maxNodes))
	end,

	get_children = function(p, context)
		local root = PathResolver.resolve(p.path or "Workspace")
		if not root then return notFound(p.path) end
		local scope = "children:" .. PathResolver.toPath(root)
		if p.cursor then return ok(ReadPages.next(scope, p.cursor, tonumber(p.limit) or 50)) end
		local children = {}
		local sliceStart = os.clock()
		for index, child in root:GetChildren() do
			table.insert(children, {
				name = child.Name,
				class = child.ClassName,
				path = PathResolver.toPath(child),
			})
			if index % 128 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
				if context and context.isCancelled() then return fail("Read cancelled.") end
				task.wait()
				sliceStart = os.clock()
			end
		end
		return ok(ReadPages.first(scope, children, tonumber(p.limit) or 50, context))
	end,

	search_instances = function(p, context)
		return ok(ReferenceTools.search(p.query, p.limit, context))
	end,

	resolve_references = function(p, context)
		return ok(ReferenceTools.resolve(p.references, context))
	end,

	get_properties_tree = function(p)
		local root = PathResolver.resolve(p.path or "Workspace")
		if not root then
			return notFound(p.path)
		end
		local depth = tonumber(p.depth) or 3
		local maxNodes = tonumber(p.maxNodes) or 100
		return ok(ReadTools.serializePropsTree(root, math.clamp(depth, 0, 8), 0, { n = 0 }, math.clamp(maxNodes, 1, 300), p.properties))
	end,

	get_properties = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then
			return notFound(p.path)
		end
		local includeSource = p.includeSource == true or p.includeSource == "true"
		return ok(ReadTools.getProperties(inst, includeSource, p.properties))
	end,

	grep = function(p, context)
		if not p.query or p.query == "" then
			return fail("Missing query.")
		end
		local root: Instance = game
		if p.path and p.path ~= "" then
			local resolved = PathResolver.resolve(p.path)
			if not resolved then
				return notFound(p.path)
			end
			root = resolved
		end
		local caseSensitive = p.caseSensitive == true or p.caseSensitive == "true"
		local wholeWord = p.wholeWord == true or p.wholeWord == "true"
		local maxResults = tonumber(p.maxResults) or 200
		return ok(ReadTools.grepScripts(root, p.query, caseSensitive, math.clamp(maxResults, 1, 50), wholeWord, context, p.cursor))
	end,

	select_instance = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then
			return notFound(p.path)
		end
		Selection:Set({ inst })
		return ok({ path = PathResolver.toPath(inst), selected = true })
	end,

	read_script = function(p)
		local s, err = requireScript(p.path)
		if not s then
			return err :: CommandResult
		end
		local source = ScriptTools.read(s)
        local sourceRevision = require(script.Parent.ScriptRevision).get(s, source)
        if p.expectedRevision and p.expectedRevision ~= sourceRevision then return fail("Script changed since the observed revision. Read the source again before editing.") end
		local startLine = tonumber(p.startLine)
		local endLine = tonumber(p.endLine)
		if startLine or endLine then
			local lines = string.split(source, "\n")
			local total = #lines
			local sl = math.max(1, startLine or 1)
			local el = math.min(total, endLine or total)
			local slice = {}
			local maxCharacters = math.clamp(tonumber(p.maxCharacters) or 16000, 1, 16000)
			local length = 0
			local actualEnd = sl - 1
			local partialLine = false
			local nextChar = nil
			for i = sl, el do
				local line = lines[i]
				if #slice == 0 and (#line > maxCharacters or p.startChar) then
					local offset = math.max(1, tonumber(p.startChar) or 1)
					if offset > #line + 1 or offset % 1 ~= 0 then return fail("startChar is outside this line.") end
					local firstByte = string.byte(line, offset)
					if firstByte and firstByte >= 128 and firstByte < 192 then return fail("startChar must be a UTF-8 character boundary. Use the returned nextChar.") end
					local last = math.min(#line, offset + maxCharacters - 1)
					-- End on a UTF-8 boundary so JSON encoding remains valid.
					while last >= offset and last < #line and string.byte(line, last + 1) >= 128 and string.byte(line, last + 1) < 192 do last -= 1 end
					if last < offset and offset <= #line then return fail("Read bound is too small for this UTF-8 character.") end
					table.insert(slice, string.sub(line, offset, last))
					partialLine = offset > 1 or last < #line
					nextChar = if last < #line then last + 1 else nil
					actualEnd = i
					break
				end
				if length + #line + 1 > maxCharacters then break end
				table.insert(slice, line)
				length += #line + 1
				actualEnd = i
			end
			return ok({
				path = PathResolver.toPath(s),
				className = s.ClassName,
				source = table.concat(slice, "\n"),
				startLine = sl,
				endLine = actualEnd,
				partialLine = partialLine,
				nextChar = nextChar,
				totalLines = total,
                sourceRevision = sourceRevision,
			})
		end
        return ok({ path = PathResolver.toPath(s), className = s.ClassName, source = source, sourceRevision = sourceRevision })
	end,

	transform_instance = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then return notFound(p.path) end
		local beforePivot = nil
		if inst:IsA("PVInstance") then beforePivot = { (inst :: PVInstance):GetPivot():GetComponents() } end
		local success, e, recordingId = InstanceTools.transform(inst, p)
		if not success then return fail(e or "transform_instance failed") end
		local records = {}
		if beforePivot and inst:IsA("PVInstance") then
			table.insert(records, { kind = "pivot", target = RevertStore.target(inst), before = beforePivot, after = { (inst :: PVInstance):GetPivot():GetComponents() } })
		end
		return ok({ path = PathResolver.toPath(inst), transform = ReadTools.getProperties(inst, false, {"__transform"}).__transform, undo = { recordingId = recordingId }, revert = records })
	end,

	write_script = function(p)
		local s, err = requireScript(p.path)
		if not s then
			return err :: CommandResult
		end
		local success, e = ScriptTools.write(s, p.source or "", p.expectedSource)
		if not success then
			return fail(e or "write_script failed")
		end
		-- Return the saved source and its revision so the host needs no
		-- separate readback round trip.
		local afterSource = ScriptTools.read(s)
		return ok({ path = PathResolver.toPath(s), className = s.ClassName, afterSource = afterSource,
			sourceRevision = require(script.Parent.ScriptRevision).get(s, afterSource), revert = { sourceRecord(s) } })
	end,

	create_script = function(p)
		local parent = PathResolver.resolve(p.parentPath)
		if not parent then
			return notFound(p.parentPath)
		end
		local inst, e = ScriptTools.create(parent, p.name or "Script", p.scriptType or "Script", p.source or "")
		if not inst then
			return fail(e or "create_script failed")
		end
		local afterSource = ScriptTools.read(inst :: LuaSourceContainer)
		return ok({ path = PathResolver.toPath(inst), className = inst.ClassName, afterSource = afterSource,
			sourceRevision = require(script.Parent.ScriptRevision).get(inst, afterSource), revert = { createRecord(inst) } })
	end,

	patch_script = function(p)
		local s, err = requireScript(p.path)
		if not s then
			return err :: CommandResult
		end
		local success, e = ScriptTools.patch(s, p.patches or {}, p.expectedSource)
		if not success then
			return fail(e or "patch_script failed")
		end
		local afterSource = ScriptTools.read(s)
		return ok({ path = PathResolver.toPath(s), className = s.ClassName, patches = #(p.patches or {}), afterSource = afterSource,
			sourceRevision = require(script.Parent.ScriptRevision).get(s, afterSource), revert = { sourceRecord(s) } })
	end,

	create_instance = function(p)
		local parent = PathResolver.resolve(p.parentPath)
		if not parent then
			return notFound(p.parentPath)
		end
		if not p.className or p.className == "" then
			return fail("Missing className.")
		end
		local properties: any = if type(p.properties) == "table" then table.clone(p.properties) else {}
		local attributes: any = p.attributes
		if attributes == nil and type(properties.Attributes) == "table" then
			attributes = properties.Attributes
		end
		properties.Attributes = nil

		-- Roblox allows duplicate names and retries are idempotent through the
		-- operation ID cache, so the default is to create.
		local behavior = p.existingBehavior or "create"
		if behavior ~= "skip" and behavior ~= "error" and behavior ~= "create" then
			return fail("existingBehavior must be skip, error or create.")
		end
		if behavior ~= "create" then
			local requestedName = tostring(properties.Name or p.className)
			local matches = {}
			for _, child in parent:GetChildren() do
				if child.Name == requestedName then table.insert(matches, child) end
			end
			local exactMatches = {}
			local candidates = {}
			for _, child in matches do
				local matchesRequest = child.ClassName == p.className
				local mismatch = if matchesRequest then nil else "class differs"
				if matchesRequest then
					for property, value in properties do
						if property ~= "Parent" and not Serializer.propertyMatches(child, property, value) then
							matchesRequest = false
							mismatch = tostring(property) .. " differs"
							break
						end
					end
				end
				if matchesRequest and type(attributes) == "table" then
					for attribute, value in attributes do
						local decoded, expected = pcall(Serializer.deserialize, value)
						if not decoded or not Serializer.valuesEqual(child:GetAttribute(tostring(attribute)), expected) then
							matchesRequest = false
							mismatch = "attribute " .. tostring(attribute) .. " differs"
							break
						end
					end
				end
				if matchesRequest then table.insert(exactMatches, child) end
				if #candidates < 8 then
					table.insert(candidates, PathResolver.toPath(child) .. " (" .. child.ClassName .. (if mismatch then "; " .. mismatch else "") .. ")")
				end
			end
			if #matches > 0 and (behavior == "error" or #exactMatches ~= 1) then
				local reason = if behavior == "error" then "A child with this name already exists."
					elseif #exactMatches > 1 then "Multiple children match the requested name, class, properties and attributes."
					else "Existing children do not match the requested class, properties or attributes."
				return {success = false, code = "instance_conflict", data = {unmodified = true, candidates = candidates},
					error = reason .. " No changes made. Existing: " .. table.concat(candidates, ", ")
						.. ". Use an existing path, a distinct Name, or existingBehavior='create' for intentional duplicates."}
			end
			local existing = exactMatches[1]
			if existing then
				local existingPath = PathResolver.toPath(existing)
				return ok({
					path = existingPath,
					className = existing.ClassName,
					created = false,
					skipped = true,
					before = { exists = true, path = existingPath },
					after = {
						exists = true,
						path = existingPath,
						properties = requestedPropertySnapshot(existing, properties),
						attributes = requestedAttributeSnapshot(existing, attributes),
					},
					verification = {
						exists = true,
						classMatches = existing.ClassName == p.className,
						parentMatches = existing.Parent == parent,
					},
				})
			end
		end

		local inst, e, recordingId = InstanceTools.create(p.className, parent, properties, attributes)
		if not inst then
			return fail(e or "create_instance failed")
		end
		local createdPath = PathResolver.toPath(inst)
		return ok({
			path = createdPath,
			created = true,
			skipped = false,
			recordingId = recordingId,
			revert = { createRecord(inst, createdPath) },
			before = { exists = false },
			after = {
				exists = true,
				path = createdPath,
				properties = requestedPropertySnapshot(inst, properties),
				attributes = requestedAttributeSnapshot(inst, attributes),
			},
			verification = {
				exists = inst.Parent == parent,
				classMatches = inst.ClassName == p.className,
				parentMatches = inst.Parent == parent,
			},
		})
	end,

	set_property = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then
			return notFound(p.path)
		end
		local property, nameError = Serializer.resolvePropertyName(inst, tostring(p.property))
		if not property then return fail(nameError or "Invalid property name.") end
		local beforeValue = propertySnapshot(inst, property)
		local beforeRead, beforeRaw = pcall(function()
			return (inst :: any)[property]
		end)
		local beforePath = PathResolver.toPath(inst)
		local beforeParent = inst.Parent
		local beforeName = inst.Name
		local contextType = Serializer.propertyContextType(inst, property)
		local value = p.value
		if typeof(value) == "string" then
			local decodeOk, decoded = pcall(function()
				return HttpService:JSONDecode(value)
			end)
			if decodeOk then
				value = decoded
			end
			-- If JSONDecode fails, keep the raw string (valid for string properties)
		end
		local success, e, recordingId = InstanceTools.setProperty(inst, property, value)
		if not success then
			return fail(e or "set_property failed")
		end
		local afterValue = propertySnapshot(inst, property)
		local records = {}
		if property == "Name" or property == "Parent" then
			if beforeParent and inst.Parent then
				table.insert(records, {
					kind = "move",
					target = RevertStore.target(inst),
					fromParent = RevertStore.target(beforeParent),
					fromName = beforeName,
					fromPath = beforePath,
					toParent = RevertStore.target(inst.Parent :: Instance),
					toName = inst.Name,
				})
			end
		elseif property ~= "Source" and beforeRead then
			local serializedBefore = Serializer.serialize(beforeRaw)
			local roundtrips = false
			pcall(function()
				roundtrips = Serializer.valuesEqual(beforeRaw, Serializer.deserialize(serializedBefore, contextType))
			end)
			if roundtrips then
				local afterRead, afterRaw = pcall(function()
					return (inst :: any)[property]
				end)
				if afterRead then
					table.insert(records, {
						kind = "property",
						target = RevertStore.target(inst),
						property = property,
						before = serializedBefore,
						after = Serializer.serialize(afterRaw),
					})
				end
			end
		end
		return ok({
			path = PathResolver.toPath(inst),
			property = property,
			recordingId = recordingId,
			before = { [property] = beforeValue },
			after = { [property] = afterValue },
			verification = { readable = afterValue ~= "[unreadable]" },
			revert = if #records > 0 then records else nil,
		})
	end,

	reparent_instance = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then
			return notFound(p.path)
		end
		local newParent = PathResolver.resolve(p.newParentPath)
		if not newParent then
			return notFound(p.newParentPath)
		end
		local fromParent = inst.Parent
		local fromName = inst.Name
		local fromPath = PathResolver.toPath(inst)
		local success, e, recordingId = InstanceTools.reparent(inst, newParent, p.newName)
		if not success then
			return fail(e or "reparent_instance failed")
		end
		local records = {}
		if fromParent then
			table.insert(records, {
				kind = "move",
				target = RevertStore.target(inst),
				fromParent = RevertStore.target(fromParent),
				fromName = fromName,
				fromPath = fromPath,
				toParent = RevertStore.target(newParent),
				toName = inst.Name,
			})
		end
		return ok({ path = PathResolver.toPath(inst), oldPath = tostring(p.path), recordingId = recordingId, revert = records })
	end,

	delete_instance = function(p)
		local inst = PathResolver.resolve(p.path)
		if not inst then
			return notFound(p.path)
		end
		local fullName = PathResolver.toPath(inst)
		local parent = inst.Parent
		local name = inst.Name
		local target = RevertStore.target(inst, fullName)
		local parentTarget = if parent then RevertStore.target(parent) else nil
		local success, e, recordingId = InstanceTools.delete(inst)
		if not success then
			return fail(e or "delete_instance failed")
		end
		local records = {}
		if parentTarget then
			table.insert(records, { kind = "delete", target = target, parent = parentTarget, name = name })
		end
		return ok({ path = fullName, recordingId = recordingId, revert = records })
	end,

	-- ── Diagnostics ────────────────────────────────────────────────────────────

	scan_scripts = function(p, context)
		local includeDeprecations = if p.includeDeprecations == false or p.includeDeprecations == "false" then false else true
		local includeSuggestions = p.includeSuggestions == true or p.includeSuggestions == "true"
		local pathFilter = if p.pathFilter and p.pathFilter ~= "" then p.pathFilter else nil
		local maxResults = tonumber(p.maxResults) or 50
		local result = DiagnosticTools.scanAll(pathFilter, includeDeprecations, includeSuggestions, math.clamp(maxResults, 1, 50), context)
		return ok(result)
	end,

	scan_script = function(p, context)
		local s, err = requireScript(p.path)
		if not s then
			return err :: CommandResult
		end
		local includeDeprecations = if p.includeDeprecations == false or p.includeDeprecations == "false" then false else true
		local includeSuggestions = p.includeSuggestions == true or p.includeSuggestions == "true"
		local result = DiagnosticTools.scanOne(s, includeDeprecations, includeSuggestions, context)
		return ok(result)
	end,

	-- ── Playtest lifecycle ───────────────────────────────────────────────────────

	get_studio_mode = function(_)
		return ok({ mode = PlaytestTools.getStudioMode() })
	end,

	start_playtest_session = function(p, _, bridgeIdentity: BridgeIdentity?)
		local result = PlaytestTools.startSession(
			p.mode,
			p.sessionId,
			bridgeIdentity and bridgeIdentity.projectId,
			p.profile
		)
		if not result.success then
			return fail(result.error or "Failed to start playtest session.")
		end
		return ok({
			status = "playtest_started",
			mode = result.mode or "run",
			sessionId = result.sessionId,
			ready = result.ready == true,
		})
	end,

	stop_playtest_session = function(p)
		local result = PlaytestTools.stopSession(p.sessionId)
		if not result.success then
			return { success = false, error = result.error or "Failed to stop playtest session.", code = result.code }
		end
		return ok(result.data)
	end,

	get_playtest_output = function(p, context)
		local since = tonumber(p.since) or 0
		local filter = p.filter
		local waitFor = tonumber(p.waitFor)
		local limit = tonumber(p.limit)
		local output = PlaytestTools.getOutput(since, filter, waitFor, limit, context)
		return ok(output)
	end,

	-- ── Code execution and assets ────────────────────────────────────────────
	run_luau = function(p, context)
		return LuauTools.run(p.code, context, p.timeoutSeconds)
	end,

	insert_asset = function(p)
		return LuauTools.insertAsset(p.assetId, p.parentPath, p.keepScripts)
	end,

	-- ── Community modules ────────────────────────────────────────────────────
	install_module = function(p)
		return ModuleTools.install(p)
	end,

	list_modules = function(p)
		return ModuleTools.list(p.names)
	end,

	resolve_decal_image = function(p)
		return LuauTools.decalImage(p.assetId)
	end,

	get_selection = function(_)
		return LuauTools.selection()
	end,

	get_project_map = function(p, context)
		return LuauTools.projectMap(p.maxScripts, context)
	end,

	-- ── Screenshots ──────────────────────────────────────────────────────────
	capture_screenshot = function(p)
		return CaptureTools.screenshot(p.maxSide, p.lookAt, p.hideUi, p.orientation)
	end,

	capture_begin = function(p)
		return onTarget("capture_begin", p, function()
			return CaptureTools.begin(p.hideUi)
		end)
	end,

	capture_read = function(p)
		return CaptureTools.read(p.contentId, p.maxSide)
	end,

	capture_chunk = function(p)
		return CaptureTools.chunk(p.captureId, p.offset, p.length)
	end,

	capture_release = function(p)
		return CaptureTools.release(p.captureId)
	end,

	-- ── Inside a running playtest ────────────────────────────────────────────
	runtime_eval = function(p)
		return onTarget("runtime_eval", p, function(params)
			return RuntimeBridge.eval(params.code)
		end, 65)
	end,

	send_input = function(p)
		return onTarget("send_input", p, InputTools.send)
	end,

	ui_snapshot = function(p)
		return onTarget("ui_snapshot", p, InputTools.snapshot)
	end,

	ui_click = function(p)
		return onTarget("ui_click", p, InputTools.click)
	end,

	-- Edit mode only: lays a copy of the UI out at other screen sizes.
	ui_layout_check = function(p)
		return LayoutCheck.run(p)
	end,

	revert_changes = function(p)
		return RevertTools.run(p)
	end,

	-- ── UI Tree creation ──────────────────────────────────────────────────────
	create_ui_tree = function(p, context)
		if not p.tree then
			return fail("Missing tree parameter.")
		end
		-- tree arrives as a table (already JSON-decoded by the bridge)
		local tree = p.tree
		if typeof(tree) == "string" then
			local decodeOk, decoded = pcall(function()
				return HttpService:JSONDecode(tree)
			end)
			if not decodeOk then
				return fail("JSON parse error: " .. tostring(decoded))
			end
			tree = decoded
		end

		local parent = PathResolver.resolve(p.parentPath or "StarterGui")
		if not parent then
			return notFound(p.parentPath or "StarterGui")
		end

		local created, count, warnings, err = UITreeTools.createTree(tree, parent, context)
		if not created then
			return fail(err or "create_ui_tree failed")
		end

		local display = string.format(
			"Created UI tree '%s' (%d instances) under %s",
			created.Name, count, PathResolver.toPath(parent)
		)
		if warnings and #warnings > 0 then
			display = display
				.. string.format("\n%d property warning(s) (instances were still created).", #warnings)
		end

		return ok({
			path = PathResolver.toPath(created),
			instanceCount = count,
			warnings = warnings,
			display = display,
			revert = { createRecord(created) },
		})
	end,

	-- ── Batch operations ──────────────────────────────────────────────────────

	batch_ops = function(p, context)
		if not p.ops then
			return fail("Missing ops parameter.")
		end
		local ops = p.ops
		if typeof(ops) == "string" then
			local decodeOk, decoded = pcall(function()
				return HttpService:JSONDecode(ops)
			end)
			if not decodeOk then
				return fail("JSON parse error in ops: " .. tostring(decoded))
			end
			ops = decoded
		end

		local result = BatchTools.executeBatch(ops, context)
		if result.ok then
			return ok(result)
		else
			-- Prefer the rich summary over the raw per-op error so the agent sees
			-- which ops succeeded before the halt.
			return {
				success = false,
				error = result.display or result.error or "batch_ops failed",
				data = result,
			}
		end
	end,


}

function CommandRouter.dispatch(
	command: string,
	params: any,
	context: CommandContext?,
	bridgeIdentity: BridgeIdentity?
): CommandResult
	if not PUBLIC_COMMANDS[command] then
		return fail("Unknown or disabled command: " .. tostring(command))
	end
	local handler = COMMANDS[command]
	if not handler then
		return fail("Unknown command: " .. tostring(command))
	end
	if context and context.isCancelled() then
		return { success = false, error = "Command cancelled before execution.", code = "cancelled" }
	end
	local snapOk, snapErr = pcall(function()
		PathResolver.beginSnapshot()
	end)
	if not snapOk then
		return fail(tostring(snapErr))
	end
	local success, result = pcall(handler, params or {}, context, bridgeIdentity)
	if not success then
		return fail(tostring(result))
	end
	return result :: CommandResult
end

function CommandRouter.unload()
	for _, mod in loadedModules do
		if type(mod) == "table" and type(mod.unload) == "function" then
			pcall(mod.unload)
		end
	end
end

return CommandRouter
