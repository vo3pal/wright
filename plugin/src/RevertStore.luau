--!strict
-- Instance identity and the strong references Rewind needs while something is
-- outside the place. Tokens are per plugin load, so an old chat can never
-- address an instance that happens to sit at the same path after Studio restarts.

local HttpService = game:GetService("HttpService")
local PathResolver = require(script.Parent.PathResolver)

local RevertStore = {}

local PREFIX = string.gsub(HttpService:GenerateGUID(false), "%-", "")
local nextToken = 0
local tokenToInstance = setmetatable({}, { __mode = "v" }) :: any
local instanceToToken = setmetatable({}, { __mode = "k" }) :: any
local heldOrder: { Instance } = {}
local held: { [Instance]: boolean } = {}
local MAX_HELD = 200

function RevertStore.tokenOf(inst: Instance): string
	local existing = instanceToToken[inst]
	if existing then return existing end
	nextToken += 1
	local token = PREFIX .. ":" .. tostring(nextToken)
	instanceToToken[inst] = token
	tokenToInstance[token] = inst
	return token
end

function RevertStore.find(token: any): Instance?
	if type(token) ~= "string" then return nil end
	local inst = tokenToInstance[token]
	return if typeof(inst) == "Instance" then inst else nil
end

function RevertStore.target(inst: Instance, path: string?): any
	return {
		token = RevertStore.tokenOf(inst),
		path = path or PathResolver.toPath(inst),
		className = inst.ClassName,
	}
end

function RevertStore.hold(inst: Instance)
	if held[inst] then return end
	held[inst] = true
	table.insert(heldOrder, inst)
	while #heldOrder > MAX_HELD do
		local oldest = table.remove(heldOrder, 1)
		held[oldest] = nil
		if oldest.Parent == nil then
			pcall(function()
				oldest:Destroy()
			end)
		end
	end
end

function RevertStore.isHeld(inst: Instance): boolean
	local current: Instance? = inst
	while current do
		if held[current] == true then return true end
		current = current.Parent
	end
	return false
end

function RevertStore.release(inst: Instance)
	if not held[inst] then return end
	held[inst] = nil
	for index, item in heldOrder do
		if item == inst then
			table.remove(heldOrder, index)
			break
		end
	end
end

return RevertStore
