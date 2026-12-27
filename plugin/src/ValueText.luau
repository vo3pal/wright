--!nonstrict
-- Readable text for a value a snippet prints or returns: tables show what they
-- hold ({ 1, 2, name = "x" }), Roblox values read like the code that makes
-- them, never "table: 0x...". Bounded by depth, items and length, and safe on
-- tables that contain themselves.
--
-- It requires nothing, so RuntimeBridge can copy it into a running playtest
-- beside the snippet runner.

local ValueText = {}

local MAX_DEPTH = 4
local MAX_ITEMS = 40
local MAX_CHARS = 4000

local function quote(text: string): string
	return '"' .. string.gsub(string.gsub(text, '[\\"]', "\\%0"), "[%c]", function(char)
		if char == "\n" then return "\\n" end
		if char == "\t" then return "\\t" end
		if char == "\r" then return "\\r" end
		return string.format("\\%d", string.byte(char))
	end) .. '"'
end

-- A datatype's component, short: 0.5, 100, 30.137.
local function short(n: number): string
	if n ~= n or n == math.huge or n == -math.huge then return tostring(n) end
	local text = string.format("%.3f", n)
	text = string.gsub(text, "%.?0+$", "")
	return if text == "-0" then "0" else text
end

local function list(...: number): string
	local parts = {}
	for index, n in { ... } do
		parts[index] = short(n)
	end
	return table.concat(parts, ", ")
end

local function datatype(value: any, kind: string): string?
	if kind == "Vector3" then return "Vector3.new(" .. list(value.X, value.Y, value.Z) .. ")" end
	if kind == "Vector2" then return "Vector2.new(" .. list(value.X, value.Y) .. ")" end
	if kind == "Color3" then
		return string.format("Color3.fromRGB(%d, %d, %d)", math.round(value.R * 255), math.round(value.G * 255), math.round(value.B * 255))
	end
	if kind == "CFrame" then
		local x, y, z, r00, r01, r02, r10, r11, r12, r20, r21, r22 = value:GetComponents()
		if r00 == 1 and r11 == 1 and r22 == 1 and r01 == 0 and r02 == 0 and r10 == 0 and r12 == 0 and r20 == 0 and r21 == 0 then
			return "CFrame.new(" .. list(x, y, z) .. ")"
		end
		return "CFrame.new(" .. list(x, y, z, r00, r01, r02, r10, r11, r12, r20, r21, r22) .. ")"
	end
	if kind == "UDim2" then return "UDim2.new(" .. list(value.X.Scale, value.X.Offset, value.Y.Scale, value.Y.Offset) .. ")" end
	if kind == "UDim" then return "UDim.new(" .. list(value.Scale, value.Offset) .. ")" end
	if kind == "NumberRange" then return "NumberRange.new(" .. list(value.Min, value.Max) .. ")" end
	if kind == "BrickColor" then return "BrickColor.new(" .. quote(value.Name) .. ")" end
	if kind == "EnumItem" or kind == "Enum" or kind == "Enums" then return tostring(value) end
	return nil
end

local function isIdentifier(key: any): boolean
	return type(key) == "string" and string.match(key, "^[%a_][%w_]*$") ~= nil
end

local function keyOrder(a: any, b: any): boolean
	local ta, tb = type(a), type(b)
	if ta ~= tb then return ta < tb end
	if ta == "number" or ta == "string" then return a < b end
	return tostring(a) < tostring(b)
end

-- `name` describes an Instance; the edit window passes its own path format.
function ValueText.format(value: any, name: ((Instance) -> string)?): string
	local seen = {}
	local budget = MAX_CHARS

	local function write(item: any, depth: number, nested: boolean): string
		local kind = typeof(item)
		if kind == "string" then return if nested then quote(item) else item end
		if kind == "nil" or kind == "boolean" or kind == "number" then return tostring(item) end
		if kind == "Instance" then
			local ok, path = pcall(name or function(instance) return instance:GetFullName() end, item)
			return (if ok then path else item.Name) .. " (" .. item.ClassName .. ")"
		end
		if kind ~= "table" then
			local ok, text = pcall(datatype, item, kind)
			if ok and text then return text end
			if kind == "function" or kind == "thread" then return kind end
			return kind .. "(" .. tostring(item) .. ")"
		end
		local meta = getmetatable(item)
		if type(meta) == "table" and rawget(meta, "__tostring") then
			local ok, text = pcall(tostring, item)
			if ok then return text end
		end
		if seen[item] then return "{ <cycle> }" end
		if next(item) == nil then return "{}" end
		if depth >= MAX_DEPTH then return "{...}" end
		seen[item] = true
		local parts = {}
		local count = #item
		local shown = 0
		local function add(text: string): boolean
			if shown >= MAX_ITEMS or budget <= 0 then return false end
			shown += 1
			budget -= #text + 2
			table.insert(parts, text)
			return true
		end
		local full = true
		for index = 1, count do
			if not add(write(item[index], depth + 1, true)) then full = false break end
		end
		local keys = {}
		for key in next, item do
			if not (type(key) == "number" and key >= 1 and key <= count and key % 1 == 0) then table.insert(keys, key) end
		end
		table.sort(keys, keyOrder)
		for _, key in keys do
			if not full then break end
			local label = if isIdentifier(key) then key else "[" .. write(key, depth + 1, true) .. "]"
			if not add(label .. " = " .. write(item[key], depth + 1, true)) then full = false end
		end
		seen[item] = nil
		local total = count + #keys
		if total > shown then table.insert(parts, string.format("... %d more", total - shown)) end
		return "{ " .. table.concat(parts, ", ") .. " }"
	end

	local ok, text = pcall(write, value, 0, false)
	if not ok then return tostring(value) end
	if #text > MAX_CHARS + 200 then text = string.sub(text, 1, MAX_CHARS) .. " ..." end
	return text
end

return ValueText
