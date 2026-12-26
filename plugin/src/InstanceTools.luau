--!strict
-- Create / mutate / delete instances, each inside an undo recording.

local Recording = require(script.Parent.Recording)

local Serializer = require(script.Parent.Serializer)
local BatchContext = require(script.Parent.BatchContext)

local InstanceTools = {}

local function withRecording(name: string, fn: () -> ()): (boolean, string?, string?)
	if BatchContext.isSuppressed() then
		local ok, err = (pcall :: any)(fn)
		if not ok then
			return false, tostring(err), nil
		end
		return true, nil, nil
	end

	local recording = Recording.begin(name)
	if not recording then
		return false, "Could not begin an undo recording (another may be active).", nil
	end
	local ok, err = (pcall :: any)(fn)
	Recording.finish(recording, ok)
	if not ok then
		return false, tostring(err), tostring(recording)
	end
	return true, nil, tostring(recording)
end

-- Create an instance of className under parent, applying properties.
-- Properties are applied before parenting so partial state isn't observed.
function InstanceTools.create(
	className: string,
	parent: Instance,
	properties: { [string]: any },
	attributes: { [string]: any }?
): (Instance?, string?, string?)
	local created: Instance? = nil
	local ok, err, recordingId = withRecording("AI: Create " .. className, function()
		local inst = Instance.new(className :: any)
		local normalized, nameError = Serializer.normalizeProperties(inst, properties)
		if not normalized then inst:Destroy(); error(nameError) end

		for prop, val in normalized do
			if prop ~= "Parent" and prop ~= "Name" then
				local applied, e = Serializer.applyProperty(inst, prop, val)
				if not applied then
					error("Property '" .. tostring(prop) .. "': " .. (e or "failed"))
				end
			end
		end
		if attributes then
			for attribute, value in attributes do
				inst:SetAttribute(tostring(attribute), Serializer.deserialize(value))
			end
		end

		inst.Name = (properties.Name :: string?) or className
		inst.Parent = parent
		created = inst
	end)

	if not ok then
		return nil, err, recordingId
	end
	return created, nil, recordingId
end

function InstanceTools.setProperty(
	inst: Instance,
	property: string,
	value: any
): (boolean, string?, string?)
	local applyErr: string? = nil
	local ok, err, recordingId = withRecording("AI: Set " .. property, function()
		local applied, e = Serializer.applyProperty(inst, property, value)
		if not applied then
			applyErr = e
			error(e or "applyProperty failed")
		end
	end)
	if applyErr then
		return false, applyErr, recordingId
	end
	return ok, err, recordingId
end

-- Move an instance under a new parent (optionally renaming it).
function InstanceTools.reparent(
	inst: Instance,
	newParent: Instance,
	newName: string?
): (boolean, string?, string?)
	if inst == newParent or newParent:IsDescendantOf(inst) then
		return false, "Cannot parent an instance to itself or one of its own descendants."
	end
	return withRecording("AI: Reparent " .. inst.Name, function()
		if newName and newName ~= "" then
			inst.Name = newName
		end
		inst.Parent = newParent
	end)
end

function InstanceTools.transform(inst: Instance, params: any): (boolean, string?, string?)
	if not inst:IsA("PVInstance") then return false, "transform_instance requires a Part or Model." end
	if params.rotation and params.lookAt then return false, "Choose rotation OR lookAt." end
	if not params.position and not params.rotation and not params.lookAt then return false, "Provide position, rotation or lookAt." end
	if params.space and params.space ~= "world" and params.space ~= "local" then return false, "space must be world or local." end
	local function vector(value: any, name: string): Vector3
		assert(type(value) == "table" and #value == 3, name .. " needs three numbers")
		for _, n in value do assert(type(n) == "number" and n == n and math.abs(n) < math.huge, name .. " requires finite numbers") end
		return Vector3.new(value[1], value[2], value[3])
	end
	return withRecording("AI: Transform " .. inst.Name, function()
		local pivot = (inst :: PVInstance):GetPivot()
		local localSpace = params.space == "local"
		local position = pivot.Position
		if params.position then
			local requested = vector(params.position, "position")
			position = if localSpace then pivot:PointToWorldSpace(requested) else requested
		end
		local rotation = pivot.Rotation
		if params.rotation then
			local degrees = vector(params.rotation, "rotation")
			local requested = CFrame.fromOrientation(math.rad(degrees.X), math.rad(degrees.Y), math.rad(degrees.Z))
			rotation = if localSpace then rotation * requested else requested
		end
		local target = CFrame.new(position) * rotation
		if params.lookAt then
			local point = vector(params.lookAt, "lookAt")
			assert((point - position).Magnitude > 0.00001, "lookAt must differ from the pivot position")
			local up = if params.up then vector(params.up, "up") else Vector3.yAxis
			assert(up.Magnitude > 0.00001, "up cannot be zero")
			if math.abs((point - position).Unit:Dot(up.Unit)) > 0.9999 then
				assert(not params.up, "up cannot be parallel to the look direction")
				up = Vector3.xAxis
			end
			target = CFrame.lookAt(position, point, up)
		end
		(inst :: PVInstance):PivotTo(target)
	end)
end

function InstanceTools.delete(inst: Instance): (boolean, string?, string?)
	return withRecording("AI: Delete " .. inst.Name, function()
		local RevertStore = require(script.Parent.RevertStore)
		inst.Parent = nil
		RevertStore.hold(inst)
	end)
end

return InstanceTools
