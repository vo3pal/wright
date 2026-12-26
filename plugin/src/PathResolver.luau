--!strict
-- Resolves legacy dot paths and canonical slash paths with duplicate ordinals.

local HttpService = game:GetService("HttpService")
local PathResolver = {}
-- Same-name ordinals are cached for the length of one command. The cache
-- belongs to the coroutine running that command: commands from several chats
-- interleave whenever one yields, and a shared cache would be reset by one
-- command while another was still resolving a path with it.
local ordinalCaches: {[thread]: {[Instance]: any}} = setmetatable({}, {__mode = "k"}) :: any
function PathResolver.beginSnapshot() ordinalCaches[coroutine.running()] = {} end

local SERVICE_ROOTS: { [string]: Instance } = {
	game = game,
	Workspace = workspace,
	workspace = workspace,
	Players = game:GetService("Players"),
	Lighting = game:GetService("Lighting"),
	ReplicatedFirst = game:GetService("ReplicatedFirst"),
	ReplicatedStorage = game:GetService("ReplicatedStorage"),
	ServerScriptService = game:GetService("ServerScriptService"),
	ServerStorage = game:GetService("ServerStorage"),
	StarterGui = game:GetService("StarterGui"),
	StarterPack = game:GetService("StarterPack"),
	StarterPlayer = game:GetService("StarterPlayer"),
	SoundService = game:GetService("SoundService"),
	Teams = game:GetService("Teams"),
}

local function resolveRoot(name: string): Instance?
	local root = SERVICE_ROOTS[name]
	if root then return root end
	local ok, service = pcall(function() return game:GetService(name :: any) end)
	return if ok then service else nil
end

local function sameNameOrdinal(inst: Instance): (number, number)
	local parent = inst.Parent
	if not parent then return 1, 1 end
	-- Outside a command (or in a coroutine a command spawned) nothing is cached.
	local ordinalCache = ordinalCaches[coroutine.running()] or {}
	local cached = ordinalCache[parent]
	if not cached then
		cached = {ordinals = {}, counts = {}}
		for _, child in parent:GetChildren() do
			cached.counts[child.Name] = (cached.counts[child.Name] or 0) + 1
			cached.ordinals[child] = cached.counts[child.Name]
		end
		ordinalCache[parent] = cached
	end
	return cached.ordinals[inst] or 1, cached.counts[inst.Name] or 1
end

local function canonicalSegment(inst: Instance): string
	local ordinal = sameNameOrdinal(inst)
	return tostring(ordinal) .. ":" .. HttpService:UrlEncode(inst.Name)
end

-- HttpService has UrlEncode but no UrlDecode. Decode path segments locally,
-- preserving UTF-8 bytes and literal '+' and rejecting malformed escapes.
local function decodeSegment(encoded: string): string?
	local pieces: {string} = {}
	local offset = 1
	while true do
		local escape = string.find(encoded, "%", offset, true)
		if not escape then
			table.insert(pieces, string.sub(encoded, offset))
			return table.concat(pieces)
		end
		table.insert(pieces, string.sub(encoded, offset, escape - 1))
		local hex = string.sub(encoded, escape + 1, escape + 2)
		if #hex ~= 2 or not string.match(hex, "^%x%x$") then return nil end
		table.insert(pieces, string.char(tonumber(hex, 16) :: number))
		offset = escape + 3
	end
end

local function findCanonicalChild(parent: Instance, segment: string): Instance?
	local ordinalText, encoded = string.match(segment, "^(%d+):(.*)$")
	if not ordinalText then return nil end
	local name = decodeSegment(encoded)
	if not name then return nil end
	local wanted = tonumber(ordinalText)
	if not wanted or wanted < 1 or wanted % 1 ~= 0 then return nil end
	local found = 0
	for _, child in parent:GetChildren() do
		if child.Name == name then
			found += 1
			if found == wanted then return child end
		end
	end
	return nil
end

local function legacyParts(path: string): { string }
	local parts: { string } = {}
	local current = ""
	local escaped = false
	for index = 1, #path do
		local char = string.sub(path, index, index)
		if escaped then
			current ..= char
			escaped = false
		elseif char == "\\" then
			escaped = true
		elseif char == "." then
			table.insert(parts, current)
			current = ""
		else
			current ..= char
		end
	end
	if escaped then current ..= "\\" end
	table.insert(parts, current)
	return parts
end

function PathResolver.resolve(path: string?): Instance?
	if not path or path == "" then return nil end
	if string.sub(path, 1, 1) == "/" then
		local raw = string.split(string.sub(path, 2), "/")
		if #raw == 0 then return nil end
		local rootName = decodeSegment(raw[1])
		if not rootName then return nil end
		local current = resolveRoot(rootName)
		if not current then return nil end
		for index = 2, #raw do
			current = findCanonicalChild(current, raw[index])
			if not current then return nil end
		end
		return current
	end

	local parts = legacyParts(path)
	local current = resolveRoot(parts[1])
	if not current then return nil end
	for index = 2, #parts do
		current = current:FindFirstChild(parts[index])
		if not current then return nil end
	end
	return current
end

function PathResolver.resolveRelative(root: Instance, suffix: string?): Instance?
	if not suffix or suffix == "" then return root end
	local clean = if string.sub(suffix, 1, 1) == "." then string.sub(suffix, 2) else suffix
	local current: Instance? = root
	for _, part in legacyParts(clean) do
		if not current then return nil end
		current = current:FindFirstChild(part)
	end
	return current
end

function PathResolver.toPath(inst: Instance): string
	local chain: { Instance } = {}
	local current: Instance? = inst
	while current and current ~= game and current.ClassName ~= "DataModel" do
		table.insert(chain, 1, current)
		current = current.Parent
	end
	if #chain == 0 then return "game" end

	local needsCanonical = false
	for index, item in chain do
		local _, duplicateCount = sameNameOrdinal(item)
		if duplicateCount > 1 or string.find(item.Name, "[./%%\\]", 1) then
			needsCanonical = true
			break
		end
		if index == 1 and not resolveRoot(item.Name) then needsCanonical = true end
	end
	if not needsCanonical then
		local legacySegments: { string } = {}
		for _, item in chain do table.insert(legacySegments, item.Name) end
		return table.concat(legacySegments, ".")
	end

	local root = chain[1]
	if not root then return "game" end
	local segments = { HttpService:UrlEncode(root.Name) }
	for index = 2, #chain do
		table.insert(segments, canonicalSegment(chain[index]))
	end
	return "/" .. table.concat(segments, "/")
end

return PathResolver
