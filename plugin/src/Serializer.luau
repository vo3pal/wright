--!strict
-- Bidirectional conversion between Roblox datatypes and JSON-safe tables.
-- The tagged shapes here MUST match the agent guidance and the Node mock
-- (src/tools/roblox/guidance.ts, src/bridge/mockStudio.ts).

local PathResolver = require(script.Parent.PathResolver)

local Serializer = {}

local function finite(n: number): number
	if n ~= n or n == math.huge or n == -math.huge then
		return 0
	end
	return n
end

-- Roblox value -> JSON-safe value (tagged table for complex datatypes).
function Serializer.serialize(val: any): any
	local t = typeof(val)

	if t == "Vector3" then
		return { __type = "Vector3", x = finite(val.X), y = finite(val.Y), z = finite(val.Z) }
	elseif t == "Vector2" then
		return { __type = "Vector2", x = finite(val.X), y = finite(val.Y) }
	elseif t == "CFrame" then
		local components = { val:GetComponents() }
		for i, c in components do
			components[i] = finite(c)
		end
		return { __type = "CFrame", components = components }
	elseif t == "Color3" then
		return { __type = "Color3", r = finite(val.R), g = finite(val.G), b = finite(val.B) }
	elseif t == "BrickColor" then
		return { __type = "BrickColor", name = val.Name }
	elseif t == "UDim2" then
		return {
			__type = "UDim2",
			xs = finite(val.X.Scale), xo = finite(val.X.Offset),
			ys = finite(val.Y.Scale), yo = finite(val.Y.Offset),
		}
	elseif t == "UDim" then
		return { __type = "UDim", scale = finite(val.Scale), offset = finite(val.Offset) }
	elseif t == "NumberRange" then
		return { __type = "NumberRange", min = finite(val.Min), max = finite(val.Max) }
	elseif t == "EnumItem" then
		return { __type = "Enum", enum = tostring(val.EnumType), value = val.Name }
	elseif t == "ColorSequence" then
		local keypoints = {}
		for _, kp in ipairs(val.Keypoints) do
			table.insert(keypoints, { time = finite(kp.Time), r = finite(kp.Value.R), g = finite(kp.Value.G), b = finite(kp.Value.B) })
		end
		return { __type = "ColorSequence", keypoints = keypoints }
	elseif t == "NumberSequence" then
		local keypoints = {}
		for _, kp in ipairs(val.Keypoints) do
			table.insert(keypoints, { time = finite(kp.Time), value = finite(kp.Value), envelope = finite(kp.Envelope) })
		end
		return { __type = "NumberSequence", keypoints = keypoints }
	elseif t == "Instance" then
		return { __type = "InstanceRef", path = PathResolver.toPath(val) }
	elseif t == "number" then
		if val ~= val or val == math.huge or val == -math.huge then
			return tostring(val)
		end
		return val
	elseif t == "boolean" or t == "string" or val == nil then
		return val
	else
		return tostring(val)
	end
end

-- ── Property-name → context type fallback table ────────────────────────────
-- Used when typeof(inst[prop]) fails or cannot be read (e.g. unparented
-- instances in some edge cases). Mirrors getPropertyContextType in mockStudio.
local PROP_CONTEXT_TYPES: { [string]: string } = {
	AnchorPoint = "Vector2",
	ScrollingDirection = "Vector2",
	Size = "UDim2",
	Position = "UDim2",
	CanvasSize = "UDim2",
	CornerRadius = "UDim",
	-- ParticleEmitter / Beam ranges
	Lifetime = "NumberRange",
	Speed = "NumberRange",
	RotSpeed = "NumberRange",
	-- Instance references (typeof reads "nil" while unset)
	PrimaryPart = "Instance",
	Adornee = "Instance",
	Attachment0 = "Instance",
	Attachment1 = "Instance",
	SoundGroup = "Instance",
	Part0 = "Instance",
	Part1 = "Instance",
	Weld = "Instance",
	Target = "Instance",
}

-- Undo the wrappers and stringification models add: nested {item = ...},
-- numeric strings, "true"/"false", {x,y,z} and {r,g,b} without a __type tag.
-- The live property type decides, so only one reading is ever possible.
local function loosen(val: any, contextType: string?): any
	for _ = 1, 8 do
		if type(val) == "table" and val.item ~= nil and next(val, next(val)) == nil and next(val) == "item" then
			val = val.item
		else
			break
		end
	end
	if type(val) == "string" then
		if contextType == "number" and tonumber(val) then return tonumber(val) end
		if contextType == "boolean" then
			local lower = string.lower(val)
			if lower == "true" then return true end
			if lower == "false" then return false end
		end
		return val
	end
	if type(val) ~= "table" then
		if contextType == "string" and type(val) == "number" then return tostring(val) end
		return val
	end
	-- Arrays of numeric strings become numbers.
	if #val >= 2 and #val <= 4 then
		local numbers = table.create(#val)
		local allNumeric = true
		for index = 1, #val do
			local n = tonumber(val[index])
			if n == nil then allNumeric = false break end
			numbers[index] = n
		end
		if allNumeric then return numbers end
	end
	local function num(...: string): number?
		for _, key in { ... } do
			local value = val[key]
			if value ~= nil then return tonumber(value) end
		end
		return nil
	end
	if val.__type == nil or val.__type == "Vector3" then
		local x, y, z = num("x", "X"), num("y", "Y"), num("z", "Z")
		if x and y and z and (contextType == "Vector3" or val.__type == "Vector3") then return Vector3.new(x, y, z) end
		if x and y and z and contextType == "CFrame" then return CFrame.new(x, y, z) end
	end
	if val.__type == nil or val.__type == "Vector2" then
		local x, y = num("x", "X"), num("y", "Y")
		if x and y and (contextType == "Vector2" or val.__type == "Vector2") then return Vector2.new(x, y) end
	end
	if contextType == "Color3" and (val.__type == nil or val.__type == "Color3") then
		local r, g, b = num("r", "R"), num("g", "G"), num("b", "B")
		if r and g and b then
			if r > 1 or g > 1 or b > 1 then return Color3.fromRGB(r, g, b) end
			return Color3.new(r, g, b)
		end
	end
	return val
end

local function looksLikeColor(val: any): boolean
	if type(val) == "string" then return string.match(val, "^#%x%x%x%x%x%x$") ~= nil end
	if typeof(val) == "Color3" then return true end
	if type(val) ~= "table" then return false end
	return val.__type == "Color3" or val.rgb ~= nil or val.r ~= nil or (#val == 3 and tonumber(val[1]) ~= nil)
end

-- ── Enum resolution helpers ──────────────────────────────────────────────────

-- Map of property names to their Enum type for string → EnumItem resolution.
local ENUM_PROPS: { [string]: any } = {
	Font = Enum.Font,
	TextXAlignment = Enum.TextXAlignment,
	TextYAlignment = Enum.TextYAlignment,
	HorizontalAlignment = Enum.HorizontalAlignment,
	VerticalAlignment = Enum.VerticalAlignment,
	FillDirection = Enum.FillDirection,
	ScaleType = Enum.ScaleType,
	SortOrder = Enum.SortOrder,
	AutomaticSize = Enum.AutomaticSize,
	BorderMode = Enum.BorderMode,
	SizeConstraint = Enum.SizeConstraint,
	TextTruncate = Enum.TextTruncate,
	ZIndexBehavior = Enum.ZIndexBehavior,
	ScrollingDirection = Enum.ScrollingDirection,
	Material = Enum.Material,
	Shape = Enum.PartType,
	RunContext = Enum.RunContext,
}

-- Resolve a string enum value for a known property name.
-- Returns the EnumItem on success, nil on failure/unknown.
function Serializer.resolveEnum(propName: string, val: any): any?
	if type(val) ~= "string" then
		return nil
	end
	local enumType = ENUM_PROPS[propName]
	if not enumType then
		return nil
	end
	local ok, result = pcall(function()
		return enumType[val]
	end)
	if ok and result then
		return result
	end
	return nil
end

-- ── Shorthand array deserialization ──────────────────────────────────────────

-- Detect and convert shorthand arrays into Roblox types:
--   [xs, xo, ys, yo]  (4 numbers) → UDim2.new(...)
--   [r, g, b]         (3 numbers, any > 1) → Color3.fromRGB(...)
--   [r, g, b]         (3 numbers, all ≤ 1) → Color3.new(...)
--   [scale, offset]   (2 numbers) → UDim.new(...)
--   [min, max]        (2 numbers, contextType NumberRange) → NumberRange.new(...)
-- Returns nil if val is not a shorthand array.
local function tryArrayShorthand(val: any, contextType: string?): any?
	if typeof(val) ~= "table" then
		return nil
	end
	-- Must be a plain array (no __type key)
	if val.__type ~= nil then
		return nil
	end
	-- Check that all elements are numbers
	local len = #val
	if len < 2 or len > 4 then
		return nil
	end
	for i = 1, len do
		if type(val[i]) ~= "number" then
			return nil
		end
	end

	-- Contextual resolutions
	if contextType == "UDim2" then
		if len == 4 then
			return UDim2.new(val[1], val[2], val[3], val[4])
		elseif len == 2 then
			-- [xOffset, yOffset] -> UDim2.new(0, xOffset, 0, yOffset)
			return UDim2.new(0, val[1], 0, val[2])
		end
	elseif contextType == "Vector2" then
		if len == 2 then
			return Vector2.new(val[1], val[2])
		end
	elseif contextType == "Vector3" then
		if len == 3 then
			return Vector3.new(val[1], val[2], val[3])
		end
	elseif contextType == "Color3" then
		if len == 3 then
			if val[1] > 1 or val[2] > 1 or val[3] > 1 then
				return Color3.fromRGB(val[1], val[2], val[3])
			else
				return Color3.new(val[1], val[2], val[3])
			end
		end
	elseif contextType == "UDim" then
		if len == 2 then
			return UDim.new(val[1], val[2])
		end
	elseif contextType == "NumberRange" then
		if len == 2 then
			return NumberRange.new(val[1], val[2])
		end
		return NumberRange.new(val[1])
	end

	-- A known property must never fall through into another datatype. In
	-- particular NumberSequence arrays must reach their sequence handler.
	if contextType ~= nil then return nil end
	-- Legacy fallback applies only when the caller has no property context.
	if len == 4 then
		-- UDim2: [xScale, xOffset, yScale, yOffset]
		return UDim2.new(val[1], val[2], val[3], val[4])
	elseif len == 3 then
		-- Color3: detect 0-255 vs 0-1 range
		if val[1] > 1 or val[2] > 1 or val[3] > 1 then
			return Color3.fromRGB(val[1], val[2], val[3])
		else
			return Color3.new(val[1], val[2], val[3])
		end
	elseif len == 2 then
		-- UDim: [scale, offset]
		return UDim.new(val[1], val[2])
	end

	return nil
end

-- JSON value -> Roblox value. Primitives pass through; tagged tables become
-- the corresponding datatype. Shorthand arrays are auto-detected.
function Serializer.deserialize(val: any, contextType: string?): any
	if contextType == "Color3" and type(val) == "string" and string.match(val, "^#%x%x%x%x%x%x$") then
		return Color3.fromHex(string.sub(val, 2))
	end
	if typeof(val) ~= "table" then
		return val
	end
	if contextType == "CFrame" and val.__type == nil and (val.position or val.rotation) then
		local tagged = table.clone(val)
		tagged.__type = "CFrame"
		return Serializer.deserialize(tagged, contextType)
	end
	if contextType == "Color3" and val.rgb ~= nil then
		local rgb = val.rgb
		assert(type(rgb) == "table" and #rgb == 3, "Color3 expects {rgb:[r,g,b]} with three channels")
		for _, channel in rgb do
			assert(type(channel) == "number" and channel == channel and channel >= 0 and channel <= 255, "RGB channels must be finite numbers from 0 to 255")
		end
		return Color3.fromRGB(rgb[1], rgb[2], rgb[3])
	end

	-- Tagged table (explicit __type)
	if val.__type ~= nil then
		local t = val.__type
		if t == "Vector3" then
			return Vector3.new(val.x, val.y, val.z)
		elseif t == "Vector2" then
			return Vector2.new(val.x, val.y)
		elseif t == "CFrame" then
			-- The friendly form avoids requiring a model to construct CFrame's
			-- twelve matrix components. Rotation is Euler degrees in X/Y/Z order.
			if typeof(val.position) == "table" and typeof(val.rotation) == "table" then
				local p, r = val.position, val.rotation
				local x, y, z = p.x or p[1] or 0, p.y or p[2] or 0, p.z or p[3] or 0
				local rx, ry, rz = r.x or r[1] or 0, r.y or r[2] or 0, r.z or r[3] or 0
				return CFrame.new(x, y, z) * CFrame.fromOrientation(math.rad(rx), math.rad(ry), math.rad(rz))
			end
			if typeof(val.position) == "table" then
				local p = val.position
				return CFrame.new(p.x or p[1] or 0, p.y or p[2] or 0, p.z or p[3] or 0)
			end
			if typeof(val.components) == "table" then
				return CFrame.new(table.unpack(val.components))
			end
			error("CFrame requires components or position (and optional rotation)")
		elseif t == "Color3" then
			local r, g, b = tonumber(val.r), tonumber(val.g), tonumber(val.b)
			assert(r and g and b and r == r and g == g and b == b and r >= 0 and g >= 0 and b >= 0, "Tagged Color3 needs numeric r, g, b; prefer #RRGGBB or {rgb:[0..255]}")
			-- Channels above 1 can only mean the 0..255 scale.
			if r > 1 or g > 1 or b > 1 then return Color3.fromRGB(r, g, b) end
			return Color3.new(r, g, b)
		elseif t == "BrickColor" then
			return BrickColor.new(val.name)
		elseif t == "UDim2" then
			return UDim2.new(val.xs, val.xo, val.ys, val.yo)
		elseif t == "UDim" then
			return UDim.new(val.scale, val.offset)
		elseif t == "NumberRange" then
			return NumberRange.new(val.min, val.max or val.min)
		elseif t == "Enum" then
			return (Enum :: any)[val.enum][val.value]
		elseif t == "ColorSequence" then
			local keypoints = {}
			for _, kp in ipairs(val.keypoints) do
				local c = Color3.new(kp.r, kp.g, kp.b)
				table.insert(keypoints, ColorSequenceKeypoint.new(kp.time, c))
			end
			return ColorSequence.new(keypoints)
		elseif t == "NumberSequence" then
			local keypoints = {}
			for _, kp in ipairs(val.keypoints) do
				table.insert(keypoints, NumberSequenceKeypoint.new(kp.time, kp.value, kp.envelope or 0))
			end
			return NumberSequence.new(keypoints)
		elseif t == "InstanceRef" then
			return PathResolver.resolve(val.path)
		end

		-- Unknown __type: return the raw value so applyProperty fails with a
		-- descriptive type error rather than silently assigning nil.
		return val
	end

	-- Try shorthand array (no __type, pure numeric array)
	local shorthand = tryArrayShorthand(val, contextType)
	if shorthand then
		return shorthand
	end

	-- ColorSequence shorthand: array of {r,g,b} or {r,g,b,t} tables
	-- e.g. [{r=1,g=0,b=0},{r=0,g=0,b=1}] or [{r=255,g=0,b=0,t=0},{r=0,g=0,b=255,t=1}]
	if contextType == "ColorSequence" and #val >= 2 then
		local keypoints = {}
		local valid = true
		local n = #val
		for i, kp in ipairs(val) do
			if type(kp) ~= "table" then valid = false break end
			if kp.color ~= nil then
				local color = Serializer.deserialize(kp.color, "Color3")
				if typeof(color) ~= "Color3" then valid = false break end
				table.insert(keypoints, ColorSequenceKeypoint.new(kp.time or kp.t or ((i - 1) / (n - 1)), color))
				continue
			end
			local r = kp.r or kp[1]
			local g = kp.g or kp[2]
			local b = kp.b or kp[3]
			local t = kp.t or kp.time or ((i - 1) / (n - 1))
			if type(r) ~= "number" or type(g) ~= "number" or type(b) ~= "number" then valid = false break end
			local c = (r > 1 or g > 1 or b > 1) and Color3.fromRGB(r, g, b) or Color3.new(r, g, b)
			table.insert(keypoints, ColorSequenceKeypoint.new(t, c))
		end
		if valid then
			return ColorSequence.new(keypoints)
		end
	end

	-- NumberSequence shorthand: array of numbers (evenly spaced) or {value,time} pairs
	if contextType == "NumberSequence" and #val >= 2 then
		local keypoints = {}
		local valid = true
		for i, kp in ipairs(val) do
			local v, t
			if type(kp) == "number" then
				v = kp
				t = (i - 1) / (#val - 1)
			elseif type(kp) == "table" then
				v = kp.value or kp.v or kp[1]
				t = kp.time or kp.t or kp[2] or (i == 1 and 0 or 1)
			else
				valid = false break
			end
			if type(v) ~= "number" or type(t) ~= "number" then valid = false break end
			table.insert(keypoints, NumberSequenceKeypoint.new(t, v, 0))
		end
		if valid then
			return NumberSequence.new(keypoints)
		end
	end

	-- Unknown table structure: return as-is
	return val
end

-- Color3 is usually a datatype, but is also a real property on Decal/Texture.
-- Resolve against the live class rather than assuming one name fits all colors.
function Serializer.resolvePropertyName(inst: Instance, property: string): (string?, string?)
	if property ~= "Color3" then return property, nil end
	local realProperty, current = pcall(function() return (inst :: any).Color3 end)
	if realProperty and typeof(current) == "Color3" then return property, nil end
	local hasColor, color = pcall(function() return (inst :: any).Color end)
	if hasColor and typeof(color) == "Color3" then return "Color", nil end
	if hasColor and typeof(color) == "ColorSequence" then
		return nil, inst.ClassName .. ".Color requires a ColorSequence, not a Color3 property. Use Color:[{color=\"#FF0000\",time=0},{color=\"#0000FF\",time=1}]."
	end
	local candidates = {}
	for _, name in {"TextColor3", "ImageColor3", "BackgroundColor3", "BorderColor3", "TextStrokeColor3", "PlaceholderColor3", "ScrollBarImageColor3", "GroupColor3", "FillColor", "OutlineColor", "Ambient", "LightColor"} do
		local readable, value = pcall(function() return (inst :: any)[name] end)
		if readable and typeof(value) == "Color3" then table.insert(candidates, name) end
	end
	local hint = if #candidates > 0 then " Choose " .. table.concat(candidates, ", ") .. " explicitly; use #RRGGBB or {rgb:[r,g,b]}." else " Inspect its writable properties with get_properties."
	return nil, inst.ClassName .. " has no Color3 property. Color3 is the value type." .. hint
end

-- Reject conflicting aliases before assigning any values, regardless of map order.
function Serializer.normalizeProperties(inst: Instance, properties: { [string]: any }): ({ [string]: any }?, string?)
	local normalized: { [string]: any } = {}
	for property, value in properties do
		if type(property) ~= "string" then return nil, "Property names must be strings." end
		local name, err = Serializer.resolvePropertyName(inst, property)
		if not name then return nil, err end
		if normalized[name] ~= nil or (name ~= property and properties[name] ~= nil) then
			return nil, inst.ClassName .. ": " .. property .. " and " .. name .. " target the same property. Specify only " .. name .. "."
		end
		normalized[name] = value
	end
	return normalized, nil
end

-- Compare native datatypes structurally, allowing only floating-point noise.
-- Instance references use identity, never their potentially ambiguous names.
function Serializer.valuesEqual(actual: any, expected: any): boolean
	if actual == expected then return true end
	if typeof(actual) == "Instance" or typeof(expected) == "Instance" then return false end
	if type(actual) == "number" and type(expected) == "number" then
		return math.abs(actual - expected) <= 0.00001
	end
	if typeof(actual) ~= typeof(expected) then return false end
	if type(actual) ~= "table" then
		if type(actual) ~= "userdata" then return false end
		return Serializer.valuesEqual(Serializer.serialize(actual), Serializer.serialize(expected))
	end
	for key, value in actual do
		if not Serializer.valuesEqual(value, expected[key]) then return false end
	end
	for key in expected do
		if actual[key] == nil then return false end
	end
	return true
end

-- Use the same name, enum and datatype conversions as a write, without
-- assigning anything or opening an undo recording.
function Serializer.propertyMatches(inst: Instance, property: string, rawValue: any): boolean
	local name = Serializer.resolvePropertyName(inst, property)
	if not name then return false end
	local readOk, actual = pcall(function() return (inst :: any)[name] end)
	if not readOk then return false end
	local contextType: string? = typeof(actual)
	if contextType == "nil" then contextType = PROP_CONTEXT_TYPES[name] end
	local expected = Serializer.resolveEnum(name, rawValue)
	if not expected then
		if contextType == "Instance" and type(rawValue) == "string" then
			expected = PathResolver.resolve(rawValue)
			if not expected then return false end
		else
			local converted, value = pcall(Serializer.deserialize, rawValue, contextType)
			if not converted then return false end
			expected = value
		end
	end
	return Serializer.valuesEqual(actual, expected)
end

-- The live value type a write deserializes for, including the fallbacks for
-- values presently nil.
function Serializer.propertyContextType(inst: Instance, propName: string): string?
	local contextType: string? = nil
	pcall(function()
		contextType = typeof((inst :: any)[propName])
	end)
	if contextType == nil or contextType == "nil" then
		contextType = PROP_CONTEXT_TYPES[propName]
		if propName == "Value" and inst:IsA("ObjectValue") then contextType = "Instance" end
	end
	return contextType
end

-- Apply a (possibly tagged) value to a property. Returns ok, err.
-- Also resolves string enum values (e.g. "GothamBold" → Enum.Font.GothamBold).
function Serializer.applyProperty(
	inst: Instance,
	propName: string,
	rawValue: any
): (boolean, string?)
	local resolvedName, nameError = Serializer.resolvePropertyName(inst, propName)
	if not resolvedName then return false, nameError end
	propName = resolvedName
	if propName == "Source" and inst:IsA("LuaSourceContainer") then
		return false, "Script Source must be changed through a script tool."
	end
	-- Try string enum resolution first
	local enumResolved = Serializer.resolveEnum(propName, rawValue)
	if enumResolved then
		local ok, err = pcall(function()
			(inst :: any)[propName] = enumResolved
		end)
		if not ok then
			return false, tostring(err)
		end
		return true, nil
	end

	local contextType = Serializer.propertyContextType(inst, propName)
	-- A Color3 value aimed at a BrickColor property that has a Color3 twin
	-- (BackgroundColor -> BackgroundColor3) means the twin.
	if contextType == "BrickColor" and looksLikeColor(rawValue) then
		local twin = propName .. "3"
		local hasTwin, twinValue = pcall(function() return (inst :: any)[twin] end)
		if hasTwin and typeof(twinValue) == "Color3" then
			propName = twin
			contextType = "Color3"
		end
	end
	rawValue = loosen(rawValue, contextType)
	if typeof(rawValue) ~= "table" and typeof(rawValue) ~= "string" and typeof(rawValue) ~= "number" and typeof(rawValue) ~= "boolean" and rawValue ~= nil then
		-- loosen already produced a native Roblox value.
		local okNative, errNative = pcall(function()
			(inst :: any)[propName] = rawValue
		end)
		if not okNative then return false, tostring(errNative) end
		return true, nil
	end

	-- Instance-typed property + string value → resolve the dot-path to an
	-- Instance. This makes $id refs (resolved to paths by BatchTools) and
	-- plain path strings work for ObjectValue.Value, PrimaryPart, Adornee, etc.
	if contextType == "Instance" and type(rawValue) == "string" then
		local target = PathResolver.resolve(rawValue)
		if not target then
			return false, "Property '" .. propName .. "' expects an Instance but path '"
				.. rawValue .. "' was not found."
		end
		local okInst, errInst = pcall(function()
			(inst :: any)[propName] = target
		end)
		if not okInst then
			return false, tostring(errInst)
		end
		return true, nil
	end

	local converted, coerced = pcall(Serializer.deserialize, rawValue, contextType)
	if not converted then
		return false, "Property '" .. propName .. "' expects " .. tostring(contextType) .. ": " .. tostring(coerced)
	end
	-- Check the decoded type: Size and Position also name non-UI properties.
	if typeof(coerced) == "UDim2" and (coerced.X.Offset ~= 0 or coerced.Y.Offset ~= 0) then
		return false, propName .. " must use Scale only. Use [xScale,0,yScale,0] relative to the parent, not pixel offsets."
	elseif typeof(coerced) == "UDim" and coerced.Offset ~= 0 then
		return false, propName .. " must use Scale only. Use [scale,0], not a pixel offset."
	end
	local ok, err = pcall(function()
		(inst :: any)[propName] = coerced
	end)
	if not ok then
		return false, tostring(err)
	end
	return true, nil
end

return Serializer
