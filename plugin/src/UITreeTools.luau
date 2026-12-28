--!strict
-- Build a complete UI instance hierarchy from a JSON tree spec in a single call.
-- Properties support shorthand arrays (via Serializer) and string enum values.
-- The entire tree is created inside one undo recording (or, when invoked from
-- a batch, joined to the outer recording — Roblox does not allow nesting).

local Recording = require(script.Parent.Recording)
local Serializer = require(script.Parent.Serializer)
local BatchContext = require(script.Parent.BatchContext)
local PathResolver = require(script.Parent.PathResolver)

local UITreeTools = {}
local SLICE_SECONDS = 0.004

export type Warning = { path: string, property: string, error: string }

-- Validate the entire payload using unparented probes before editing the game. This is a
-- second line of defense for direct bridge callers as well as the desktop
-- agent: malformed descendant nodes must produce a precise error rather than
-- fail halfway through a recursive build.
local function validateTree(node: any, path: string): string?
	if typeof(node) ~= "table" then
		return path .. " must be a UI node object (received " .. typeof(node) .. ")."
	end

	local className = node.class or node.className or node.ClassName or node.type
	if typeof(className) ~= "string" or className == "" then
		return path .. ".class must be a non-empty Roblox class name."
	end

	local props = node.props or node.properties
	if props ~= nil and typeof(props) ~= "table" then
		return path .. ".props must be an object when provided."
	end

	local probe: Instance? = nil
	local valid, validationError = pcall(function()
		probe = Instance.new(className :: any)
		local normalized, nameError = Serializer.normalizeProperties(probe :: Instance, props or {})
		if not normalized then error(nameError) end
		for property, value in normalized do
			if property == "Parent" then continue end
			local applied, err = Serializer.applyProperty(probe :: Instance, property, value)
			if not applied then error("property '" .. property .. "': " .. tostring(err)) end
		end
		if node.name ~= nil and typeof(node.name) ~= "string" then error("name must be a string.") end
	end)
	if probe then probe:Destroy() end
	if not valid then return path .. ".props: " .. tostring(validationError) end

	if node.children ~= nil then
		if typeof(node.children) ~= "table" then
			return path .. ".children must be an object mapping child names to UI nodes."
		end
		for childKey, childNode in node.children do
			local err = validateTree(childNode, path .. ".children." .. tostring(childKey))
			if err then return err end
		end
	end

	return nil
end

-- Recursively build the instance tree from a JSON node spec.
-- node:    { class: string, props?: {}, children?: { [name]: node } }
-- keyName: the name of the entry under which `node` was placed in the parent's
--          `children` map (or nil for the root). The instance Name resolves to
--          props.Name first, then keyName, then className. We never mutate the
--          caller's spec to set Name.
local function buildTree(
	node: any,
	parent: Instance,
	keyName: string?,
	warnings: { Warning },
	context: any?,
	counter: { n: number, sliceStart: number }
): Instance
	if context and context.isCancelled() then error("UI tree creation cancelled.") end
	if typeof(node) ~= "table" then
		error("Tree node must be a table.")
	end
	local className = node.class or node.className or node.ClassName or node.type
	local props = node.props or node.properties
	if not className or className == "" then
		error("Node missing 'class' field.")
	end

	local inst = Instance.new(className :: any)
	local normalized, nameError = Serializer.normalizeProperties(inst, props or {})
	if not normalized then inst:Destroy(); error(nameError) end
	props = normalized

	-- Apply props before parenting so partial state isn't observed by other code.
	if props then
		for key, value in props do
			if key ~= "Parent" and key ~= "Name" then
				local applied, e = Serializer.applyProperty(inst, key, value)
				if not applied then
					error("UI node '" .. tostring(keyName or className)
						.. "' property '" .. tostring(key) .. "' failed: " .. tostring(e or "invalid value"))
				end
			end
		end
	end

	-- Resolve Name without mutating the caller's spec.
	local explicitName = props and props.Name
	inst.Name = explicitName or node.name or keyName or className
	inst.Parent = parent
	counter.n += 1
	if context then context.progress(counter.n, nil, "Created " .. inst.Name) end
	if counter.n % 16 == 0 and (os.clock() - counter.sliceStart) >= SLICE_SECONDS then
		task.wait()
		counter.sliceStart = os.clock()
	end

	-- Recursively build children.
	if node.children then
		for childKey, childNode in node.children do
			local childName = if type(childNode) == "table" and childNode.name then tostring(childNode.name) else tostring(childKey)
			buildTree(childNode, inst, childName, warnings, context, counter)
		end
	end

	return inst
end

-- Count all descendants recursively
local function countDescendants(inst: Instance): number
	local count = 0
	for _, child in inst:GetChildren() do
		count += 1 + countDescendants(child)
	end
	return count
end

-- Internal builder used by both the top-level call and when a batch has
-- already opened the outer recording. Returns the created root, instance
-- count, and any non-fatal property warnings.
local function buildAndCount(
	tree: any,
	parent: Instance,
	context: any?
): (Instance?, number, { Warning })
	local warnings: { Warning } = {}
	local created = buildTree(tree, parent, nil, warnings, context, { n = 0, sliceStart = os.clock() })
	return created, 1 + countDescendants(created), warnings
end

-- Public: create a full UI tree from a JSON spec under a parent instance.
-- Returns (rootInstance, instanceCount, warnings, errMessage).
function UITreeTools.createTree(
	tree: any,
	parent: Instance,
	context: any?
): (Instance?, number, { Warning }, string?)
	local validationError = validateTree(tree, "tree")
	if validationError then
		return nil, 0, {}, validationError
	end

	-- Inside a batch the outer recording captures everything; do not nest.
	if BatchContext.isSuppressed() then
		local createdInst: Instance? = nil
		local count = 0
		local warnings: { Warning } = {}
		local ok, err = pcall(function()
			createdInst, count, warnings = buildAndCount(tree, parent, context)
		end)
		if not ok then
			return nil, 0, {}, tostring(err)
		end
		return createdInst, count, warnings, nil
	end

	local recording = Recording.begin("AI: Create UI Tree")
	if not recording then
		return nil, 0, {}, "Could not begin an undo recording (another may be active)."
	end

	local createdInst: Instance? = nil
	local total = 0
	local capturedWarnings: { Warning } = {}

	local ok, err = pcall(function()
		local c, n, w = buildAndCount(tree, parent, context)
		createdInst = c
		total = n
		capturedWarnings = w
	end)

	Recording.finish(recording, ok)

	if not ok then
		return nil, 0, {}, tostring(err)
	end

	return createdInst, total, capturedWarnings, nil
end

return UITreeTools
