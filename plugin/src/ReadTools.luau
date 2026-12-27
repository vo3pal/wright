--!strict
-- Read-only inspection of the DataModel for the agent's context.

local ScriptEditorService = game:GetService("ScriptEditorService")

local Serializer = require(script.Parent.Serializer)
local PropertySchema = require(script.Parent.PropertySchema)
local PathResolver = require(script.Parent.PathResolver)
local ScriptIndex = require(script.Parent.ScriptIndex)
local ReadPages = require(script.Parent.ReadPages)

local ReadTools = {}
local SLICE_SECONDS = 0.004

local function readProperty(inst: any, prop: string): any
	return inst[prop]
end

-- Read live editor source (falls back to the saved Source property).
function ReadTools.readSource(target: LuaSourceContainer): string
	local ok, source = pcall(function()
		return ScriptEditorService:GetEditorSource(target)
	end)
	if ok and source then
		return source
	end
	return (target :: any).Source
end

-- Curated property snapshot (+ attributes, + optionally script Source) as JSON-safe table.
function ReadTools.getProperties(inst: Instance, includeSource: boolean?, properties: { string }?): { [string]: any }
	local out: { [string]: any } = {}
	local selected: { [string]: boolean }? = nil
	if properties then
		assert(#properties > 0 and #properties <= 32, "properties must contain 1 to 32 names")
		selected = {}
		for _, name in properties do assert(type(name) == "string", "property names must be strings"); selected[name] = true end
	end
	if inst:IsA("PVInstance") and (not selected or selected.__transform) then
		local pivot = (inst :: PVInstance):GetPivot()
		local x, y, z = pivot:ToOrientation()
		out.__transform = {
			position = { pivot.X, pivot.Y, pivot.Z },
			rotation = { math.deg(x), math.deg(y), math.deg(z) },
			forward = { pivot.LookVector.X, pivot.LookVector.Y, pivot.LookVector.Z },
			up = { pivot.UpVector.X, pivot.UpVector.Y, pivot.UpVector.Z },
			rotationUnit = "degrees", forwardAxis = "-Z", space = "world",
		}
	end
	for _, prop in properties or PropertySchema.forInstance(inst) do
		if prop == "Source" or prop == "__transform" or prop == "__attributes" then continue end
		local ok, val = pcall(readProperty, inst, prop)
		if ok then
			out[prop] = Serializer.serialize(val)
		end
	end

	if not selected or selected.__attributes then
		local attrs = inst:GetAttributes()
		if next(attrs) ~= nil then
			local serialized: { [string]: any } = {}
			for k, v in attrs do
				serialized[k] = Serializer.serialize(v)
			end
			out.__attributes = serialized
		end
	end

	if includeSource and (not selected or selected.Source) and inst:IsA("LuaSourceContainer") then
		out.Source = ReadTools.readSource(inst)
	end

	return out
end

-- Search the source of every LuaSourceContainer under `root` (inclusive) for a
-- plain-text substring. Returns { matches = { { path, line, text } }, truncated,
-- scanned } where `scanned` is the number of scripts inspected.
function ReadTools.grepScripts(
	root: Instance,
	query: string,
	caseSensitive: boolean,
	maxResults: number,
	wholeWord: boolean?,
	context: any?,
	cursor: string?
): any
	local scope = PathResolver.toPath(root) .. ":" .. query .. ":" .. tostring(caseSensitive) .. ":" .. tostring(wholeWord)
	if cursor then
		local page = ReadPages.next(scope, cursor, maxResults)
		return {matches = page.items, truncated = not page.complete, nextCursor = page.nextCursor, total = page.total}
	end
	local needle = if caseSensitive then query else string.lower(query)
	-- Whole-word mode: escape magic chars and wrap in frontier patterns so
	-- "print" no longer matches "sprint".
	local wordPattern: string? = nil
	if wholeWord then
		local escaped = string.gsub(needle, "([%^%$%(%)%%%.%[%]%*%+%-%?])", "%%%1")
		wordPattern = "%f[%w_]" .. escaped .. "%f[^%w_]"
	end
	local matches: { any } = {}
	local truncated = false
	local scanned = 0

	local sliceStart = os.clock()
	local function scanInstance(inst: Instance)
		if truncated or not inst:IsA("LuaSourceContainer") then
			return
		end
		scanned += 1
		local fullName = PathResolver.toPath(inst)
		local lineNo = 0
		local _, sourceLines, revision = ScriptIndex.source(inst)
		for _, line in ipairs(sourceLines) do
			lineNo += 1
			if lineNo % 256 == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
				if context and context.isCancelled() then error("Search cancelled.") end
				task.wait()
				sliceStart = os.clock()
			end
			local hay = if caseSensitive then line else string.lower(line)
			local found = if wordPattern
				then string.find(hay, wordPattern) ~= nil
				else string.find(hay, needle, 1, true) ~= nil
			if found then
				local last = math.min(#line, 300)
				while last > 0 and last < #line and string.byte(line, last + 1) >= 128 and string.byte(line, last + 1) < 192 do last -= 1 end
				table.insert(matches, { path = fullName, line = lineNo, text = string.sub(line, 1, last), textTruncated = last < #line, sourceRevision = revision })
				assert(#matches <= 100000, "Search exceeded 100000 matches; narrow the scope.")
			end
		end
	end

	for index, inst in ScriptIndex.list(root, context) do
		scanInstance(inst)
		if (os.clock() - sliceStart) >= SLICE_SECONDS then
			if context and context.isCancelled() then error("Search cancelled.") end
			if context then context.progress(index, nil, "Searching scripts") end
			task.wait()
			sliceStart = os.clock()
		end
	end
	local page = ReadPages.first(scope, matches, maxResults, context)
	return {matches = page.items, truncated = not page.complete, scanned = scanned, total = page.total, nextCursor = page.nextCursor}
end

-- Serialize a subtree up to maxDepth into a JSON-safe table.
-- nodeCount is a shared counter table { n = 0 } used to enforce maxNodes across recursion.
function ReadTools.serializeTree(root: Instance, maxDepth: number, depth: number?, nodeCount: { n: number }?, maxNodes: number?): any
	local current = depth or 0
	local counter = nodeCount or { n = 0 }
	local cap = maxNodes or 300

	counter.n += 1
	if counter.n > cap then
		return { name = root.Name, class = root.ClassName, truncated = true }
	end

	if current > maxDepth then
		return { name = root.Name, class = root.ClassName, truncated = true }
	end

	local node: { [string]: any } = {
		name = root.Name,
		class = root.ClassName,
		path = PathResolver.toPath(root),
		children = {},
	}

	for _, child in root:GetChildren() do
		if counter.n >= cap or current >= maxDepth then
			node.truncated = true
			break
		end
		table.insert(node.children, ReadTools.serializeTree(child, maxDepth, current + 1, counter, cap))
	end

	return node
end

-- Serialize a subtree with full properties for every node.
-- Returns the same shape as serializeTree but each node also has a `properties`
-- table, eliminating the need for repeated get_properties calls.
function ReadTools.serializePropsTree(root: Instance, maxDepth: number, depth: number?, nodeCount: { n: number }?, maxNodes: number?, properties: { string }?): any
	local current = depth or 0
	local counter = nodeCount or { n = 0 }
	local cap = maxNodes or 100

	counter.n += 1
	if counter.n > cap then
		return { name = root.Name, class = root.ClassName, path = PathResolver.toPath(root), truncated = true }
	end

	if current > maxDepth then
		return { name = root.Name, class = root.ClassName, path = PathResolver.toPath(root), truncated = true }
	end

	local node: { [string]: any } = {
		name = root.Name,
		class = root.ClassName,
		path = PathResolver.toPath(root),
		properties = ReadTools.getProperties(root, false, properties),
		children = {},
	}

	for _, child in root:GetChildren() do
		if counter.n >= cap or current >= maxDepth then
			node.truncated = true
			break
		end
		table.insert(node.children, ReadTools.serializePropsTree(child, maxDepth, current + 1, counter, cap, properties))
	end

	return node
end

return ReadTools
