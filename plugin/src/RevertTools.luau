--!strict
-- Checks and applies the way-back records emitted by Wright's mutating commands.

local PathResolver = require(script.Parent.PathResolver)
local Serializer = require(script.Parent.Serializer)
local RevertStore = require(script.Parent.RevertStore)
local Recording = require(script.Parent.Recording)

local RevertTools = {}

local function overlayEntry(state: any, inst: Instance): any
	local entry = state.overlay[inst]
	if not entry then
		entry = { props = {}, propsSet = {}, parentSet = false, nameSet = false, pivotSet = false }
		state.overlay[inst] = entry
	end
	return entry
end

local function virtualParent(state: any, inst: Instance): Instance?
	local entry = state.overlay[inst]
	if entry and entry.parentSet then return entry.parent end
	return inst.Parent
end

local function virtualName(state: any, inst: Instance): string
	local entry = state.overlay[inst]
	if entry and entry.nameSet then return entry.name end
	return inst.Name
end

local function serializedProperty(inst: Instance, property: string): (any, boolean)
	local readOk, value = pcall(function()
		return (inst :: any)[property]
	end)
	if not readOk then return nil, false end
	local writeOk, serialized = pcall(Serializer.serialize, value)
	if not writeOk then return nil, false end
	return serialized, true
end

local function virtualProperty(state: any, inst: Instance, property: string): (any, boolean)
	local entry = state.overlay[inst]
	if entry and entry.propsSet[property] then return entry.props[property], true end
	return serializedProperty(inst, property)
end

local function pivotComponents(inst: Instance): ({ number }?, boolean)
	if not inst:IsA("PVInstance") then return nil, false end
	local ok, components = pcall(function()
		return { (inst :: PVInstance):GetPivot():GetComponents() }
	end)
	return if ok then components else nil, ok
end

local function virtualPivot(state: any, inst: Instance): ({ number }?, boolean)
	local entry = state.overlay[inst]
	if entry and entry.pivotSet then return entry.pivot, true end
	return pivotComponents(inst)
end

local function numbersClose(actual: any, expected: any): boolean
	if type(actual) ~= "table" or type(expected) ~= "table" or #actual ~= #expected then return false end
	for index = 1, #actual do
		if type(actual[index]) ~= "number" or type(expected[index]) ~= "number" then return false end
		if math.abs(actual[index] - expected[index]) > 0.001 then return false end
	end
	return true
end

local function pathForm(path: string): string
	return if string.sub(path, 1, 1) == "/" then "/" else "."
end

local function rewriteOne(path: string, fromPath: string, toPath: string): string
	local form = pathForm(path)
	if pathForm(fromPath) ~= form or pathForm(toPath) ~= form then return path end
	local boundary = if form == "/" then "/" else "."
	if path == fromPath then return toPath end
	if string.sub(path, 1, #fromPath + 1) == fromPath .. boundary then
		return toPath .. string.sub(path, #fromPath + 1)
	end
	return path
end

local function rewrittenPath(state: any, path: string, recordIndex: number): string
	local moves = {}
	for index, row in state.rows do
		local record = state.records[index]
		if index > recordIndex and row.status == "ok" and record.kind == "move" then
			table.insert(moves, { index = index, record = record })
		end
	end
	table.sort(moves, function(a, b) return a.index < b.index end)
	local rewritten = path
	for _, move in moves do
		rewritten = rewriteOne(rewritten, move.record.fromPath, move.record.target.path)
	end
	return rewritten
end

local function resolveTarget(state: any, target: any, recordIndex: number, usePath: boolean?): Instance?
	if type(target) ~= "table" then return nil end
	local byToken = RevertStore.find(target.token)
	if byToken then return byToken end
	if usePath == false or type(target.path) ~= "string" then return nil end
	local resolved = PathResolver.resolve(rewrittenPath(state, target.path, recordIndex))
	if not resolved then return nil end
	if type(target.className) == "string" and resolved.ClassName ~= target.className then return nil end
	return resolved
end

local function virtualInTree(state: any, inst: Instance): boolean
	local seen = {}
	local current: Instance? = inst
	while current do
		if current == game or current.ClassName == "DataModel" then return true end
		if seen[current] then return false end
		seen[current] = true
		local parent = virtualParent(state, current)
		if not parent then return false end
		current = parent
	end
	return false
end

local function liveInTree(inst: Instance): boolean
	local current: Instance? = inst
	while current do
		if current == game or current.ClassName == "DataModel" then return true end
		current = current.Parent
	end
	return false
end

local function livePath(inst: Instance): string?
	if not liveInTree(inst) then return nil end
	local ok, path = pcall(PathResolver.toPath, inst)
	return if ok then path else nil
end

local function putRow(state: any, index: number, status: string, inst: Instance?, reason: string?)
	local row = state.rows[index]
	row.status = status
	if inst then row.path = livePath(inst) end
	if reason then row.reason = reason end
end

local function normalisedSource(source: string): string
	source = string.gsub(source, "\r\n", "\n")
	source = string.gsub(source, "\n+$", "")
	return source
end

local function virtualDescendantCount(state: any, root: Instance): number
	local count = 0
	local visiting = {}
	local function walk(node: Instance)
		local candidates = {}
		for _, child in node:GetChildren() do candidates[child] = true end
		for inst, _ in state.overlay do candidates[inst] = true end
		for child, _ in candidates do
			if child ~= node and virtualParent(state, child) == node and not visiting[child] then
				count += 1
				visiting[child] = true
				walk(child)
				visiting[child] = nil
			end
		end
	end
	walk(root)
	return count
end

local function isOrInsideVirtual(state: any, inst: Instance, root: Instance): boolean
	if inst == root then return true end
	local seen = {}
	local current: Instance? = inst
	while current do
		if seen[current] then return false end
		seen[current] = true
		local parent = virtualParent(state, current)
		if parent == root then return true end
		current = parent
	end
	return false
end

local function checkProperty(state: any, index: number, record: any, inst: Instance)
	local current, readable = virtualProperty(state, inst, record.property)
	if not readable then
		putRow(state, index, "gone", inst, "Its property cannot be read")
		return
	end
	if Serializer.valuesEqual(current, record.after) then
		local entry = overlayEntry(state, inst)
		entry.props[record.property] = record.before
		entry.propsSet[record.property] = true
		putRow(state, index, "ok", inst)
	elseif Serializer.valuesEqual(current, record.before) then
		putRow(state, index, "done", inst)
	else
		putRow(state, index, "changed", inst, tostring(record.property) .. " was changed since")
	end
end

local function checkMove(state: any, index: number, record: any, inst: Instance)
	local fromParent = resolveTarget(state, record.fromParent, index)
	if not fromParent then
		putRow(state, index, "gone", inst, "Its old parent no longer exists")
		return
	end
	local toParent = resolveTarget(state, record.toParent, index)
	local parent = virtualParent(state, inst)
	local name = virtualName(state, inst)
	if toParent and parent == toParent and name == record.toName then
		local entry = overlayEntry(state, inst)
		entry.parent = fromParent
		entry.parentSet = true
		entry.name = record.fromName
		entry.nameSet = true
		putRow(state, index, "ok", inst)
		state.aux[index].fromParent = fromParent
	elseif parent == fromParent and name == record.fromName then
		putRow(state, index, "done", inst)
	else
		putRow(state, index, "changed", inst, "It is not where Wright left it")
	end
end

local function checkPivot(state: any, index: number, record: any, inst: Instance)
	local current, readable = virtualPivot(state, inst)
	if not readable then
		putRow(state, index, "gone", inst, "Its pivot cannot be read")
		return
	end
	if numbersClose(current, record.after) then
		local entry = overlayEntry(state, inst)
		entry.pivot = record.before
		entry.pivotSet = true
		putRow(state, index, "ok", inst)
	elseif numbersClose(current, record.before) then
		putRow(state, index, "done", inst)
	else
		putRow(state, index, "changed", inst, "Its position or orientation was changed since")
	end
end

local function checkDelete(state: any, index: number, record: any)
	local inst = RevertStore.find(record.target and record.target.token)
	if inst and inst.Parent ~= nil then
		putRow(state, index, "done", inst)
		return
	end
	if not inst or not RevertStore.isHeld(inst) or inst.Parent ~= nil then
		putRow(state, index, "gone", inst, "It is no longer held")
		return
	end
	local parent = resolveTarget(state, record.parent, index)
	if not parent then
		putRow(state, index, "gone", inst, "Its old parent no longer exists")
		return
	end
	local entry = overlayEntry(state, inst)
	entry.parent = parent
	entry.parentSet = true
	entry.name = record.name
	entry.nameSet = true
	state.aux[index].instance = inst
	state.aux[index].parent = parent
	putRow(state, index, "ok", inst)
end

local function checkCreate(state: any, index: number, record: any)
	local inst = resolveTarget(state, record.target, index)
	if not inst or virtualParent(state, inst) == nil then
		putRow(state, index, "done", inst)
		return
	end
	if type(record.source) == "string" and inst:IsA("LuaSourceContainer") then
		local readOk, source = pcall(function()
			return (inst :: any).Source
		end)
		if readOk and normalisedSource(source) ~= normalisedSource(record.source) then
			putRow(state, index, "changed", inst, "Its text was edited since")
			return
		end
	end
	if type(record.count) == "number" and virtualDescendantCount(state, inst) > record.count then
		putRow(state, index, "changed", inst, "Something else was added inside it")
		return
	end
	local entry = overlayEntry(state, inst)
	entry.parent = nil
	entry.parentSet = true
	putRow(state, index, "ok", inst)
end

local function checkSource(state: any, index: number, record: any)
	local inst = resolveTarget(state, record.target, index)
	if not inst then
		putRow(state, index, "gone", nil, "It no longer exists")
		return
	end
	if inst.Parent ~= nil then
		putRow(state, index, "ok", inst)
	elseif RevertStore.isHeld(inst) and virtualInTree(state, inst) then
		putRow(state, index, "held", inst)
	else
		putRow(state, index, "gone", inst, "It no longer exists")
	end
end

local function checkRecords(records: { any }): any
	local state = {
		records = records,
		rows = table.create(#records),
		overlay = {},
		aux = table.create(#records),
	}
	for index, record in records do
		state.rows[index] = { status = "gone" }
		state.aux[index] = {}
	end

	for index = #records, 1, -1 do
		local record = records[index]
		if type(record) ~= "table" or type(record.kind) ~= "string" then
			putRow(state, index, "gone", nil, "The record cannot be read")
			continue
		end
		local inst: Instance? = nil
		if record.kind ~= "delete" then
			inst = resolveTarget(state, record.target, index)
		end
		state.aux[index].instance = inst
		if record.kind == "create" then
			checkCreate(state, index, record)
		elseif record.kind == "delete" then
			checkDelete(state, index, record)
		elseif not inst then
			putRow(state, index, "gone", nil, "It no longer exists")
		elseif (record.kind == "property" or record.kind == "move" or record.kind == "pivot") and not virtualInTree(state, inst) then
			putRow(state, index, "gone", inst, "It was deleted since")
		elseif record.kind == "property" then
			checkProperty(state, index, record, inst)
		elseif record.kind == "move" then
			checkMove(state, index, record, inst)
		elseif record.kind == "pivot" then
			checkPivot(state, index, record, inst)
		elseif record.kind == "source" then
			checkSource(state, index, record)
		else
			putRow(state, index, "gone", inst, "The record cannot be read")
		end
	end

	local creates = {}
	for index, record in records do
		if state.rows[index].status == "ok" and type(record) == "table" and record.kind == "create" then
			local inst = state.aux[index].instance or resolveTarget(state, record.target, index)
			if inst then table.insert(creates, { index = index, inst = inst }) end
		end
	end
	for index, row in state.rows do
		if row.status == "ok" or row.status == "done" or row.status == "changed" or row.status == "held" then
			local inst = state.aux[index].instance
			if inst then
				for _, create in creates do
					if create.index ~= index and isOrInsideVirtual(state, inst, create.inst) then
						row.status = "covered"
						break
					end
				end
			end
		end
	end
	return state
end

local function applyRecord(state: any, index: number, bookkeeping: { any })
	local record = state.records[index]
	local inst = state.aux[index].instance
	if not inst then error("It no longer exists.", 0) end
	if record.kind == "property" then
		local applied, problem = Serializer.applyProperty(inst, record.property, record.before)
		if not applied then error(problem or "The property could not be put back.", 0) end
	elseif record.kind == "move" then
		local parent = state.aux[index].fromParent or resolveTarget(state, record.fromParent, index)
		if not parent then error("Its old parent no longer exists.", 0) end
		inst.Name = record.fromName
		inst.Parent = parent
	elseif record.kind == "pivot" then
		if not inst:IsA("PVInstance") then error("It no longer has a pivot.", 0) end
		(inst :: PVInstance):PivotTo(CFrame.new(table.unpack(record.before)))
	elseif record.kind == "delete" then
		local parent = state.aux[index].parent or resolveTarget(state, record.parent, index)
		if not parent then error("Its old parent no longer exists.", 0) end
		inst.Name = record.name
		inst.Parent = parent
		RevertStore.release(inst)
		table.insert(bookkeeping, { action = "release", instance = inst })
	elseif record.kind == "create" then
		inst.Parent = nil
		RevertStore.hold(inst)
		table.insert(bookkeeping, { action = "hold", instance = inst })
	elseif record.kind == "source" then
		-- The script texts stay in the host's transcript; the marker only proves the script is there.
	end
end

function RevertTools.run(p: any): any
	if type(p.records) ~= "table" then
		return { success = false, error = "revert_changes needs records." }
	end
	local records = p.records
	local state = checkRecords(records)
	local rows = state.rows
	if type(p.expected) == "table" then
		for index, row in rows do
			if p.expected[index] ~= row.status then
				return {
					success = false,
					code = "revert_conflict",
					error = "The place no longer matches what this rewind expects. Nothing was changed.",
					data = { rows = rows, applied = 0, unmodified = true },
				}
			end
		end
	end
	if p.apply ~= true then
		return { success = true, data = { rows = rows, applied = 0, unmodified = true } }
	end
	local toApply = {}
	for index, row in rows do
		if row.status == "ok" then table.insert(toApply, index) end
	end
	if #toApply == 0 then
		return { success = true, data = { rows = rows, applied = 0, unmodified = true } }
	end
	local recording = Recording.begin("Wright: rewind")
	if not recording then
		return { success = false, code = "recording_busy", error = "Could not begin an undo recording (another may be active)." }
	end
	local bookkeeping = {}
	local applied = 0
	local okApply, problem = pcall(function()
		for position = #toApply, 1, -1 do
			applyRecord(state, toApply[position], bookkeeping)
			applied += 1
		end
	end)
	Recording.finish(recording, okApply)
	if not okApply then
		for index = #bookkeeping, 1, -1 do
			local item = bookkeeping[index]
			if item.action == "hold" then
				RevertStore.release(item.instance)
			else
				RevertStore.hold(item.instance)
			end
		end
		return {
			success = false,
			error = "Rewind failed and was rolled back: " .. tostring(problem),
			data = { rows = rows, applied = 0, rolledBack = true },
		}
	end
	return { success = true, data = { rows = rows, applied = applied } }
end

return RevertTools
