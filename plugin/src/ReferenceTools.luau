--!strict
local RunService = game:GetService("RunService")
local Selection = game:GetService("Selection")

local PathResolver = require(script.Parent.PathResolver)

local ReferenceTools = {}

local REFERENCE_SERVICE_NAMES: { string } = {
	"Players",
	"Lighting",
	"MaterialService",
	"ReplicatedFirst",
	"ReplicatedStorage",
	"ServerScriptService",
	"ServerStorage",
	"StarterGui",
	"StarterPack",
	"StarterPlayer",
	"Teams",
	"SoundService",
	"TextChatService",
}

local referenceRoots: { Instance } = {}
local referenceRootSet: { [Instance]: boolean } = {}
if workspace then
	table.insert(referenceRoots, workspace)
	referenceRootSet[workspace] = true
end
for _, serviceName in REFERENCE_SERVICE_NAMES do
	local ok, service = pcall(game.GetService, game, serviceName)
	if ok and service and not referenceRootSet[service] then
		table.insert(referenceRoots, service)
		referenceRootSet[service] = true
	end
end

local okGetDebugId, rawGetDebugId = pcall(function()
	return (game :: any).GetDebugId
end)
local getDebugIdFn: any = if okGetDebugId and type(rawGetDebugId) == "function" then rawGetDebugId else nil

local SLICE_SECONDS = 0.004
local SEARCH_INDEX_WAIT_SECONDS = 0.25
local INDEX_CHECK_INTERVAL = 128
local SEARCH_CHECK_INTERVAL = 256

type RankedInstance = { score: number, inst: Instance }
type SearchCacheEntry = { version: number, items: { Instance }, cachedAt: number }

local instances: { Instance } = {}
local positions: { [Instance]: number } = {}
local byDebugId: { [string]: Instance } = {}
local debugIds: { [Instance]: string } = {}
local indexedNames: { [Instance]: string } = {}
local indexedParents: { [Instance]: Instance? } = {}
local searchNames: { [Instance]: string } = {}
local searchClasses: { [Instance]: string } = {}
local searchPaths: { [Instance]: string } = {}
local referencePaths: { [Instance]: string } = {}
local referenceParentPaths: { [Instance]: string } = {}
local searchCache: { [string]: SearchCacheEntry } = {}
local searchCacheCount = 0
local indexVersion = 0

local indexState: "idle" | "running" | "done" = "idle"
local indexStack: { Instance } = {}
local indexWalked: { [Instance]: boolean } = {}
local backgroundScheduled = false
local unloaded = false
local rootConnections: { RBXScriptConnection } = {}

local function ensureDebugId(inst: Instance): string?
	local existing = debugIds[inst]
	if existing then return existing end
	if not getDebugIdFn then return nil end
	local ok, value = pcall(getDebugIdFn, inst, 16)
	if ok and type(value) == "string" and value ~= "" then
		debugIds[inst] = value
		byDebugId[value] = inst
		return value
	end
	return nil
end

local function computeSearchPath(inst: Instance, lowerName: string): string
	local parent = inst.Parent
	if parent and parent ~= game then
		local parentPath = searchPaths[parent]
		if parentPath then
			return parentPath .. "." .. lowerName
		end
	elseif parent == game or referenceRootSet[inst] then
		return lowerName
	end
	return string.lower(inst:GetFullName())
end

local function updateMetadata(inst: Instance)
	local name = inst.Name
	local lowerName = string.lower(name)
	indexedNames[inst] = name
	indexedParents[inst] = inst.Parent
	searchNames[inst] = lowerName
	searchClasses[inst] = string.lower(inst.ClassName)
	searchPaths[inst] = computeSearchPath(inst, lowerName)
	referencePaths[inst] = nil
	referenceParentPaths[inst] = nil
end

local function markIndexChanged()
	indexVersion += 1
	if indexState == "done" then
		referencePaths = {}
		referenceParentPaths = {}
	end
end

local function isReferenceAccessible(inst: Instance): boolean
	local root: Instance? = inst
	while root and root.Parent and root.Parent ~= game do
		if referenceRootSet[root] then return true end
		root = root.Parent
	end
	return root ~= nil and referenceRootSet[root] == true
end

local function add(inst: Instance, trustedRoot: boolean?)
	if positions[inst] then return end
	if not trustedRoot and not isReferenceAccessible(inst) then return end
	table.insert(instances, inst)
	positions[inst] = #instances
	updateMetadata(inst)
	markIndexChanged()
end

local function remove(inst: Instance)
	local position = positions[inst]
	if not position then return end
	local id = debugIds[inst]
	if id and byDebugId[id] == inst then byDebugId[id] = nil end
	local last = instances[#instances]
	instances[position] = last
	instances[#instances] = nil
	positions[inst] = nil
	debugIds[inst] = nil
	indexedNames[inst] = nil
	indexedParents[inst] = nil
	searchNames[inst] = nil
	searchClasses[inst] = nil
	searchPaths[inst] = nil
	referencePaths[inst] = nil
	referenceParentPaths[inst] = nil
	if last and last ~= inst then positions[last] = position end
	markIndexChanged()
end

local function beginIndex()
	if indexState ~= "idle" then return end
	indexState = "running"
	for i = #referenceRoots, 1, -1 do
		local root = referenceRoots[i]
		local children = root:GetChildren()
		for j = #children, 1, -1 do
			table.insert(indexStack, children[j])
		end
	end
end

local function advanceIndex(maxSeconds: number?, context: any?)
	if indexState == "done" then return end
	if indexState == "idle" then beginIndex() end

	local overallStart = os.clock()
	local sliceStart = overallStart
	local processed = 0

	while #indexStack > 0 do
		if unloaded then return end
		local node = table.remove(indexStack)
		if node and not indexWalked[node] then
			local parent = node.Parent
			if parent and positions[parent] then
				indexWalked[node] = true
				if not positions[node] then
					add(node, true)
				end
				local children = node:GetChildren()
				for i = #children, 1, -1 do
					table.insert(indexStack, children[i])
				end
			end
		end

		processed += 1
		if processed % INDEX_CHECK_INTERVAL == 0 then
			local now = os.clock()
			if maxSeconds and (now - overallStart) >= maxSeconds then
				return
			end
			if (now - sliceStart) >= SLICE_SECONDS then
				if context and context.isCancelled() then return end
				task.wait()
				sliceStart = os.clock()
				if maxSeconds and (sliceStart - overallStart) >= maxSeconds then
					return
				end
			end
		end
	end

	if #indexStack == 0 then
		indexWalked = {}
		indexState = "done"
	end
end

local function scheduleBackgroundIndex()
	if backgroundScheduled or indexState == "done" then return end
	backgroundScheduled = true
	task.defer(function()
		advanceIndex(nil, nil)
	end)
end

-- Seed only the top-level service roots and hook root-scoped signals at require time.
-- Never scan game:GetDescendants() synchronously during module loading.
for _, root in referenceRoots do
	add(root, true)
	pcall(function()
		table.insert(rootConnections, root.DescendantAdded:Connect(function(inst: Instance)
			add(inst, true)
		end))
		table.insert(rootConnections, root.DescendantRemoving:Connect(remove))
	end)
end

function ReferenceTools.unload()
	unloaded = true
	for _, conn in rootConnections do
		pcall(function() conn:Disconnect() end)
	end
	table.clear(rootConnections)
	table.clear(indexStack)
	indexWalked = {}
end

local okRunning, isRunning = pcall(function()
	return RunService:IsRunning()
end)
if not (okRunning and isRunning) then
	scheduleBackgroundIndex()
end

local function refreshBranch(inst: Instance)
	if not positions[inst] then return end
	updateMetadata(inst)
	local stack = inst:GetChildren()
	local visited = 0
	local sliceStart = os.clock()
	while #stack > 0 do
		local node = table.remove(stack)
		if node and positions[node] then
			updateMetadata(node)
			local children = node:GetChildren()
			for i = #children, 1, -1 do
				table.insert(stack, children[i])
			end
		end
		visited += 1
		if visited % INDEX_CHECK_INTERVAL == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
			task.wait()
			sliceStart = os.clock()
		end
	end
	markIndexChanged()
end

local function ensureMetadata(inst: Instance)
	if indexedNames[inst] ~= inst.Name or indexedParents[inst] ~= inst.Parent then
		refreshBranch(inst)
		return
	end
	local fullName = string.lower(inst:GetFullName())
	if searchPaths[inst] ~= fullName then
		updateMetadata(inst)
		searchPaths[inst] = fullName
		markIndexChanged()
	end
end

local function cachedPath(inst: Instance): string
	local path = referencePaths[inst]
	if path then return path end
	path = PathResolver.toPath(inst)
	referencePaths[inst] = path
	return path
end

local function referenceFor(inst: Instance, selected: boolean?): any
	ensureMetadata(inst)
	local path = cachedPath(inst)
	local parentPath = referenceParentPaths[inst]
	if not parentPath then
		local parent = inst.Parent
		parentPath = if parent and parent ~= game then cachedPath(parent) else "game"
		referenceParentPaths[inst] = parentPath
	end
	return {
		name = inst.Name,
		className = inst.ClassName,
		path = path,
		parentPath = parentPath,
		debugId = ensureDebugId(inst),
		selected = selected == true,
	}
end

local function matchScore(inst: Instance, query: string): number?
	if query == "" then return nil end
	local name = searchNames[inst] or ""
	local className = searchClasses[inst] or ""
	if name == query then return 0 end
	if string.sub(name, 1, #query) == query then return 10 + math.min(#name - #query, 20) end
	local nameAt = string.find(name, query, 1, true)
	if nameAt then return 30 + nameAt end
	if className == query then return 45 end
	if string.sub(className, 1, #query) == query then return 50 end
	if string.find(className, query, 1, true) then return 60 end
	local pathAt = string.find(searchPaths[inst] or "", query, 1, true)
	if pathAt then return 80 + math.min(pathAt, 40) end
	return nil
end

local function comesBeforeValues(aScore: number, aInst: Instance, bScore: number, bInst: Instance): boolean
	if aScore ~= bScore then return aScore < bScore end
	local aName = searchNames[aInst] or ""
	local bName = searchNames[bInst] or ""
	if aName ~= bName then return aName < bName end
	return (searchPaths[aInst] or "") < (searchPaths[bInst] or "")
end

local function comesBefore(a: RankedInstance, b: RankedInstance): boolean
	return comesBeforeValues(a.score, a.inst, b.score, b.inst)
end

local function isWorse(a: RankedInstance, b: RankedInstance): boolean
	return comesBefore(b, a)
end

local function siftUpWorst(heap: { RankedInstance }, start: number)
	local index = start
	while index > 1 do
		local parent = math.floor(index / 2)
		if not isWorse(heap[index], heap[parent]) then break end
		heap[index], heap[parent] = heap[parent], heap[index]
		index = parent
	end
end

local function siftDownWorst(heap: { RankedInstance }, start: number)
	local index = start
	while true do
		local left = index * 2
		local right = left + 1
		local worst = index
		if left <= #heap and isWorse(heap[left], heap[worst]) then worst = left end
		if right <= #heap and isWorse(heap[right], heap[worst]) then worst = right end
		if worst == index then break end
		heap[index], heap[worst] = heap[worst], heap[index]
		index = worst
	end
end

local function consider(heap: { RankedInstance }, score: number, inst: Instance, limit: number)
	if #heap < limit then
		table.insert(heap, { score = score, inst = inst })
		siftUpWorst(heap, #heap)
		return
	end
	local worst = heap[1]
	if not comesBeforeValues(score, inst, worst.score, worst.inst) then return end
	heap[1] = { score = score, inst = inst }
	siftDownWorst(heap, 1)
end

local function matchingInstances(query: string, limit: number, context: any?): { Instance }
	local key = query .. ":" .. tostring(limit)
	local cached = searchCache[key]
	if cached and cached.version == indexVersion and os.clock() - cached.cachedAt < 2 then return cached.items end

	local heap: { RankedInstance } = {}
	local snapshot = table.clone(instances)
	local sliceStart = os.clock()
	local cancelled = false
	for i, inst in snapshot do
		if positions[inst] then
			if indexedNames[inst] ~= inst.Name or indexedParents[inst] ~= inst.Parent then refreshBranch(inst) end
			local score = matchScore(inst, query)
			if score then consider(heap, score, inst, limit) end
		end
		if i % SEARCH_CHECK_INTERVAL == 0 and (os.clock() - sliceStart) >= SLICE_SECONDS then
			if context and context.isCancelled() then
				cancelled = true
				break
			end
			task.wait()
			sliceStart = os.clock()
		end
	end
	if cancelled then return {} end
	table.sort(heap, comesBefore)
	local items: { Instance } = {}
	for _, result in heap do table.insert(items, result.inst) end

	if searchCacheCount >= 32 and not searchCache[key] then
		searchCache = {}
		searchCacheCount = 0
	end
	if not searchCache[key] then searchCacheCount += 1 end
	searchCache[key] = { version = indexVersion, items = items, cachedAt = os.clock() }
	return items
end

function ReferenceTools.search(queryValue: any, limitValue: any, context: any?): any
	local query = string.lower(string.gsub(tostring(queryValue or ""), "^%s*(.-)%s*$", "%1"))
	local limit = math.clamp(tonumber(limitValue) or 30, 1, 60)
	local selectedSet: { [Instance]: boolean } = {}
	local selected: { Instance } = {}

	for _, inst in Selection:Get() do
		if not positions[inst] and isReferenceAccessible(inst) then
			add(inst, true)
		end
		if positions[inst] and #selected < limit then
			selectedSet[inst] = true
			table.insert(selected, inst)
		end
	end
	table.sort(selected, function(a, b)
		return comesBeforeValues(-100, a, -100, b)
	end)

	local matches: { Instance }
	if query == "" then
		matches = referenceRoots
	else
		if indexState ~= "done" then
			scheduleBackgroundIndex()
			advanceIndex(SEARCH_INDEX_WAIT_SECONDS, context)
		end
		matches = matchingInstances(query, limit, context)
	end

	local items = {}
	local seen: { [Instance]: boolean } = {}
	for _, inst in selected do
		if #items >= limit then break end
		seen[inst] = true
		table.insert(items, referenceFor(inst, true))
	end
	for _, inst in matches do
		if #items >= limit then break end
		if not seen[inst] and positions[inst] then
			seen[inst] = true
			table.insert(items, referenceFor(inst, selectedSet[inst]))
		end
	end
	return { items = items, indexed = #instances, query = query }
end

function ReferenceTools.resolve(references: any, _context: any?): any
	local resolved = {}
	if type(references) ~= "table" then return { items = resolved } end
	for index, reference in references do
		if index > 20 then break end
		local inst = nil
		local wantedDebugId = if type(reference) == "table" and type(reference.debugId) == "string" then reference.debugId else nil
		if wantedDebugId then inst = byDebugId[wantedDebugId] end
		if not inst and type(reference) == "table" and type(reference.path) == "string" then
			local candidate = PathResolver.resolve(reference.path)
			if candidate then
				if not wantedDebugId or ensureDebugId(candidate) == wantedDebugId then
					inst = candidate
				end
			end
		end
		if inst and not positions[inst] and isReferenceAccessible(inst) then
			add(inst, true)
		end
		if inst and positions[inst] then
			local item = referenceFor(inst)
			item.index = index
			item.status = "resolved"
			table.insert(resolved, item)
		else
			table.insert(resolved, {
				index = index,
				status = "missing",
				path = if type(reference) == "table" then reference.path else nil,
				name = if type(reference) == "table" then reference.name else nil,
				className = if type(reference) == "table" then reference.className else nil,
			})
		end
	end
	return { items = resolved }
end

return ReferenceTools
