--!strict
local Selection = game:GetService("Selection")

local PathResolver = require(script.Parent.PathResolver)

local ReferenceTools = {}

local referenceRoots: { Instance } = {
	workspace,
	game:GetService("Players"),
	game:GetService("Lighting"),
	game:GetService("MaterialService"),
	game:GetService("ReplicatedFirst"),
	game:GetService("ReplicatedStorage"),
	game:GetService("ServerScriptService"),
	game:GetService("ServerStorage"),
	game:GetService("StarterGui"),
	game:GetService("StarterPack"),
	game:GetService("StarterPlayer"),
	game:GetService("Teams"),
	game:GetService("SoundService"),
	game:GetService("TextChatService"),
}
local referenceRootSet: { [Instance]: boolean } = {}
for _, root in referenceRoots do referenceRootSet[root] = true end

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
local initializing = true

local function debugId(inst: Instance): string?
	local ok, value = pcall(function()
		return inst:GetDebugId(16)
	end)
	return if ok and type(value) == "string" and value ~= "" then value else nil
end

local function updateMetadata(inst: Instance)
	indexedNames[inst] = inst.Name
	indexedParents[inst] = inst.Parent
	searchNames[inst] = string.lower(inst.Name)
	searchClasses[inst] = string.lower(inst.ClassName)
	searchPaths[inst] = string.lower(inst:GetFullName())
	referencePaths[inst] = nil
	referenceParentPaths[inst] = nil
end

local function markIndexChanged()
	indexVersion += 1
	if not initializing then
		referencePaths = {}
		referenceParentPaths = {}
	end
end

local function isReferenceAccessible(inst: Instance): boolean
	local root = inst
	while root.Parent and root.Parent ~= game do root = root.Parent end
	return referenceRootSet[root] == true
end

local function add(inst: Instance)
	if positions[inst] or not isReferenceAccessible(inst) then return end
	table.insert(instances, inst)
	positions[inst] = #instances
	updateMetadata(inst)
	local id = debugId(inst)
	if id then
		debugIds[inst] = id
		byDebugId[id] = inst
	end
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

for _, inst in game:GetDescendants() do add(inst) end
initializing = false
game.DescendantAdded:Connect(add)
game.DescendantRemoving:Connect(remove)

local function refreshBranch(inst: Instance)
	if not positions[inst] then return end
	updateMetadata(inst)
	for _, descendant in inst:GetDescendants() do
		if positions[descendant] then updateMetadata(descendant) end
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
		debugId = debugIds[inst],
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

local function matchingInstances(query: string, limit: number): { Instance }
	local key = query .. ":" .. tostring(limit)
	local cached = searchCache[key]
	if cached and cached.version == indexVersion and os.clock() - cached.cachedAt < 2 then return cached.items end

	local heap: { RankedInstance } = {}
	for _, inst in instances do
		if indexedNames[inst] ~= inst.Name or indexedParents[inst] ~= inst.Parent then refreshBranch(inst) end
		local score = matchScore(inst, query)
		if score then consider(heap, score, inst, limit) end
	end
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

function ReferenceTools.search(queryValue: any, limitValue: any): any
	local query = string.lower(string.gsub(tostring(queryValue or ""), "^%s*(.-)%s*$", "%1"))
	local limit = math.clamp(tonumber(limitValue) or 30, 1, 60)
	local selectedSet: { [Instance]: boolean } = {}
	local selected: { Instance } = {}

	for _, inst in Selection:Get() do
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
		matches = matchingInstances(query, limit)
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

function ReferenceTools.resolve(references: any): any
	local resolved = {}
	if type(references) ~= "table" then return { items = resolved } end
	for index, reference in references do
		if index > 20 then break end
		local inst = nil
		local wantedDebugId = if type(reference) == "table" and type(reference.debugId) == "string" then reference.debugId else nil
		if wantedDebugId then inst = byDebugId[wantedDebugId] end
		if not inst and type(reference) == "table" and type(reference.path) == "string" then
			local candidate = PathResolver.resolve(reference.path)
			if candidate and (not wantedDebugId or debugIds[candidate] == wantedDebugId) then inst = candidate end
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
